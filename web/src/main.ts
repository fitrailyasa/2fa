import { ApiError, api, downloadExport, uploadBrandingImage } from "./api";
import type { AdminUser, CategoryQr, SessionUser, TotpEntry } from "./api";
import {
  applyBrandingToDocument,
  loadCachedBranding,
  notifyBrandingCacheInvalidated,
} from "./branding";
import type { Branding } from "./branding";
import type { ScanEntry } from "./scan";
import QRCode from "qrcode";
import { migrationUris } from "./qrtext";
import { startQrScan, stopQrScan } from "./scan";
import { dataUrlBytes, zipStore } from "./zip";

function requireAppRoot(): HTMLDivElement {
  const found = document.querySelector<HTMLDivElement>("#app");
  if (!found) {
    throw new Error("Application root was not found.");
  }
  return found;
}

const root = requireAppRoot();

type View = "login" | "entries" | "password" | "admin" | "branding";
type Theme = "dark" | "light";

type BeforeInstallPromptEvent = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

const THEME_KEY = "theme";

let branding: Branding = loadCachedBranding();
let installPrompt: BeforeInstallPromptEvent | null = null;
let syncInstallButton: (() => void) | null = null;

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
  applyBrandingToDocument(branding, false);
}

applyTheme(localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark");

function setBranding(next: Branding, invalidateCache = false): void {
  branding = next;
  applyBrandingToDocument(branding, true);
  if (invalidateCache) {
    notifyBrandingCacheInvalidated();
  }
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event as BeforeInstallPromptEvent;
  syncInstallButton?.();
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  syncInstallButton?.();
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

let currentUser: SessionUser | null = null;
let timer = 0;
let entriesEpoch = 0;
let closeMenu: (() => void) | null = null;

function closeOpenMenu(): void {
  closeMenu?.();
  closeMenu = null;
}

let closeNav: (() => void) | null = null;

document.addEventListener("click", () => closeOpenMenu());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeOpenMenu();
    closeNav?.();
  }
});

function clearTimer(): void {
  if (timer !== 0) {
    window.clearInterval(timer);
    timer = 0;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: {
    text?: string;
    className?: string;
    type?: string;
    placeholder?: string;
  } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.text !== undefined) {
    node.textContent = options.text;
  }
  if (options.className) {
    node.className = options.className;
  }
  if (
    options.type &&
    (node instanceof HTMLInputElement || node instanceof HTMLButtonElement)
  ) {
    node.type = options.type;
  }
  if (options.placeholder && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) {
    node.placeholder = options.placeholder;
  }
  return node;
}

function svgIcon(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function iconButton(label: string, className: string, paths: string[]): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  setButtonLabel(button, label);
  button.append(svgIcon(paths));
  return button;
}

function themeToggle(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost icon";
  const paint = (): void => {
    const toLight = currentTheme() === "dark";
    setButtonLabel(button, toLight ? "Light mode" : "Dark mode");
    button.replaceChildren();
    button.append(
      svgIcon(
        toLight
          ? ["M12 4v2", "M12 18v2", "M4 12H6", "M18 12h2", "M6.3 6.3l1.4 1.4", "M16.3 16.3l1.4 1.4", "M16.3 7.7l1.4-1.4", "M6.3 17.7l1.4-1.4", "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0"]
          : ["M20 14.5A8 8 0 0 1 9.5 4 7 7 0 1 0 20 14.5z"],
      ),
    );
  };
  paint();
  button.addEventListener("click", () => {
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
    paint();
  });
  return button;
}

function setButtonLabel(button: HTMLButtonElement, label: string): void {
  button.title = label;
  button.setAttribute("aria-label", label);
}

function field(labelText: string, input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): HTMLLabelElement {
  const label = el("label");
  label.append(document.createTextNode(labelText), input);
  return label;
}

const EYE = ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z", "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0"];
const EYE_OFF = [
  "M3 3l18 18",
  "M10.6 10.6a2 2 0 0 0 2.8 2.8",
  "M9.9 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a18 18 0 0 1-3.2 4.2",
  "M6.1 6.1C3.8 7.8 2 12 2 12a18 18 0 0 0 6.1 6.1",
];

function passwordField(labelText: string, input: HTMLInputElement): HTMLLabelElement {
  const toggle = el("button", { type: "button", className: "reveal" });
  const paint = (): void => {
    const shown = input.type === "text";
    toggle.replaceChildren(svgIcon(shown ? EYE_OFF : EYE));
    const label = shown ? "Hide password" : "Show password";
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
  };
  toggle.addEventListener("click", () => {
    input.type = input.type === "password" ? "text" : "password";
    paint();
  });
  paint();
  const wrap = el("div", { className: "secret" });
  wrap.append(input, toggle);
  const label = el("label");
  label.append(document.createTextNode(labelText), wrap);
  return label;
}

function rememberMe(): { label: HTMLLabelElement; checked: () => boolean } {
  const box = el("input", { type: "checkbox" });
  box.className = "remember";
  const label = el("label", { className: "check" });
  label.append(box, document.createTextNode("Remember me"));
  return { label, checked: () => box.checked };
}

let categoryNames: string[] = ["General"];

function rememberCategories(entries: TotpEntry[]): void {
  const names = new Set<string>(["General"]);
  for (const entry of entries) {
    const name = entry.category.trim();
    if (name) {
      names.add(name);
    }
  }
  categoryNames = [...names].sort((left, right) => left.localeCompare(right));
}

function categoryPicker(input: HTMLInputElement): HTMLDivElement {
  const wrap = el("div", { className: "combo" });
  const list = el("ul", { className: "combo-list" });
  list.hidden = true;
  list.setAttribute("role", "listbox");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  let active = -1;

  const closeList = (): void => {
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute("aria-expanded", "false");
    active = -1;
  };

  const paint = (): void => {
    const query = input.value.trim().toLowerCase();
    const found = categoryNames.filter((name) => query.length === 0 || name.toLowerCase().includes(query));
    list.replaceChildren();
    active = -1;
    if (found.length === 0) {
      closeList();
      return;
    }
    for (const name of found) {
      const option = el("li", { text: name });
      option.setAttribute("role", "option");
      option.addEventListener("mousedown", (event) => {
        event.preventDefault();
        input.value = name;
        closeList();
      });
      list.append(option);
    }
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };

  const mark = (index: number): void => {
    const options = Array.from(list.children);
    active = index;
    options.forEach((option, optionIndex) => {
      option.classList.toggle("active", optionIndex === index);
    });
    options[index]?.scrollIntoView({ block: "nearest" });
  };

  input.addEventListener("focus", paint);
  input.addEventListener("input", paint);
  input.addEventListener("blur", closeList);
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (list.hidden) {
        paint();
      }
      const count = list.children.length;
      if (count === 0) {
        return;
      }
      event.preventDefault();
      const next = event.key === "ArrowDown" ? active + 1 : active - 1;
      mark((next + count) % count);
      return;
    }
    if (event.key === "Enter" && !list.hidden && active >= 0) {
      event.preventDefault();
      input.value = list.children[active]?.textContent ?? input.value;
      closeList();
      return;
    }
    if (event.key === "Escape" && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeList();
    }
  });

  wrap.append(input, list);
  return wrap;
}

function categoryField(input: HTMLInputElement): HTMLLabelElement {
  const label = el("label");
  label.append(document.createTextNode("Category"), categoryPicker(input));
  return label;
}

function alertLine(): HTMLParagraphElement {
  const node = el("p", { className: "alert" });
  node.hidden = true;
  return node;
}

function showError(node: HTMLParagraphElement, error: unknown): void {
  node.hidden = false;
  node.textContent = error instanceof ApiError ? error.message : "Something went wrong.";
}

function report(node: HTMLParagraphElement, error: unknown): void {
  if (error instanceof ApiError && error.status === 401 && error.message === "Session is not valid.") {
    currentUser = null;
    location.hash = "#/login";
    render();
    return;
  }
  showError(node, error);
}

function shell(view: View): HTMLElement {
  entriesEpoch += 1;
  clearTimer();
  stopQrScan();
  closeOpenMenu();
  closeNav = null;
  root.classList.remove("nav-open", "signed-in");
  root.replaceChildren();
  const header = el("header");
  const brand = el("div", { className: "brand" });
  const logo = document.createElement("img");
  logo.className = "brand-logo";
  logo.src = branding.logo_url;
  logo.alt = `${branding.app_title} logo`;
  const brandText = el("div", { className: "brand-text" });
  brandText.append(el("strong", { className: "brand-title", text: branding.app_title }));
  if (currentUser) {
    const who = el("span", { className: "who", text: currentUser.email });
    brandText.append(who);
  } else if (branding.tagline) {
    brandText.append(el("span", { className: "brand-tagline", text: branding.tagline }));
  }
  brand.append(logo, brandText);
  const icons = el("div", { className: "icon-bar" });
  const installBtn = iconButton("Install app", "ghost icon", [
    "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
    "M7 10l5 5 5-5",
    "M12 15V3",
  ]);
  const updateInstallVisibility = (): void => {
    installBtn.hidden = installPrompt === null;
  };
  installBtn.addEventListener("click", () => {
    if (!installPrompt) {
      return;
    }
    const promptEvent = installPrompt;
    installPrompt = null;
    updateInstallVisibility();
    void promptEvent.prompt().catch(() => undefined);
  });
  updateInstallVisibility();
  syncInstallButton = updateInstallVisibility;
  icons.append(installBtn);
  if (currentUser) {
    root.classList.add("signed-in");
    const sidebar = el("aside", { className: "sidebar" });
    sidebar.id = "sidebar";
    const nav = el("nav");
    nav.append(navButton("Entries", "entries", view), navButton("Password", "password", view));
    if (currentUser.role === "admin") {
      nav.append(navButton("Admin", "admin", view), navButton("Branding", "branding", view));
    }
    sidebar.append(nav);
    const backdrop = el("button", { className: "backdrop", type: "button" });
    setButtonLabel(backdrop, "Close menu");
    const menu = iconButton("Menu", "ghost icon menu-toggle", ["M4 7h16", "M4 12h16", "M4 17h16"]);
    menu.setAttribute("aria-expanded", "false");
    menu.setAttribute("aria-controls", "sidebar");
    const syncDrawer = (open: boolean): void => {
      sidebar.toggleAttribute("inert", !open);
      sidebar.setAttribute("aria-hidden", open ? "false" : "true");
    };
    const setOpen = (open: boolean): void => {
      const wasOpen = root.classList.contains("nav-open");
      root.classList.toggle("nav-open", open);
      menu.setAttribute("aria-expanded", open ? "true" : "false");
      syncDrawer(open);
      if (open) {
        nav.querySelector("button")?.focus();
      } else if (wasOpen) {
        menu.focus();
      }
    };
    syncDrawer(false);
    menu.addEventListener("click", () => setOpen(!root.classList.contains("nav-open")));
    backdrop.addEventListener("click", () => setOpen(false));
    closeNav = () => setOpen(false);
    header.append(menu);
    root.append(sidebar, backdrop);
    const logout = iconButton("Sign out", "ghost icon", [
      "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4",
      "M16 17l5-5-5-5",
      "M21 12H9",
    ]);
    logout.addEventListener("click", () => {
      void api("/api/auth/logout", "POST")
        .catch(() => undefined)
        .finally(() => {
          currentUser = null;
          location.hash = "#/login";
          render();
        });
    });
    icons.append(logout);
  }
  icons.append(themeToggle());
  header.append(brand, icons);

  const main = el("main");
  main.className = view === "entries" || view === "admin" || view === "branding" ? "wide" : "narrow";
  root.append(header, main);
  if (branding.footer_text) {
    root.append(el("footer", { className: "app-footer", text: branding.footer_text }));
  }
  return main;
}

function navButton(text: string, view: View, active: View): HTMLButtonElement {
  const button = el("button", { text, type: "button", className: view === active ? "active" : "" });
  button.addEventListener("click", () => {
    location.hash = `#/${view}`;
    render();
  });
  return button;
}

function render(): void {
  const requested = location.hash.replace("#/", "") as View;
  if (!currentUser) {
    renderLogin();
    return;
  }
  if (requested === "password") {
    renderPassword();
    return;
  }
  if (requested === "admin" && currentUser.role === "admin") {
    renderAdmin();
    return;
  }
  if (requested === "branding" && currentUser.role === "admin") {
    renderBranding();
    return;
  }
  renderEntries();
}

function renderLogin(): void {
  const main = shell("login");
  const error = alertLine();
  const title = el("h1", { text: "Sign in" });
  const signInTab = el("button", { text: "Sign in", type: "button", className: "active" });
  const registerTab = el("button", { text: "Sign up", type: "button" });
  const tabs = el("div", { className: "tabs" });
  tabs.setAttribute("role", "tablist");
  signInTab.setAttribute("role", "tab");
  registerTab.setAttribute("role", "tab");
  signInTab.setAttribute("aria-selected", "true");
  registerTab.setAttribute("aria-selected", "false");
  tabs.append(signInTab, registerTab);

  const email = el("input", { type: "email", placeholder: "name@example.com" });
  email.autocomplete = "username";
  email.required = true;
  const password = el("input", { type: "password" });
  password.autocomplete = "current-password";
  password.required = true;
  password.minLength = 8;
  const submit = el("button", { text: "Sign in", type: "submit" });
  const remember = rememberMe();
  const form = el("form");
  form.append(field("Email", email), passwordField("Password", password), remember.label, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    void api<SessionUser>("/api/auth/login", "POST", {
      email: email.value,
      password: password.value,
      remember: remember.checked(),
    })
      .then((user) => {
        currentUser = user;
        location.hash = "#/entries";
        render();
      })
      .catch((reason: unknown) => {
        report(error, reason);
        submit.disabled = false;
      });
  });

  const regEmail = el("input", { type: "email", placeholder: "name@example.com" });
  regEmail.autocomplete = "username";
  regEmail.required = true;
  const regPassword = el("input", { type: "password" });
  regPassword.autocomplete = "new-password";
  regPassword.required = true;
  regPassword.minLength = 8;
  const regSubmit = el("button", { text: "Sign up", type: "submit" });
  const regRemember = rememberMe();
  const register = el("form");
  register.hidden = true;
  register.append(field("Email", regEmail), passwordField("Password", regPassword), regRemember.label, regSubmit);
  register.addEventListener("submit", (event) => {
    event.preventDefault();
    regSubmit.disabled = true;
    void api<SessionUser>("/api/auth/register", "POST", {
      email: regEmail.value,
      password: regPassword.value,
      remember: regRemember.checked(),
    })
      .then((user) => {
        currentUser = user;
        location.hash = "#/entries";
        render();
      })
      .catch((reason: unknown) => {
        report(error, reason);
        regSubmit.disabled = false;
      });
  });

  const show = (signingIn: boolean): void => {
    form.hidden = !signingIn;
    register.hidden = signingIn;
    signInTab.className = signingIn ? "active" : "";
    registerTab.className = signingIn ? "" : "active";
    signInTab.setAttribute("aria-selected", signingIn ? "true" : "false");
    registerTab.setAttribute("aria-selected", signingIn ? "false" : "true");
    title.textContent = signingIn ? "Sign in" : "Sign up";
    error.hidden = true;
  };
  signInTab.addEventListener("click", () => show(true));
  registerTab.addEventListener("click", () => show(false));

  const hero = el("div", { className: "login-brand" });
  const heroLogo = document.createElement("img");
  heroLogo.className = "login-logo";
  heroLogo.src = branding.logo_url;
  heroLogo.alt = `${branding.app_title} logo`;
  hero.append(heroLogo, el("h2", { text: branding.app_title }));
  if (branding.tagline) {
    hero.append(el("p", { text: branding.tagline }));
  }
  if (branding.description) {
    hero.append(el("p", { className: "muted", text: branding.description }));
  }

  main.append(hero, tabs, title, error, form, register);
}

function renderEntries(): void {
  const main = shell("entries");
  const error = alertLine();
  const list = el("div", { className: "groups" });
  const head = el("div", { className: "page-head" });
  const countdown = el("p", { className: "countdown", text: "Loading codes…" });
  const adding = addControls(error, () => load());
  const tools = el("div", { className: "head-tools" });
  tools.append(adding.actions, countdown);
  const search = el("input", { type: "search", className: "entry-search", placeholder: "Search name or platform" });
  search.setAttribute("aria-label", "Search by name or platform");
  search.autocomplete = "off";
  search.spellcheck = false;
  const searchLabel = el("label", { className: "search" });
  searchLabel.append(search);
  head.append(el("h1", { text: "Entries" }), searchLabel, tools);
  const emptySearch = el("p", { className: "muted", text: "No matching entries." });
  emptySearch.hidden = true;
  main.append(head, error, adding.panel, list, emptySearch);
  let appliedQuery = "";

  function setCategoryOpen(section: HTMLElement, open: boolean): void {
    section.classList.toggle("collapsed", !open);
    const panel = section.querySelector<HTMLElement>(".entries");
    const toggle = section.querySelector<HTMLButtonElement>(".category-toggle");
    if (panel) {
      panel.hidden = !open;
    }
    toggle?.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function applyFilter(forceExpand: boolean): void {
    const query = search.value.trim().toLowerCase();
    const expandMatches = query.length > 0 && (forceExpand || query !== appliedQuery);
    appliedQuery = query;
    const sections = Array.from(list.querySelectorAll<HTMLElement>("section.category"));
    let shown = 0;
    for (const section of sections) {
      let matches = 0;
      for (const card of Array.from(section.querySelectorAll<HTMLElement>("article"))) {
        const issuer = card.dataset.issuer ?? "";
        const account = card.dataset.account ?? "";
        const hit = query.length === 0 || `${issuer}: ${account}`.toLowerCase().includes(query);
        card.hidden = !hit;
        if (hit) {
          matches += 1;
        }
      }
      section.hidden = matches === 0;
      section.querySelector(".entries")?.classList.toggle("sort-locked", query.length > 0);
      shown += matches;
      if (query.length === 0) {
        setCategoryOpen(section, section.dataset.open === "true");
      } else if (expandMatches && matches > 0) {
        setCategoryOpen(section, true);
      }
    }
    emptySearch.hidden = sections.length === 0 || shown > 0 || query.length === 0;
  }

  search.addEventListener("input", () => applyFilter(false));

  function load(): void {
    const epoch = ++entriesEpoch;
    clearTimer();
    void readEntries<{ entries: TotpEntry[] }>("/api/totp", epoch)
      .then(async (body) => {
        if (!body || epoch !== entriesEpoch) {
          return;
        }
        rememberCategories(body.entries);
        list.replaceChildren();
        emptySearch.hidden = true;
        if (body.entries.length === 0) {
          countdown.hidden = true;
          list.append(el("p", { className: "muted", text: "No entries yet." }));
          return;
        }
        countdown.hidden = false;
        const grouped = new Map<string, TotpEntry[]>();
        for (const entry of body.entries) {
          const name = entry.category || "General";
          const bucket = grouped.get(name) ?? [];
          bucket.push(entry);
          grouped.set(name, bucket);
        }
        const cards: Array<{ code: HTMLElement; root: HTMLElement; bar: HTMLElement }> = [];
        let categoryIndex = 0;
        for (const name of [...grouped.keys()].sort((left, right) => left.localeCompare(right))) {
          const section = el("section", { className: "category collapsed" });
          section.dataset.open = "false";
          const heading = el("div", { className: "category-head" });
          const panelId = `category-panel-${categoryIndex}`;
          categoryIndex += 1;
          const total = (grouped.get(name) ?? []).length;
          const toggle = el("button", { type: "button", className: "category-toggle" });
          toggle.setAttribute("aria-expanded", "false");
          toggle.setAttribute("aria-controls", panelId);
          toggle.setAttribute("aria-label", `${name}, ${total} ${total === 1 ? "key" : "keys"}`);
          const count = el("span", { className: "category-count", text: String(total) });
          count.title = total === 1 ? "1 key" : `${total} keys`;
          toggle.append(svgIcon(["M6 9l6 6 6-6"]), el("span", { className: "category-name", text: name }), count);
          toggle.addEventListener("click", () => {
            const panel = section.querySelector<HTMLElement>(".entries");
            const next = panel?.hidden !== false;
            section.dataset.open = next ? "true" : "false";
            setCategoryOpen(section, next);
          });
          const title = el("h2");
          title.append(toggle);
          const preview = iconButton("Preview QR", "ghost icon", [
            "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z",
            "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
          ]);
          const download = iconButton("Download QR", "ghost icon", [
            "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
            "M7 10l5 5 5-5",
            "M12 15V3",
          ]);
          preview.addEventListener("click", () => {
            void showCategoryQr(name, error, false);
          });
          download.addEventListener("click", () => {
            void showCategoryQr(name, error, true);
          });
          const actions = el("div", { className: "category-actions" });
          actions.append(preview, download);
          heading.append(title, actions);
          const grid = el("div", { className: "entries" });
          grid.id = panelId;
          grid.hidden = true;
          const groupCards = (grouped.get(name) ?? []).map((entry) =>
            entryCard(entry, error, () => load(), () => applyFilter(false)),
          );
          grid.append(...groupCards.map((card) => card.root));
          enableCardSort(grid, name, error, () => search.value.trim().length === 0);
          cards.push(...groupCards);
          section.append(heading, grid);
          list.append(section);
        }
        applyFilter(true);
        try {
          await refresh(cards, countdown, error, epoch);
        } catch (reason) {
          if (epoch !== entriesEpoch) {
            return;
          }
          report(error, reason);
          if (!(reason instanceof ApiError && reason.status === 401)) {
            startCountdown(cards, countdown, 5, error, epoch);
          }
        }
      })
      .catch((reason: unknown) => {
        if (epoch === entriesEpoch) {
          report(error, reason);
        }
      });
  }

  load();
}

function accountLabel(
  entry: TotpEntry,
  error: HTMLParagraphElement,
  onLabeled: () => void,
): HTMLHeadingElement {
  const label = el("h2", { className: "label" });
  const issuer = el("span", { className: "issuer", text: `${entry.issuer}:` });
  const accountBtn = el("button", { className: "account", type: "button", text: entry.account_name });
  const showName = (name: string): void => {
    entry.account_name = name;
    accountBtn.textContent = name;
    accountBtn.title = name;
    accountBtn.setAttribute("aria-label", `Edit name, ${name}`);
    const card = accountBtn.closest("article");
    if (card instanceof HTMLElement) {
      card.dataset.account = name;
    }
  };
  showName(entry.account_name);
  label.append(issuer, accountBtn);

  let editor: HTMLInputElement | null = null;
  let saving = false;

  accountBtn.addEventListener("click", () => {
    if (saving || editor) {
      return;
    }
    const input = el("input", { type: "text", className: "account" });
    input.value = entry.account_name;
    input.maxLength = 64;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Account name");
    editor = input;
    accountBtn.replaceWith(input);
    input.focus();
    input.select();

    const finish = (save: boolean): void => {
      if (editor !== input) {
        return;
      }
      editor = null;
      const next = input.value.trim();
      input.replaceWith(accountBtn);
      if (!save || next === entry.account_name) {
        return;
      }
      if (next.length === 0) {
        showError(error, new ApiError(0, "Account name is required and must be at most 64 characters."));
        return;
      }
      saving = true;
      accountBtn.disabled = true;
      void api<TotpEntry>(`/api/totp/${entry.id}`, "PATCH", { account_name: next })
        .then((saved) => {
          showName(saved.account_name);
          issuer.textContent = `${saved.issuer}:`;
          const card = accountBtn.closest("article");
          if (card instanceof HTMLElement) {
            card.dataset.issuer = saved.issuer;
          }
          error.hidden = true;
          onLabeled();
        })
        .catch((reason: unknown) => report(error, reason))
        .finally(() => {
          saving = false;
          accountBtn.disabled = false;
        });
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
  });

  return label;
}

function entryCard(
  entry: TotpEntry,
  error: HTMLParagraphElement,
  onChanged: () => void,
  onLabeled: () => void,
): {
  root: HTMLElement;
  code: HTMLElement;
  bar: HTMLElement;
} {
  const root = el("article");
  root.dataset.id = String(entry.id);
  root.dataset.issuer = entry.issuer;
  root.dataset.account = entry.account_name;
  const code = el("button", { className: "code", type: "button", text: "------" });
  code.title = "Copy code";
  code.setAttribute("aria-label", "Copy code");
  code.addEventListener("click", () => copyCode(code));
  const bar = el("span");
  const meter = el("div", { className: "meter" });
  meter.append(bar);
  const label = accountLabel(entry, error, onLabeled);
  const menu = kebab([
    {
      label: "Copy",
      onSelect: () => copyCode(code),
    },
    {
      label: "Preview QR",
      onSelect: () => {
        void showEntryQr(entry, error, false);
      },
    },
    {
      label: "Download QR",
      onSelect: () => {
        void showEntryQr(entry, error, true);
      },
    },
    {
      label: "Category",
      onSelect: () => editCategory(entry, error, onChanged),
    },
    {
      label: "Delete",
      danger: true,
      onSelect: () => {
        if (!window.confirm(`Delete ${entry.issuer}?`)) {
          return;
        }
        void api(`/api/totp/${entry.id}`, "DELETE")
          .then(() => render())
          .catch((reason: unknown) => report(error, reason));
      },
    },
  ]);
  const handle = el("button", { type: "button", className: "drag" });
  handle.append(
    svgIcon([
      "M9 7h.01",
      "M9 12h.01",
      "M9 17h.01",
      "M15 7h.01",
      "M15 12h.01",
      "M15 17h.01",
    ]),
  );
  handle.title = "Drag to reorder";
  handle.setAttribute("aria-label", "Drag to reorder");
  const top = el("div", { className: "card-top" });
  top.append(handle, label, menu);
  root.append(top, code, meter);
  return { root, code, bar };
}

type CardDrag = {
  grid: HTMLElement;
  card: HTMLElement;
  pointer: number;
  order: string;
  error: HTMLParagraphElement;
};

let cardDrag: CardDrag | null = null;

function orderOf(grid: HTMLElement): string {
  return Array.from(grid.querySelectorAll<HTMLElement>("article"))
    .map((card) => card.dataset.id ?? "")
    .join(",");
}

function placeCard(grid: HTMLElement, card: HTMLElement, x: number, y: number): void {
  const others = Array.from(grid.querySelectorAll<HTMLElement>("article")).filter(
    (item) => item !== card && !item.hidden,
  );
  let target: HTMLElement | null = null;
  let best = Number.POSITIVE_INFINITY;
  for (const item of others) {
    const box = item.getBoundingClientRect();
    const dx = x - (box.left + box.width / 2);
    const dy = y - (box.top + box.height / 2);
    const distance = dx * dx + dy * dy;
    if (distance < best) {
      best = distance;
      target = item;
    }
  }
  if (!target) {
    return;
  }
  const box = target.getBoundingClientRect();
  const horizontal = Math.abs(x - (box.left + box.width / 2)) > Math.abs(y - (box.top + box.height / 2));
  const after = horizontal ? x > box.left + box.width / 2 : y > box.top + box.height / 2;
  const next = after ? target.nextElementSibling : target;
  if (next !== card) {
    grid.insertBefore(card, next);
  }
}

function finishCardDrag(): void {
  const drag = cardDrag;
  cardDrag = null;
  if (!drag) {
    return;
  }
  drag.card.classList.remove("dragging");
  if (!drag.card.isConnected || orderOf(drag.grid) === drag.order) {
    return;
  }
  const ids = orderOf(drag.grid)
    .split(",")
    .map((id) => Number(id));
  const category = drag.grid.dataset.category ?? "";
  void api("/api/totp/order", "POST", { category, ids }).catch((reason: unknown) => {
    report(drag.error, reason);
    render();
  });
}

function onCardDragMove(event: PointerEvent): void {
  const drag = cardDrag;
  if (!drag || event.pointerId !== drag.pointer) {
    return;
  }
  if (!drag.card.isConnected) {
    cardDrag = null;
    return;
  }
  event.preventDefault();
  placeCard(drag.grid, drag.card, event.clientX, event.clientY);
}

function onCardDragEnd(event: PointerEvent): void {
  if (!cardDrag || event.pointerId !== cardDrag.pointer) {
    return;
  }
  finishCardDrag();
}

let cardSortReady = false;

function enableCardSort(grid: HTMLElement, category: string, error: HTMLParagraphElement, canSort: () => boolean): void {
  grid.dataset.category = category;
  if (!cardSortReady) {
    cardSortReady = true;
    document.addEventListener("pointermove", onCardDragMove);
    document.addEventListener("pointerup", onCardDragEnd);
    document.addEventListener("pointercancel", onCardDragEnd);
  }
  for (const card of Array.from(grid.querySelectorAll<HTMLElement>("article"))) {
    const handle = card.querySelector<HTMLElement>(".drag");
    if (!handle) {
      continue;
    }
    handle.addEventListener("pointerdown", (event) => {
      if (!canSort() || event.button !== 0 || cardDrag) {
        return;
      }
      event.preventDefault();
      cardDrag = { grid, card, pointer: event.pointerId, order: orderOf(grid), error };
      card.classList.add("dragging");
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Document listeners still receive the move and release.
      }
    });
  }
}

function editCategory(entry: TotpEntry, error: HTMLParagraphElement, onChanged: () => void): void {
  document.querySelector(".overlay")?.remove();
  const overlay = el("div", { className: "overlay" });
  const dialog = el("div", { className: "dialog" });
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Category");
  const input = el("input", { type: "text" });
  input.value = entry.category;
  input.maxLength = 32;
  input.autocomplete = "off";
  const save = el("button", { text: "Save", type: "button" });
  const cancel = el("button", { text: "Cancel", type: "button", className: "ghost" });
  const close = (): void => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      close();
    }
  };
  cancel.addEventListener("click", close);
  overlay.addEventListener("click", close);
  dialog.addEventListener("click", (event) => event.stopPropagation());
  save.addEventListener("click", () => {
    save.disabled = true;
    void api<TotpEntry>(`/api/totp/${entry.id}`, "PATCH", { category: input.value.trim() })
      .then(() => {
        close();
        onChanged();
      })
      .catch((reason: unknown) => {
        report(error, reason);
        save.disabled = false;
      });
  });
  const actions = el("div", { className: "dialog-actions" });
  actions.append(save, cancel);
  dialog.append(el("h2", { text: "Category" }), categoryField(input), actions);
  overlay.append(dialog);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
  input.focus();
}

async function showCategoryQr(category: string, error: HTMLParagraphElement, downloadOnly: boolean): Promise<void> {
  try {
    const body = await api<{ entries: CategoryQr[] }>(`/api/totp/qrs?category=${encodeURIComponent(category)}`);
    if (body.entries.length === 0) {
      showError(error, new ApiError(0, "This category has no entries."));
      return;
    }
    const uris = migrationUris(
      body.entries.map((item) => ({
        issuer: item.issuer,
        account_name: item.account_name,
        secret: secretFromUri(item.uri),
      })),
    );
    if (uris.length === 0) {
      showError(error, new ApiError(0, "This category could not be exported."));
      return;
    }
    const images = await Promise.all(
      uris.map((uri) =>
        QRCode.toDataURL(uri, { margin: 2, width: 420, errorCorrectionLevel: "L" }),
      ),
    );
    if (downloadOnly) {
      saveCategoryImages(category, images);
      return;
    }
    openCategoryPreview(category, images, body.entries.length);
  } catch (reason) {
    report(error, reason);
  }
}

function secretFromUri(uri: string): string {
  const query = uri.slice(uri.indexOf("?") + 1);
  return new URLSearchParams(query).get("secret") ?? "";
}

function openCategoryPreview(category: string, images: string[], count: number): void {
  document.querySelector(".overlay")?.remove();
  const overlay = el("div", { className: "overlay" });
  const dialog = el("div", { className: images.length > 1 ? "dialog sheet" : "dialog" });
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", `QR code for ${category}`);
  const note = el("p", {
    className: "muted",
    text:
      images.length === 1
        ? `${count} accounts in one QR code.`
        : `${count} accounts across ${images.length} QR codes.`,
  });
  const grid = el("div", { className: images.length > 1 ? "qr-grid" : "" });
  images.forEach((src, index) => {
    const image = document.createElement("img");
    image.className = "migration";
    image.src = src;
    image.alt =
      images.length === 1
        ? `QR code for ${category}`
        : `QR code ${index + 1} of ${images.length} for ${category}`;
    grid.append(image);
  });
  const download = el("button", { text: "Download", type: "button" });
  download.addEventListener("click", () => saveCategoryImages(category, images));
  const closeButton = el("button", { text: "Close", type: "button", className: "ghost" });
  const close = (): void => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      close();
    }
  };
  closeButton.addEventListener("click", close);
  overlay.addEventListener("click", close);
  dialog.addEventListener("click", (event) => event.stopPropagation());
  const actions = el("div", { className: "dialog-actions" });
  actions.append(download, closeButton);
  dialog.append(el("h2", { text: category }), note, grid, actions);
  overlay.append(dialog);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
}

function saveCategoryImages(category: string, images: string[]): void {
  const safe = category.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "category";
  if (images.length === 1) {
    saveImage(images[0], `${safe}.png`);
    return;
  }
  const files = images.map((image, index) => ({
    name: `${safe}-${index + 1}.png`,
    data: dataUrlBytes(image),
  }));
  const url = URL.createObjectURL(zipStore(files));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safe}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function showEntryQr(entry: TotpEntry, error: HTMLParagraphElement, downloadOnly: boolean): Promise<void> {
  try {
    const body = await api<{ uri: string }>(`/api/totp/${entry.id}/qr`);
    const image = await QRCode.toDataURL(body.uri, {
      margin: 1,
      width: 320,
      errorCorrectionLevel: "M",
    });
    if (downloadOnly) {
      saveQr(image, entry.issuer, entry.account_name);
      return;
    }
    openQrPreview(entry.issuer, entry.account_name, image);
  } catch (reason) {
    report(error, reason);
  }
}

function openQrPreview(issuer: string, account: string, imageUrl: string): void {
  document.querySelector(".overlay")?.remove();
  const overlay = el("div", { className: "overlay" });
  const dialog = el("div", { className: "dialog" });
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", `QR code for ${issuer}`);
  const image = document.createElement("img");
  image.src = imageUrl;
  image.alt = `QR code for ${issuer}`;
  const download = el("button", { text: "Download", type: "button" });
  download.addEventListener("click", () => saveQr(imageUrl, issuer, account));
  const close = el("button", { text: "Close", type: "button", className: "ghost" });
  const closePreview = (): void => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      closePreview();
    }
  };
  close.addEventListener("click", closePreview);
  overlay.addEventListener("click", closePreview);
  dialog.addEventListener("click", (event) => event.stopPropagation());
  const actions = el("div", { className: "dialog-actions" });
  actions.append(download, close);
  dialog.append(el("h2", { text: `${issuer}: ${account}` }), image, actions);
  overlay.append(dialog);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
}

function saveImage(imageUrl: string, filename: string): void {
  const link = document.createElement("a");
  link.href = imageUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}

function saveQr(imageUrl: string, issuer: string, account: string): void {
  const link = document.createElement("a");
  link.href = imageUrl;
  link.download = qrFileName(issuer, account);
  document.body.append(link);
  link.click();
  link.remove();
}

function qrFileName(issuer: string, account: string): string {
  const name = `${issuer}-${account}.png`.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-");
  return name === ".png" ? "totp.png" : name;
}

function copyCode(code: HTMLElement): void {
  const raw = code.dataset.code ?? "";
  if (raw.length === 0) {
    return;
  }
  void navigator.clipboard.writeText(raw).then(
    () => showCopyState(code, "Copied", true),
    () => showCopyState(code, "Copy failed", false),
  );
}

function showCopyState(code: HTMLElement, label: string, ok: boolean): void {
  code.classList.toggle("copied", ok);
  code.classList.toggle("copy-failed", !ok);
  code.setAttribute("aria-label", label);
  window.setTimeout(() => {
    code.classList.remove("copied", "copy-failed");
    code.setAttribute("aria-label", "Copy code");
  }, 1200);
}

function kebab(items: Array<{ label: string; danger?: boolean; onSelect: () => void }>): HTMLElement {
  const wrap = el("div", { className: "kebab" });
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost icon";
  button.setAttribute("aria-label", "Actions");
  button.setAttribute("aria-expanded", "false");
  button.append(dotsIcon());
  const menu = el("div", { className: "kebab-menu" });
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  const close = (): void => {
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (closeMenu === close) {
      closeMenu = null;
    }
  };
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const willOpen = menu.hidden;
    closeOpenMenu();
    if (!willOpen) {
      return;
    }
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    closeMenu = close;
  });
  menu.addEventListener("click", (event) => event.stopPropagation());
  for (const item of items) {
    const row = el("button", { text: item.label, type: "button", className: item.danger ? "menu-danger" : "" });
    row.setAttribute("role", "menuitem");
    row.addEventListener("click", () => {
      close();
      item.onSelect();
    });
    menu.append(row);
  }
  wrap.append(button, menu);
  return wrap;
}

function dotsIcon(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const cy of ["6", "12", "18"]) {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", cy);
    circle.setAttribute("r", "1.5");
    circle.setAttribute("fill", "currentColor");
    svg.append(circle);
  }
  return svg;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function readEntries<T>(path: string, epoch: number): Promise<T | null> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (epoch !== entriesEpoch) {
      return null;
    }
    try {
      return await api<T>(path);
    } catch (reason) {
      last = reason;
      const retry = reason instanceof ApiError && reason.status === 0 && attempt < 2;
      if (!retry) {
        throw reason;
      }
      await wait(350 * (attempt + 1));
    }
  }
  throw last;
}

async function refresh(
  cards: Array<{ code: HTMLElement; root: HTMLElement; bar: HTMLElement }>,
  countdown: HTMLParagraphElement,
  error: HTMLParagraphElement,
  epoch: number,
): Promise<void> {
  const body = await readEntries<{
    entries: Array<{ id: number; code: string; seconds_remaining: number }>;
  }>("/api/totp/codes", epoch);
  if (!body || epoch !== entriesEpoch) {
    return;
  }
  const byId = new Map(body.entries.map((item) => [String(item.id), item]));
  let remaining = 30;
  for (const card of cards) {
    const item = byId.get(card.root.dataset.id ?? "");
    if (!item) {
      continue;
    }
    const code = item.code;
    card.code.dataset.code = code;
    card.code.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
    remaining = item.seconds_remaining;
  }
  error.hidden = true;
  startCountdown(cards, countdown, remaining, error, epoch);
}

function startCountdown(
  cards: Array<{ code: HTMLElement; root: HTMLElement; bar: HTMLElement }>,
  countdown: HTMLParagraphElement,
  seconds: number,
  error: HTMLParagraphElement,
  epoch: number,
): void {
  clearTimer();
  paintCountdown(cards, countdown, seconds);
  timer = window.setInterval(() => {
    if (epoch !== entriesEpoch) {
      clearTimer();
      return;
    }
    const next = Number(countdown.dataset.remaining ?? "0") - 1;
    if (next <= 0) {
      clearTimer();
      countdown.textContent = "Refreshing codes…";
      void refresh(cards, countdown, error, epoch).catch((reason: unknown) => {
        if (epoch !== entriesEpoch) {
          return;
        }
        report(error, reason);
        if (reason instanceof ApiError && reason.status === 401) {
          return;
        }
        startCountdown(cards, countdown, 5, error, epoch);
      });
      return;
    }
    paintCountdown(cards, countdown, next);
  }, 1000);
}

function paintCountdown(
  cards: Array<{ bar: HTMLElement }>,
  countdown: HTMLParagraphElement,
  remaining: number,
): void {
  const safe = Math.max(0, Math.min(30, remaining));
  countdown.dataset.remaining = String(safe);
  countdown.textContent = `${safe}s left`;
  const width = `${(safe / 30) * 100}%`;
  for (const card of cards) {
    card.bar.style.width = width;
  }
}

function addControls(
  error: HTMLParagraphElement,
  onAdded: () => void,
): { actions: HTMLDivElement; panel: HTMLDivElement } {
  const camera = iconButton("Scan QR", "ghost icon", [
    "M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z",
    "M15 13a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  ]);
  const manual = iconButton("Add manually", "ghost icon", [
    "M12 20h9",
    "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z",
  ]);
  const actions = el("div", { className: "icon-bar" });
  actions.append(camera, manual);
  const mode = el("select");
  const secretOption = el("option", { text: "Secret Base32" });
  secretOption.value = "secret";
  const uriOption = el("option", { text: "URI otpauth" });
  uriOption.value = "uri";
  mode.append(secretOption, uriOption);

  const issuer = el("input", { type: "text", placeholder: "GitHub" });
  issuer.required = true;
  issuer.maxLength = 64;
  const account = el("input", { type: "text", placeholder: "name" });
  account.required = true;
  account.maxLength = 64;
  const secret = el("input", { type: "text", placeholder: "BASE32" });
  secret.required = true;
  secret.autocomplete = "off";
  secret.spellcheck = false;
  const uri = el("textarea", { placeholder: "otpauth://totp/..." });
  uri.required = false;
  const issuerField = field("Issuer", issuer);
  const accountField = field("Account name", account);
  const secretField = field("Secret", secret);
  const uriField = field("URI", uri);
  uriField.hidden = true;

  mode.addEventListener("change", () => {
    const useUri = mode.value === "uri";
    issuerField.hidden = useUri;
    accountField.hidden = useUri;
    secretField.hidden = useUri;
    uriField.hidden = !useUri;
    issuer.required = !useUri;
    account.required = !useUri;
    secret.required = !useUri;
    uri.required = useUri;
  });

  const idleStatus = "Point the camera at the QR code. The entry is saved automatically.";
  const scanStatus = el("p", { className: "muted", text: idleStatus });
  const video = el("video", { className: "preview" });
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  const scanBox = el("div", { className: "scan-box" });
  scanBox.append(video, scanStatus);

  const category = el("input", { type: "text", placeholder: "General" });
  category.maxLength = 32;
  category.autocomplete = "off";
  const chosenCategory = (): string => category.value.trim();

  const submit = el("button", { text: "Add", type: "submit" });
  const form = el("form", { className: "entry-form" });
  form.append(field("Method", mode), issuerField, accountField, secretField, uriField, submit);

  const panel = el("div", { className: "add-panel" });
  panel.hidden = true;
  panel.append(categoryField(category), scanBox, form);

  type AddMode = "camera" | "manual";
  let open: AddMode | null = null;
  let saving = false;

  const setBusy = (busy: boolean): void => {
    camera.disabled = busy;
    manual.disabled = busy;
    submit.disabled = busy;
  };

  const markOpen = (next: AddMode | null): void => {
    camera.classList.toggle("active", next === "camera");
    manual.classList.toggle("active", next === "manual");
    camera.setAttribute("aria-pressed", next === "camera" ? "true" : "false");
    manual.setAttribute("aria-pressed", next === "manual" ? "true" : "false");
  };

  const close = (): void => {
    stopQrScan();
    open = null;
    panel.hidden = true;
    scanBox.hidden = true;
    form.hidden = true;
    markOpen(null);
  };

  const beginScan = (): void => {
    scanStatus.textContent = idleStatus;
    startQrScan(video, {
      onCode: (entries) => {
        if (saving || open !== "camera") {
          return;
        }
        saving = true;
        setBusy(true);
        scanStatus.textContent = "Saving the entry…";
        void saveScanned(entries, chosenCategory())
          .then((saved) => {
            if (saved.failure) {
              report(error, saved.failure);
            }
            if (saved.count > 0) {
              close();
              onAdded();
            } else if (open === "camera") {
              beginScan();
            }
          })
          .catch((reason: unknown) => {
            report(error, reason);
            if (open === "camera") {
              beginScan();
            }
          })
          .finally(() => {
            saving = false;
            setBusy(false);
          });
      },
      onReject: (message) => {
        scanStatus.textContent = message;
      },
      onError: (message) => {
        scanStatus.textContent = message;
        showError(error, new ApiError(0, message));
      },
    });
  };

  camera.addEventListener("click", () => {
    if (saving) {
      return;
    }
    if (open === "camera") {
      close();
      return;
    }
    error.hidden = true;
    stopQrScan();
    open = "camera";
    panel.hidden = false;
    scanBox.hidden = false;
    form.hidden = true;
    markOpen("camera");
    beginScan();
  });

  manual.addEventListener("click", () => {
    if (saving) {
      return;
    }
    if (open === "manual") {
      close();
      return;
    }
    error.hidden = true;
    stopQrScan();
    open = "manual";
    panel.hidden = false;
    scanBox.hidden = true;
    form.hidden = false;
    markOpen("manual");
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    setBusy(true);
    const payload =
      mode.value === "uri"
        ? { uri: uri.value, category: chosenCategory() }
        : {
            issuer: issuer.value,
            account_name: account.value,
            secret: secret.value,
            category: chosenCategory(),
          };
    void api("/api/totp", "POST", payload)
      .then(() => {
        form.reset();
        mode.value = "secret";
        mode.dispatchEvent(new Event("change"));
        close();
        onAdded();
      })
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        setBusy(false);
      });
  });

  markOpen(null);
  return { actions, panel };
}

async function saveScanned(
  entries: ScanEntry[],
  category: string,
): Promise<{ count: number; failure: unknown }> {
  let count = 0;
  let failure: unknown = null;
  for (const entry of entries) {
    try {
      await api("/api/totp", "POST", { ...entry, category });
      count += 1;
    } catch (reason) {
      failure = reason;
    }
  }
  if (count === 0 && failure) {
    throw failure;
  }
  return { count, failure };
}

function renderPassword(): void {
  const main = shell("password");
  const error = alertLine();
  const ok = el("p", { className: "ok", text: "Password updated." });
  ok.hidden = true;
  const oldPassword = el("input", { type: "password" });
  oldPassword.autocomplete = "current-password";
  oldPassword.required = true;
  const newPassword = el("input", { type: "password" });
  newPassword.autocomplete = "new-password";
  newPassword.required = true;
  newPassword.minLength = 8;
  const submit = el("button", { text: "Save", type: "submit" });
  const form = el("form");
  form.append(passwordField("Current password", oldPassword), passwordField("New password", newPassword), submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    ok.hidden = true;
    void api("/api/auth/password", "POST", {
      old_password: oldPassword.value,
      new_password: newPassword.value,
    })
      .then(() => {
        form.reset();
        ok.hidden = false;
      })
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        submit.disabled = false;
      });
  });
  main.append(el("h1", { text: "Change password" }), error, ok, form);
}

function renderAdmin(): void {
  const main = shell("admin");
  const error = alertLine();
  const wrap = el("div", { className: "table-wrap" });
  const download = el("button", { text: "Download database", type: "button" });
  download.addEventListener("click", () => {
    download.disabled = true;
    void downloadExport()
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        download.disabled = false;
      });
  });
  main.append(el("h1", { text: "Users" }), error, download, wrap);

  void api<{ users: AdminUser[] }>("/api/admin/users")
    .then((body) => {
      if (body.users.length === 0) {
        wrap.append(el("p", { className: "muted", text: "No users." }));
        return;
      }
      const table = document.createElement("table");
      const head = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const label of ["Email", "Role", "Status", "Created", "Action"]) {
        const cell = document.createElement("th");
        cell.textContent = label;
        headRow.append(cell);
      }
      head.append(headRow);
      const tableBody = document.createElement("tbody");
      for (const user of body.users) {
        tableBody.append(userRow(user, error));
      }
      table.append(head, tableBody);
      wrap.append(table);
    })
    .catch((reason: unknown) => report(error, reason));
}

function userRow(user: AdminUser, error: HTMLParagraphElement): HTMLTableRowElement {
  const row = document.createElement("tr");
  const fields: Array<[string, string]> = [
    ["Email", user.email],
    ["Role", user.role],
    ["Status", user.disabled ? "disabled" : "active"],
    ["Created", `${user.created_at} UTC`],
  ];
  for (const [label, value] of fields) {
    const cell = document.createElement("td");
    cell.dataset.label = label;
    cell.textContent = value;
    row.append(cell);
  }
  const action = document.createElement("td");
  action.dataset.label = "Action";
  if (currentUser && user.id !== currentUser.id) {
    const button = el("button", {
      text: user.disabled ? "Enable" : "Disable",
      type: "button",
      className: user.disabled ? "" : "danger",
    });
    button.addEventListener("click", () => {
      const command = user.disabled ? "enable" : "disable";
      button.disabled = true;
      void api(`/api/admin/users/${user.id}/${command}`, "POST")
        .then(() => render())
        .catch((reason: unknown) => {
          report(error, reason);
          button.disabled = false;
        });
    });
    action.append(button);
  }
  row.append(action);
  return row;
}

function colorField(labelText: string, initialValue: string): {
  node: HTMLLabelElement;
  getValue: () => string;
} {
  const picker = el("input", { type: "color" });
  picker.value = /^#[0-9a-f]{6}$/i.test(initialValue) ? initialValue : "#1f8f66";
  const hex = el("input", { type: "text", placeholder: "#1f8f66" });
  hex.value = picker.value;
  hex.maxLength = 7;
  hex.required = true;
  hex.spellcheck = false;
  picker.addEventListener("input", () => {
    hex.value = picker.value;
  });
  hex.addEventListener("input", () => {
    if (/^#[0-9a-f]{6}$/i.test(hex.value.trim())) {
      picker.value = hex.value.trim();
    }
  });
  const wrap = el("div", { className: "color-input" });
  wrap.append(picker, hex);
  const label = el("label");
  label.append(document.createTextNode(labelText), wrap);
  return { node: label, getValue: () => hex.value.trim() };
}

function renderBranding(): void {
  const main = shell("branding");
  const error = alertLine();
  const ok = el("p", { className: "ok" });
  ok.hidden = true;
  const showOk = (message: string): void => {
    error.hidden = true;
    ok.textContent = message;
    ok.hidden = false;
  };

  const grid = el("div", { className: "branding-grid" });

  // Metadata & Colors Form
  const form = el("form");
  const appTitle = el("input", { type: "text", placeholder: "Authenticator" });
  appTitle.value = branding.app_title;
  appTitle.maxLength = 64;
  appTitle.required = true;

  const shortTitle = el("input", { type: "text", placeholder: "Authenticator" });
  shortTitle.value = branding.short_title;
  shortTitle.maxLength = 32;
  shortTitle.required = true;

  const tagline = el("input", { type: "text", placeholder: "Secure 2FA codes" });
  tagline.value = branding.tagline;
  tagline.maxLength = 120;

  const description = el("textarea", { placeholder: "Self-hosted two-factor authentication app." });
  description.value = branding.description;
  description.maxLength = 240;

  const lang = el("input", { type: "text", placeholder: "en" });
  lang.value = branding.lang;
  lang.maxLength = 16;
  lang.required = true;

  const footerText = el("input", { type: "text", placeholder: "Optional footer note" });
  footerText.value = branding.footer_text;
  footerText.maxLength = 160;

  const accentDark = colorField("Accent color (Dark)", branding.accent_color);
  const accentLight = colorField("Accent color (Light)", branding.accent_color_light);
  const bgDark = colorField("Background color (Dark)", branding.bg_color);
  const bgLight = colorField("Background color (Light)", branding.bg_color_light);

  const colorRow1 = el("div", { className: "color-row" });
  colorRow1.append(accentDark.node, accentLight.node);
  const colorRow2 = el("div", { className: "color-row" });
  colorRow2.append(bgDark.node, bgLight.node);

  const preview = el("div", { className: "theme-preview-box" });
  preview.append(
    el("span", { className: "sample-code", text: "482 910" }),
    el("span", { className: "sample-btn", text: "Primary button" }),
  );

  const saveBtn = el("button", { text: "Save branding", type: "submit" });
  form.append(
    el("h2", { text: "Identity & theme" }),
    field("App title", appTitle),
    field("Short title (PWA home screen)", shortTitle),
    field("Tagline", tagline),
    field("Description (SEO & PWA manifest)", description),
    field("Language code (e.g. en, id)", lang),
    field("Footer text", footerText),
    colorRow1,
    colorRow2,
    preview,
    saveBtn,
  );

  // Assets Column (Logo -> WebP, Favicon -> ICO)
  const assets = el("div");

  // Logo card
  const logoCard = el("div", { className: "asset-card" });
  const logoPreviewWrap = el("div", { className: "asset-preview" });
  const logoImg = document.createElement("img");
  logoImg.className = "logo-preview";
  logoImg.src = branding.logo_url;
  logoImg.alt = "Current logo";
  const logoMeta = el("div", { className: "asset-meta" });
  logoMeta.append(
    el("strong", { text: branding.has_logo ? "Custom WebP logo active" : "Default logo active" }),
    el("span", { text: "Accepts PNG, JPG, or WebP (max 4 MB). Converted to WebP + PWA 192/512/180 PNG." }),
  );
  logoPreviewWrap.append(logoImg, logoMeta);

  const logoInput = el("input", { type: "file" });
  logoInput.accept = "image/png,image/jpeg,image/webp";
  const alsoFavicon = el("input", { type: "checkbox" });
  const alsoFaviconLabel = el("label", { className: "check" });
  alsoFaviconLabel.append(alsoFavicon, document.createTextNode("Also generate favicon (.ico) from this logo"));

  const logoUploadBtn = el("button", { text: "Upload logo", type: "button" });
  const logoRemoveBtn = el("button", { text: "Reset logo", type: "button", className: "ghost" });
  logoRemoveBtn.disabled = !branding.has_logo;

  logoUploadBtn.addEventListener("click", () => {
    const file = logoInput.files?.[0];
    if (!file) {
      showError(error, new ApiError(0, "Select a PNG, JPG, or WebP file first."));
      return;
    }
    logoUploadBtn.disabled = true;
    logoRemoveBtn.disabled = true;
    ok.hidden = true;
    void uploadBrandingImage("logo", file)
      .then(async (updated) => {
        if (alsoFavicon.checked) {
          return uploadBrandingImage("favicon", file);
        }
        return updated;
      })
      .then((updated) => {
        setBranding(updated, true);
        renderBranding();
        const notice = document.querySelector<HTMLParagraphElement>(".ok");
        if (notice) {
          notice.textContent = alsoFavicon.checked
            ? "Logo converted to WebP and favicon converted to ICO."
            : "Logo converted to WebP and PWA icons updated.";
          notice.hidden = false;
        }
      })
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        logoUploadBtn.disabled = false;
        logoRemoveBtn.disabled = !branding.has_logo;
      });
  });

  logoRemoveBtn.addEventListener("click", () => {
    logoRemoveBtn.disabled = true;
    void api<Branding>("/api/admin/branding/logo", "DELETE")
      .then((updated) => {
        setBranding(updated, true);
        renderBranding();
        const notice = document.querySelector<HTMLParagraphElement>(".ok");
        if (notice) {
          notice.textContent = "Logo reset to default.";
          notice.hidden = false;
        }
      })
      .catch((reason: unknown) => {
        report(error, reason);
        logoRemoveBtn.disabled = !branding.has_logo;
      });
  });

  const logoActions = el("div", { className: "asset-actions" });
  logoActions.append(logoUploadBtn, logoRemoveBtn);
  logoCard.append(el("h2", { text: "Logo (WebP)" }), logoPreviewWrap, logoInput, alsoFaviconLabel, logoActions);

  // Favicon card
  const favCard = el("div", { className: "asset-card" });
  const favPreviewWrap = el("div", { className: "asset-preview" });
  const favImg = document.createElement("img");
  favImg.className = "favicon-preview";
  favImg.src = branding.favicon_url;
  favImg.alt = "Current favicon";
  const favMeta = el("div", { className: "asset-meta" });
  favMeta.append(
    el("strong", { text: branding.has_favicon ? "Custom ICO favicon active" : "Default favicon active" }),
    el("span", { text: "Accepts PNG, JPG, WebP, or ICO (max 4 MB). Converted to multi-size ICO (16/32/48)." }),
  );
  favPreviewWrap.append(favImg, favMeta);

  const favInput = el("input", { type: "file" });
  favInput.accept = "image/png,image/jpeg,image/webp,image/x-icon,.ico";
  const favUploadBtn = el("button", { text: "Upload favicon", type: "button" });
  const favRemoveBtn = el("button", { text: "Reset favicon", type: "button", className: "ghost" });
  favRemoveBtn.disabled = !branding.has_favicon;

  favUploadBtn.addEventListener("click", () => {
    const file = favInput.files?.[0];
    if (!file) {
      showError(error, new ApiError(0, "Select a PNG, JPG, WebP, or ICO file first."));
      return;
    }
    favUploadBtn.disabled = true;
    favRemoveBtn.disabled = true;
    ok.hidden = true;
    void uploadBrandingImage("favicon", file)
      .then((updated) => {
        setBranding(updated, true);
        renderBranding();
        const notice = document.querySelector<HTMLParagraphElement>(".ok");
        if (notice) {
          notice.textContent = "Favicon converted to ICO.";
          notice.hidden = false;
        }
      })
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        favUploadBtn.disabled = false;
        favRemoveBtn.disabled = !branding.has_favicon;
      });
  });

  favRemoveBtn.addEventListener("click", () => {
    favRemoveBtn.disabled = true;
    void api<Branding>("/api/admin/branding/favicon", "DELETE")
      .then((updated) => {
        setBranding(updated, true);
        renderBranding();
        const notice = document.querySelector<HTMLParagraphElement>(".ok");
        if (notice) {
          notice.textContent = "Favicon reset to default.";
          notice.hidden = false;
        }
      })
      .catch((reason: unknown) => {
        report(error, reason);
        favRemoveBtn.disabled = !branding.has_favicon;
      });
  });

  const favActions = el("div", { className: "asset-actions" });
  favActions.append(favUploadBtn, favRemoveBtn);
  favCard.append(el("h2", { text: "Favicon (ICO)" }), favPreviewWrap, favInput, favActions);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const logoFile = logoInput.files?.[0];
    const favFile = favInput.files?.[0];
    const generateFavFromLogo = Boolean(logoFile && alsoFavicon.checked && !favFile);

    saveBtn.disabled = true;
    if (logoFile) {
      logoUploadBtn.disabled = true;
      logoRemoveBtn.disabled = true;
    }
    if (favFile || generateFavFromLogo) {
      favUploadBtn.disabled = true;
      favRemoveBtn.disabled = true;
    }
    ok.hidden = true;
    error.hidden = true;

    void (async () => {
      let updated = await api<Branding>("/api/admin/branding", "PATCH", {
        app_title: appTitle.value,
        short_title: shortTitle.value,
        tagline: tagline.value,
        description: description.value,
        lang: lang.value,
        footer_text: footerText.value,
        accent_color: accentDark.getValue(),
        accent_color_light: accentLight.getValue(),
        bg_color: bgDark.getValue(),
        bg_color_light: bgLight.getValue(),
      });
      setBranding(updated, true);

      const savedParts = ["Branding settings saved"];
      if (logoFile) {
        updated = await uploadBrandingImage("logo", logoFile);
        savedParts.push("logo uploaded");
        if (generateFavFromLogo) {
          updated = await uploadBrandingImage("favicon", logoFile);
          savedParts.push("favicon generated from logo");
        }
      }
      if (favFile) {
        updated = await uploadBrandingImage("favicon", favFile);
        savedParts.push("favicon uploaded");
      }

      setBranding(updated, true);
      renderBranding();
      const notice = document.querySelector<HTMLParagraphElement>(".ok");
      if (notice) {
        notice.textContent = `${savedParts.join(", ")}.`;
        notice.hidden = false;
      }
    })()
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        saveBtn.disabled = false;
        logoUploadBtn.disabled = false;
        logoRemoveBtn.disabled = !branding.has_logo;
        favUploadBtn.disabled = false;
        favRemoveBtn.disabled = !branding.has_favicon;
      });
  });

  const pwaCard = el("div", { className: "asset-card" });
  pwaCard.append(
    el("h2", { text: "PWA manifest" }),
    el("p", {
      className: "pwa-note",
      text: "Manifest and service worker are enabled automatically. Title, description, theme color, background color, and icons update dynamically.",
    }),
  );
  const manifestLink = document.createElement("a");
  manifestLink.href = "/manifest.webmanifest";
  manifestLink.target = "_blank";
  manifestLink.rel = "noopener noreferrer";
  manifestLink.textContent = "View /manifest.webmanifest";
  manifestLink.style.color = "var(--code)";
  manifestLink.style.fontSize = "0.88rem";
  pwaCard.append(manifestLink);

  assets.append(logoCard, favCard, pwaCard);
  grid.append(form, assets);
  main.append(el("h1", { text: "Branding & PWA" }), error, ok, grid);
  void showOk;
}

const brandingReady = api<Branding>("/api/branding")
  .then((loaded) => setBranding(loaded, false))
  .catch(() => applyBrandingToDocument(branding, false));

const sessionReady = api<SessionUser>("/api/auth/me")
  .then((user) => {
    currentUser = user;
    if (!location.hash) {
      location.hash = "#/entries";
    }
  })
  .catch(() => {
    currentUser = null;
    location.hash = "#/login";
  });

void Promise.all([brandingReady, sessionReady]).finally(() => {
  window.addEventListener("hashchange", render);
  render();
});
