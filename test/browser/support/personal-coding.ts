import { expect, type Page } from "@playwright/test";
import { notifyInvalidation, type ReadInvalidationScope } from "#db/invalidation";
import type {
  PersonalCodingMessage,
  PersonalCodingView,
} from "../../../apps/kabiro/src/coding/workspace/contracts";
import type { KabiroServices } from "../../../apps/kabiro/src/platform/server-functions/context";
import { mockKabiroFunctions } from "../../fixtures/server-functions";
import { type createBrowserSession, unavailableWorkspaceMocks } from "./browser-seed";

export type ProbeWin = Window & {
  __trackCodingIntervals?: boolean;
  __codingIntervalCount?: number;
  __activeCodingIntervals?: Set<number>;
};
type QueryOpts = { sessionId?: string };
type PromptLog = { text: string; mode?: string | undefined };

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
  role: "user" | "assistant",
  text: string,
  tools: PersonalCodingMessage["tools"] = [],
): PersonalCodingMessage => ({ id, role, text, tools });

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
  workspaces: Parameters<typeof mockKabiroFunctions>[1]["workspaces"] = unavailableCompute,
) =>
  mockKabiroFunctions(page, {
    runtime: {
      startPersonal: async (_a, id) =>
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
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  const panel = page.locator(".agent-panel");
  await panel.getByRole("button", { name: /Open IDE/ }).click();
  return panel;
}

export const mockIDEHtml = (parentOrigin: string) =>
  `<!doctype html><html><body><div id="mock-ide-status" data-select-count="0">Mock IDE Ready</div><script>const p=${JSON.stringify(parentOrigin)};let n=0;const el=document.getElementById("mock-ide-status");window.addEventListener("message",(e)=>{if(e.origin!==p)return;const d=e.data;if(!d||typeof d!=="object"||d.type!=="kabiro:select-workspace")return;n+=1;if(el){el.dataset.selectCount=String(n);el.textContent="select-workspace:"+n;}if(n>=2)window.parent.postMessage({type:"kabiro:workspace-selected",workspaceID:d.workspaceID},p);});window.parent.postMessage({type:"kabiro:ide-ready"},p);</script></body></html>`;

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
  reply: PersonalCodingMessage,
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
      prompt: async (_a: string, id: string, input: { text: string; mode?: string }) => {
        expect(id).toBe(workspaceID);
        prompts.push({ text: input.text, mode: input.mode });
        view = {
          ...view,
          ...(opts.onPrompt?.() ?? {}),
          messages: [
            ...view.messages,
            msg(`msg-u-${prompts.length + 1}`, "user", input.text),
            reply,
          ],
        };
        return structuredClone(view);
      },
      ...opts.extra,
    },
  } as unknown as KabiroServices["workspaces"];
  await mockKabiroFunctions(page, { workspaces });
  const set = (p: Partial<PersonalCodingView>) => {
    view = { ...view, ...p };
  };
  return { prompts, calls: () => calls, get: () => view, set };
}
