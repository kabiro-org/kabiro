import { plainErrorMessage } from "./command-error";

export type SafeParser<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

export class APIRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "APIRequestError";
  }
}

function parseResponse<T>(schema: SafeParser<T>, status: number, value: unknown): T {
  if (status < 200 || status >= 300) {
    const rawError =
      value && typeof value === "object" && "error" in value
        ? (value as { error?: unknown }).error
        : undefined;
    throw new APIRequestError(
      status,
      plainErrorMessage(
        typeof rawError === "string" && rawError ? rawError : `Request failed with ${status}`,
      ),
    );
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      "Kabiro returned an unexpected response. Retry, or reload Kabiro if this continues.",
    );
  return parsed.data;
}

type JSONProtocolPath =
  "/api/auth/sign-out" | "/api/auth/sign-in/sso" | `/api/changes/${string}/review/stills`;

// Better Auth owns its session protocol; still images use multipart bytes.
// Product reads and commands must use typed RPC procedures instead.
export async function protocolRequest<T>(
  schema: SafeParser<T>,
  path: JSONProtocolPath,
  options?: RequestInit,
): Promise<T> {
  if (
    path !== "/api/auth/sign-out" &&
    path !== "/api/auth/sign-in/sso" &&
    !/^\/api\/changes\/[0-9a-f-]{36}\/review\/stills$/.test(path)
  )
    throw new Error("Unclassified browser HTTP operation. Use a typed RPC procedure.");
  const response = await fetch(path, options);
  const value = await response.json().catch(() => undefined);
  return parseResponse(schema, response.status, value);
}

// XHR exposes actual transfer completion separately from the server's processing response.
// This makes no retries. Only raw Attachment bytes use this authenticated POST.
export function apiUpload<T>(
  schema: SafeParser<T>,
  path: string,
  options: {
    body: Blob | ArrayBuffer;
    mediaType: string;
    headers?: Record<string, string>;
    onProgress(loaded: number, total: number): void;
    onTransferred(): void;
  },
): Promise<T> {
  if (path !== "/api/attachments")
    return Promise.reject(new Error("Only raw Attachment uploads use this HTTP protocol."));
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", path);
    request.setRequestHeader("content-type", options.mediaType);
    for (const [k, v] of Object.entries(options.headers ?? {})) request.setRequestHeader(k, v);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) options.onProgress(event.loaded, event.total);
    };
    request.upload.onload = () => options.onTransferred();
    request.onload = () => {
      try {
        let value: unknown;
        try {
          value = JSON.parse(request.responseText);
        } catch {
          /* The shared response validator reports invalid or unconfirmed outcomes. */
        }
        resolve(parseResponse(schema, request.status, value));
      } catch (cause) {
        reject(cause);
      }
    };
    const uncertain = () =>
      reject(new APIRequestError(0, "Upload confirmation was lost. Retry the same file request."));
    request.onerror = uncertain;
    request.onabort = uncertain;
    request.ontimeout = uncertain;
    request.send(options.body);
  });
}

export const emptyResponseSchema: SafeParser<unknown> = {
  safeParse: (data) => ({ success: true, data }),
};
