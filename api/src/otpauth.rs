use data_encoding::BASE32_NOPAD;

pub struct ParsedTotp {
    pub issuer: String,
    pub account_name: String,
    pub secret: Vec<u8>,
}

pub fn provisioning_uri(issuer: &str, account_name: &str, secret: &[u8]) -> String {
    let encoded = BASE32_NOPAD.encode(secret);
    let label = percent_encode(&format!("{issuer}:{account_name}"));
    let issuer_query = percent_encode(issuer);
    format!(
        "otpauth://totp/{label}?secret={encoded}&issuer={issuer_query}&algorithm=SHA1&digits=6&period=30"
    )
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn decode_secret(input: &str) -> Result<Vec<u8>, &'static str> {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect::<String>()
        .trim_end_matches('=')
        .to_ascii_uppercase();
    if cleaned.is_empty()
        || !cleaned
            .chars()
            .all(|c| c.is_ascii_uppercase() || ('2'..='7').contains(&c))
    {
        return Err("Invalid secret.");
    }
    let decoded = BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map_err(|_| "Invalid secret.")?;
    if decoded.is_empty() || decoded.len() > 128 {
        return Err("Invalid secret.");
    }
    Ok(decoded)
}

pub fn parse_otpauth(uri: &str) -> Result<ParsedTotp, &'static str> {
    let uri = uri.trim();
    let Some(rest) = uri.strip_prefix("otpauth://totp/") else {
        return Err("Invalid otpauth URI.");
    };
    if rest.contains('#') {
        return Err("Invalid otpauth URI.");
    }
    let (label, query) = rest.split_once('?').unwrap_or((rest, ""));
    let label = percent_decode(label)?;
    let params = parse_query(query)?;
    let secret = param(&params, "secret").ok_or("Invalid secret.")?;
    if let Some(algorithm) = param(&params, "algorithm") {
        if !algorithm.eq_ignore_ascii_case("SHA1") {
            return Err("URI is outside the supported TOTP profile.");
        }
    }
    if let Some(digits) = param(&params, "digits") {
        if digits != "6" {
            return Err("URI is outside the supported TOTP profile.");
        }
    }
    if let Some(period) = param(&params, "period") {
        if period != "30" {
            return Err("URI is outside the supported TOTP profile.");
        }
    }

    let secret = decode_secret(secret)?;
    let (issuer, account_name) = split_label(&label, param(&params, "issuer"))?;
    validate_label(&issuer)?;
    validate_label(&account_name)?;
    Ok(ParsedTotp {
        issuer,
        account_name,
        secret,
    })
}

pub fn validate_label(value: &str) -> Result<(), &'static str> {
    if value.is_empty() || value.chars().count() > 64 || value.chars().any(|c| c.is_control()) {
        return Err("Issuer and account name are required and must be at most 64 characters.");
    }
    Ok(())
}

fn split_label(label: &str, issuer_query: Option<&str>) -> Result<(String, String), &'static str> {
    if let Some(issuer) = issuer_query {
        let account = label
            .split_once(':')
            .map(|(_, account)| account)
            .unwrap_or(label);
        return Ok((issuer.trim().to_string(), account.trim().to_string()));
    }
    let Some((issuer, account)) = label.split_once(':') else {
        return Err("Issuer and account name are required and must be at most 64 characters.");
    };
    Ok((issuer.trim().to_string(), account.trim().to_string()))
}

fn param<'a>(params: &'a [(String, String)], name: &str) -> Option<&'a str> {
    params
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn parse_query(query: &str) -> Result<Vec<(String, String)>, &'static str> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let mut pairs = Vec::new();
    for part in query.split('&') {
        if part.is_empty() {
            continue;
        }
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        pairs.push((
            percent_decode(key)?.to_ascii_lowercase(),
            percent_decode(value)?,
        ));
    }
    Ok(pairs)
}

fn percent_decode(input: &str) -> Result<String, &'static str> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err("Invalid otpauth URI.");
            }
            let high = from_hex(bytes[index + 1])?;
            let low = from_hex(bytes[index + 2])?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Invalid otpauth URI.")
}

fn from_hex(byte: u8) -> Result<u8, &'static str> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("Invalid otpauth URI."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    #[test]
    fn accepts_a_fixed_profile_uri() {
        let parsed = parse_otpauth(&format!(
            "otpauth://totp/GitHub:ada?secret={SECRET}&issuer=GitHub&algorithm=SHA1&digits=6&period=30"
        ))
        .unwrap();
        assert_eq!(parsed.issuer, "GitHub");
        assert_eq!(parsed.account_name, "ada");
        assert_eq!(parsed.secret, b"12345678901234567890");
    }

    #[test]
    fn defaults_algorithm_digits_and_period() {
        let parsed = parse_otpauth(&format!(
            "otpauth://totp/GitHub:ada%20l?secret={SECRET}&issuer=GitHub"
        ))
        .unwrap();
        assert_eq!(parsed.account_name, "ada l");
    }

    #[test]
    fn rejects_profiles_outside_sha1_six_digits_thirty_seconds() {
        let secret = format!("otpauth://totp/GitHub:ada?secret={SECRET}&issuer=GitHub");
        assert!(parse_otpauth(&format!("{secret}&algorithm=SHA256")).is_err());
        assert!(parse_otpauth(&format!("{secret}&digits=8")).is_err());
        assert!(parse_otpauth(&format!("{secret}&period=60")).is_err());
        assert!(parse_otpauth(&format!(
            "otpauth://hotp/GitHub:ada?secret={SECRET}&issuer=GitHub"
        ))
        .is_err());
    }

    #[test]
    fn decodes_lowercase_secret_with_spaces() {
        let decoded = decode_secret("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").unwrap();
        assert_eq!(decoded, b"12345678901234567890");
    }
}
