use std::path::PathBuf;

use base64::Engine;

use crate::password;

#[derive(Clone)]
pub struct Config {
    pub sqlite_path: PathBuf,
    pub totp_enc_key: [u8; 32],
    pub admin_email: String,
    pub admin_password: String,
    pub app_origin: String,
    pub cookie_secure: bool,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let sqlite_path = env_required("SQLITE_PATH")?;
        let admin_email = password::normalize_email(&env_required("ADMIN_EMAIL")?);
        let admin_password = env_required("ADMIN_PASSWORD")?;
        let app_origin = normalize_origin(&env_required("APP_ORIGIN")?)?;
        password::validate_email(&admin_email)?;
        password::validate_password(&admin_password)?;

        let key_raw = env_required("TOTP_ENC_KEY")?;
        let key_bytes = base64::engine::general_purpose::STANDARD
            .decode(key_raw.trim())
            .map_err(|_| "TOTP_ENC_KEY must be the base64 encoding of 32 bytes.".to_string())?;
        let totp_enc_key: [u8; 32] = key_bytes.try_into().map_err(|_| {
            "TOTP_ENC_KEY must be the base64 encoding of 32 bytes.".to_string()
        })?;

        Ok(Self {
            sqlite_path: PathBuf::from(sqlite_path),
            totp_enc_key,
            admin_email,
            admin_password,
            cookie_secure: app_origin.starts_with("https://"),
            app_origin,
        })
    }
}

fn env_required(name: &str) -> Result<String, String> {
    match std::env::var(name) {
        Ok(value) if !value.trim().is_empty() => Ok(value),
        _ => Err(format!("{name} is required.")),
    }
}

fn normalize_origin(input: &str) -> Result<String, String> {
    let origin = input.trim().trim_end_matches('/').to_string();
    let Some((scheme, rest)) = origin.split_once("://") else {
        return Err("APP_ORIGIN must be an http:// or https:// origin without a path.".to_string());
    };
    if (scheme != "http" && scheme != "https") || rest.is_empty() || rest.contains('/') {
        return Err("APP_ORIGIN must be an http:// or https:// origin without a path.".to_string());
    }
    Ok(origin)
}
