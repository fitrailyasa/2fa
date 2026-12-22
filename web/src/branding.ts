export type Branding = {
  app_title: string;
  short_title: string;
  description: string;
  tagline: string;
  accent_color: string;
  accent_color_light: string;
  bg_color: string;
  bg_color_light: string;
  lang: string;
  footer_text: string;
  has_logo: boolean;
  has_favicon: boolean;
  logo_url: string;
  favicon_url: string;
  icon_192_url: string;
  icon_512_url: string;
  icon_512_maskable_url: string;
  apple_touch_url: string;
  logo_version: number;
  favicon_version: number;
};

export const BRANDING_STORAGE_KEY = "branding";

export const DEFAULT_BRANDING: Branding = {
  app_title: "Authenticator",
  short_title: "Authenticator",
  description: "Self-hosted two-factor authentication app.",
  tagline: "Secure 2FA codes",
  accent_color: "#1f8f66",
  accent_color_light: "#0b6b4f",
  bg_color: "#121410",
  bg_color_light: "#efece4",
  lang: "en",
  footer_text: "",
  has_logo: false,
  has_favicon: false,
  logo_url: "/api/branding/logo?v=0",
  favicon_url: "/api/branding/favicon?v=0",
  icon_192_url: "/api/branding/icon-192.png?v=0",
  icon_512_url: "/api/branding/icon-512.png?v=0",
  icon_512_maskable_url: "/api/branding/icon-512-maskable.png?v=0",
  apple_touch_url: "/api/branding/apple-touch-icon.png?v=0",
  logo_version: 0,
  favicon_version: 0,
};

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) {
    return [31, 143, 102];
  }
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return [31, 143, 102];
  }
  return [r, g, b];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function mixHex(a: string, b: string, ratio: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(ar + (br - ar) * ratio, ag + (bg - ag) * ratio, ab + (bb - ab) * ratio);
}

function contrastText(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return luminance > 0.62 ? "#121410" : "#f7fffb";
}

function setMeta(name: string, content: string): void {
  let tag = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!tag) {
    tag = document.createElement("meta");
    tag.name = name;
    document.head.append(tag);
  }
  tag.content = content;
}

function setLink(selector: string, rel: string, href: string, type?: string): void {
  let link = document.querySelector<HTMLLinkElement>(selector);
  if (!link) {
    link = document.createElement("link");
    link.rel = rel;
    document.head.append(link);
  }
  link.href = href;
  if (type) {
    link.type = type;
  }
}

export function loadCachedBranding(): Branding {
  try {
    const raw = localStorage.getItem(BRANDING_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_BRANDING;
    }
    const parsed = JSON.parse(raw) as Partial<Branding>;
    if (!parsed || typeof parsed.app_title !== "string") {
      return DEFAULT_BRANDING;
    }
    return { ...DEFAULT_BRANDING, ...parsed };
  } catch {
    return DEFAULT_BRANDING;
  }
}

export function saveCachedBranding(branding: Branding): void {
  try {
    localStorage.setItem(BRANDING_STORAGE_KEY, JSON.stringify(branding));
  } catch {
    // Storage may be unavailable.
  }
}

export function applyBrandingToDocument(branding: Branding, persist = true): void {
  const root = document.documentElement;
  const theme = root.dataset.theme === "light" ? "light" : "dark";

  root.lang = branding.lang || "en";
  document.title = branding.tagline
    ? `${branding.app_title} — ${branding.tagline}`
    : branding.app_title;

  setMeta("description", branding.description);
  setMeta("apple-mobile-web-app-title", branding.short_title || branding.app_title);
  setMeta(
    "theme-color",
    theme === "light" ? branding.accent_color_light : branding.accent_color,
  );

  // Dynamic CSS custom properties for both themes.
  const darkAccent = branding.accent_color;
  const lightAccent = branding.accent_color_light;
  const darkBg = branding.bg_color;
  const lightBg = branding.bg_color_light;

  root.style.setProperty("--accent-dark", darkAccent);
  root.style.setProperty("--accent-text-dark", contrastText(darkAccent));
  root.style.setProperty("--code-dark", mixHex(darkAccent, "#ffffff", 0.45));
  root.style.setProperty("--bg-dark", darkBg);
  root.style.setProperty("--surface-dark", mixHex(darkBg, "#ffffff", 0.055));
  root.style.setProperty("--line-dark", mixHex(darkBg, "#ffffff", 0.16));
  root.style.setProperty("--input-dark", mixHex(darkBg, "#000000", 0.18));
  root.style.setProperty("--meter-dark", mixHex(darkBg, "#ffffff", 0.11));
  root.style.setProperty("--ok-bg-dark", mixHex(darkBg, darkAccent, 0.25));
  root.style.setProperty("--ok-text-dark", mixHex(darkAccent, "#ffffff", 0.62));

  root.style.setProperty("--accent-light", lightAccent);
  root.style.setProperty("--accent-text-light", contrastText(lightAccent));
  root.style.setProperty("--code-light", mixHex(lightAccent, "#000000", 0.1));
  root.style.setProperty("--bg-light", lightBg);
  root.style.setProperty("--surface-light", mixHex(lightBg, "#ffffff", 0.72));
  root.style.setProperty("--line-light", mixHex(lightBg, "#000000", 0.12));
  root.style.setProperty("--input-light", "#ffffff");
  root.style.setProperty("--meter-light", mixHex(lightBg, "#000000", 0.08));
  root.style.setProperty("--ok-bg-light", mixHex("#ffffff", lightAccent, 0.14));
  root.style.setProperty("--ok-text-light", mixHex(lightAccent, "#000000", 0.12));

  setLink('link[rel="icon"]', "icon", branding.favicon_url, "image/x-icon");
  setLink('link[rel="shortcut icon"]', "shortcut icon", branding.favicon_url, "image/x-icon");
  setLink('link[rel="apple-touch-icon"]', "apple-touch-icon", branding.apple_touch_url);
  setLink('link[rel="manifest"]', "manifest", `/manifest.webmanifest?v=${branding.logo_version}-${branding.favicon_version}`);

  if (persist) {
    saveCachedBranding(branding);
  }
}

export function notifyBrandingCacheInvalidated(): void {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.controller?.postMessage({ type: "CLEAR_BRANDING_CACHE" });
  }
}
