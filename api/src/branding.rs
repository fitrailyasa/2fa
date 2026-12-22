use std::io::Cursor;

use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::{self, FilterType};
use image::{ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, Limits, Rgba, RgbaImage};
use serde::Serialize;

pub const MAX_UPLOAD_BYTES: usize = 4 * 1024 * 1024;
const MAX_DIMENSION: u32 = 4096;
const MAX_ALLOC: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct BrandingRecord {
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
    pub logo_webp: Option<Vec<u8>>,
    pub icon_192_png: Option<Vec<u8>>,
    pub icon_512_png: Option<Vec<u8>>,
    pub apple_touch_png: Option<Vec<u8>>,
    pub favicon_ico: Option<Vec<u8>>,
    pub logo_version: i64,
    pub favicon_version: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrandingBody {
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
    pub has_logo: bool,
    pub has_favicon: bool,
    pub logo_url: String,
    pub favicon_url: String,
    pub icon_192_url: String,
    pub icon_512_url: String,
    pub icon_512_maskable_url: String,
    pub apple_touch_url: String,
    pub logo_version: i64,
    pub favicon_version: i64,
}

impl BrandingRecord {
    pub fn to_body(&self) -> BrandingBody {
        let lv = self.logo_version;
        let fv = self.favicon_version;
        BrandingBody {
            app_title: self.app_title.clone(),
            short_title: self.short_title.clone(),
            description: self.description.clone(),
            tagline: self.tagline.clone(),
            accent_color: self.accent_color.clone(),
            accent_color_light: self.accent_color_light.clone(),
            bg_color: self.bg_color.clone(),
            bg_color_light: self.bg_color_light.clone(),
            lang: self.lang.clone(),
            footer_text: self.footer_text.clone(),
            has_logo: self.logo_webp.is_some(),
            has_favicon: self.favicon_ico.is_some(),
            logo_url: format!("/api/branding/logo?v={lv}"),
            favicon_url: format!("/api/branding/favicon?v={fv}"),
            icon_192_url: format!("/api/branding/icon-192.png?v={lv}"),
            icon_512_url: format!("/api/branding/icon-512.png?v={lv}"),
            icon_512_maskable_url: format!("/api/branding/icon-512-maskable.png?v={lv}"),
            apple_touch_url: format!("/api/branding/apple-touch-icon.png?v={lv}"),
            logo_version: lv,
            favicon_version: fv,
        }
    }

    pub fn to_manifest(&self) -> serde_json::Value {
        let lv = self.logo_version;
        serde_json::json!({
            "id": "/",
            "name": self.app_title,
            "short_name": self.short_title,
            "description": self.description,
            "lang": self.lang,
            "start_url": "/",
            "scope": "/",
            "display": "standalone",
            "orientation": "any",
            "theme_color": self.accent_color,
            "background_color": self.bg_color,
            "categories": ["security", "utilities"],
            "icons": [
                {
                    "src": format!("/api/branding/icon-192.png?v={lv}"),
                    "sizes": "192x192",
                    "type": "image/png",
                    "purpose": "any"
                },
                {
                    "src": format!("/api/branding/icon-512.png?v={lv}"),
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "any"
                },
                {
                    "src": format!("/api/branding/icon-512-maskable.png?v={lv}"),
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "maskable"
                }
            ]
        })
    }
}

pub struct ConvertedLogo {
    pub logo_webp: Vec<u8>,
    pub icon_192_png: Vec<u8>,
    pub icon_512_png: Vec<u8>,
    pub apple_touch_png: Vec<u8>,
}

pub fn validate_text(
    value: &str,
    min_len: usize,
    max_len: usize,
    message: &'static str,
) -> Result<String, &'static str> {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count < min_len || count > max_len || trimmed.chars().any(|c| c.is_control()) {
        return Err(message);
    }
    Ok(trimmed.to_string())
}

pub fn validate_hex_color(value: &str) -> Result<String, &'static str> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 7 || bytes[0] != b'#' || !bytes[1..].iter().all(|b| b.is_ascii_hexdigit()) {
        return Err("Colors must be in #RRGGBB hex format.");
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn validate_lang(value: &str) -> Result<String, &'static str> {
    let trimmed = value.trim();
    if trimmed.len() < 2
        || trimmed.len() > 16
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || trimmed.starts_with('-')
        || trimmed.ends_with('-')
    {
        return Err("Language must be a valid BCP 47 tag (for example: en or id).");
    }
    Ok(trimmed.to_string())
}

fn parse_hex_color(hex: &str, fallback: [u8; 3]) -> [u8; 3] {
    let bytes = hex.trim().as_bytes();
    if bytes.len() != 7 || bytes[0] != b'#' {
        return fallback;
    }
    let parse = |slice: &str| u8::from_str_radix(slice, 16).ok();
    match (parse(&hex[1..3]), parse(&hex[3..5]), parse(&hex[5..7])) {
        (Some(r), Some(g), Some(b)) => [r, g, b],
        _ => fallback,
    }
}

fn decode_image(bytes: &[u8], allow_ico: bool) -> Result<RgbaImage, &'static str> {
    if bytes.is_empty() {
        return Err("Image file is empty.");
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err("Image file must be at most 4 MB.");
    }
    let format = image::guess_format(bytes).map_err(|_| "Unsupported image format.")?;
    let allowed = match format {
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP => true,
        ImageFormat::Ico => allow_ico,
        _ => false,
    };
    if !allowed {
        return Err(if allow_ico {
            "Favicon must be a PNG, JPEG, WebP, or ICO image."
        } else {
            "Logo must be a PNG, JPEG, or WebP image."
        });
    }

    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);

    let decoded = reader
        .decode()
        .map_err(|_| "Could not decode image file.")?;
    Ok(decoded.to_rgba8())
}

fn fit_within(src: &RgbaImage, max_side: u32) -> RgbaImage {
    let (w, h) = src.dimensions();
    if w <= max_side && h <= max_side {
        return src.clone();
    }
    let scale = (max_side as f64 / w as f64).min(max_side as f64 / h as f64);
    let nw = ((w as f64 * scale).round() as u32).max(1);
    let nh = ((h as f64 * scale).round() as u32).max(1);
    imageops::resize(src, nw, nh, FilterType::Lanczos3)
}

fn fit_square(src: &RgbaImage, size: u32, padding_ratio: f64, bg: Option<Rgba<u8>>) -> RgbaImage {
    let mut canvas = match bg {
        Some(color) => RgbaImage::from_pixel(size, size, color),
        None => RgbaImage::from_pixel(size, size, Rgba([0, 0, 0, 0])),
    };
    let inner = ((size as f64 * (1.0 - padding_ratio * 2.0)).round() as u32).max(1);
    let (w, h) = src.dimensions();
    let scale = (inner as f64 / w.max(1) as f64).min(inner as f64 / h.max(1) as f64);
    let nw = ((w as f64 * scale).round() as u32).max(1);
    let nh = ((h as f64 * scale).round() as u32).max(1);
    let resized = imageops::resize(src, nw, nh, FilterType::Lanczos3);
    let offset_x = ((size - nw) / 2) as i64;
    let offset_y = ((size - nh) / 2) as i64;
    imageops::overlay(&mut canvas, &resized, offset_x, offset_y);
    canvas
}

pub fn encode_webp(img: &RgbaImage) -> Result<Vec<u8>, &'static str> {
    let mut out = Vec::new();
    let encoder = WebPEncoder::new_lossless(&mut out);
    encoder
        .encode(
            img.as_raw(),
            img.width(),
            img.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|_| "Failed to encode WebP image.")?;
    Ok(out)
}

pub fn encode_png(img: &RgbaImage) -> Result<Vec<u8>, &'static str> {
    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    encoder
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|_| "Failed to encode PNG image.")?;
    Ok(out)
}

/// Encodes one or more square images (<= 256px) as a standard multi-size PNG-in-ICO file.
pub fn encode_ico(frames: &[RgbaImage]) -> Result<Vec<u8>, &'static str> {
    if frames.is_empty() || frames.len() > 8 {
        return Err("Invalid ICO frame count.");
    }
    let mut pngs: Vec<(u32, u32, Vec<u8>)> = Vec::with_capacity(frames.len());
    for frame in frames {
        let w = frame.width();
        let h = frame.height();
        if w == 0 || h == 0 || w > 256 || h > 256 {
            return Err("ICO frame dimensions must be between 1 and 256.");
        }
        pngs.push((w, h, encode_png(frame)?));
    }

    let header_len = 6u32 + (pngs.len() as u32) * 16u32;
    let total_data: usize = pngs.iter().map(|(_, _, data)| data.len()).sum();
    let mut out = Vec::with_capacity(header_len as usize + total_data);

    // ICONDIR header
    out.extend_from_slice(&0u16.to_le_bytes()); // reserved
    out.extend_from_slice(&1u16.to_le_bytes()); // type = icon
    out.extend_from_slice(&(pngs.len() as u16).to_le_bytes());

    let mut offset = header_len;
    for (w, h, data) in &pngs {
        // 0 represents 256px in the ICO directory entry format.
        out.push(if *w >= 256 { 0 } else { *w as u8 });
        out.push(if *h >= 256 { 0 } else { *h as u8 });
        out.push(0); // color count
        out.push(0); // reserved
        out.extend_from_slice(&1u16.to_le_bytes()); // color planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bits per pixel
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        offset += data.len() as u32;
    }

    for (_, _, data) in pngs {
        out.extend_from_slice(&data);
    }
    Ok(out)
}

pub fn convert_logo_assets(bytes: &[u8], bg_hex: &str) -> Result<ConvertedLogo, &'static str> {
    let src = decode_image(bytes, false)?;
    let logo_img = fit_within(&src, 512);
    let icon_192 = fit_square(&src, 192, 0.0, None);
    let icon_512 = fit_square(&src, 512, 0.0, None);
    let bg_rgb = parse_hex_color(bg_hex, [0x12, 0x14, 0x10]);
    let apple_touch = fit_square(&src, 180, 0.08, Some(Rgba([bg_rgb[0], bg_rgb[1], bg_rgb[2], 255])));

    Ok(ConvertedLogo {
        logo_webp: encode_webp(&logo_img)?,
        icon_192_png: encode_png(&icon_192)?,
        icon_512_png: encode_png(&icon_512)?,
        apple_touch_png: encode_png(&apple_touch)?,
    })
}

pub fn convert_favicon_ico(bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    let src = decode_image(bytes, true)?;
    let frames = [
        fit_square(&src, 16, 0.0, None),
        fit_square(&src, 32, 0.0, None),
        fit_square(&src, 48, 0.0, None),
    ];
    encode_ico(&frames)
}

pub fn build_maskable_from_logo(logo_webp: &[u8], bg_hex: &str) -> Result<Vec<u8>, &'static str> {
    let src = decode_image(logo_webp, false)?;
    let bg_rgb = parse_hex_color(bg_hex, [0x12, 0x14, 0x10]);
    let canvas = fit_square(
        &src,
        512,
        0.16,
        Some(Rgba([bg_rgb[0], bg_rgb[1], bg_rgb[2], 255])),
    );
    encode_png(&canvas)
}

pub fn rebuild_apple_touch_from_logo(logo_webp: &[u8], bg_hex: &str) -> Result<Vec<u8>, &'static str> {
    let src = decode_image(logo_webp, false)?;
    let bg_rgb = parse_hex_color(bg_hex, [0x12, 0x14, 0x10]);
    let canvas = fit_square(
        &src,
        180,
        0.08,
        Some(Rgba([bg_rgb[0], bg_rgb[1], bg_rgb[2], 255])),
    );
    encode_png(&canvas)
}

/// Generates a clean, anti-aliased shield + keyhole default icon matching the accent color.
pub fn default_icon(size: u32, accent_hex: &str, bg_hex: &str, maskable: bool) -> RgbaImage {
    let accent = parse_hex_color(accent_hex, [0x1f, 0x8f, 0x66]);
    let bg = parse_hex_color(bg_hex, [0x12, 0x14, 0x10]);
    let lum = 0.2126 * (accent[0] as f32) + 0.7152 * (accent[1] as f32) + 0.0722 * (accent[2] as f32);
    let fg = if lum > 155.0 {
        [18u8, 22u8, 20u8]
    } else {
        [244u8, 255u8, 249u8]
    };

    let mut img = RgbaImage::new(size, size);
    let inv = 1.0 / size as f32;
    let margin = if maskable { 0.0 } else { 0.04 };
    let radius = if maskable { 0.0 } else { 0.22 };

    for y in 0..size {
        for x in 0..size {
            let u = (x as f32 + 0.5) * inv;
            let v = (y as f32 + 0.5) * inv;

            // Centered rounded-rect background
            let rx = (u - 0.5).abs() - (0.5 - margin - radius);
            let ry = (v - 0.5).abs() - (0.5 - margin - radius);
            let dist_bg = if rx > 0.0 && ry > 0.0 {
                (rx * rx + ry * ry).sqrt() - radius
            } else {
                rx.max(ry) - radius
            };
            let bg_alpha = smooth_cov(dist_bg, inv);
            if bg_alpha <= 0.0 {
                img.put_pixel(x, y, Rgba([0, 0, 0, 0]));
                continue;
            }

            // Slightly lighter/darker subtle gradient on the icon tile
            let t = ((u + v) * 0.5).clamp(0.0, 1.0);
            let base = if maskable { bg } else { accent };
            let shield_color = if maskable { accent } else { fg };
            let hole_color = if maskable { fg } else { accent };

            let mut r = mix_u8(base[0], shift_u8(base[0], -18), t);
            let mut g = mix_u8(base[1], shift_u8(base[1], -18), t);
            let mut b = mix_u8(base[2], shift_u8(base[2], -18), t);

            // Shield glyph (scaled down slightly for maskable safe zone)
            let s = if maskable { 0.72 } else { 1.0 };
            let su = (u - 0.5) / s + 0.5;
            let sv = (v - 0.5) / s + 0.5;
            let shield_cov = smooth_cov(shield_sdf(su, sv), inv / s);
            if shield_cov > 0.0 {
                r = mix_u8(r, shield_color[0], shield_cov);
                g = mix_u8(g, shield_color[1], shield_cov);
                b = mix_u8(b, shield_color[2], shield_cov);
            }

            // Keyhole inside the shield
            let key_cov = smooth_cov(keyhole_sdf(su, sv), inv / s);
            if key_cov > 0.0 {
                r = mix_u8(r, hole_color[0], key_cov);
                g = mix_u8(g, hole_color[1], key_cov);
                b = mix_u8(b, hole_color[2], key_cov);
            }

            let a = (bg_alpha * 255.0).round().clamp(0.0, 255.0) as u8;
            img.put_pixel(x, y, Rgba([r, g, b, a]));
        }
    }
    img
}

pub fn default_logo_webp(accent_hex: &str, bg_hex: &str) -> Result<Vec<u8>, &'static str> {
    encode_webp(&default_icon(256, accent_hex, bg_hex, false))
}

pub fn default_favicon_ico(accent_hex: &str, bg_hex: &str) -> Result<Vec<u8>, &'static str> {
    let frames = [
        default_icon(16, accent_hex, bg_hex, false),
        default_icon(32, accent_hex, bg_hex, false),
        default_icon(48, accent_hex, bg_hex, false),
    ];
    encode_ico(&frames)
}

fn shield_sdf(u: f32, v: f32) -> f32 {
    let x = (u - 0.5).abs();
    // Top edge flat/softly sloped from y=0.17 to 0.21, sides to y=0.52, curving down to tip at y=0.83
    let top_y = 0.17 + x * 0.16;
    let d_top = top_y - v;
    let half_w = if v <= 0.50 {
        0.29
    } else {
        let t = ((v - 0.50) / 0.33).clamp(0.0, 1.0);
        0.29 * (1.0 - t * t)
    };
    let d_side = x - half_w;
    let d_bottom = v - 0.83;
    d_top.max(d_side).max(d_bottom) - 0.015
}

fn keyhole_sdf(u: f32, v: f32) -> f32 {
    let dx = u - 0.5;
    let dy = v - 0.44;
    let circle = (dx * dx + dy * dy).sqrt() - 0.085;
    let stem_x = dx.abs() - 0.042;
    let stem_y = (v - 0.57).abs() - 0.095;
    let stem = stem_x.max(stem_y) - 0.012;
    circle.min(stem)
}

fn smooth_cov(dist: f32, aa: f32) -> f32 {
    let w = aa.max(0.001);
    (0.5 - dist / w).clamp(0.0, 1.0)
}

fn mix_u8(a: u8, b: u8, t: f32) -> u8 {
    ((a as f32) * (1.0 - t) + (b as f32) * t)
        .round()
        .clamp(0.0, 255.0) as u8
}

fn shift_u8(v: u8, delta: i16) -> u8 {
    (v as i16 + delta).clamp(0, 255) as u8
}
