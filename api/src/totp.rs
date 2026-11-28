use hmac::{Hmac, Mac};
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

pub fn totp_code(secret: &[u8], unix_time: u64) -> String {
    hotp(secret, unix_time / 30)
}

pub fn seconds_remaining(unix_time: u64) -> u64 {
    30 - (unix_time % 30)
}

fn hotp(secret: &[u8], counter: u64) -> String {
    let mut mac = HmacSha1::new_from_slice(secret).expect("HMAC accepts a key of any length");
    mac.update(&counter.to_be_bytes());
    let hash = mac.finalize().into_bytes();
    let offset = (hash[19] & 0x0f) as usize;
    let binary = u32::from_be_bytes([
        hash[offset] & 0x7f,
        hash[offset + 1],
        hash[offset + 2],
        hash[offset + 3],
    ]);
    format!("{:06}", binary % 1_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_sha1_six_digits() {
        let secret = b"12345678901234567890";
        let cases = [
            (59, "287082"),
            (1_111_111_109, "081804"),
            (1_111_111_111, "050471"),
            (1_234_567_890, "005924"),
            (2_000_000_000, "279037"),
            (20_000_000_000, "353130"),
        ];
        for (time, expected) in cases {
            assert_eq!(totp_code(secret, time), expected, "time {time}");
        }
    }

    #[test]
    fn remaining_seconds_follow_the_30_second_window() {
        assert_eq!(seconds_remaining(30), 30);
        assert_eq!(seconds_remaining(59), 1);
        assert_eq!(seconds_remaining(60), 30);
    }
}
