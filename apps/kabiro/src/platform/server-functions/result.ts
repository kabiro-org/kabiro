import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage, sessionExpiredMessage } from "../../shared/command-error";

export type ServerResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string };

export function isServerResult(value: unknown): value is ServerResult<unknown> {
  if (!value || typeof value !== "object" || !("ok" in value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate["ok"] === true)
    return Object.keys(candidate).every((key) => key === "ok" || key === "value");
  return (
    candidate["ok"] === false &&
    typeof candidate["status"] === "number" &&
    typeof candidate["message"] === "string"
  );
}

export function normalizeServerError(cause: unknown): unknown {
  if (cause instanceof APIRequestError) return cause;
  if (
    cause &&
    typeof cause === "object" &&
    "unknownFunction" in cause &&
    cause.unknownFunction === true
  )
    return new APIRequestError(
      409,
      "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
    );
  if (cause && typeof cause === "object" && "status" in cause && cause.status === 401)
    return new APIRequestError(401, sessionExpiredMessage);
  if (cause instanceof Error && plainErrorMessage(cause.message) !== cause.message)
    return new APIRequestError(503, plainErrorMessage(cause.message));
  return cause;
}

export function unwrapServerResult<T>(result: ServerResult<T>): T {
  if (!result.ok) throw new APIRequestError(result.status, plainErrorMessage(result.message));
  return result.value;
}

// A failed transport never retries a command or reloads the page automatically.
export async function serverCall<T>(call: Promise<ServerResult<T>>): Promise<T> {
  let result: ServerResult<T>;
  try {
    result = await call;
  } catch (cause) {
    throw normalizeServerError(cause);
  }
  return unwrapServerResult(result);
}
