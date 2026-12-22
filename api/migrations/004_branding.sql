CREATE TABLE branding_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    app_title TEXT NOT NULL DEFAULT 'Authenticator',
    short_title TEXT NOT NULL DEFAULT 'Authenticator',
    description TEXT NOT NULL DEFAULT 'Self-hosted two-factor authentication app.',
    tagline TEXT NOT NULL DEFAULT 'Secure 2FA codes',
    accent_color TEXT NOT NULL DEFAULT '#1f8f66',
    accent_color_light TEXT NOT NULL DEFAULT '#0b6b4f',
    bg_color TEXT NOT NULL DEFAULT '#121410',
    bg_color_light TEXT NOT NULL DEFAULT '#efece4',
    lang TEXT NOT NULL DEFAULT 'en',
    footer_text TEXT NOT NULL DEFAULT '',
    logo_webp BLOB,
    icon_192_png BLOB,
    icon_512_png BLOB,
    apple_touch_png BLOB,
    favicon_ico BLOB,
    logo_version INTEGER NOT NULL DEFAULT 0,
    favicon_version INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO branding_settings (id) VALUES (1);
