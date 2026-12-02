use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};

pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    let mut rng = rand::rngs::OsRng;
    rng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn token_hash(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    let mut encoded = String::with_capacity(digest.len() * 2);
    for byte in digest {
        encoded.push_str(&format!("{byte:02x}"));
    }
    encoded
}

pub fn set_cookie(token: &str, secure: bool, max_age: u64) -> String {
    cookie(&format!("session={token}"), &format!("Max-Age={max_age}"), secure)
}

pub fn clear_cookie(secure: bool) -> String {
    cookie("session=", "Max-Age=0", secure)
}

fn cookie(pair: &str, max_age: &str, secure: bool) -> String {
    let mut value = format!("{pair}; HttpOnly; SameSite=Strict; Path=/; {max_age}");
    if secure {
        value.push_str("; Secure");
    }
    value
}

pub fn read_cookie(header: &str) -> Option<String> {
    for part in header.split(';') {
        let part = part.trim();
        if let Some(token) = part.strip_prefix("session=") {
            if token.is_empty() {
                return None;
            }
            return Some(token.to_string());
        }
    }
    None
}
