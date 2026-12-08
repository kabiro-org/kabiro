import { and, desc, eq, inArray, ne, sql as query, type SQL } from "drizzle-orm";
import { buildBrowserSession } from "#db/schema";
import type { BuildBrowserResult } from "#domain/conversation/browser-tools";
import { type DesktopCall, desktopCallInput } from "#domain/conversation/desktop-tools";
import { createReviewMedia } from "../../coding/review/api";
import {
  createBrowserCallGuard,
  dispatchBrowserOperation,
  executeBrowserCall,
  renewTurnBrowser,
} from "./browser-controller-actions";
import {
  type BrowserMediaContext,
  finishBrowserRecording,
  finishTerminalRecording,
  interruptRecordings,
} from "./browser-controller-media";
import {
  authorizeBrowserSession,
  authorizeRuntimeBrowser,
  prepareBrowserSession,
  readBrowserSession,
  validateBrowserAuthorityIn,
} from "./browser-controller-session";
import {
  type BrowserControllerDatabase,
  type BrowserNativeClient,
  type BrowserSession,
  classifyBrowserSession,
  LIVE_BROWSER_STATES,
  ownerIdentity,
  reopenableBrowserFailure,
  safeBrowserFailureMessage,
} from "./browser-controller-types";
import { createAgentTurnStore } from "./turn-store";

export function createBuildBrowserController(
  database: BrowserControllerDatabase,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const turns = createAgentTurnStore(database);
  const renewing = new Set<string>();
  const terminalSessions = new Set<string>();
  const closing = new Map<string, Promise<void>>();
  const guard = createBrowserCallGuard();
  const sessionCtx = { database, secret, turns, native };

  async function closeSession(id: string, cause?: unknown) {
    const previous = closing.get(id);
    if (previous) return previous;
    const safeReason = safeBrowserFailureMessage(cause);
    const summary = safeReason ? `Inspection ended: ${safeReason}` : null;
    const reopenAllowed = reopenableBrowserFailure(cause);
    const work = (async () => {
      await database.db
        .update(buildBrowserSession)
        .set({
          state: "closing",
          meta: query`${buildBrowserSession.meta} || jsonb_build_object(
            'reopenAllowed', ${reopenAllowed}::boolean,
            'cleanupIntendedAt', COALESCE(${buildBrowserSession.meta}->>'cleanupIntendedAt', now()::text),
            'outcomeSummary', COALESCE(${summary}::text, ${buildBrowserSession.meta}->>'outcomeSummary')
          )`,
        })
        .where(
          and(
            eq(buildBrowserSession.id, id),
            inArray(buildBrowserSession.state, LIVE_BROWSER_STATES),
          ),
        );
      const session = await readBrowserSession(database, id);
      if (!session || classifyBrowserSession(session).state === "closed") return;
      await interruptRecordings(
        database,
        { kind: "session", sessionID: id },
        "Recording interrupted. App observations and QA results are retained separately.",
      );
      guard.clearObservation(id);
      const fallbackSummary = (fallback: string) =>
        query`CASE WHEN ${buildBrowserSession.meta}->>'outcomeSummary' LIKE 'Inspection ended: %'
          THEN ${buildBrowserSession.meta}->>'outcomeSummary' ELSE ${fallback}::text END`;
      try {
        await native.close(session);
        await database.db
          .update(buildBrowserSession)
          .set({
            state: "closed",
            meta: query`${buildBrowserSession.meta} || jsonb_build_object(
              'cleanupConfirmedAt', now()::text,
              'outcomeSummary', ${fallbackSummary(
                "Original native Browser Actor and template deletion confirmed",
              )}
            )`,
          })
          .where(and(eq(buildBrowserSession.id, id), eq(buildBrowserSession.state, "closing")));
      } catch {
        // Parent teardown or a disconnected control socket is not native absence.
        await database.db
          .update(buildBrowserSession)
          .set({
            meta: query`${buildBrowserSession.meta} || jsonb_build_object(
              'outcomeSummary', ${fallbackSummary(
                "Native Browser cleanup is unconfirmed; retain its original identity for cleanup",
              )}
            )`,
          })
          .where(and(eq(buildBrowserSession.id, id), eq(buildBrowserSession.state, "closing")));
      }
    })();
    closing.set(id, work);
    try {
      await work;
    } finally {
      closing.delete(id);
    }
  }

  async function closeWhere(where: SQL | undefined) {
    const sessions = await database.db
      .select({ id: buildBrowserSession.id })
      .from(buildBrowserSession)
      .where(where);
    await Promise.all(sessions.map(({ id }) => closeSession(id)));
  }

  const actionCtx = { ...sessionCtx, media, guard, closeSession };
  const mediaCtx: BrowserMediaContext = {
    database,
    turns,
    media,
    validateCurrentIn: validateBrowserAuthorityIn,
    dispatch: (session, ownerToken, action, call, signal) =>
      dispatchBrowserOperation(sessionCtx, session, ownerToken, action, call, signal),
  };

  return {
    prepare: (turnID: string, ownerToken: string) =>
      prepareBrowserSession(sessionCtx, turnID, ownerToken),
    authorize: (
      id: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) =>
      authorizeBrowserSession(
        sessionCtx,
        id,
        authorization,
        purpose === "facade" ? "facade" : "active",
      ),
    authorizeRuntime: (
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) => authorizeRuntimeBrowser(sessionCtx, attemptID, turnID, authorization, purpose),
    call: (
      session: BrowserSession,
      ownerToken: string,
      input: unknown,
      requestID: string | number,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> =>
      executeBrowserCall(actionCtx, session, ownerToken, input, requestID, signal),

    async callDesktop(
      session: BrowserSession,
      ownerToken: string,
      input: DesktopCall,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> {
      const parsed = desktopCallInput.parse(input);
      const output = await dispatchBrowserOperation(
        sessionCtx,
        session,
        ownerToken,
        "desktop-call",
        parsed,
        signal,
      );
      if (parsed.name === "desktop_shell") terminalSessions.add(session.id);
      return { content: [{ type: "text", text: (output.data ?? "{}").slice(0, 32_768) }] };
    },

    async finishRecording(session: BrowserSession, ownerToken: string, signal?: AbortSignal) {
      await finishBrowserRecording(mediaCtx, session, ownerToken, signal);
      if (terminalSessions.delete(session.id)) {
        await finishTerminalRecording(mediaCtx, session, ownerToken, signal);
      }
    },

    async finishTurnRecording(turnID: string, ownerToken: string, signal?: AbortSignal) {
      try {
        const [latest] = await database.db
          .select({ id: buildBrowserSession.id })
          .from(buildBrowserSession)
          .where(
            and(
              eq(buildBrowserSession.turnId, turnID),
              eq(buildBrowserSession.ownerId, ownerIdentity(ownerToken)),
              eq(buildBrowserSession.state, "active"),
            ),
          )
          .orderBy(desc(buildBrowserSession.ordinal))
          .limit(1);
        const session = latest ? await readBrowserSession(database, latest.id) : undefined;
        if (session) await this.finishRecording(session, ownerToken, signal);
      } catch {
        // Media failure must not change the QA verdict or block exact cleanup.
      }
    },

    renewTurn: (turnID: string, ownerToken: string) =>
      renewTurnBrowser(actionCtx, renewing, turnID, ownerToken),

    async closeTurn(turnID: string) {
      await interruptRecordings(
        database,
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      const sessions = await database.db
        .select({ id: buildBrowserSession.id, ownerID: buildBrowserSession.ownerId })
        .from(buildBrowserSession)
        .where(eq(buildBrowserSession.turnId, turnID));
      await Promise.all(sessions.map(({ id }) => closeSession(id)));
      for (const session of sessions) guard.clearTurnOwner(turnID, session.ownerID);
    },

    closeChange: (changeID: string) =>
      closeWhere(
        and(eq(buildBrowserSession.changeId, changeID), ne(buildBrowserSession.state, "closed")),
      ),
    reconcileCleanup: () => closeWhere(eq(buildBrowserSession.state, "closing")),
    recover: (attemptID?: string) =>
      closeWhere(
        and(
          ne(buildBrowserSession.state, "closed"),
          attemptID === undefined
            ? undefined
            : and(
                eq(buildBrowserSession.runtimeAttemptId, attemptID),
                eq(buildBrowserSession.state, "closing"),
              ),
        ),
      ),
  };
}
