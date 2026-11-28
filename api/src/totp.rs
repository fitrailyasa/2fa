use hmac::{Hmac, Mac};
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

const PERIOD: u64 = 60;

pub fn totp_code(secret: &[u8], unix_time: u64) -> String {
    hotp(secret, unix_time / PERIOD)
}

pub fn seconds_remaining(unix_time: u64) -> u64 {
    PERIOD - (unix_time % PERIOD)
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
            (1_u64, "287082"),
            (37_037_036, "081804"),
            (37_037_037, "050471"),
            (41_152_263, "005924"),
            (66_666_666, "279037"),
            (666_666_666, "353130"),
        ];
        for (counter, expected) in cases {
            assert_eq!(totp_code(secret, counter * 60), expected, "counter {counter}");
        }
    }

    #[test]
    fn remaining_seconds_follow_the_60_second_window() {
        assert_eq!(seconds_remaining(60), 60);
        assert_eq!(seconds_remaining(119), 1);
        assert_eq!(seconds_remaining(120), 60);
    }
}
