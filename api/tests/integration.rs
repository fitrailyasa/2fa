use std::time::{SystemTime, UNIX_EPOCH};

use authenticator::{build_app, totp_code, Config};
use axum::body::Body;
use axum::http::header::{self, HeaderMap};
use axum::http::{Request, StatusCode};
use axum::Router;
use base64::Engine;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use tower::ServiceExt;

const ADMIN_EMAIL: &str = "admin@example.com";
const ADMIN_PASSWORD: &str = "admin-pass-1";
const USER_EMAIL: &str = "user@example.com";
const USER_PASSWORD: &str = "user-pass-1";
const SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

struct TestApp {
    router: Router,
    _dir: tempfile::TempDir,
    key: [u8; 32],
}

async fn setup() -> TestApp {
    let dir = tempfile::tempdir().unwrap();
    let key = [9u8; 32];
    let config = Config {
        sqlite_path: dir.path().join("app.sqlite"),
        totp_enc_key: key,
        admin_email: ADMIN_EMAIL.to_string(),
        admin_password: ADMIN_PASSWORD.to_string(),
        app_origin: "http://localhost:5173".to_string(),
        cookie_secure: false,
    };
    let router = build_app(config).await.unwrap();
    TestApp {
        router,
        _dir: dir,
        key,
    }
}

async fn call(
    app: &TestApp,
    method: &str,
    uri: &str,
    cookie: Option<&str>,
    body: Option<&str>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    let request = builder
        .body(Body::from(body.unwrap_or("").to_string()))
        .unwrap();
    let response = app.router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, headers, bytes.to_vec())
}

fn cookie(headers: &HeaderMap) -> String {
    headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .trim()
        .to_string()
}

fn json_body(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap()
}

async fn register(app: &TestApp, email: &str, password: &str) -> (StatusCode, String, Value) {
    let (status, headers, body) = call(
        app,
        "POST",
        "/api/auth/register",
        None,
        Some(&json!({ "email": email, "password": password }).to_string()),
    )
    .await;
    let session = if status == StatusCode::CREATED {
        cookie(&headers)
    } else {
        String::new()
    };
    (status, session, json_body(&body))
}

async fn login(app: &TestApp, email: &str, password: &str) -> (StatusCode, String, Vec<u8>) {
    let (status, headers, body) = call(
        app,
        "POST",
        "/api/auth/login",
        None,
        Some(&json!({ "email": email, "password": password }).to_string()),
    )
    .await;
    let session = if status == StatusCode::OK {
        cookie(&headers)
    } else {
        String::new()
    };
    (status, session, body)
}

#[tokio::test]
async fn register_login_logout_and_password_change() {
    let app = setup().await;
    let (status, session, body) = register(&app, USER_EMAIL, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body["role"], "user");

    let (status, _, me) = call(&app, "GET", "/api/auth/me", Some(&session), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&me)["email"], USER_EMAIL);

    let (status, other, _) = login(&app, USER_EMAIL, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = call(
        &app,
        "POST",
        "/api/auth/password",
        Some(&session),
        Some(
            &json!({
                "old_password": USER_PASSWORD,
                "new_password": "new-pass-1"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = call(&app, "GET", "/api/auth/me", Some(&session), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(&app, "GET", "/api/auth/me", Some(&other), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, _) = login(&app, USER_EMAIL, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, fresh, _) = login(&app, USER_EMAIL, "new-pass-1").await;
    assert_eq!(status, StatusCode::OK);
    let (status, headers, _) = call(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(
            &json!({
                "email": USER_EMAIL,
                "password": "new-pass-1",
                "remember": true
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("Max-Age=2592000"));

    let (status, headers, _) = call(&app, "POST", "/api/auth/logout", Some(&fresh), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("Max-Age=0"));
    let (status, _, _) = call(&app, "GET", "/api/auth/me", Some(&fresh), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_failures_share_the_same_message() {
    let app = setup().await;
    let (missing_status, _, missing_body) = login(&app, "missing@example.com", "wrong-pass").await;
    let (bad_status, _, bad_body) = login(&app, ADMIN_EMAIL, "wrong-pass").await;
    assert_eq!(missing_status, StatusCode::UNAUTHORIZED);
    assert_eq!(bad_status, StatusCode::UNAUTHORIZED);
    assert_eq!(missing_body, bad_body);
    assert_eq!(
        json_body(&missing_body)["error"],
        "Incorrect email or password."
    );
}

#[tokio::test]
async fn user_cannot_open_admin_routes_and_cannot_disable_self() {
    let app = setup().await;
    let (_, user_cookie, user) = register(&app, USER_EMAIL, USER_PASSWORD).await;
    let (status, _, _) = call(&app, "GET", "/api/admin/users", Some(&user_cookie), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = call(&app, "GET", "/api/admin/export", Some(&user_cookie), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, admin_cookie, _) = login(&app, ADMIN_EMAIL, ADMIN_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = call(&app, "GET", "/api/admin/users", Some(&admin_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    let users = json_body(&body);
    let admin_id = users["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["role"] == "admin")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let (status, _, _) = call(
        &app,
        "POST",
        &format!("/api/admin/users/{admin_id}/disable"),
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let user_id = user["id"].as_i64().unwrap();
    let (status, _, _) = call(
        &app,
        "POST",
        &format!("/api/admin/users/{user_id}/disable"),
        Some(&user_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn totp_is_scoped_to_the_owner_even_for_admin() {
    let app = setup().await;
    let (_, owner, _) = register(&app, USER_EMAIL, USER_PASSWORD).await;
    let (_, other, _) = register(&app, "second@example.com", "second-pass-1").await;
    let (status, admin, _) = login(&app, ADMIN_EMAIL, ADMIN_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, created) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(
            &json!({
                "issuer": "GitHub",
                "account_name": "ada",
                "secret": SECRET_B32
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(created.windows(SECRET_B32.len()).all(|window| window != SECRET_B32.as_bytes()));
    let entry_id = json_body(&created)["id"].as_i64().unwrap();

    let uri = format!("otpauth://totp/Mail:ada?secret={SECRET_B32}&issuer=Mail");
    let (status, _, _) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(&json!({ "uri": uri }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, _, _) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(
            &json!({
                "issuer": "GitHub",
                "account_name": "ada",
                "secret": SECRET_B32
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, _, _) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(
            &json!({
                "uri": format!("otpauth://totp/X:y?secret={SECRET_B32}&issuer=X&digits=8")
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, code_body) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/code"),
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let code_json = json_body(&code_body);
    let code = code_json["code"].as_str().unwrap();
    let remaining = code_json["seconds_remaining"].as_u64().unwrap();
    assert!(code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()));
    assert!((1..=30).contains(&remaining));
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let expected = totp_code(b"12345678901234567890", now);
    let previous = totp_code(b"12345678901234567890", now.saturating_sub(30));
    let next = totp_code(b"12345678901234567890", now + 30);
    assert!(code == expected || code == previous || code == next);
    let (status, _, codes_body) = call(&app, "GET", "/api/totp/codes", Some(&owner), None).await;
    assert_eq!(status, StatusCode::OK);
    let codes = json_body(&codes_body);
    assert!(codes["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"] == entry_id && entry["code"] == code));
    assert!(!codes.to_string().contains(SECRET_B32));
    let (status, _, other_codes) = call(&app, "GET", "/api/totp/codes", Some(&other), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json_body(&other_codes)["entries"].as_array().unwrap().is_empty());
    let (status, _, admin_codes) = call(&app, "GET", "/api/totp/codes", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json_body(&admin_codes)["entries"].as_array().unwrap().is_empty());

    let (status, _, qr_body) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/qr"),
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let qr_json = json_body(&qr_body);
    let qr_uri = qr_json["uri"].as_str().unwrap();
    assert!(qr_uri.starts_with("otpauth://totp/"));
    assert!(qr_uri.contains(SECRET_B32));
    assert!(qr_uri.contains("period=30"));
    let (status, _, _) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/qr"),
        Some(&other),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/qr"),
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, _) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/code"),
        Some(&other),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/code"),
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, renamed) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{entry_id}"),
        Some(&owner),
        Some(&json!({ "account_name": "  ada@example.com  ", "issuer": "Meta" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let renamed_json = json_body(&renamed);
    assert_eq!(renamed_json["issuer"], "GitHub");
    assert_eq!(renamed_json["account_name"], "ada@example.com");
    let (status, _, qr_body) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/qr"),
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let renamed_qr = json_body(&qr_body);
    let renamed_uri = renamed_qr["uri"].as_str().unwrap();
    assert!(renamed_uri.contains("GitHub%3Aada%40example.com"));
    assert!(renamed_uri.contains("issuer=GitHub"));
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{entry_id}"),
        Some(&other),
        Some(&json!({ "account_name": "other" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{entry_id}"),
        Some(&admin),
        Some(&json!({ "account_name": "other" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{entry_id}"),
        Some(&owner),
        Some(&json!({ "account_name": "   " }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, second) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(
            &json!({
                "issuer": "GitHub",
                "account_name": "bob",
                "secret": SECRET_B32
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let second_id = json_body(&second)["id"].as_i64().unwrap();
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{second_id}"),
        Some(&owner),
        Some(&json!({ "account_name": "ada@example.com" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, _, listed) = call(&app, "GET", "/api/totp", Some(&owner), None).await;
    assert_eq!(status, StatusCode::OK);
    let listed_json = json_body(&listed);
    let listed_entries = listed_json["entries"].as_array().unwrap();
    assert!(listed_entries.iter().any(|entry| {
        entry["id"] == entry_id && entry["category"] == "General"
    }));
    let original_ids: Vec<i64> = listed_entries
        .iter()
        .map(|entry| entry["id"].as_i64().unwrap())
        .collect();
    let reversed_ids: Vec<i64> = original_ids.iter().rev().copied().collect();
    let (status, _, _) = call(
        &app,
        "POST",
        "/api/totp/order",
        Some(&owner),
        Some(&json!({ "category": "General", "ids": reversed_ids }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, ordered) = call(&app, "GET", "/api/totp", Some(&owner), None).await;
    assert_eq!(status, StatusCode::OK);
    let ordered_ids: Vec<i64> = json_body(&ordered)["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ordered_ids, reversed_ids);
    let (status, _, _) = call(
        &app,
        "POST",
        "/api/totp/order",
        Some(&other),
        Some(&json!({ "category": "General", "ids": reversed_ids }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, moved) = call(
        &app,
        "PATCH",
        &format!("/api/totp/{entry_id}"),
        Some(&owner),
        Some(&json!({ "category": "Work" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let moved_json = json_body(&moved);
    assert_eq!(moved_json["category"], "Work");
    assert_eq!(moved_json["issuer"], "GitHub");
    let (status, _, qrs) = call(
        &app,
        "GET",
        "/api/totp/qrs?category=Work",
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let qrs_json = json_body(&qrs);
    assert_eq!(qrs_json["category"], "Work");
    let batch = qrs_json["entries"].as_array().unwrap();
    assert_eq!(batch.len(), 1);
    let batch_uri = batch[0]["uri"].as_str().unwrap();
    assert!(batch_uri.starts_with("otpauth://totp/"));
    assert!(batch_uri.contains("period=30"));
    assert!(!batch_uri.contains("category="));
    let (status, _, other_qrs) = call(
        &app,
        "GET",
        "/api/totp/qrs?category=Work",
        Some(&other),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(json_body(&other_qrs)["entries"].as_array().unwrap().is_empty());

    let (status, _, list) = call(&app, "GET", "/api/totp", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json_body(&list)["entries"].as_array().unwrap().is_empty());

    let (status, _, _) = call(
        &app,
        "DELETE",
        &format!("/api/totp/{entry_id}"),
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(
        &app,
        "GET",
        &format!("/api/totp/{entry_id}/code"),
        Some(&owner),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn disabled_user_loses_the_next_request_and_login() {
    let app = setup().await;
    let (_, session, user) = register(&app, USER_EMAIL, USER_PASSWORD).await;
    let user_id = user["id"].as_i64().unwrap();
    let (_, admin, _) = login(&app, ADMIN_EMAIL, ADMIN_PASSWORD).await;
    let (status, _, _) = call(
        &app,
        "POST",
        &format!("/api/admin/users/{user_id}/disable"),
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = call(&app, "GET", "/api/auth/me", Some(&session), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, body) = login(&app, USER_EMAIL, USER_PASSWORD).await;
    let (wrong_status, _, wrong_body) = login(&app, USER_EMAIL, "wrong-pass").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong_status, StatusCode::UNAUTHORIZED);
    assert_eq!(body, wrong_body);

    let (status, _, _) = call(
        &app,
        "POST",
        &format!("/api/admin/users/{user_id}/enable"),
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = login(&app, USER_EMAIL, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn admin_export_is_a_sqlite_snapshot_without_secrets() {
    let app = setup().await;
    let (_, owner, _) = register(&app, USER_EMAIL, USER_PASSWORD).await;
    let (_, _, _) = call(
        &app,
        "POST",
        "/api/totp",
        Some(&owner),
        Some(
            &json!({
                "issuer": "GitHub",
                "account_name": "ada",
                "secret": SECRET_B32
            })
            .to_string(),
        ),
    )
    .await;
    let (_, admin, _) = login(&app, ADMIN_EMAIL, ADMIN_PASSWORD).await;
    let (status, headers, body) = call(&app, "GET", "/api/admin/export", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).unwrap(),
        "application/octet-stream"
    );
    let disposition = headers
        .get(header::CONTENT_DISPOSITION)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(disposition.starts_with("attachment; filename=\"authenticator-"));
    assert!(disposition.ends_with(".sqlite\""));
    assert!(body.starts_with(b"SQLite format 3\0"));

    let key_b64 = base64::engine::general_purpose::STANDARD.encode(app.key);
    assert!(!body.windows(key_b64.len()).any(|window| window == key_b64.as_bytes()));
    assert!(!body.windows(app.key.len()).any(|window| window == app.key));
    assert!(!body.windows(ADMIN_PASSWORD.len()).any(|window| window == ADMIN_PASSWORD.as_bytes()));
    assert!(!body.windows(SECRET_B32.len()).any(|window| window == SECRET_B32.as_bytes()));
    assert!(!body
        .windows(b"12345678901234567890".len())
        .any(|window| window == b"12345678901234567890"));

    let export_path = app._dir.path().join("export.sqlite");
    std::fs::write(&export_path, &body).unwrap();
    let pool: SqlitePool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&export_path))
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(count >= 2);
    let category: String = sqlx::query_scalar("SELECT category FROM totp_entries LIMIT 1")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(category, "General");
}

#[tokio::test]
async fn login_locks_after_five_failures() {
    let app = setup().await;
    for _ in 0..5 {
        let (status, _, _) = login(&app, ADMIN_EMAIL, "wrong-pass").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let (status, _, body) = login(&app, ADMIN_EMAIL, "wrong-pass").await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json_body(&body)["error"],
        "Too many sign-in attempts. Try again later."
    );
}
