use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::header::{self, HeaderValue};
use axum::http::request::Parts;
use axum::http::{Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::branding;
use crate::config::Config;
use crate::crypto;
use crate::db;
use crate::error::AppError;
use crate::otpauth::{self, ParsedTotp};
use crate::password;
use crate::permissions::{self, Permission};
use crate::rate_limit::LoginLimiter;
use crate::session;
use crate::state::AppState;
use crate::totp;

const LOGIN_FAILURE: &str = "Incorrect email or password.";

struct AuthUser {
    id: i64,
    email: String,
    role: String,
    token_hash: String,
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let header = parts
            .headers
            .get(header::COOKIE)
            .and_then(|value| value.to_str().ok())
            .ok_or(AppError::Unauthorized("Session is not valid."))?;
        let token = session::read_cookie(header).ok_or(AppError::Unauthorized("Session is not valid."))?;
        let token_hash = session::token_hash(&token);
        let account = db::find_session(&state.pool, &token_hash, &db::now_utc())
            .await?
            .ok_or(AppError::Unauthorized("Session is not valid."))?;
        if account.disabled_at.is_some() {
            return Err(AppError::Unauthorized("Session is not valid."));
        }
        Ok(Self {
            id: account.id,
            email: account.email,
            role: account.role,
            token_hash,
        })
    }
}

pub async fn build_app(config: Config) -> Result<Router, String> {
    let pool = db::connect(&config.sqlite_path).await?;
    db::migrate(&pool).await?;
    db::seed_admin(&pool, &config.admin_email, &config.admin_password).await?;

    let origin = config
        .app_origin
        .parse::<HeaderValue>()
        .map_err(|_| "APP_ORIGIN cannot be used as a header.".to_string())?;
    let cors = tower_http::cors::CorsLayer::new()
        .allow_origin(tower_http::cors::AllowOrigin::exact(origin))
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
        .allow_headers([header::CONTENT_TYPE])
        .expose_headers([header::CONTENT_DISPOSITION])
        .allow_credentials(true);

    let state = AppState {
        pool,
        totp_key: config.totp_enc_key,
        cookie_secure: config.cookie_secure,
        limiter: LoginLimiter::new(),
    };

    let upload_routes = Router::new()
        .route(
            "/api/admin/branding/logo",
            post(upload_logo).delete(delete_logo),
        )
        .route(
            "/api/admin/branding/favicon",
            post(upload_favicon).delete(delete_favicon),
        )
        .layer(DefaultBodyLimit::max(branding::MAX_UPLOAD_BYTES));

    let api_routes = Router::new()
        .route("/api/auth/register", post(register))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/me", get(me))
        .route("/api/auth/password", post(change_password))
        .route("/api/branding", get(get_branding))
        .route("/api/branding/logo", get(get_branding_logo))
        .route("/api/branding/favicon", get(get_branding_favicon))
        .route("/api/branding/icon-192.png", get(get_icon_192))
        .route("/api/branding/icon-512.png", get(get_icon_512))
        .route(
            "/api/branding/icon-512-maskable.png",
            get(get_icon_512_maskable),
        )
        .route("/api/branding/apple-touch-icon.png", get(get_apple_touch))
        .route(
            "/api/branding/manifest.webmanifest",
            get(get_manifest),
        )
        .route("/manifest.webmanifest", get(get_manifest))
        .route("/favicon.ico", get(get_branding_favicon))
        .route("/api/totp", get(list_totp).post(create_totp))
        .route("/api/totp/qrs", get(list_category_qrs))
        .route("/api/totp/codes", get(list_codes))
        .route("/api/totp/order", post(reorder_totp))
        .route("/api/totp/{id}/code", get(show_code))
        .route("/api/totp/{id}/qr", get(show_qr))
        .route("/api/totp/{id}", delete(delete_totp).patch(rename_totp))
        .route("/api/admin/users", get(list_users))
        .route("/api/admin/users/{id}/disable", post(disable_user))
        .route("/api/admin/users/{id}/enable", post(enable_user))
        .route("/api/admin/branding", patch(update_branding))
        .route("/api/admin/export", get(export_db))
        .layer(DefaultBodyLimit::max(16 * 1024));

    let router = Router::new()
        .merge(api_routes)
        .merge(upload_routes)
        .fallback(unknown)
        .layer(middleware::from_fn(log_request))
        .layer(cors)
        .with_state(state);
    Ok(router)
}

async fn log_request(request: Request<Body>, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    if !response.headers().contains_key(header::CACHE_CONTROL) {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
    }
    tracing::info!(%method, %path, status = %response.status(), "request");
    response
}

async fn unknown() -> AppError {
    AppError::NotFound
}

#[derive(Deserialize)]
struct Credentials {
    email: String,
    password: String,
    remember: Option<bool>,
}

#[derive(Deserialize)]
struct PasswordChange {
    old_password: String,
    new_password: String,
}

#[derive(Deserialize)]
struct UpdateTotp {
    account_name: Option<String>,
    category: Option<String>,
}

#[derive(Deserialize)]
struct CategoryQuery {
    category: String,
}

#[derive(Deserialize)]
struct ReorderTotp {
    category: Option<String>,
    ids: Vec<i64>,
}

#[derive(Deserialize)]
struct CreateTotp {
    issuer: Option<String>,
    account_name: Option<String>,
    secret: Option<String>,
    uri: Option<String>,
    category: Option<String>,
}

#[derive(Serialize)]
struct UserBody {
    id: i64,
    email: String,
    role: String,
}

#[derive(Serialize)]
struct TotpBody {
    id: i64,
    issuer: String,
    account_name: String,
    category: String,
}

#[derive(Serialize)]
struct AdminUserBody {
    id: i64,
    email: String,
    role: String,
    disabled: bool,
    created_at: String,
}

async fn register(
    State(state): State<AppState>,
    body: Result<Json<Credentials>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, AppError> {
    let Json(body) = reject_json(body)?;
    let email = checked_email(&body.email)?;
    checked_password(&body.password)?;
    let hash = password::hash_password(&body.password)?;
    let user_id = db::insert_user(&state.pool, &email, &hash).await?;
    let token = open_session(&state, user_id, body.remember.unwrap_or(false)).await?;
    json_with_cookie(
        StatusCode::CREATED,
        UserBody {
            id: user_id,
            email,
            role: "user".to_string(),
        },
        &session::set_cookie(&token, state.cookie_secure, session_seconds(body.remember.unwrap_or(false))),
    )
}

async fn login(
    State(state): State<AppState>,
    body: Result<Json<Credentials>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, AppError> {
    let Json(body) = reject_json(body)?;
    let email = checked_email(&body.email)?;
    checked_password(&body.password)?;
    if state.limiter.is_limited(&email) {
        return Err(AppError::TooMany);
    }

    let account = db::find_login(&state.pool, &email).await?;
    let valid = match &account {
        Some(account) => password::verify_password(&body.password, &account.password_hash)?,
        None => {
            let _ = password::hash_password(&body.password)?;
            false
        }
    };
    let Some(account) = account else {
        state.limiter.record_failure(&email);
        return Err(AppError::Unauthorized(LOGIN_FAILURE));
    };
    if !valid || account.disabled_at.is_some() {
        state.limiter.record_failure(&email);
        return Err(AppError::Unauthorized(LOGIN_FAILURE));
    }

    state.limiter.reset(&email);
    let remember = body.remember.unwrap_or(false);
    let token = open_session(&state, account.id, remember).await?;
    json_with_cookie(
        StatusCode::OK,
        UserBody {
            id: account.id,
            email: account.email,
            role: account.role,
        },
        &session::set_cookie(&token, state.cookie_secure, session_seconds(remember)),
    )
}

async fn logout(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Response, AppError> {
    db::delete_session(&state.pool, &user.token_hash).await?;
    json_with_cookie(
        StatusCode::OK,
        json!({ "ok": true }),
        &session::clear_cookie(state.cookie_secure),
    )
}

async fn me(user: AuthUser) -> Json<UserBody> {
    Json(UserBody {
        id: user.id,
        email: user.email,
        role: user.role,
    })
}

async fn change_password(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<PasswordChange>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, AppError> {
    let Json(body) = reject_json(body)?;
    checked_password(&body.new_password)?;
    let current = db::password_hash_for(&state.pool, user.id)
        .await?
        .ok_or(AppError::Unauthorized("Session is not valid."))?;
    if !password::verify_password(&body.old_password, &current)? {
        return Err(AppError::Unauthorized("Current password is incorrect."));
    }
    let hash = password::hash_password(&body.new_password)?;
    db::update_password(&state.pool, user.id, &hash).await?;
    db::delete_other_sessions(&state.pool, user.id, &user.token_hash).await?;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn list_totp(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpRead)?;
    let rows = db::list_totp(&state.pool, user.id).await?;
    let entries: Vec<TotpBody> = rows
        .into_iter()
        .filter(|row| {
            permissions::can_touch_totp(&user.role, Permission::TotpRead, user.id, row.user_id)
        })
        .map(|row| TotpBody {
            id: row.id,
            issuer: row.issuer,
            account_name: row.account_name,
            category: row.category,
        })
        .collect();
    Ok(Json(json!({ "entries": entries })))
}

async fn create_totp(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<CreateTotp>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, AppError> {
    require(&user.role, Permission::TotpWrite)?;
    let Json(body) = reject_json(body)?;
    let category = checked_category(body.category.as_deref())?;
    let parsed = parse_create(body)?;
    if !permissions::can_touch_totp(&user.role, Permission::TotpWrite, user.id, user.id) {
        return Err(AppError::Forbidden("Not allowed."));
    }
    let (ciphertext, nonce) = crypto::encrypt(&state.totp_key, &parsed.secret)?;
    let id = db::insert_totp(
        &state.pool,
        user.id,
        &parsed.issuer,
        &parsed.account_name,
        &category,
        &ciphertext,
        &nonce,
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(TotpBody {
            id,
            issuer: parsed.issuer,
            account_name: parsed.account_name,
            category,
        }),
    )
        .into_response())
}

async fn list_codes(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpRead)?;
    let rows = db::list_totp_codes(&state.pool, user.id).await?;
    let now = unix_now()?;
    let mut entries = Vec::new();
    for row in rows {
        if !permissions::can_touch_totp(&user.role, Permission::TotpRead, user.id, row.user_id) {
            continue;
        }
        let secret = crypto::decrypt(&state.totp_key, &row.secret_ciphertext, &row.secret_nonce)?;
        entries.push(json!({
            "id": row.id,
            "code": totp::totp_code(&secret, now),
            "seconds_remaining": totp::seconds_remaining(now),
        }));
    }
    Ok(Json(json!({ "entries": entries })))
}

async fn show_code(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpRead)?;
    let row = db::totp_secret(&state.pool, id, user.id)
        .await?
        .ok_or(AppError::NotFound)?;
    if !permissions::can_touch_totp(&user.role, Permission::TotpRead, user.id, row.user_id) {
        return Err(AppError::NotFound);
    }
    let secret = crypto::decrypt(&state.totp_key, &row.secret_ciphertext, &row.secret_nonce)?;
    let now = unix_now()?;
    Ok(Json(json!({
        "code": totp::totp_code(&secret, now),
        "seconds_remaining": totp::seconds_remaining(now),
    })))
}

async fn show_qr(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpRead)?;
    let row = db::totp_setup(&state.pool, id, user.id)
        .await?
        .ok_or(AppError::NotFound)?;
    if !permissions::can_touch_totp(&user.role, Permission::TotpRead, user.id, row.user_id) {
        return Err(AppError::NotFound);
    }
    let secret = crypto::decrypt(&state.totp_key, &row.secret_ciphertext, &row.secret_nonce)?;
    let uri = otpauth::provisioning_uri(&row.issuer, &row.account_name, &secret);
    Ok(Json(json!({ "uri": uri })))
}

async fn list_category_qrs(
    State(state): State<AppState>,
    user: AuthUser,
    query: Result<Query<CategoryQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpRead)?;
    let Query(query) = query.map_err(|_| {
        AppError::BadRequest("Category is required and must be at most 32 characters.")
    })?;
    let category = checked_category(Some(&query.category))?;
    let rows = db::list_category_secrets(&state.pool, user.id, &category).await?;
    let mut entries = Vec::new();
    for row in rows {
        if !permissions::can_touch_totp(&user.role, Permission::TotpRead, user.id, row.user_id) {
            continue;
        }
        let secret = crypto::decrypt(&state.totp_key, &row.secret_ciphertext, &row.secret_nonce)?;
        entries.push(json!({
            "id": row.id,
            "issuer": row.issuer,
            "account_name": row.account_name,
            "uri": otpauth::provisioning_uri(&row.issuer, &row.account_name, &secret),
        }));
    }
    Ok(Json(json!({ "category": category, "entries": entries })))
}

async fn reorder_totp(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<ReorderTotp>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpWrite)?;
    let Json(body) = reject_json(body)?;
    let category = checked_category(body.category.as_deref())?;
    db::reorder_totp(&state.pool, user.id, &category, &body.ids).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn rename_totp(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
    body: Result<Json<UpdateTotp>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<TotpBody>, AppError> {
    require(&user.role, Permission::TotpWrite)?;
    let Json(body) = reject_json(body)?;
    if body.account_name.is_none() && body.category.is_none() {
        return Err(AppError::BadRequest("Nothing to update."));
    }
    let existing = db::totp_setup(&state.pool, id, user.id)
        .await?
        .ok_or(AppError::NotFound)?;
    if !permissions::can_touch_totp(&user.role, Permission::TotpWrite, user.id, existing.user_id) {
        return Err(AppError::NotFound);
    }
    let mut account_name = existing.account_name.clone();
    let mut category = existing.category.clone();
    if let Some(next) = body.account_name.as_deref() {
        let next = next.trim();
        otpauth::validate_label(next).map_err(|_| {
            AppError::BadRequest("Account name is required and must be at most 64 characters.")
        })?;
        if next != account_name && !db::rename_account(&state.pool, id, user.id, next).await? {
            return Err(AppError::NotFound);
        }
        account_name = next.to_string();
    }
    if let Some(next) = body.category.as_deref() {
        let next = checked_category(Some(next))?;
        if next != category && !db::set_category(&state.pool, id, user.id, &next).await? {
            return Err(AppError::NotFound);
        }
        category = next;
    }
    Ok(Json(TotpBody {
        id,
        issuer: existing.issuer,
        account_name,
        category,
    }))
}

async fn delete_totp(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::TotpDelete)?;
    let existing = db::totp_secret(&state.pool, id, user.id)
        .await?
        .ok_or(AppError::NotFound)?;
    if !permissions::can_touch_totp(&user.role, Permission::TotpDelete, user.id, existing.user_id)
    {
        return Err(AppError::NotFound);
    }
    if !db::delete_totp(&state.pool, id, user.id).await? {
        return Err(AppError::NotFound);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn list_users(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::UsersRead)?;
    let users = db::list_users(&state.pool).await?;
    let body: Vec<AdminUserBody> = users
        .into_iter()
        .map(|row| AdminUserBody {
            id: row.id,
            email: row.email,
            role: row.role,
            disabled: row.disabled_at.is_some(),
            created_at: row.created_at,
        })
        .collect();
    Ok(Json(json!({ "users": body })))
}

async fn disable_user(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::UsersDisable)?;
    if user.id == id {
        return Err(AppError::Forbidden(
            "You cannot disable your own account.",
        ));
    }
    if !db::set_disabled(&state.pool, id, true).await? {
        return Err(AppError::NotFound);
    }
    db::delete_user_sessions(&state.pool, id).await?;
    Ok(Json(json!({ "id": id, "disabled": true })))
}

async fn enable_user(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    require(&user.role, Permission::UsersDisable)?;
    if !db::set_disabled(&state.pool, id, false).await? {
        return Err(AppError::NotFound);
    }
    Ok(Json(json!({ "id": id, "disabled": false })))
}

#[derive(Deserialize)]
struct UpdateBranding {
    app_title: Option<String>,
    short_title: Option<String>,
    description: Option<String>,
    tagline: Option<String>,
    accent_color: Option<String>,
    accent_color_light: Option<String>,
    bg_color: Option<String>,
    bg_color_light: Option<String>,
    lang: Option<String>,
    footer_text: Option<String>,
}

async fn get_branding(
    State(state): State<AppState>,
) -> Result<Json<branding::BrandingBody>, AppError> {
    let record = db::get_branding(&state.pool).await?;
    Ok(Json(record.to_body()))
}

async fn get_manifest(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let body = serde_json::to_vec(&record.to_manifest()).map_err(|_| AppError::Internal)?;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/manifest+json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .map_err(|_| AppError::Internal)
}

fn asset_response(content_type: &'static str, bytes: Vec<u8>) -> Result<Response, AppError> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(bytes))
        .map_err(|_| AppError::Internal)
}

async fn get_branding_logo(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.logo_webp {
        Some(data) => data,
        None => branding::default_logo_webp(&record.accent_color, &record.bg_color)
            .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/webp", bytes)
}

async fn get_branding_favicon(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.favicon_ico {
        Some(data) => data,
        None => branding::default_favicon_ico(&record.accent_color, &record.bg_color)
            .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/x-icon", bytes)
}

async fn get_icon_192(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.icon_192_png {
        Some(data) => data,
        None => branding::encode_png(&branding::default_icon(
            192,
            &record.accent_color,
            &record.bg_color,
            false,
        ))
        .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/png", bytes)
}

async fn get_icon_512(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.icon_512_png {
        Some(data) => data,
        None => branding::encode_png(&branding::default_icon(
            512,
            &record.accent_color,
            &record.bg_color,
            false,
        ))
        .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/png", bytes)
}

async fn get_icon_512_maskable(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.logo_webp.as_deref() {
        Some(logo) => branding::build_maskable_from_logo(logo, &record.bg_color)
            .map_err(|_| AppError::Internal)?,
        None => branding::encode_png(&branding::default_icon(
            512,
            &record.accent_color,
            &record.bg_color,
            true,
        ))
        .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/png", bytes)
}

async fn get_apple_touch(State(state): State<AppState>) -> Result<Response, AppError> {
    let record = db::get_branding(&state.pool).await?;
    let bytes = match record.apple_touch_png {
        Some(data) => data,
        None => branding::encode_png(&branding::default_icon(
            180,
            &record.accent_color,
            &record.bg_color,
            true,
        ))
        .map_err(|_| AppError::Internal)?,
    };
    asset_response("image/png", bytes)
}

async fn update_branding(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<UpdateBranding>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<branding::BrandingBody>, AppError> {
    require(&user.role, Permission::BrandingWrite)?;
    let Json(body) = reject_json(body)?;
    let current = db::get_branding(&state.pool).await?;

    let app_title = match body.app_title.as_deref() {
        Some(v) => branding::validate_text(v, 1, 64, "App title must be 1 to 64 characters.")
            .map_err(AppError::BadRequest)?,
        None => current.app_title.clone(),
    };
    let short_title = match body.short_title.as_deref() {
        Some(v) => branding::validate_text(v, 1, 32, "Short title must be 1 to 32 characters.")
            .map_err(AppError::BadRequest)?,
        None => current.short_title.clone(),
    };
    let description = match body.description.as_deref() {
        Some(v) => branding::validate_text(v, 0, 240, "Description must be at most 240 characters.")
            .map_err(AppError::BadRequest)?,
        None => current.description.clone(),
    };
    let tagline = match body.tagline.as_deref() {
        Some(v) => branding::validate_text(v, 0, 120, "Tagline must be at most 120 characters.")
            .map_err(AppError::BadRequest)?,
        None => current.tagline.clone(),
    };
    let accent_color = match body.accent_color.as_deref() {
        Some(v) => branding::validate_hex_color(v).map_err(AppError::BadRequest)?,
        None => current.accent_color.clone(),
    };
    let accent_color_light = match body.accent_color_light.as_deref() {
        Some(v) => branding::validate_hex_color(v).map_err(AppError::BadRequest)?,
        None => current.accent_color_light.clone(),
    };
    let bg_color = match body.bg_color.as_deref() {
        Some(v) => branding::validate_hex_color(v).map_err(AppError::BadRequest)?,
        None => current.bg_color.clone(),
    };
    let bg_color_light = match body.bg_color_light.as_deref() {
        Some(v) => branding::validate_hex_color(v).map_err(AppError::BadRequest)?,
        None => current.bg_color_light.clone(),
    };
    let lang = match body.lang.as_deref() {
        Some(v) => branding::validate_lang(v).map_err(AppError::BadRequest)?,
        None => current.lang.clone(),
    };
    let footer_text = match body.footer_text.as_deref() {
        Some(v) => branding::validate_text(v, 0, 160, "Footer text must be at most 160 characters.")
            .map_err(AppError::BadRequest)?,
        None => current.footer_text.clone(),
    };

    let rebuilt_apple = if bg_color != current.bg_color {
        match current.logo_webp.as_deref() {
            Some(logo) => Some(
                branding::rebuild_apple_touch_from_logo(logo, &bg_color)
                    .map_err(AppError::BadRequest)?,
            ),
            None => None,
        }
    } else {
        None
    };

    let update = db::BrandingUpdate {
        app_title,
        short_title,
        description,
        tagline,
        accent_color,
        accent_color_light,
        bg_color,
        bg_color_light,
        lang,
        footer_text,
    };
    let updated = db::update_branding(&state.pool, &update, rebuilt_apple.as_deref()).await?;
    Ok(Json(updated.to_body()))
}

async fn upload_logo(
    State(state): State<AppState>,
    user: AuthUser,
    body: Bytes,
) -> Result<Json<branding::BrandingBody>, AppError> {
    require(&user.role, Permission::BrandingWrite)?;
    let current = db::get_branding(&state.pool).await?;
    let bg = current.bg_color.clone();
    let converted = tokio::task::spawn_blocking(move || branding::convert_logo_assets(&body, &bg))
        .await
        .map_err(|_| AppError::Internal)?
        .map_err(AppError::BadRequest)?;
    let updated = db::set_branding_logo(
        &state.pool,
        &converted.logo_webp,
        &converted.icon_192_png,
        &converted.icon_512_png,
        &converted.apple_touch_png,
    )
    .await?;
    Ok(Json(updated.to_body()))
}

async fn delete_logo(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<branding::BrandingBody>, AppError> {
    require(&user.role, Permission::BrandingWrite)?;
    let updated = db::clear_branding_logo(&state.pool).await?;
    Ok(Json(updated.to_body()))
}

async fn upload_favicon(
    State(state): State<AppState>,
    user: AuthUser,
    body: Bytes,
) -> Result<Json<branding::BrandingBody>, AppError> {
    require(&user.role, Permission::BrandingWrite)?;
    let ico = tokio::task::spawn_blocking(move || branding::convert_favicon_ico(&body))
        .await
        .map_err(|_| AppError::Internal)?
        .map_err(AppError::BadRequest)?;
    let updated = db::set_branding_favicon(&state.pool, &ico).await?;
    Ok(Json(updated.to_body()))
}

async fn delete_favicon(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<branding::BrandingBody>, AppError> {
    require(&user.role, Permission::BrandingWrite)?;
    let updated = db::clear_branding_favicon(&state.pool).await?;
    Ok(Json(updated.to_body()))
}

async fn export_db(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Response, AppError> {
    require(&user.role, Permission::DbExport)?;
    let stamp = chrono::Utc::now().format("%Y%m%d%H%M%S").to_string();
    let snapshot = consistent_snapshot(&state).await?;
    let filename = format!("authenticator-{stamp}.sqlite");
    let disposition = format!("attachment; filename=\"{filename}\"");
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, disposition)
        .body(Body::from(snapshot))
        .map_err(|_| AppError::Internal)
}

/// `VACUUM INTO` uses SQLite's backup API, so the file is a snapshot of committed data.
async fn consistent_snapshot(state: &AppState) -> Result<Vec<u8>, AppError> {
    let mut nonce = [0u8; 8];
    let mut rng = rand::rngs::OsRng;
    rng.fill_bytes(&mut nonce);
    let name = format!(
        "authenticator-export-{}-{}.sqlite",
        std::process::id(),
        nonce
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    let path: PathBuf = std::env::temp_dir().join(name);
    let literal = path.to_string_lossy().replace('\\', "/").replace('\'', "''");
    let sql = format!("VACUUM INTO '{literal}'");
    let mut connection = state.pool.acquire().await.map_err(crate::error::from_db)?;
    let vacuum = sqlx::query(&sql)
        .execute(&mut *connection)
        .await
        .map_err(crate::error::from_db);
    drop(connection);
    let outcome = match vacuum {
        Ok(_) => tokio::fs::read(&path).await.map_err(|error| {
            tracing::error!(error = %error, "failed to read the snapshot");
            AppError::Internal
        }),
        Err(error) => Err(error),
    };
    let _ = std::fs::remove_file(&path);
    let bytes = outcome?;
    if !bytes.starts_with(b"SQLite format 3\0") {
        tracing::error!("export is not a sqlite file");
        return Err(AppError::Internal);
    }
    Ok(bytes)
}

fn checked_category(value: Option<&str>) -> Result<String, AppError> {
    let trimmed = value.unwrap_or("").trim();
    if trimmed.is_empty() {
        return Ok("General".to_string());
    }
    if trimmed.chars().count() > 32 || trimmed.chars().any(|character| character.is_control()) {
        return Err(AppError::BadRequest(
            "Category is required and must be at most 32 characters.",
        ));
    }
    Ok(trimmed.to_string())
}

fn parse_create(body: CreateTotp) -> Result<ParsedTotp, AppError> {
    let uri = body.uri.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let secret = body
        .secret
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let labeled = body.issuer.is_some() || body.account_name.is_some();
    if uri.is_some() && (secret.is_some() || labeled) {
        return Err(AppError::BadRequest(
            "Send either a secret or a uri, not both.",
        ));
    }
    if let Some(uri) = uri {
        if uri.len() > 1024 {
            return Err(AppError::BadRequest("Invalid otpauth URI."));
        }
        return otpauth::parse_otpauth(uri).map_err(AppError::BadRequest);
    }
    let Some(secret) = secret else {
        return Err(AppError::BadRequest("A secret or uri is required."));
    };
    let issuer = body.issuer.unwrap_or_default();
    let account_name = body.account_name.unwrap_or_default();
    let issuer = issuer.trim();
    let account_name = account_name.trim();
    otpauth::validate_label(issuer).map_err(AppError::BadRequest)?;
    otpauth::validate_label(account_name).map_err(AppError::BadRequest)?;
    if secret.len() > 256 {
        return Err(AppError::BadRequest("Invalid secret."));
    }
    let decoded = otpauth::decode_secret(secret).map_err(AppError::BadRequest)?;
    Ok(ParsedTotp {
        issuer: issuer.to_string(),
        account_name: account_name.to_string(),
        secret: decoded,
    })
}

fn require(role: &str, permission: Permission) -> Result<(), AppError> {
    if permissions::allows(role, permission) {
        Ok(())
    } else {
        Err(AppError::Forbidden("Not allowed."))
    }
}

fn checked_email(email: &str) -> Result<String, AppError> {
    let email = password::normalize_email(email);
    password::validate_email(&email).map_err(|_| AppError::BadRequest("Invalid email."))?;
    Ok(email)
}

fn checked_password(password: &str) -> Result<(), AppError> {
    password::validate_password(password)
        .map_err(|_| AppError::BadRequest("Password must be 8 to 128 characters."))
}

fn reject_json<T>(
    body: Result<Json<T>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<T>, AppError> {
    body.map_err(|_| AppError::BadRequest("Invalid JSON body."))
}

fn session_seconds(remember: bool) -> u64 {
    if remember {
        30 * 24 * 60 * 60
    } else {
        12 * 60 * 60
    }
}

async fn open_session(state: &AppState, user_id: i64, remember: bool) -> Result<String, AppError> {
    let token = session::new_token();
    let seconds = session_seconds(remember);
    db::insert_session(
        &state.pool,
        user_id,
        &session::token_hash(&token),
        &db::session_expiry(seconds as i64),
    )
    .await?;
    Ok(token)
}

fn json_with_cookie(
    status: StatusCode,
    body: impl Serialize,
    cookie: &str,
) -> Result<Response, AppError> {
    let mut response = (status, Json(body)).into_response();
    let value = HeaderValue::from_str(cookie).map_err(|_| {
        tracing::error!("cookie header was rejected");
        AppError::Internal
    })?;
    response.headers_mut().insert(header::SET_COOKIE, value);
    Ok(response)
}

fn unix_now() -> Result<u64, AppError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|_| AppError::Internal)
}
