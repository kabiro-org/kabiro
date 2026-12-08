import { z } from "zod";
import { SystemContractError } from "#domain/system-contract/system-contract";
import { CommandError } from "../../../shared/command-error";
import { logFailure } from "../failure-log";
import { json } from "../http";
import { appRequestFailureResponse } from "../../../coding/runtime/app-request-failure";

export function protocolFailure(request: Request, cause: unknown): Response {
  if (cause instanceof CommandError)
    return json({ error: cause.message, code: cause.code }, cause.status);
  if (cause instanceof z.ZodError)
    return json({ error: "Invalid command. Check the entered values." }, 400);
  const appFailure = appRequestFailureResponse(request, cause);
  if (appFailure) return appFailure;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  if (cause instanceof SystemContractError) return json({ error: cause.message }, 422);
  return json({ error: "Kabiro command failed" }, 500);
}
