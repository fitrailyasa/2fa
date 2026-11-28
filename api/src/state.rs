use sqlx::SqlitePool;

use crate::rate_limit::LoginLimiter;

#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub totp_key: [u8; 32],
    pub cookie_secure: bool,
    pub limiter: LoginLimiter,
}
