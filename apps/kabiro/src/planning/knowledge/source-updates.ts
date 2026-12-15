import { createHash, createHmac } from "node:crypto";
import { asc, eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { timingSafeEqualString } from "../../agents/turn-authority/api";
import { reportFailure } from "../../platform/server/failure-log";
import { readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { consumeObservedBranch, kabiroForgeSource } from "./forge-source";
import {
  type KnowledgeSourceUpdateRecord,
  mutateProjectKnowledgeState,
  parseKnowledgeState,
  readProjectKnowledgeState,
} from "./repository-source";

type Database = ReturnType<typeof createDatabase>;
type Forge = Pick<
  ReturnType<typeof createForgejoClient>,
  "listPushHooks" | "createPushHook" | "configurePushHook" | "getDefaultBranch"
>;
const push = z.object({
  ref: z.string().max(300),
  after: z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/),
  repository: z.object({ full_name: z.string().max(300), default_branch: z.string().max(200) }),
});
const repositoryEnvelope = z.object({ repository: z.object({ full_name: z.string().max(300) }) });

export const wikiHookSecret = (key: string, projectID: string) =>
  createHmac("sha256", key).update(`kabiro-wiki-push:${projectID}`).digest("hex");

function sourceUpdateConfigDigest(
  target: string,
  branchFilter: string,
  events: readonly string[],
  secret: string,
): string {
  const secretHash = createHash("sha256").update(secret).digest("hex");
  return createHash("sha256")
    .update(
      JSON.stringify({ target, branchFilter, events: [...new Set(events)].sort(), secretHash }),
    )
    .digest("hex");
}

function nextSourceUpdate(
  projectId: string,
  existing: KnowledgeSourceUpdateRecord | undefined,
  patch: Pick<KnowledgeSourceUpdateRecord, "state" | "targetUrl" | "error"> &
    Partial<Pick<KnowledgeSourceUpdateRecord, "hookId" | "configDigest">>,
): KnowledgeSourceUpdateRecord {
  const now = new Date().toISOString();
  return existing
    ? { ...existing, ...patch, updatedAt: now }
    : {
        id: crypto.randomUUID(),
        projectId,
        hookId: null,
        eventVersion: "0",
        handledVersion: "0",
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
        ...patch,
      };
}

function hookMatchesDesired(
  hook: { active: boolean; events: string[]; targetURL: string; branchFilter: string },
  target: string,
  branchFilter: string,
  events: readonly string[],
): boolean {
  if (!hook.active || hook.targetURL !== target || hook.branchFilter !== branchFilter) return false;
  const desired = new Set(events);
  const actual = new Set(hook.events);
  return actual.size === desired.size && [...actual].every((e) => desired.has(e));
}

export function createWikiSourceUpdates(options: {
  database: Database;
  forge: Forge;
  apiURL: string;
  publicURL?: string;
  owner: string;
  receiverURL: string;
  signingKey: string;
  reconcile(projectID: string): Promise<unknown>;
  hookEvents?: string[];
  onRepositoryEvent?: (input: {
    projectID: string;
    event: string;
    deliveryID: string;
    payload: unknown;
  }) => Promise<{ disposition: "routed" | "broadcast" | "ignored" }>;
}) {
  const db = options.database.db;
  const receiver = new URL(options.receiverURL);
  if (
    !["http:", "https:"].includes(receiver.protocol) ||
    receiver.username ||
    receiver.password ||
    options.signingKey.length < 32
  )
    throw new Error("Wiki webhook receiver and signing key must be configured securely");
  const targetPrefix = new URL("/api/wiki/source-events/", receiver).href;
  const ensureQueue = createKeyedQueue();
  const desiredEvents = [...new Set(options.hookEvents ?? ["push"])].sort();
  let draining: Promise<boolean> | undefined;

  async function project(projectID: string) {
    const [row] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return {
      ...row,
      repository: kabiroForgeSource(row.url, options.apiURL, options.owner, options.publicURL),
    };
  }

  const mutateLatest = <T>(
    projectID: string,
    mutate: (
      entry: KnowledgeSourceUpdateRecord | undefined,
    ) => { next: KnowledgeSourceUpdateRecord; result: T } | { skip: true; result: T },
  ) =>
    mutateProjectKnowledgeState(options.database, projectID, (state) => {
      const outcome = mutate(state.sourceUpdate ?? undefined);
      return "skip" in outcome
        ? outcome
        : { state: { ...state, sourceUpdate: outcome.next }, result: outcome.result };
    });

  const patchLatest = (
    projectID: string,
    patch: (entry: KnowledgeSourceUpdateRecord) => Partial<KnowledgeSourceUpdateRecord>,
  ) =>
    mutateLatest(projectID, (entry) =>
      entry
        ? {
            next: { ...entry, ...patch(entry), updatedAt: new Date().toISOString() },
            result: undefined,
          }
        : { skip: true, result: undefined },
    );

  function ensure(projectID: string) {
    return ensureQueue.run(projectID, async () => {
      const current = await project(projectID);
      const target = `${targetPrefix}${projectID}`;
      try {
        const matches = (await options.forge.listPushHooks(current.repository)).filter(
          (h) => h.targetURL === target,
        );
        if (matches.length > 1) throw new Error("Multiple Kabiro hooks share one identity");
        const secret = wikiHookSecret(options.signingKey, projectID);
        const branchFilter = desiredEvents.length > 1 ? "*" : current.branch;
        const configDigest = sourceUpdateConfigDigest(target, branchFilter, desiredEvents, secret);
        const latest = (await readProjectKnowledgeState(db, projectID)).sourceUpdate ?? undefined;
        const observed = matches[0];
        const id = observed
          ? latest?.configDigest === configDigest &&
            hookMatchesDesired(observed, target, branchFilter, desiredEvents)
            ? observed.id
            : await options.forge.configurePushHook(
                current.repository,
                observed.id,
                target,
                secret,
                branchFilter,
                desiredEvents,
              )
          : await options.forge.createPushHook(
              current.repository,
              target,
              secret,
              branchFilter,
              desiredEvents,
            );
        await mutateLatest(projectID, (existing) =>
          existing &&
          existing.state === "ready" &&
          existing.targetUrl === target &&
          existing.hookId === id &&
          existing.configDigest === configDigest &&
          existing.error === null
            ? { skip: true, result: undefined }
            : {
                next: nextSourceUpdate(projectID, existing, {
                  state: "ready",
                  targetUrl: target,
                  hookId: id,
                  configDigest,
                  error: null,
                }),
                result: undefined,
              },
        );
      } catch {
        await mutateLatest(projectID, (existing) => ({
          next: nextSourceUpdate(projectID, existing, {
            state: "failed",
            targetUrl: target,
            error: "Wiki source hook setup needs retry.",
          }),
          result: undefined,
        }));
      }
    });
  }

  async function handlePush(projectID: string, value: unknown): Promise<Response> {
    const parsed = push.safeParse(value);
    if (!parsed.success) return new Response(null, { status: 400 });
    const cur = await project(projectID);
    if (
      parsed.data.repository.full_name !== `${cur.repository.owner}/${cur.repository.name}` ||
      parsed.data.repository.default_branch !== cur.branch
    )
      return new Response(null, { status: 403 });
    if (parsed.data.ref !== `refs/heads/${cur.branch}` || /^0+$/.test(parsed.data.after))
      return new Response(null, { status: 204 });
    const updated = await mutateLatest(projectID, (entry) => {
      if (!entry) return { skip: true, result: false };
      const nowMs = Date.now();
      const soonMs = nowMs + 1_000;
      const ev = BigInt(entry.eventVersion);
      const curNext = Date.parse(entry.nextAttemptAt);
      const nextAttemptAt =
        BigInt(entry.handledVersion) === ev || Number.isNaN(curNext)
          ? new Date(soonMs).toISOString()
          : new Date(Math.min(curNext, soonMs)).toISOString();
      return {
        next: {
          ...entry,
          eventVersion: (ev + 1n).toString(),
          nextAttemptAt,
          updatedAt: new Date(nowMs).toISOString(),
        },
        result: true,
      };
    });
    if (!updated) return new Response(null, { status: 503 });
    void drain().catch(reportFailure("Wiki event reconciliation needs retry"));
    return new Response(null, { status: 202 });
  }

  async function receive(request: Request, projectID: string): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const bodyRes = await readBoundedRequestBody(request, { maxBytes: 1024 * 1024 });
    if (!bodyRes.ok)
      return new Response(null, { status: bodyRes.reason === "too-large" ? 413 : 400 });
    const body = Buffer.from(bodyRes.bytes);
    const sig =
      request.headers.get("x-forgejo-signature") ?? request.headers.get("x-gitea-signature") ?? "";
    const expected = createHmac("sha256", wikiHookSecret(options.signingKey, projectID))
      .update(body)
      .digest("hex");
    if (!/^[a-f0-9]{64}$/i.test(sig) || !timingSafeEqualString(sig.toLowerCase(), expected))
      return new Response(null, { status: 403 });
    let value: unknown;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch {
      return new Response(null, { status: 400 });
    }
    const event =
      request.headers.get("x-forgejo-event") ?? request.headers.get("x-gitea-event") ?? "";
    if (event === "push") return handlePush(projectID, value);
    const env = options.onRepositoryEvent ? repositoryEnvelope.safeParse(value) : undefined;
    if (!env?.success) return new Response(null, { status: 400 });
    const cur = await project(projectID);
    if (env.data.repository.full_name !== `${cur.repository.owner}/${cur.repository.name}`)
      return new Response(null, { status: 403 });
    const deliveryID =
      request.headers.get("x-forgejo-delivery") ?? request.headers.get("x-gitea-delivery") ?? "";
    const outcome = await options.onRepositoryEvent?.({
      projectID,
      event,
      deliveryID,
      payload: value,
    });
    return new Response(null, { status: outcome?.disposition === "ignored" ? 204 : 202 });
  }

  async function drain(): Promise<boolean> {
    if (draining) return draining;
    const task = (async (): Promise<boolean> => {
      const su = expression`${projectTable.knowledgeState}->'sourceUpdate'`;
      const candidateRows = await db
        .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`${su} IS NOT NULL AND (${su}->>'handledVersion')::bigint < (${su}->>'eventVersion')::bigint AND (${su}->>'nextAttemptAt')::timestamptz <= now()`,
        );
      const nowMs = Date.now();
      const pending = candidateRows
        .flatMap((row) => {
          const latest = parseKnowledgeState(row.knowledgeState).sourceUpdate;
          if (
            !latest ||
            BigInt(latest.handledVersion) >= BigInt(latest.eventVersion) ||
            (Date.parse(latest.nextAttemptAt) || 0) > nowMs
          )
            return [];
          return [
            {
              id: row.id,
              version: latest.eventVersion,
              updatedAt: Date.parse(latest.updatedAt) || 0,
            },
          ];
        })
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, 20);
      await runBounded(pending, 6, async (row) => {
        try {
          const startedAt = Date.now();
          await options.reconcile(row.id);
          const cur = await project(row.id);
          const head =
            consumeObservedBranch(options.forge, cur.repository, startedAt) ??
            (await options.forge.getDefaultBranch(cur.repository));
          const ks = await readProjectKnowledgeState(db, row.id);
          const gen = ks.generation?.sourceCommitSha === head.headSha ? ks.generation : null;
          const hasActive = gen?.state === "pending" || gen?.state === "running";
          const hasTerminal =
            gen?.state === "succeeded" ||
            gen?.state === "failed" ||
            ks.lastSucceededCommitSha === head.headSha;
          if (head.name !== cur.branch || hasActive || !hasTerminal) {
            await patchLatest(row.id, () => ({
              nextAttemptAt: new Date(Date.now() + 15_000).toISOString(),
            }));
            return;
          }
          await patchLatest(row.id, (e) => {
            const handled = BigInt(e.handledVersion);
            const target = BigInt(row.version);
            return {
              handledVersion: (handled > target ? handled : target).toString(),
              error: null,
            };
          });
        } catch {
          await patchLatest(row.id, () => ({
            nextAttemptAt: new Date(Date.now() + 30_000).toISOString(),
            error: "Wiki source update will retry.",
          }));
        }
      });
      return pending.length > 0;
    })();
    draining = task;
    try {
      return await task;
    } finally {
      if (draining === task) draining = undefined;
    }
  }

  async function repair(): Promise<boolean> {
    const latest = expression`${projectTable.knowledgeState}->'sourceUpdate'`;
    const rows = await db
      .select({
        id: projectTable.id,
        branch: projectTable.defaultBranch,
        state: expression<string>`COALESCE(${latest}->>'state', '')`,
        targetUrl: expression<string>`COALESCE(${latest}->>'targetUrl', '')`,
        configDigest: expression<string | null>`${latest}->>'configDigest'`,
      })
      .from(projectTable)
      .orderBy(asc(projectTable.id));
    const projects = rows.filter((r) => {
      const target = `${targetPrefix}${r.id}`;
      const digest = sourceUpdateConfigDigest(
        target,
        desiredEvents.length > 1 ? "*" : r.branch,
        desiredEvents,
        wikiHookSecret(options.signingKey, r.id),
      );
      return r.state !== "ready" || r.targetUrl !== target || r.configDigest !== digest;
    });
    await runBounded(projects, 6, async (row) => {
      try {
        await ensure(row.id);
      } catch {
        /* Unsupported source is rejected, never read through Forgejo. */
      }
    });
    return projects.length > 0 || (await drain());
  }
  return { ensure, receive, drain, repair };
}
