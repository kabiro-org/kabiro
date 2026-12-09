import type { TurnObservation } from "#domain/conversation";
import {
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";

export function projectFailureNotice(turn: Pick<TurnObservation, "state" | "summary">) {
  if (turn.state === "uncertain")
    return "Kabiro could not confirm whether this response finished. Your input is saved; no request was resent. Sending a new message starts a separate AI request.";
  if (turn.state === "stopped")
    return "This response was stopped. Your input is saved; no request was resent.";
  return `${turn.summary ?? "The assistant could not finish this response. Your input is saved."} No request was resent. Send a new message when you are ready to continue.`;
}

export function bounded(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

export function readableError(value: unknown, context?: "tool" | "browser") {
  const raw = rawError(value);
  const failure = plainFailureMessage(raw);
  if (
    !context ||
    raw.startsWith("Kabiro Coding allowance paused subsequent inference.") ||
    raw.startsWith("Kabiro Coding allowance paused subsequent inference.")
  )
    return failure;
  const plain = plainErrorMessage(raw);
  // Tool transport/status codes do not establish a model-provider failure. Keep
  // replacements fixed so bypassing provider wording cannot expose credentials.
  if (
    failure !== plain ||
    plain === unreachableMessage ||
    (plain === raw &&
      /\bmcp\b.*(?:connect|transport)|\bconnection (?:closed|failed|failure)\b|\bnot connected\b/i.test(
        raw,
      ))
  ) {
    return context === "browser"
      ? "Kabiro could not confirm the browser tool result. Check the browser connection and inspect the App before another UI action. Do not replay an unconfirmed UI mutation."
      : "Kabiro could not confirm the tool result. Check the tool connection and its current state before another action.";
  }
  return plain;
}

function rawError(value: unknown) {
  if (value instanceof Error) return value.message;
  if (value && typeof value === "object") {
    if ("message" in value && typeof value.message === "string") return value.message;
    if ("data" in value && value.data && typeof value.data === "object") {
      if ("message" in value.data && typeof value.data.message === "string") {
        return value.data.message;
      }
    }
  }
  return typeof value === "string"
    ? value
    : "The agent stopped unexpectedly. Your work is safe. Retry to continue.";
}
