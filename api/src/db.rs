use std::path::Path;
use std::time::Duration;

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::sqlite::SqliteQueryResult;
use sqlx::SqlitePool;

use crate::branding::BrandingRecord;
use crate::error::{self, AppError};
use crate::password;

pub struct LoginAccount {
    pub id: i64,
    pub email: String,
    pub password_hash: String,
    pub role: String,
    pub disabled_at: Option<String>,
}

pub struct SessionAccount {
    pub id: i64,
    pub email: String,
    pub role: String,
    pub disabled_at: Option<String>,
}

pub struct DirectoryUser {
    pub id: i64,
    pub email: String,
    pub role: String,
    pub disabled_at: Option<String>,
    pub created_at: String,
}

pub struct TotpRow {
    pub id: i64,
    pub user_id: i64,
    pub issuer: String,
    pub account_name: String,
    pub category: String,
}

pub struct TotpSecretRow {
    pub user_id: i64,
    pub secret_ciphertext: Vec<u8>,
    pub secret_nonce: Vec<u8>,
}

pub fn now_utc() -> String {
    chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

pub fn session_expiry(seconds: i64) -> String {
    (chrono::Utc::now() + chrono::TimeDelta::seconds(seconds))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string()
}

pub async fn connect(path: &Path) -> Result<SqlitePool, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("failed to create the database directory: {error}"))?;
        }
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(5)
        .connect_with(options)
        .await
        .map_err(|error| format!("failed to open the database: {error}"))
}

pub async fn migrate(pool: &SqlitePool) -> Result<(), String> {
    sqlx::migrate!("./migrations")
        .run(pool)
        .await
        .map_err(|error| format!("migration failed: {error}"))
}

pub async fn seed_admin(pool: &SqlitePool, email: &str, password: &str) -> Result<(), String> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(pool)
        .await
        .map_err(|error| format!("failed to count users: {error}"))?;
    if count > 0 {
        return Ok(());
    }
    let hash = password::hash_password(password).map_err(|_| "failed to prepare the admin account".to_string())?;
    sqlx::query(
        "INSERT INTO users (email, password_hash, role, created_at)
         VALUES (?, ?, 'admin', datetime('now'))",
    )
    .bind(email)
    .bind(hash)
    .execute(pool)
    .await
    .map_err(|error| format!("failed to create the admin account: {error}"))?;
    tracing::info!("initial admin created");
    Ok(())
}

pub async fn insert_user(pool: &SqlitePool, email: &str, password_hash: &str) -> Result<i64, AppError> {
    let result = sqlx::query(
        "INSERT INTO users (email, password_hash, role, created_at)
         VALUES (?, ?, 'user', datetime('now'))",
    )
    .bind(email)
    .bind(password_hash)
    .execute(pool)
    .await
    .map_err(|error| {
        if error::is_unique(&error) {
            AppError::Conflict("Email is already registered.")
        } else {
            error::from_db(error)
        }
    })?;
    Ok(result.last_insert_rowid())
}

pub async fn find_login(pool: &SqlitePool, email: &str) -> Result<Option<LoginAccount>, AppError> {
    let row = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, password_hash, role, disabled_at FROM users WHERE email = ?",
    )
    .bind(email)
    .fetch_optional(pool)
    .await
    .map_err(error::from_db)?;
    Ok(row.map(Into::into))
}

pub async fn find_session(
    pool: &SqlitePool,
    token_hash: &str,
    now: &str,
) -> Result<Option<SessionAccount>, AppError> {
    let row = sqlx::query_as::<_, SessionRow>(
        "SELECT u.id, u.email, u.role, u.disabled_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?",
    )
    .bind(token_hash)
    .bind(now)
    .fetch_optional(pool)
    .await
    .map_err(error::from_db)?;
    Ok(row.map(Into::into))
}

pub async fn insert_session(
    pool: &SqlitePool,
    user_id: i64,
    token_hash: &str,
    expires_at: &str,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO sessions (user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, datetime('now'))",
    )
    .bind(user_id)
    .bind(token_hash)
    .bind(expires_at)
    .execute(pool)
    .await
    .map_err(error::from_db)?;
    let now = now_utc();
    sqlx::query("DELETE FROM sessions WHERE expires_at <= ?")
        .bind(now)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(())
}

pub async fn delete_session(pool: &SqlitePool, token_hash: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
        .bind(token_hash)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(())
}

pub async fn delete_other_sessions(
    pool: &SqlitePool,
    user_id: i64,
    keep_token_hash: &str,
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .bind(user_id)
        .bind(keep_token_hash)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(())
}

pub async fn delete_user_sessions(pool: &SqlitePool, user_id: i64) -> Result<(), AppError> {
    sqlx::query("DELETE FROM sessions WHERE user_id = ?")
        .bind(user_id)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(())
}

pub async fn update_password(
    pool: &SqlitePool,
    user_id: i64,
    password_hash: &str,
) -> Result<(), AppError> {
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(password_hash)
        .bind(user_id)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(())
}

pub async fn list_totp(pool: &SqlitePool, user_id: i64) -> Result<Vec<TotpRow>, AppError> {
    let rows = sqlx::query_as::<_, TotpSqlRow>(
        "SELECT id, user_id, issuer, account_name, category
         FROM totp_entries
         WHERE user_id = ?
         ORDER BY category COLLATE NOCASE, sort_order, id",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(error::from_db)?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub async fn insert_totp(
    pool: &SqlitePool,
    user_id: i64,
    issuer: &str,
    account_name: &str,
    category: &str,
    ciphertext: &[u8],
    nonce: &[u8],
) -> Result<i64, AppError> {
    let result = sqlx::query(
        "INSERT INTO totp_entries
            (user_id, issuer, account_name, category, sort_order, secret_ciphertext, secret_nonce, created_at)
         VALUES (
            ?, ?, ?, ?,
            (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM totp_entries WHERE user_id = ? AND category = ?),
            ?, ?, datetime('now')
         )",
    )
    .bind(user_id)
    .bind(issuer)
    .bind(account_name)
    .bind(category)
    .bind(user_id)
    .bind(category)
    .bind(ciphertext)
    .bind(nonce)
    .execute(pool)
    .await
    .map_err(|error| {
        if error::is_unique(&error) {
            AppError::Conflict("That label already exists.")
        } else {
            error::from_db(error)
        }
    })?;
    Ok(result.last_insert_rowid())
}

pub async fn rename_account(
    pool: &SqlitePool,
    id: i64,
    user_id: i64,
    account_name: &str,
) -> Result<bool, AppError> {
    let result = sqlx::query("UPDATE totp_entries SET account_name = ? WHERE id = ? AND user_id = ?")
        .bind(account_name)
        .bind(id)
        .bind(user_id)
        .execute(pool)
        .await
        .map_err(|error| {
            if error::is_unique(&error) {
                AppError::Conflict("That label already exists.")
            } else {
                error::from_db(error)
            }
        })?;
    Ok(result.rows_affected() == 1)
}

pub async fn set_category(
    pool: &SqlitePool,
    id: i64,
    user_id: i64,
    category: &str,
) -> Result<bool, AppError> {
    let result = sqlx::query(
        "UPDATE totp_entries
         SET category = ?,
             sort_order = (
                 SELECT COALESCE(MAX(sort_order), -1) + 1
                 FROM totp_entries
                 WHERE user_id = ? AND category = ?
             )
         WHERE id = ? AND user_id = ?",
    )
    .bind(category)
    .bind(user_id)
    .bind(category)
    .bind(id)
    .bind(user_id)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(result.rows_affected() == 1)
}

pub struct TotpSetupRow {
    pub user_id: i64,
    pub issuer: String,
    pub account_name: String,
    pub category: String,
    pub secret_ciphertext: Vec<u8>,
    pub secret_nonce: Vec<u8>,
}

pub async fn totp_setup(
    pool: &SqlitePool,
    id: i64,
    user_id: i64,
) -> Result<Option<TotpSetupRow>, AppError> {
    let row = sqlx::query_as::<_, SetupSqlRow>(
        "SELECT user_id, issuer, account_name, category, secret_ciphertext, secret_nonce
         FROM totp_entries
         WHERE id = ? AND user_id = ?",
    )
    .bind(id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
    .map_err(error::from_db)?;
    Ok(row.map(Into::into))
}

pub struct TotpCodeRow {
    pub id: i64,
    pub user_id: i64,
    pub secret_ciphertext: Vec<u8>,
    pub secret_nonce: Vec<u8>,
}

pub async fn list_totp_codes(pool: &SqlitePool, user_id: i64) -> Result<Vec<TotpCodeRow>, AppError> {
    let rows = sqlx::query_as::<_, CodeSqlRow>(
        "SELECT id, user_id, secret_ciphertext, secret_nonce
         FROM totp_entries
         WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(error::from_db)?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub async fn totp_secret(
    pool: &SqlitePool,
    id: i64,
    user_id: i64,
) -> Result<Option<TotpSecretRow>, AppError> {
    let row = sqlx::query_as::<_, SecretSqlRow>(
        "SELECT user_id, secret_ciphertext, secret_nonce
         FROM totp_entries
         WHERE id = ? AND user_id = ?",
    )
    .bind(id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
    .map_err(error::from_db)?;
    Ok(row.map(Into::into))
}

pub async fn list_category_secrets(
    pool: &SqlitePool,
    user_id: i64,
    category: &str,
) -> Result<Vec<CategorySecretRow>, AppError> {
    let rows = sqlx::query_as::<_, CategorySqlRow>(
        "SELECT id, user_id, issuer, account_name, secret_ciphertext, secret_nonce
         FROM totp_entries
         WHERE user_id = ? AND category = ?
         ORDER BY sort_order, id",
    )
    .bind(user_id)
    .bind(category)
    .fetch_all(pool)
    .await
    .map_err(error::from_db)?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub struct CategorySecretRow {
    pub id: i64,
    pub user_id: i64,
    pub issuer: String,
    pub account_name: String,
    pub secret_ciphertext: Vec<u8>,
    pub secret_nonce: Vec<u8>,
}

pub async fn reorder_totp(
    pool: &SqlitePool,
    user_id: i64,
    category: &str,
    ids: &[i64],
) -> Result<(), AppError> {
    if ids.is_empty() || ids.len() > 500 {
        return Err(AppError::BadRequest("The category order does not match its entries."));
    }
    let mut seen = std::collections::HashSet::new();
    if ids.iter().any(|id| !seen.insert(*id)) {
        return Err(AppError::BadRequest("The category order does not match its entries."));
    }
    let existing = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM totp_entries WHERE user_id = ? AND category = ?",
    )
    .bind(user_id)
    .bind(category)
    .fetch_all(pool)
    .await
    .map_err(error::from_db)?;
    let owned: std::collections::HashSet<i64> = existing.into_iter().collect();
    if owned.len() != ids.len() || ids.iter().any(|id| !owned.contains(id)) {
        return Err(AppError::BadRequest("The category order does not match its entries."));
    }
    let mut tx = pool.begin().await.map_err(error::from_db)?;
    for (index, id) in ids.iter().enumerate() {
        let result = sqlx::query(
            "UPDATE totp_entries
             SET sort_order = ?
             WHERE id = ? AND user_id = ? AND category = ?",
        )
        .bind(index as i64)
        .bind(id)
        .bind(user_id)
        .bind(category)
        .execute(&mut *tx)
        .await
        .map_err(error::from_db)?;
        if result.rows_affected() != 1 {
            return Err(AppError::BadRequest("The category order does not match its entries."));
        }
    }
    tx.commit().await.map_err(error::from_db)?;
    Ok(())
}

pub async fn delete_totp(pool: &SqlitePool, id: i64, user_id: i64) -> Result<bool, AppError> {
    let result = sqlx::query("DELETE FROM totp_entries WHERE id = ? AND user_id = ?")
        .bind(id)
        .bind(user_id)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    Ok(result.rows_affected() > 0)
}

pub async fn list_users(pool: &SqlitePool) -> Result<Vec<DirectoryUser>, AppError> {
    let rows = sqlx::query_as::<_, DirectorySqlRow>(
        "SELECT id, email, role, disabled_at, created_at FROM users ORDER BY id",
    )
    .fetch_all(pool)
    .await
    .map_err(error::from_db)?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub async fn set_disabled(pool: &SqlitePool, user_id: i64, disabled: bool) -> Result<bool, AppError> {
    let result: SqliteQueryResult = if disabled {
        sqlx::query(
            "UPDATE users
             SET disabled_at = COALESCE(disabled_at, datetime('now'))
             WHERE id = ?",
        )
        .bind(user_id)
        .execute(pool)
        .await
        .map_err(error::from_db)?
    } else {
        sqlx::query("UPDATE users SET disabled_at = NULL WHERE id = ?")
            .bind(user_id)
            .execute(pool)
            .await
            .map_err(error::from_db)?
    };
    Ok(result.rows_affected() > 0)
}

pub async fn password_hash_for(pool: &SqlitePool, user_id: i64) -> Result<Option<String>, AppError> {
    sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(error::from_db)
}

pub struct BrandingUpdate {
    pub app_title: String,
    pub short_title: String,
    pub description: String,
    pub tagline: String,
    pub accent_color: String,
    pub accent_color_light: String,
    pub bg_color: String,
    pub bg_color_light: String,
    pub lang: String,
    pub footer_text: String,
}

pub async fn get_branding(pool: &SqlitePool) -> Result<BrandingRecord, AppError> {
    let row = sqlx::query_as::<_, BrandingSqlRow>(
        "SELECT app_title, short_title, description, tagline,
                accent_color, accent_color_light, bg_color, bg_color_light,
                lang, footer_text,
                logo_webp, icon_192_png, icon_512_png, apple_touch_png, favicon_ico,
                logo_version, favicon_version
         FROM branding_settings
         WHERE id = 1",
    )
    .fetch_one(pool)
    .await
    .map_err(error::from_db)?;
    Ok(row.into())
}

pub async fn update_branding(
    pool: &SqlitePool,
    update: &BrandingUpdate,
    apple_touch_png: Option<&[u8]>,
) -> Result<BrandingRecord, AppError> {
    if let Some(apple_png) = apple_touch_png {
        sqlx::query(
            "UPDATE branding_settings
             SET app_title = ?, short_title = ?, description = ?, tagline = ?,
                 accent_color = ?, accent_color_light = ?, bg_color = ?, bg_color_light = ?,
                 lang = ?, footer_text = ?, apple_touch_png = ?,
                 logo_version = logo_version + 1,
                 updated_at = datetime('now')
             WHERE id = 1",
        )
        .bind(&update.app_title)
        .bind(&update.short_title)
        .bind(&update.description)
        .bind(&update.tagline)
        .bind(&update.accent_color)
        .bind(&update.accent_color_light)
        .bind(&update.bg_color)
        .bind(&update.bg_color_light)
        .bind(&update.lang)
        .bind(&update.footer_text)
        .bind(apple_png)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    } else {
        sqlx::query(
            "UPDATE branding_settings
             SET app_title = ?, short_title = ?, description = ?, tagline = ?,
                 accent_color = ?, accent_color_light = ?, bg_color = ?, bg_color_light = ?,
                 lang = ?, footer_text = ?,
                 updated_at = datetime('now')
             WHERE id = 1",
        )
        .bind(&update.app_title)
        .bind(&update.short_title)
        .bind(&update.description)
        .bind(&update.tagline)
        .bind(&update.accent_color)
        .bind(&update.accent_color_light)
        .bind(&update.bg_color)
        .bind(&update.bg_color_light)
        .bind(&update.lang)
        .bind(&update.footer_text)
        .execute(pool)
        .await
        .map_err(error::from_db)?;
    }
    get_branding(pool).await
}

pub async fn set_branding_logo(
    pool: &SqlitePool,
    logo_webp: &[u8],
    icon_192_png: &[u8],
    icon_512_png: &[u8],
    apple_touch_png: &[u8],
) -> Result<BrandingRecord, AppError> {
    sqlx::query(
        "UPDATE branding_settings
         SET logo_webp = ?, icon_192_png = ?, icon_512_png = ?, apple_touch_png = ?,
             logo_version = logo_version + 1,
             updated_at = datetime('now')
         WHERE id = 1",
    )
    .bind(logo_webp)
    .bind(icon_192_png)
    .bind(icon_512_png)
    .bind(apple_touch_png)
    .execute(pool)
    .await
    .map_err(error::from_db)?;
    get_branding(pool).await
}

pub async fn clear_branding_logo(pool: &SqlitePool) -> Result<BrandingRecord, AppError> {
    sqlx::query(
        "UPDATE branding_settings
         SET logo_webp = NULL, icon_192_png = NULL, icon_512_png = NULL, apple_touch_png = NULL,
             logo_version = logo_version + 1,
             updated_at = datetime('now')
         WHERE id = 1",
    )
    .execute(pool)
    .await
    .map_err(error::from_db)?;
    get_branding(pool).await
}

pub async fn set_branding_favicon(
    pool: &SqlitePool,
    favicon_ico: &[u8],
) -> Result<BrandingRecord, AppError> {
    sqlx::query(
        "UPDATE branding_settings
         SET favicon_ico = ?,
             favicon_version = favicon_version + 1,
             updated_at = datetime('now')
         WHERE id = 1",
    )
    .bind(favicon_ico)
    .execute(pool)
    .await
    .map_err(error::from_db)?;
    get_branding(pool).await
}

pub async fn clear_branding_favicon(pool: &SqlitePool) -> Result<BrandingRecord, AppError> {
    sqlx::query(
        "UPDATE branding_settings
         SET favicon_ico = NULL,
             favicon_version = favicon_version + 1,
             updated_at = datetime('now')
         WHERE id = 1",
    )
    .execute(pool)
    .await
    .map_err(error::from_db)?;
    get_branding(pool).await
}

#[derive(sqlx::FromRow)]
struct BrandingSqlRow {
    app_title: String,
    short_title: String,
    description: String,
    tagline: String,
    accent_color: String,
    accent_color_light: String,
    bg_color: String,
    bg_color_light: String,
    lang: String,
    footer_text: String,
    logo_webp: Option<Vec<u8>>,
    icon_192_png: Option<Vec<u8>>,
    icon_512_png: Option<Vec<u8>>,
    apple_touch_png: Option<Vec<u8>>,
    favicon_ico: Option<Vec<u8>>,
    logo_version: i64,
    favicon_version: i64,
}

impl From<BrandingSqlRow> for BrandingRecord {
    fn from(row: BrandingSqlRow) -> Self {
        Self {
            app_title: row.app_title,
            short_title: row.short_title,
            description: row.description,
            tagline: row.tagline,
            accent_color: row.accent_color,
            accent_color_light: row.accent_color_light,
            bg_color: row.bg_color,
            bg_color_light: row.bg_color_light,
            lang: row.lang,
            footer_text: row.footer_text,
            logo_webp: row.logo_webp,
            icon_192_png: row.icon_192_png,
            icon_512_png: row.icon_512_png,
            apple_touch_png: row.apple_touch_png,
            favicon_ico: row.favicon_ico,
            logo_version: row.logo_version,
            favicon_version: row.favicon_version,
        }
    }
}

#[derive(sqlx::FromRow)]
struct LoginRow {
    id: i64,
    email: String,
    password_hash: String,
    role: String,
    disabled_at: Option<String>,
}

#[derive(sqlx::FromRow)]
struct SessionRow {
    id: i64,
    email: String,
    role: String,
    disabled_at: Option<String>,
}

#[derive(sqlx::FromRow)]
struct DirectorySqlRow {
    id: i64,
    email: String,
    role: String,
    disabled_at: Option<String>,
    created_at: String,
}

#[derive(sqlx::FromRow)]
struct TotpSqlRow {
    id: i64,
    user_id: i64,
    issuer: String,
    account_name: String,
    category: String,
}

#[derive(sqlx::FromRow)]
struct SetupSqlRow {
    user_id: i64,
    issuer: String,
    account_name: String,
    category: String,
    secret_ciphertext: Vec<u8>,
    secret_nonce: Vec<u8>,
}

#[derive(sqlx::FromRow)]
struct CategorySqlRow {
    id: i64,
    user_id: i64,
    issuer: String,
    account_name: String,
    secret_ciphertext: Vec<u8>,
    secret_nonce: Vec<u8>,
}

#[derive(sqlx::FromRow)]
struct CodeSqlRow {
    id: i64,
    user_id: i64,
    secret_ciphertext: Vec<u8>,
    secret_nonce: Vec<u8>,
}

#[derive(sqlx::FromRow)]
struct SecretSqlRow {
    user_id: i64,
    secret_ciphertext: Vec<u8>,
    secret_nonce: Vec<u8>,
}

impl From<LoginRow> for LoginAccount {
    fn from(row: LoginRow) -> Self {
        Self {
            id: row.id,
            email: row.email,
            password_hash: row.password_hash,
            role: row.role,
            disabled_at: row.disabled_at,
        }
    }
}

impl From<SessionRow> for SessionAccount {
    fn from(row: SessionRow) -> Self {
        Self {
            id: row.id,
            email: row.email,
            role: row.role,
            disabled_at: row.disabled_at,
        }
    }
}

impl From<DirectorySqlRow> for DirectoryUser {
    fn from(row: DirectorySqlRow) -> Self {
        Self {
            id: row.id,
            email: row.email,
            role: row.role,
            disabled_at: row.disabled_at,
            created_at: row.created_at,
        }
    }
}

impl From<TotpSqlRow> for TotpRow {
    fn from(row: TotpSqlRow) -> Self {
        Self {
            id: row.id,
            user_id: row.user_id,
            issuer: row.issuer,
            account_name: row.account_name,
            category: row.category,
        }
    }
}

impl From<SetupSqlRow> for TotpSetupRow {
    fn from(row: SetupSqlRow) -> Self {
        Self {
            user_id: row.user_id,
            issuer: row.issuer,
            account_name: row.account_name,
            category: row.category,
            secret_ciphertext: row.secret_ciphertext,
            secret_nonce: row.secret_nonce,
        }
    }
}

impl From<CategorySqlRow> for CategorySecretRow {
    fn from(row: CategorySqlRow) -> Self {
        Self {
            id: row.id,
            user_id: row.user_id,
            issuer: row.issuer,
            account_name: row.account_name,
            secret_ciphertext: row.secret_ciphertext,
            secret_nonce: row.secret_nonce,
        }
    }
}

impl From<CodeSqlRow> for TotpCodeRow {
    fn from(row: CodeSqlRow) -> Self {
        Self {
            id: row.id,
            user_id: row.user_id,
            secret_ciphertext: row.secret_ciphertext,
            secret_nonce: row.secret_nonce,
        }
    }
}

impl From<SecretSqlRow> for TotpSecretRow {
    fn from(row: SecretSqlRow) -> Self {
        Self {
            user_id: row.user_id,
            secret_ciphertext: row.secret_ciphertext,
            secret_nonce: row.secret_nonce,
        }
    }
}
