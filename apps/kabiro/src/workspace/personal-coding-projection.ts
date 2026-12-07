import { z } from "zod";
import { type StudioFocus, studioFocusInput } from "#domain/conversation/conversation";
import type { PersonalCodingDirtyFile, PersonalCodingMessage } from "./contracts";

const personalCodingSpaceInput = z.enum(["ide", "system", "agents"]);

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  space: personalCodingSpaceInput.optional(),
  sessionId: z.uuid().optional(),
  studioFocus: studioFocusInput.optional(),
});

export const personalCodingViewInput = z.strictObject({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.uuid().optional(),
});

export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
  space: personalCodingSpaceInput.optional(),
});

export type RawOpenCodeMessage = {
  id: string;
  type?: string;
  role?: string;
  text?: string;
  time?: { created?: number };
  error?: { message?: string; name?: string; data?: { message?: string } };
  content?: ReadonlyArray<Record<string, unknown>>;
  parts?: ReadonlyArray<Record<string, unknown>>;
};

export function newSessionID() {
  return `ses_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function newPromptID() {
  return `msg_${crypto.randomUUID().replaceAll("-", "")}`;
}

function extractToolCall(
  part: Record<string, unknown>,
): PersonalCodingMessage["tools"][number] | null {
  const toolName =
    typeof part["name"] === "string"
      ? part["name"]
      : typeof part["tool"] === "string"
        ? part["tool"]
        : undefined;
  if (!toolName) return null;
  const stateObj =
    part["state"] && typeof part["state"] === "object"
      ? (part["state"] as Record<string, unknown>)
      : undefined;
  const inputObj =
    stateObj?.["input"] && typeof stateObj["input"] === "object"
      ? (stateObj["input"] as Record<string, unknown>)
      : undefined;
  const filePath =
    typeof inputObj?.["filePath"] === "string"
      ? inputObj["filePath"]
      : typeof inputObj?.["path"] === "string"
        ? inputObj["path"]
        : undefined;
  return {
    name: toolName,
    status: typeof stateObj?.["status"] === "string" ? stateObj["status"] : "completed",
    ...(filePath ? { title: filePath, filePath } : {}),
  };
}

function extractMessageParts(item: RawOpenCodeMessage, role: "user" | "assistant") {
  const textParts: string[] = [];
  const tools: PersonalCodingMessage["tools"] = [];
  if (role === "user" && typeof item.text === "string" && item.text.trim()) {
    textParts.push(item.text);
  }
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
    } else if (part["type"] === "tool") {
      const tool = extractToolCall(part);
      if (tool) tools.push(tool);
    }
  }
  return { rawText: textParts.join("\n").trim(), tools };
}

function projectSingleMessage(
  item: RawOpenCodeMessage,
  focusByUserText: ReadonlyMap<string, StudioFocus>,
): PersonalCodingMessage | null {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const { rawText, tools } = extractMessageParts(item, role);
  const errorText =
    role === "assistant" && !rawText
      ? (item.error?.data?.message ?? item.error?.message ?? "")
      : "";
  const strippedText =
    role === "user"
      ? rawText.replace(/^\[Kabiro Focus:[^\]]+\]\n\n/, "").trim()
      : rawText || (errorText ? `Error: ${errorText}` : "");
  if (!strippedText && tools.length === 0) return null;
  const focus = role === "user" ? focusByUserText.get(strippedText) : undefined;
  return {
    id: item.id,
    role,
    text: strippedText,
    ...(focus ? { studioFocus: focus } : {}),
    tools,
    createdAt: item.time?.created ?? Date.now(),
  };
}

export function projectMessages(
  raw: ReadonlyArray<RawOpenCodeMessage>,
  previousCached?: readonly PersonalCodingMessage[],
): PersonalCodingMessage[] {
  const focusByUserText = new Map<string, StudioFocus>();
  for (const prev of previousCached ?? []) {
    if (prev.role === "user" && prev.studioFocus) {
      focusByUserText.set(prev.text.trim(), prev.studioFocus);
    }
  }
  const out: PersonalCodingMessage[] = [];
  for (const item of raw) {
    const projected = projectSingleMessage(item, focusByUserText);
    if (projected) out.push(projected);
  }
  return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).slice(-50);
}

export function parseCachedMessages(raw: unknown): PersonalCodingMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is PersonalCodingMessage =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        ((item as { role?: unknown }).role === "user" ||
          (item as { role?: unknown }).role === "assistant") &&
        typeof (item as { text?: unknown }).text === "string",
    )
    .slice(-50);
}

export function deriveSessionTitle(text: string, focus?: StudioFocus): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (focus?.label && clean.length > 48) return `${focus.label}: ${clean.slice(0, 36)}…`;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || focus?.label || "Session";
}

export function parseDirtyFiles(
  files: ReadonlyArray<{ path: string; status: string }>,
): PersonalCodingDirtyFile[] {
  return files.slice(0, 80).map((c) => ({
    path: c.path,
    status: c.status.includes("?")
      ? "untracked"
      : c.status.includes("A")
        ? "added"
        : c.status.includes("D")
          ? "deleted"
          : "modified",
  }));
}

export function buildSessionPermissions(mode: "build" | "plan") {
  if (mode === "plan") {
    return [
      { action: "read", resource: "*", effect: "allow" as const },
      { action: "glob", resource: "*", effect: "allow" as const },
      { action: "grep", resource: "*", effect: "allow" as const },
      { action: "list", resource: "*", effect: "allow" as const },
      { action: "*", resource: "*", effect: "deny" as const },
    ];
  }
  return [{ action: "*", resource: "*", effect: "allow" as const }];
}

export function buildFocusPrefix(focus?: StudioFocus): string {
  if (!focus) return "";
  const detail = focus.subtitle ? `, detail="${focus.subtitle}"` : "";
  const meta = focus.meta ? `, meta=${JSON.stringify(focus.meta)}` : "";
  return `[Kabiro Focus: studio=${focus.studio}, kind=${focus.kind}, label="${focus.label}"${detail}${meta}]\n\n`;
}
