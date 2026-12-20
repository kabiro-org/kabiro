import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage, sessionExpiredMessage } from "../../shared/command-error";

export function normalizeServerError(cause: unknown): unknown {
  if (cause instanceof APIRequestError) return cause;
  if (cause && typeof cause === "object") {
    if ("unknownFunction" in cause && cause.unknownFunction === true)
      return new APIRequestError(
        409,
        "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
      );
    if ("status" in cause && typeof cause.status === "number") {
      if (cause.status === 401) return new APIRequestError(401, sessionExpiredMessage);
      const msg =
        cause instanceof Error
          ? cause.message
          : "message" in cause && typeof cause.message === "string"
            ? cause.message
            : "";
      return new APIRequestError(cause.status, plainErrorMessage(msg));
    }
  }
  if (cause instanceof Error && plainErrorMessage(cause.message) !== cause.message)
    return new APIRequestError(503, plainErrorMessage(cause.message));
  return cause;
}
