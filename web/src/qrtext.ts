export type ScanEntry =
  | { uri: string }
  | { issuer: string; account_name: string; secret: string };

export type QrRead = { kind: "entries"; entries: ScanEntry[] } | { kind: "reject"; message: string };

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function interpretQr(raw: string): QrRead | null {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) {
    return null;
  }
  for (const variant of variants(text)) {
    const uri = otpauthFromQr(variant);
    if (uri) {
      return { kind: "entries", entries: [{ uri }] };
    }
    const migrated = migrationEntries(variant);
    if (migrated) {
      return migrated;
    }
  }
  if (/^otpauth:\/\/hotp\b/i.test(text)) {
    return { kind: "reject", message: "HOTP codes are not supported." };
  }
  if (/^https?:\/\//i.test(text)) {
    return { kind: "reject", message: "This QR code is a web link, not a setup code." };
  }
  const secret = bareSecret(text);
  if (secret) {
    return { kind: "entries", entries: [secret] };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
  if (scheme) {
    return { kind: "reject", message: `This QR code is not an otpauth URI (${scheme[1]}).` };
  }
  return { kind: "reject", message: "This QR code is not an otpauth URI." };
}

function variants(text: string): string[] {
  const found = [text];
  if (/%[0-9a-fA-F]{2}/.test(text)) {
    try {
      const decoded = decodeURIComponent(text);
      if (decoded !== text) {
        found.push(decoded);
      }
    } catch {
      // The text is not a full percent-encoded string.
    }
  }
  return found;
}

function otpauthFromQr(raw: string): string | null {
  const lower = raw.toLowerCase();
  const at = lower.indexOf("otpauth://totp");
  if (at < 0) {
    return null;
  }
  const uri = raw.slice(at).split(/[\s"'<>]/)[0].replace(/[),.;]+$/, "");
  const rest = uri.slice("otpauth://totp".length);
  if (rest.startsWith("/")) {
    return `otpauth://totp/${rest.slice(1)}`;
  }
  if (rest.startsWith("?")) {
    return uriFromQuery(rest.slice(1));
  }
  return null;
}

function uriFromQuery(query: string): string | null {
  const params = queryMap(query);
  const secret = params.get("secret");
  if (!secret) {
    return null;
  }
  const issuer = params.get("issuer")?.trim() || "TOTP";
  const account = params.get("account")?.trim() || issuer;
  const parts = [`secret=${encodeURIComponent(secret)}`, `issuer=${encodeURIComponent(issuer)}`];
  for (const key of ["algorithm", "digits", "period"]) {
    const value = params.get(key);
    if (value) {
      parts.push(`${key}=${encodeURIComponent(value)}`);
    }
  }
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?${parts.join("&")}`;
}

function migrationEntries(raw: string): QrRead | null {
  const lower = raw.toLowerCase();
  const at = lower.indexOf("otpauth-migration://");
  if (at < 0) {
    return null;
  }
  const uri = raw.slice(at).split(/\s/)[0];
  let payloads: Uint8Array[];
  try {
    payloads = queryAll(uri, "data").map(bytesFromBase64);
  } catch {
    return { kind: "reject", message: "This migration QR code could not be read." };
  }
  if (payloads.length === 0) {
    return { kind: "reject", message: "This migration QR code could not be read." };
  }
  const entries: ScanEntry[] = [];
  const seen = new Map<string, number>();
  let skipped = 0;
  for (const payload of payloads) {
    let parsed: OtpParameter[];
    try {
      parsed = parseMigration(payload);
    } catch {
      return { kind: "reject", message: "This migration QR code could not be read." };
    }
    for (const otp of parsed) {
      if (!supported(otp) || otp.secret.length === 0) {
        skipped += 1;
        continue;
      }
      const labels = accountLabels(otp.name, otp.issuer);
      if (!labels) {
        skipped += 1;
        continue;
      }
      const account = uniqueAccount(seen, labels.issuer, labels.account_name);
      entries.push({
        issuer: labels.issuer,
        account_name: account,
        secret: encodeBase32(otp.secret),
      });
    }
  }
  if (entries.length > 0) {
    return { kind: "entries", entries };
  }
  if (skipped > 0) {
    return { kind: "reject", message: "This QR code uses an unsupported TOTP profile." };
  }
  return { kind: "reject", message: "This migration QR code could not be read." };
}

function bareSecret(raw: string): ScanEntry | null {
  if (raw.includes("://") || /\s/.test(raw)) {
    return null;
  }
  const cleaned = raw.replace(/-/g, "").replace(/=+$/g, "");
  if (cleaned.length < 16 || cleaned.length > 128 || !/^[A-Za-z2-7]+$/.test(cleaned)) {
    return null;
  }
  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join("");
  return { issuer: "TOTP", account_name: `scan-${stamp}`, secret: cleaned.toUpperCase() };
}

type OtpParameter = {
  secret: Uint8Array;
  name: string;
  issuer: string;
  algorithm: number;
  digits: number;
  type: number;
};

function supported(otp: OtpParameter): boolean {
  return (otp.type === 0 || otp.type === 2) && (otp.algorithm === 0 || otp.algorithm === 1) && (otp.digits === 0 || otp.digits === 1);
}

function accountLabels(name: string, issuer: string): { issuer: string; account_name: string } | null {
  const cleanName = cleanLabel(name);
  const cleanIssuer = cleanLabel(issuer);
  let account = cleanName;
  let resolvedIssuer = cleanIssuer;
  if (resolvedIssuer && account.toLowerCase().startsWith(`${resolvedIssuer.toLowerCase()}:`)) {
    account = cleanLabel(account.slice(resolvedIssuer.length + 1));
  } else if (!resolvedIssuer && account.includes(":")) {
    const split = account.split(":");
    resolvedIssuer = cleanLabel(split[0] ?? "");
    account = cleanLabel(split.slice(1).join(":"));
  }
  if (!resolvedIssuer) {
    resolvedIssuer = account || "TOTP";
  }
  if (!account) {
    account = resolvedIssuer;
  }
  if (!resolvedIssuer || !account) {
    return null;
  }
  return { issuer: resolvedIssuer, account_name: account };
}

function cleanLabel(value: string): string {
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return [...text].slice(0, 64).join("");
}

function uniqueAccount(seen: Map<string, number>, issuer: string, account: string): string {
  const key = `${issuer}\n${account}`;
  const count = (seen.get(key) ?? 0) + 1;
  seen.set(key, count);
  if (count === 1) {
    return account;
  }
  const suffix = ` ${count}`;
  return `${[...account].slice(0, 64 - suffix.length).join("")}${suffix}`;
}

function queryAll(uri: string, key: string): string[] {
  const start = uri.indexOf("?");
  if (start < 0) {
    return [];
  }
  const values: string[] = [];
  for (const part of uri.slice(start + 1).split("#")[0].split("&")) {
    if (!part) {
      continue;
    }
    const eq = part.indexOf("=");
    const name = decodeQuery(eq === -1 ? part : part.slice(0, eq)).toLowerCase();
    if (name !== key) {
      continue;
    }
    values.push(eq === -1 ? "" : decodeQuery(part.slice(eq + 1)));
  }
  return values;
}

function queryMap(query: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of query.split("&")) {
    if (!part) {
      continue;
    }
    const eq = part.indexOf("=");
    const name = decodeQuery(eq === -1 ? part : part.slice(0, eq)).toLowerCase();
    map.set(name, eq === -1 ? "" : decodeQuery(part.slice(eq + 1)));
  }
  return map;
}

function decodeQuery(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%2B"));
  } catch {
    return value;
  }
}

function bytesFromBase64(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

function parseMigration(buf: Uint8Array): OtpParameter[] {
  const list: OtpParameter[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const key = readVarint(buf, offset);
    offset = key.offset;
    const field = key.value >>> 3;
    const wire = key.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, offset);
      offset = len.offset;
      list.push(parseOtp(buf.subarray(offset, offset + len.value)));
      offset += len.value;
      continue;
    }
    offset = skipField(buf, offset, wire);
  }
  return list;
}

function parseOtp(buf: Uint8Array): OtpParameter {
  const otp: OtpParameter = {
    secret: new Uint8Array(),
    name: "",
    issuer: "",
    algorithm: 0,
    digits: 0,
    type: 0,
  };
  let offset = 0;
  while (offset < buf.length) {
    const key = readVarint(buf, offset);
    offset = key.offset;
    const field = key.value >>> 3;
    const wire = key.value & 7;
    if (wire === 2 && (field === 1 || field === 2 || field === 3)) {
      const len = readVarint(buf, offset);
      offset = len.offset;
      const slice = buf.subarray(offset, offset + len.value);
      offset += len.value;
      if (field === 1) {
        otp.secret = slice;
      } else if (field === 2) {
        otp.name = new TextDecoder().decode(slice);
      } else {
        otp.issuer = new TextDecoder().decode(slice);
      }
      continue;
    }
    if (wire === 0 && (field === 4 || field === 5 || field === 6)) {
      const number = readVarint(buf, offset);
      offset = number.offset;
      if (field === 4) {
        otp.algorithm = number.value;
      } else if (field === 5) {
        otp.digits = number.value;
      } else {
        otp.type = number.value;
      }
      continue;
    }
    offset = skipField(buf, offset, wire);
  }
  return otp;
}

function skipField(buf: Uint8Array, offset: number, wire: number): number {
  if (wire === 0) {
    return readVarint(buf, offset).offset;
  }
  if (wire === 1) {
    return offset + 8;
  }
  if (wire === 5) {
    return offset + 4;
  }
  if (wire === 2) {
    const len = readVarint(buf, offset);
    return len.offset + len.value;
  }
  throw new Error("Unsupported protobuf field.");
}

function readVarint(buf: Uint8Array, offset: number): { value: number; offset: number } {
  let value = 0;
  let shift = 0;
  while (offset < buf.length && shift <= 28) {
    const byte = buf[offset];
    offset += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value, offset };
    }
    shift += 7;
  }
  throw new Error("Invalid protobuf varint.");
}

export type MigrationAccount = {
  issuer: string;
  account_name: string;
  secret: string;
};

export function migrationUris(accounts: MigrationAccount[]): string[] {
  const records: Array<{ secret: Uint8Array; name: string; issuer: string }> = [];
  for (const account of accounts) {
    const secret = decodeBase32(account.secret);
    const issuer = cleanLabel(account.issuer);
    const name = cleanLabel(account.account_name);
    if (!secret || secret.length === 0 || !issuer || !name) {
      continue;
    }
    records.push({ secret, name: `${issuer}:${name}`, issuer });
  }
  if (records.length === 0) {
    return [];
  }
  const batches = packMigration(records);
  const batchId = Math.floor(Math.random() * 0x7fffffff) + 1;
  return batches.map((batch, index) => {
    const payload = encodePayload(batch, batches.length, index, batchId);
    return `otpauth-migration://offline?data=${bytesToBase64(payload)}`;
  });
}

function packMigration(records: Array<{ secret: Uint8Array; name: string; issuer: string }>): Uint8Array[][] {
  const batches: Uint8Array[][] = [];
  let current: Uint8Array[] = [];
  for (const record of records) {
    const encoded = encodeOtp(record);
    const trial = [...current, encoded];
    if (current.length > 0 && migrationUriLength(trial) > 1500) {
      batches.push(current);
      current = [encoded];
      continue;
    }
    current = trial;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function migrationUriLength(otps: Uint8Array[]): number {
  return `otpauth-migration://offline?data=${bytesToBase64(encodePayload(otps, 1, 0, 1))}`.length;
}

function encodeOtp(record: { secret: Uint8Array; name: string; issuer: string }): Uint8Array {
  return concatBytes([
    fieldBytes(1, record.secret),
    fieldString(2, record.name),
    fieldString(3, record.issuer),
    fieldVarint(4, 1),
    fieldVarint(5, 1),
    fieldVarint(6, 2),
  ]);
}

function encodePayload(otps: Uint8Array[], batchSize: number, batchIndex: number, batchId: number): Uint8Array {
  return concatBytes([
    ...otps.map((otp) => fieldBytes(1, otp)),
    fieldVarint(2, 1),
    fieldVarint(3, batchSize),
    fieldVarint(4, batchIndex),
    fieldVarint(5, batchId),
  ]);
}

function fieldBytes(field: number, data: Uint8Array): Uint8Array {
  return concatBytes([fieldKey(field, 2), varintBytes(data.length), data]);
}

function fieldString(field: number, text: string): Uint8Array {
  return fieldBytes(field, new TextEncoder().encode(text));
}

function fieldVarint(field: number, value: number): Uint8Array {
  return concatBytes([fieldKey(field, 0), varintBytes(value)]);
}

function fieldKey(field: number, wire: number): Uint8Array {
  return varintBytes((field << 3) | wire);
}

function varintBytes(value: number): Uint8Array {
  const bytes: number[] = [];
  let rest = value >>> 0;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Uint8Array.from(bytes);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeBase32(input: string): Uint8Array | null {
  const cleaned = input.toUpperCase().replace(/=+$/g, "").replace(/-/g, "");
  if (!cleaned || [...cleaned].some((char) => BASE32.indexOf(char) < 0)) {
    return null;
  }
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of cleaned) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return out.length > 0 ? Uint8Array.from(out) : null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(value >> bits) & 31];
    }
    value &= bits === 0 ? 0 : (1 << bits) - 1;
  }
  if (bits > 0) {
    output += BASE32[(value << (5 - bits)) & 31];
  }
  return output;
}
