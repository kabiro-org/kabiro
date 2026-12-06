import type { Setter } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { plainErrorMessage } from "../command-error";
import { serverCall } from "../server-functions/result";
import {
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../server-functions/workspaces";
import type { PersonalCodingSpace, PersonalCodingView } from "../workspace/contracts";

export type StudioQueuedPrompt = {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
};

type ActionsContext = {
  workspaceID: () => string;
  space: () => PersonalCodingSpace;
  selectedSessionId: () => string | undefined;
  view: () => PersonalCodingView | undefined;
  activeDiff: () => { path: string; diff: string } | null;
  actionBusy: () => boolean;
  shipping: () => boolean;
  setView: Setter<PersonalCodingView | undefined>;
  setSelectedSessionId: Setter<string | undefined>;
  setSending: Setter<boolean>;
  setError: Setter<string>;
  setDiffOpen: Setter<boolean>;
  setActiveDiff: Setter<{ path: string; diff: string } | null>;
  setDiffLoading: Setter<boolean>;
  setShipping: Setter<boolean>;
  setShippedResult: Setter<{ ticketId: string; branch: string } | null>;
  setActionBusy: Setter<boolean>;
};

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

function sessionOptions(ctx: ActionsContext) {
  const sessionId = ctx.selectedSessionId();
  return {
    space: ctx.space(),
    ...(sessionId ? { sessionId } : {}),
  };
}

async function sendPromptAction(ctx: ActionsContext, item: StudioQueuedPrompt) {
  ctx.setSending(true);
  ctx.setError("");
  ctx.setShippedResult(null);
  try {
    const next = await serverCall(
      sendPersonalCodingPrompt({
        data: [
          ctx.workspaceID(),
          {
            text: item.text,
            mode: item.mode,
            ...sessionOptions(ctx),
            ...(item.focus ? { studioFocus: item.focus } : {}),
          },
        ],
      }),
    );
    ctx.setView(next);
    if (next.sessionId) ctx.setSelectedSessionId(next.sessionId);
  } catch (cause) {
    ctx.setError(errorText(cause));
  } finally {
    ctx.setSending(false);
  }
}

async function runBusyAction(ctx: ActionsContext, task: () => Promise<void>) {
  if (ctx.actionBusy()) return;
  ctx.setActionBusy(true);
  ctx.setError("");
  try {
    await task();
  } catch (cause) {
    ctx.setError(errorText(cause));
  } finally {
    ctx.setActionBusy(false);
  }
}

async function openFileDiffAction(ctx: ActionsContext, path: string) {
  if (ctx.activeDiff()?.path === path) {
    ctx.setActiveDiff(null);
    return;
  }
  ctx.setDiffLoading(true);
  try {
    ctx.setActiveDiff(
      await serverCall(diffPersonalCodingFile({ data: [ctx.workspaceID(), path] })),
    );
  } catch (cause) {
    ctx.setError(errorText(cause));
  } finally {
    ctx.setDiffLoading(false);
  }
}

async function shipToReviewAction(ctx: ActionsContext, refresh: () => Promise<void>) {
  if (ctx.shipping() || (ctx.view()?.dirtyFiles.length ?? 0) === 0) return;
  ctx.setShipping(true);
  ctx.setError("");
  try {
    const title = ctx.view()?.sessionTitle;
    const res = await serverCall(
      shipPersonalCoding({
        data: [ctx.workspaceID(), { space: ctx.space(), ...(title ? { title } : {}) }],
      }),
    );
    ctx.setShippedResult({ ticketId: res.ticketId, branch: res.branch });
    ctx.setDiffOpen(false);
    ctx.setActiveDiff(null);
    await refresh();
  } catch (cause) {
    ctx.setError(errorText(cause));
  } finally {
    ctx.setShipping(false);
  }
}

export function createPersonalCodingActions(ctx: ActionsContext) {
  let refreshInFlight = false;

  async function refresh() {
    if (refreshInFlight) return;
    refreshInFlight = true;
    try {
      const next = await serverCall(
        getPersonalCodingView({ data: [ctx.workspaceID(), sessionOptions(ctx)] }),
      );
      ctx.setView(next);
      if (next.sessionId && !ctx.selectedSessionId()) ctx.setSelectedSessionId(next.sessionId);
      if (next.lastError) ctx.setError(next.lastError);
    } catch (cause) {
      ctx.setError(errorText(cause));
    } finally {
      refreshInFlight = false;
    }
  }

  return {
    refresh,
    sendPromptNow: (item: StudioQueuedPrompt) => sendPromptAction(ctx, item),
    stop: async () => {
      try {
        ctx.setView(
          await serverCall(stopPersonalCoding({ data: [ctx.workspaceID(), sessionOptions(ctx)] })),
        );
      } catch (cause) {
        ctx.setError(errorText(cause));
      }
    },
    newSession: async () => {
      ctx.setError("");
      ctx.setShippedResult(null);
      try {
        const next = await serverCall(
          resetPersonalCoding({ data: [ctx.workspaceID(), { space: ctx.space() }] }),
        );
        ctx.setView(next);
        ctx.setSelectedSessionId(next.sessionId ?? undefined);
      } catch (cause) {
        ctx.setError(errorText(cause));
      }
    },
    undoLast: () =>
      runBusyAction(ctx, async () => {
        const next = await serverCall(
          undoPersonalCoding({ data: [ctx.workspaceID(), sessionOptions(ctx)] }),
        );
        ctx.setView(next);
        ctx.setActiveDiff(null);
      }),
    discard: (path?: string) =>
      runBusyAction(ctx, async () => {
        const next = await serverCall(
          discardPersonalCoding({ data: [ctx.workspaceID(), path, sessionOptions(ctx)] }),
        );
        ctx.setView(next);
        if (!path || ctx.activeDiff()?.path === path) ctx.setActiveDiff(null);
        if ((next.dirtyFiles?.length ?? 0) === 0) ctx.setDiffOpen(false);
      }),
    openFileDiff: (path: string) => openFileDiffAction(ctx, path),
    shipToReview: () => shipToReviewAction(ctx, refresh),
  };
}
