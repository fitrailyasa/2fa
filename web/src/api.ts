import type { Branding } from "./branding";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type SessionUser = {
  id: number;
  email: string;
  role: string;
};

export type TotpEntry = {
  id: number;
  issuer: string;
  account_name: string;
  category: string;
};

export type CategoryQr = {
  id: number;
  issuer: string;
  account_name: string;
  uri: string;
};

export type TotpCode = {
  code: string;
  seconds_remaining: number;
};

export type AdminUser = {
  id: number;
  email: string;
  role: string;
  disabled: boolean;
  created_at: string;
};

type ErrorBody = {
  error?: string;
};

async function readError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as ErrorBody;
    if (typeof body.error === "string") {
      return new ApiError(response.status, body.error);
    }
  } catch {
    // The response was not JSON.
  }
  return new ApiError(response.status, "Request failed.");
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: "include", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError(0, "Could not reach the server.");
  }
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as T;
}

export async function downloadExport(): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/admin/export", { credentials: "include" });
  } catch {
    throw new ApiError(0, "Could not reach the server.");
  }
  if (!response.ok) {
    throw await readError(response);
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? "authenticator.sqlite";
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function uploadBrandingImage(kind: "logo" | "favicon", file: File): Promise<Branding> {
  let response: Response;
  try {
    response = await fetch(`/api/admin/branding/${kind}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": file.type || "application/octet-stream",
      },
      body: file,
    });
  } catch {
    throw new ApiError(0, "Could not reach the server.");
  }
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as Branding;
}
