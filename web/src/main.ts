import { ApiError, api, downloadExport } from "./api";
import type { AdminUser, SessionUser, TotpCode, TotpEntry } from "./api";
import type { ScanEntry } from "./scan";
import QRCode from "qrcode";
import { startQrScan, stopQrScan } from "./scan";

function requireAppRoot(): HTMLDivElement {
  const found = document.querySelector<HTMLDivElement>("#app");
  if (!found) {
    throw new Error("Application root was not found.");
  }
  return found;
}

const root = requireAppRoot();

type View = "login" | "entries" | "password" | "admin";
type Theme = "dark" | "light";

const THEME_KEY = "theme";

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
}

applyTheme(localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark");

let currentUser: SessionUser | null = null;
let timer = 0;
let closeMenu: (() => void) | null = null;

function closeOpenMenu(): void {
  closeMenu?.();
  closeMenu = null;
}

document.addEventListener("click", () => closeOpenMenu());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeOpenMenu();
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
  clearTimer();
  stopQrScan();
  closeOpenMenu();
  root.replaceChildren();
  const header = el("header");
  if (currentUser) {
    header.classList.add("with-nav");
  }
  const brand = el("div", { className: "brand" });
  brand.append(el("strong", { text: "Authenticator" }));
  if (currentUser) {
    const who = el("span", { className: "who", text: currentUser.email });
    brand.append(who);
  }
  header.append(brand);

  const tools = el("div", { className: "tools" });
  const icons = el("div", { className: "icon-bar" });
  if (currentUser) {
    const nav = el("nav");
    nav.append(
      navButton("Entries", "entries", view),
      navButton("Password", "password", view),
    );
    if (currentUser.role === "admin") {
      nav.append(navButton("Admin", "admin", view));
    }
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
    tools.append(nav);
    icons.append(logout);
  }
  icons.append(themeToggle());
  tools.append(icons);
  header.append(tools);

  const main = el("main");
  main.className = view === "entries" || view === "admin" ? "wide" : "narrow";
  root.append(header, main);
  return main;
}

function navButton(text: string, view: View, active: View): HTMLButtonElement {
  const button = el("button", { text, type: "button", className: view === active ? "active" : "ghost" });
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
  renderEntries();
}

function renderLogin(): void {
  const main = shell("login");
  const error = alertLine();
  const title = el("h1", { text: "Sign in" });
  const signInTab = el("button", { text: "Sign in", type: "button", className: "active" });
  const registerTab = el("button", { text: "Create account", type: "button" });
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
  const form = el("form");
  form.append(field("Email", email), field("Password", password), submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    void api<SessionUser>("/api/auth/login", "POST", {
      email: email.value,
      password: password.value,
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
  const regSubmit = el("button", { text: "Create account", type: "submit" });
  const register = el("form");
  register.hidden = true;
  register.append(field("Email", regEmail), field("Password", regPassword), regSubmit);
  register.addEventListener("submit", (event) => {
    event.preventDefault();
    regSubmit.disabled = true;
    void api<SessionUser>("/api/auth/register", "POST", {
      email: regEmail.value,
      password: regPassword.value,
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
    title.textContent = signingIn ? "Sign in" : "Create account";
    error.hidden = true;
  };
  signInTab.addEventListener("click", () => show(true));
  registerTab.addEventListener("click", () => show(false));

  main.append(tabs, title, error, form, register);
}

function renderEntries(): void {
  const main = shell("entries");
  const error = alertLine();
  const list = el("div", { className: "entries" });
  const head = el("div", { className: "page-head" });
  const countdown = el("p", { className: "countdown", text: "Loading codes…" });
  head.append(el("h1", { text: "Entries" }), countdown);
  main.append(head, error, list, addForm(error, () => load()));

  function load(): void {
    clearTimer();
    void api<{ entries: TotpEntry[] }>("/api/totp")
      .then(async (body) => {
        list.replaceChildren();
        if (body.entries.length === 0) {
          countdown.hidden = true;
          list.append(el("p", { className: "muted", text: "No entries yet." }));
          return;
        }
        countdown.hidden = false;
        const cards = body.entries.map((entry) => entryCard(entry, error));
        list.append(...cards.map((card) => card.root));
        await refresh(cards, countdown, error);
      })
      .catch((reason: unknown) => report(error, reason));
  }

  load();
}

function entryCard(entry: TotpEntry, error: HTMLParagraphElement): {
  root: HTMLElement;
  code: HTMLElement;
  bar: HTMLElement;
} {
  const root = el("article");
  root.dataset.id = String(entry.id);
  const code = el("button", { className: "code", type: "button", text: "------" });
  code.title = "Copy code";
  code.setAttribute("aria-label", "Copy code");
  code.addEventListener("click", () => copyCode(code));
  const bar = el("span");
  const meter = el("div", { className: "meter" });
  meter.append(bar);
  const account = el("p", { className: "muted", text: entry.account_name });
  const title = el("div");
  title.append(el("h2", { text: entry.issuer }), account);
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
  const top = el("div", { className: "card-top" });
  top.append(title, menu);
  root.append(top, code, meter);
  return { root, code, bar };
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
  dialog.append(el("h2", { text: issuer }), el("p", { className: "muted", text: account }), image, actions);
  overlay.append(dialog);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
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

async function refresh(
  cards: Array<{ code: HTMLElement; root: HTMLElement; bar: HTMLElement }>,
  countdown: HTMLParagraphElement,
  error: HTMLParagraphElement,
): Promise<void> {
  let remaining = 60;
  await Promise.all(
    cards.map(async (card, index) => {
      const entryId = card.root.dataset.id;
      if (!entryId) {
        return;
      }
      const body = await api<TotpCode>(`/api/totp/${entryId}/code`);
      const code = body.code;
      card.code.dataset.code = code;
      card.code.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
      if (index === 0) {
        remaining = body.seconds_remaining;
      }
    }),
  );
  startCountdown(cards, countdown, remaining, error);
}

function startCountdown(
  cards: Array<{ code: HTMLElement; root: HTMLElement; bar: HTMLElement }>,
  countdown: HTMLParagraphElement,
  seconds: number,
  error: HTMLParagraphElement,
): void {
  clearTimer();
  paintCountdown(cards, countdown, seconds);
  timer = window.setInterval(() => {
    const next = Number(countdown.dataset.remaining ?? "0") - 1;
    if (next <= 0) {
      clearTimer();
      countdown.textContent = "Refreshing codes…";
      void refresh(cards, countdown, error).catch((reason: unknown) => report(error, reason));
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
  const safe = Math.max(0, Math.min(60, remaining));
  countdown.dataset.remaining = String(safe);
  countdown.textContent = `${safe}s left`;
  const width = `${(safe / 60) * 100}%`;
  for (const card of cards) {
    card.bar.style.width = width;
  }
}

function addForm(error: HTMLParagraphElement, onAdded: () => void): HTMLFormElement {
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

  const scanStatus = el("p", { className: "muted", text: "Scan an otpauth QR code. The entry is saved automatically." });
  const video = el("video", { className: "preview" });
  video.hidden = true;
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  const scan = el("button", { text: "Scan QR", type: "button", className: "ghost" });
  const stopScan = el("button", { text: "Stop", type: "button", className: "ghost" });
  stopScan.hidden = true;
  const scanActions = el("div", { className: "row" });
  scanActions.append(scan, stopScan);

  const setScanning = (on: boolean): void => {
    scan.hidden = on;
    stopScan.hidden = !on;
    video.hidden = !on;
  };

  const idleStatus = "Scan an otpauth QR code. The entry is saved automatically.";
  let saving = false;

  scan.addEventListener("click", () => {
    error.hidden = true;
    scanStatus.textContent = "Point the camera at the QR code.";
    setScanning(true);
    startQrScan(video, {
      onCode: (entries) => {
        if (saving) {
          return;
        }
        saving = true;
        setScanning(false);
        scan.disabled = true;
        submit.disabled = true;
        scanStatus.textContent = "Saving the entry…";
        void saveScanned(entries)
          .then((saved) => {
            scanStatus.textContent = saved.count === 1 ? "Entry saved." : `Saved ${saved.count} entries.`;
            if (saved.count > 0) {
              onAdded();
            }
            if (saved.failure) {
              report(error, saved.failure);
            }
          })
          .catch((reason: unknown) => {
            scanStatus.textContent = idleStatus;
            report(error, reason);
          })
          .finally(() => {
            saving = false;
            scan.disabled = false;
            submit.disabled = false;
          });
      },
      onReject: (message) => {
        scanStatus.textContent = message;
      },
      onError: (message) => {
        setScanning(false);
        scanStatus.textContent = idleStatus;
        showError(error, new ApiError(0, message));
      },
    });
  });
  stopScan.addEventListener("click", () => {
    stopQrScan();
    setScanning(false);
    scanStatus.textContent = idleStatus;
  });

  const submit = el("button", { text: "Add", type: "submit" });
  const form = el("form", { className: "entry-form" });
  form.append(
    el("h2", { text: "Add entry" }),
    scanActions,
    video,
    scanStatus,
    field("Method", mode),
    issuerField,
    accountField,
    secretField,
    uriField,
    submit,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    const payload =
      mode.value === "uri"
        ? { uri: uri.value }
        : { issuer: issuer.value, account_name: account.value, secret: secret.value };
    void api("/api/totp", "POST", payload)
      .then(() => {
        stopQrScan();
        setScanning(false);
        form.reset();
        mode.value = "secret";
        mode.dispatchEvent(new Event("change"));
        scanStatus.textContent = "Scan an otpauth QR code. The entry is saved automatically.";
        onAdded();
      })
      .catch((reason: unknown) => report(error, reason))
      .finally(() => {
        submit.disabled = false;
      });
  });
  return form;
}

async function saveScanned(entries: ScanEntry[]): Promise<{ count: number; failure: unknown }> {
  let count = 0;
  let failure: unknown = null;
  for (const entry of entries) {
    try {
      await api("/api/totp", "POST", entry);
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
  form.append(field("Current password", oldPassword), field("New password", newPassword), submit);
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

void api<SessionUser>("/api/auth/me")
  .then((user) => {
    currentUser = user;
    if (!location.hash) {
      location.hash = "#/entries";
    }
  })
  .catch(() => {
    currentUser = null;
    location.hash = "#/login";
  })
  .finally(() => {
    window.addEventListener("hashchange", render);
    render();
  });
