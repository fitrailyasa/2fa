use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use rand::RngCore;

use crate::error::AppError;

pub fn encrypt(key: &[u8; 32], plaintext: &[u8]) -> Result<(Vec<u8>, [u8; 12]), AppError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| AppError::Internal)?;
    let mut nonce_bytes = [0u8; 12];
    let mut rng = rand::rngs::OsRng;
    rng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|_| AppError::Internal)?;
    Ok((ciphertext, nonce_bytes))
}

pub fn decrypt(key: &[u8; 32], ciphertext: &[u8], nonce: &[u8]) -> Result<Vec<u8>, AppError> {
    if nonce.len() != 12 {
        tracing::error!("invalid secret nonce");
        return Err(AppError::Internal);
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| AppError::Internal)?;
    let nonce = Nonce::from_slice(nonce);
    cipher.decrypt(nonce, ciphertext).map_err(|_| {
        tracing::error!("secret decryption failed");
        AppError::Internal
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_tamper() {
        let key = [3u8; 32];
        let secret = b"12345678901234567890";
        let (ciphertext, nonce) = encrypt(&key, secret).unwrap();
        assert_ne!(ciphertext, secret);
        assert_eq!(decrypt(&key, &ciphertext, &nonce).unwrap(), secret);

        let mut tampered = ciphertext.clone();
        tampered[0] ^= 0x01;
        assert!(decrypt(&key, &tampered, &nonce).is_err());
    }
}
