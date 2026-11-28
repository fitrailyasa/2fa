use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;

use crate::error::AppError;

pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

pub fn validate_email(email: &str) -> Result<(), String> {
    if email.len() < 3 || email.len() > 255 || email.bytes().any(|byte| byte.is_ascii_whitespace()) {
        return Err("Invalid email.".to_string());
    }
    let mut parts = email.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if parts.next().is_some() || local.is_empty() || domain.is_empty() || !domain.contains('.') {
        return Err("Invalid email.".to_string());
    }
    Ok(())
}

pub fn validate_password(password: &str) -> Result<(), String> {
    if password.len() < 8 || password.len() > 128 {
        return Err("Password must be 8 to 128 characters.".to_string());
    }
    Ok(())
}

pub fn hash_password(password: &str) -> Result<String, AppError> {
    let salt = SaltString::generate(&mut argon2::password_hash::rand_core::OsRng);
    match Argon2::default().hash_password(password.as_bytes(), &salt) {
        Ok(hash) => Ok(hash.to_string()),
        Err(error) => {
            tracing::error!(error = %error, "password hashing failed");
            Err(AppError::Internal)
        }
    }
}

pub fn verify_password(password: &str, encoded: &str) -> Result<bool, AppError> {
    let parsed = match PasswordHash::new(encoded) {
        Ok(parsed) => parsed,
        Err(error) => {
            tracing::error!(error = %error, "password hash is corrupt");
            return Err(AppError::Internal);
        }
    };
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok())
}
