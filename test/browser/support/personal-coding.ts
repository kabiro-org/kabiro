import { expect, type Page } from "@playwright/test";
import { notifyInvalidation, type ReadInvalidationScope } from "#db/invalidation";
import type { AgentMessage } from "../../../apps/kabiro/src/agents/agent/contracts";
import type { PersonalCodingView } from "../../../apps/kabiro/src/coding/workspace/contracts";
import type { KabiroServices } from "../../../apps/kabiro/src/platform/rpc/server";
import { mockKabiroRpc } from "../../fixtures/rpc";
import { type createBrowserSession, unavailableWorkspaceMocks } from "./browser-seed";

export type ProbeWin = Window & {
  __trackCodingIntervals?: boolean;
  __codingIntervalCount?: number;
  __activeCodingIntervals?: Set<number>;
};
type QueryOpts = {
  sessionId?: string;
  beforeCursor?: string;
  afterMessageId?: string;
  beforeUpdatedAt?: string;
  beforeId?: string;
};
type PromptLog = { text: string; mode?: string | undefined; modelId?: string | undefined };

export const unavailableCompute = unavailableWorkspaceMocks("Compute is outside this UI fixture.");

export const expectReturn = <T>(actual: string, expected: string, value: T): T => {
  expect(actual).toBe(expected);
  return value;
};

export const readyAttempt = (ownerUserId: string, projectId: string, workspaceId: string) => ({
  id: crypto.randomUUID(),
  projectId,
  workspaceId,
  workspaceKind: "personal" as const,
  runtimeKind: "personal" as const,
  ownerUserId,
  state: "ready" as const,
  generation: "1",
  revision: "a".repeat(40),
});

export const msg = (
  id: string,
  role: "user" | "assistant" | "tool",
  text: string,
  activity?: AgentMessage["activity"],
): AgentMessage => ({ id, role, text, at: 1, ...(activity ? { activity } : {}) });

export const sessionItem = (id: string, title: string) => ({
  id,
  title,
  state: "idle" as const,
  updatedAt: new Date().toISOString(),
});

export const mockReadyStart = (
  page: Page,
  userID: string,
  projectID: string,
  workspaceID: string,
  workspaces: Parameters<typeof mockKabiroRpc>[1]["workspaces"] = unavailableCompute,
) =>
  mockKabiroRpc(page, {
    runtime: {
      start: async (id) =>
        expectReturn(id, projectID, readyAttempt(userID, projectID, workspaceID)),
    },
    workspaces,
  });

export async function installIntervalProbe(page: Page) {
  await page.addInitScript(() => {
    const origSet = window.setInterval.bind(window);
    const origClear = window.clearInterval.bind(window);
    const p = window as ProbeWin;
    p.__trackCodingIntervals = false;
    p.__codingIntervalCount = 0;
    p.__activeCodingIntervals = new Set<number>();
    window.setInterval = ((...args: Parameters<typeof window.setInterval>) => {
      const id = origSet(...args);
      if (p.__trackCodingIntervals) {
        p.__codingIntervalCount = (p.__codingIntervalCount ?? 0) + 1;
        p.__activeCodingIntervals?.add(Number(id));
      }
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: Parameters<typeof window.clearInterval>[0]) => {
      if (id !== undefined) p.__activeCodingIntervals?.delete(Number(id));
      return origClear(id);
    }) as typeof window.clearInterval;
  });
}

export async function openIdeCodingPanel(page: Page, projectID: string) {
  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  const ideBtn = page
    .locator("nav.top-dock-center")
    .getByRole("button", { name: "IDE", exact: true });
  await expect(ideBtn).toBeEnabled();
  await ideBtn.click();
  await page.evaluate(() => {
    const p = window as ProbeWin;
    p.__codingIntervalCount = 0;
    p.__activeCodingIntervals?.clear();
    p.__trackCodingIntervals = true;
  });
  await expect(page.locator('[data-companion-mode="coding"]')).toBeVisible();
  return page.locator('[data-companion-mode="coding"]');
}

export const notifyScope = (
  session: Awaited<ReturnType<typeof createBrowserSession>>,
  projectId: string,
  scope: ReadInvalidationScope,
  resourceId: string,
  audience = "shared",
) => notifyInvalidation(session.database.db, { projectId, scope, resourceId, audience });

export async function mountCodingStore(
  page: Page,
  workspaceID: string,
  initial: Partial<PersonalCodingView>,
  reply: AgentMessage | AgentMessage[],
  opts: {
    onView?: (view: PersonalCodingView, q?: QueryOpts) => void;
    onPrompt?: () => Partial<PersonalCodingView>;
    extra?: Record<string, unknown>;
  } = {},
) {
  let view: PersonalCodingView = {
    workspaceID,
    sessionId: null,
    sessionTitle: "",
    modelId: null,
    availableModels: [],
    sessions: [],
    available: false,
    workspaceState: "waking",
    state: "unavailable",
    lastError: null,
    messages: [],
    dirtyFiles: [],
    branch: null,
    canUndoLast: false,
    pendingForm: null,
    ...initial,
  };
  let calls = 0;
  const prompts: PromptLog[] = [];
  const workspaces = {
    personalCoding: {
      listSessions: async (_a: string, id: string) => {
        expect(id).toBe(workspaceID);
        return structuredClone(view.sessions);
      },
      view: async (_a: string, id: string, q?: QueryOpts) => {
        expect(id).toBe(workspaceID);
        calls += 1;
        opts.onView?.(view, q);
        return structuredClone(view);
      },
      prompt: async (
        _a: string,
        id: string,
        input: { text: string; mode?: string; modelId?: string },
      ) => {
        expect(id).toBe(workspaceID);
        prompts.push({
          text: input.text,
          mode: input.mode,
          ...(input.modelId ? { modelId: input.modelId } : {}),
        });
        view = {
          ...view,
          ...(opts.onPrompt?.() ?? {}),
          messages: [
            ...view.messages,
            msg(`msg-u-${prompts.length + 1}`, "user", input.text),
            ...(Array.isArray(reply) ? reply : [reply]),
          ],
        };
        return structuredClone(view);
      },
      ...opts.extra,
    },
  } as unknown as KabiroServices["workspaces"];
  await mockKabiroRpc(page, { workspaces });
  const set = (p: Partial<PersonalCodingView>) => {
    view = { ...view, ...p };
  };
  return { prompts, calls: () => calls, get: () => view, set };
}
