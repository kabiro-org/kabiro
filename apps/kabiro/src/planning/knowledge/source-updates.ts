import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { asc, eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { reportFailure } from "../../platform/server/failure-log";
import { readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { kabiroForgeSource } from "./forge-source";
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
const repositoryEnvelope = z.object({
  repository: z.object({ full_name: z.string().max(300) }),
});

function isValidWebhookSignature(
  request: Request,
  body: Buffer,
  signingKey: string,
  projectID: string,
): boolean {
  const signature =
    request.headers.get("x-forgejo-signature") ?? request.headers.get("x-gitea-signature") ?? "";
  const expected = createHmac("sha256", wikiHookSecret(signingKey, projectID))
    .update(body)
    .digest();
  return (
    /^[a-f0-9]{64}$/i.test(signature) && timingSafeEqual(Buffer.from(signature, "hex"), expected)
  );
}

function parseWebhookJson(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body.toString("utf8")) };
  } catch {
    return { ok: false };
  }
}

export function wikiHookSecret(key: string, projectID: string) {
  return createHmac("sha256", key).update(`kabiro-wiki-push:${projectID}`).digest("hex");
}

type SourceUpdateEntry = KnowledgeSourceUpdateRecord & {
  configDigest?: string | null;
};

export function sourceUpdateConfigDigest(
  target: string,
  branchFilter: string,
  events: readonly string[],
  secret: string,
): string {
  const secretHash = createHash("sha256").update(secret).digest("hex");
  const normalizedEvents = [...new Set(events)].sort();
  return createHash("sha256")
    .update(JSON.stringify({ target, branchFilter, events: normalizedEvents, secretHash }))
    .digest("hex");
}

function hookMatchesDesired(
  hook: { active: boolean; events: string[]; targetURL: string; branchFilter: string },
  target: string,
  branchFilter: string,
  events: readonly string[],
): boolean {
  if (!hook.active || hook.targetURL !== target || hook.branchFilter !== branchFilter) {
    return false;
  }
  const desired = new Set(events);
  const actual = new Set(hook.events);
  if (actual.size !== desired.size) return false;
  for (const event of actual) {
    if (!desired.has(event)) return false;
  }
  return true;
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
  async function mutateLatestSourceUpdate<T>(
    projectID: string,
    mutate: (
      entry: KnowledgeSourceUpdateRecord | undefined,
    ) => { next: KnowledgeSourceUpdateRecord; result: T } | { skip: true; result: T },
  ): Promise<T | undefined> {
    return mutateProjectKnowledgeState(options.database, projectID, (state) => {
      const currentEntry = state.sourceUpdates.at(-1);
      const outcome = mutate(currentEntry);
      if ("skip" in outcome) return outcome;
      const sourceUpdates = currentEntry
        ? [...state.sourceUpdates.slice(0, -1), outcome.next]
        : [outcome.next];
      return { state: { ...state, sourceUpdates }, result: outcome.result };
    });
  }
  function ensure(projectID: string) {
    return ensureQueue.run(projectID, async () => {
      const current = await project(projectID);
      const target = `${targetPrefix}${projectID}`;
      try {
        const matches = (await options.forge.listPushHooks(current.repository)).filter(
          (hook) => hook.targetURL === target,
        );
        if (matches.length > 1) throw new Error("Multiple Kabiro hooks share one identity");
        const secret = wikiHookSecret(options.signingKey, projectID);
        const events = [...new Set(options.hookEvents ?? ["push"])].sort();
        const branchFilter = events.length > 1 ? "*" : current.branch;
        const configDigest = sourceUpdateConfigDigest(target, branchFilter, events, secret);
        const existingState = await readProjectKnowledgeState(db, projectID);
        const existingLatest = existingState.sourceUpdates.at(-1) as SourceUpdateEntry | undefined;
        const digestMatches = existingLatest?.configDigest === configDigest;
        const observed = matches[0];
        const id = observed
          ? digestMatches && hookMatchesDesired(observed, target, branchFilter, events)
            ? observed.id
            : await options.forge.configurePushHook(
                current.repository,
                observed.id,
                target,
                secret,
                branchFilter,
                events,
              )
          : await options.forge.createPushHook(
              current.repository,
              target,
              secret,
              branchFilter,
              events,
            );
        await mutateLatestSourceUpdate(projectID, (existing) => {
          const currentEntry = existing as SourceUpdateEntry | undefined;
          if (
            currentEntry &&
            currentEntry.state === "ready" &&
            currentEntry.targetUrl === target &&
            currentEntry.hookId === id &&
            currentEntry.configDigest === configDigest &&
            currentEntry.error === null &&
            currentEntry.leaseOwner === null &&
            currentEntry.leaseExpiresAt === null
          ) {
            return { skip: true, result: undefined };
          }
          const now = new Date().toISOString();
          const next: SourceUpdateEntry = currentEntry
            ? {
                ...currentEntry,
                state: "ready",
                targetUrl: target,
                hookId: id,
                configDigest,
                error: null,
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: now,
              }
            : {
                id: crypto.randomUUID(),
                projectId: projectID,
                state: "ready",
                targetUrl: target,
                hookId: id,
                configDigest,
                eventVersion: "0",
                handledVersion: "0",
                nextAttemptAt: now,
                error: null,
                leaseOwner: null,
                leaseExpiresAt: null,
                createdAt: now,
                updatedAt: now,
              };
          return { next, result: undefined };
        });
      } catch {
        // Never blind-retry an ambiguous create. The next ensure discovers the exact target first.
        await mutateLatestSourceUpdate(projectID, (existing) => {
          const now = new Date().toISOString();
          const next: KnowledgeSourceUpdateRecord = existing
            ? {
                ...existing,
                state: "failed",
                targetUrl: target,
                error: "Wiki source hook setup needs retry.",
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: now,
              }
            : {
                id: crypto.randomUUID(),
                projectId: projectID,
                state: "failed",
                targetUrl: target,
                hookId: null,
                eventVersion: "0",
                handledVersion: "0",
                nextAttemptAt: now,
                error: "Wiki source hook setup needs retry.",
                leaseOwner: null,
                leaseExpiresAt: null,
                createdAt: now,
                updatedAt: now,
              };
          return { next, result: undefined };
        });
      }
    });
  }
  async function handleRepositoryEvent(
    projectID: string,
    event: string,
    deliveryID: string,
    value: unknown,
  ): Promise<Response> {
    if (!options.onRepositoryEvent) return new Response(null, { status: 400 });
    const env = repositoryEnvelope.safeParse(value);
    if (!env.success) return new Response(null, { status: 400 });
    const current = await project(projectID);
    if (env.data.repository.full_name !== `${current.repository.owner}/${current.repository.name}`)
      return new Response(null, { status: 403 });
    const outcome = await options.onRepositoryEvent({
      projectID,
      event,
      deliveryID,
      payload: value,
    });
    return new Response(null, { status: outcome.disposition === "ignored" ? 204 : 202 });
  }
  async function handlePushEvent(projectID: string, value: unknown): Promise<Response> {
    const parsed = push.safeParse(value);
    if (!parsed.success) return new Response(null, { status: 400 });
    const current = await project(projectID);
    if (
      parsed.data.repository.full_name !==
        `${current.repository.owner}/${current.repository.name}` ||
      parsed.data.repository.default_branch !== current.branch
    )
      return new Response(null, { status: 403 });
    if (parsed.data.ref !== `refs/heads/${current.branch}` || /^0+$/.test(parsed.data.after))
      return new Response(null, { status: 204 });
    const updated = await mutateLatestSourceUpdate(projectID, (entry) => {
      if (!entry) return { skip: true, result: false };
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const oneSecondLaterMs = nowMs + 1_000;
      const eventVersion = BigInt(entry.eventVersion);
      const handledVersion = BigInt(entry.handledVersion);
      const currentNextMs = Date.parse(entry.nextAttemptAt);
      const nextAttemptAt =
        handledVersion === eventVersion || Number.isNaN(currentNextMs)
          ? new Date(oneSecondLaterMs).toISOString()
          : new Date(Math.min(currentNextMs, oneSecondLaterMs)).toISOString();
      return {
        next: {
          ...entry,
          eventVersion: (eventVersion + 1n).toString(),
          nextAttemptAt,
          updatedAt: now,
        },
        result: true,
      };
    });
    if (!updated) return new Response(null, { status: 503 });
    // This wake-up is expendable. Persisted versions recover after restart and before acknowledgement.
    void drain().catch(reportFailure("Wiki event reconciliation needs retry"));
    return new Response(null, { status: 202 });
  }
  async function receive(request: Request, projectID: string): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const bodyResult = await readBoundedRequestBody(request, { maxBytes: 1024 * 1024 });
    if (!bodyResult.ok)
      return new Response(null, { status: bodyResult.reason === "too-large" ? 413 : 400 });
    const body = Buffer.from(bodyResult.bytes);
    if (!isValidWebhookSignature(request, body, options.signingKey, projectID))
      return new Response(null, { status: 403 });
    const event =
      request.headers.get("x-forgejo-event") ?? request.headers.get("x-gitea-event") ?? "";
    const deliveryID =
      request.headers.get("x-forgejo-delivery") ?? request.headers.get("x-gitea-delivery") ?? "";
    const parsedBody = parseWebhookJson(body);
    if (!parsedBody.ok) return new Response(null, { status: 400 });
    if (event !== "push")
      return handleRepositoryEvent(projectID, event, deliveryID, parsedBody.value);
    return handlePushEvent(projectID, parsedBody.value);
  }
  async function drain(): Promise<boolean> {
    if (draining) return draining;
    const task = (async (): Promise<boolean> => {
      const candidateRows = await db
        .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(${projectTable.knowledgeState}->'sourceUpdates', '[]'::jsonb)) AS su
            WHERE (su->>'handledVersion')::bigint < (su->>'eventVersion')::bigint
              AND (su->>'nextAttemptAt')::timestamptz <= now()
          )`,
        );
      const nowMs = Date.now();
      const pending = candidateRows
        .flatMap((row) => {
          const latest = parseKnowledgeState(row.knowledgeState).sourceUpdates.at(-1);
          if (!latest) return [];
          if (BigInt(latest.handledVersion) >= BigInt(latest.eventVersion)) return [];
          if ((Date.parse(latest.nextAttemptAt) || 0) > nowMs) return [];
          return [
            {
              id: row.id,
              version: latest.eventVersion,
              updatedAt: Date.parse(latest.updatedAt) || 0,
            },
          ];
        })
        .sort((left, right) => left.updatedAt - right.updatedAt)
        .slice(0, 20);
      for (const row of pending) {
        try {
          await options.reconcile(row.id);
          const current = await project(row.id);
          const head = await options.forge.getDefaultBranch(current.repository);
          const state = await readProjectKnowledgeState(db, row.id);
          const hasActiveForHead = state.generations.some(
            (entry) =>
              entry.sourceCommitSha === head.headSha &&
              (entry.state === "pending" || entry.state === "running"),
          );
          const hasTerminalForHead = state.generations.some(
            (entry) =>
              entry.sourceCommitSha === head.headSha &&
              (entry.state === "succeeded" || entry.state === "failed"),
          );
          if (head.name !== current.branch || hasActiveForHead || !hasTerminalForHead) {
            await mutateLatestSourceUpdate(row.id, (entry) => {
              if (!entry) return { skip: true, result: undefined };
              return {
                next: {
                  ...entry,
                  nextAttemptAt: new Date(Date.now() + 15_000).toISOString(),
                  updatedAt: new Date().toISOString(),
                },
                result: undefined,
              };
            });
            continue;
          }
          await mutateLatestSourceUpdate(row.id, (entry) => {
            if (!entry) return { skip: true, result: undefined };
            const handled = BigInt(entry.handledVersion);
            const target = BigInt(row.version);
            return {
              next: {
                ...entry,
                handledVersion: (handled > target ? handled : target).toString(),
                error: null,
                updatedAt: new Date().toISOString(),
              },
              result: undefined,
            };
          });
        } catch {
          await mutateLatestSourceUpdate(row.id, (entry) => {
            if (!entry) return { skip: true, result: undefined };
            return {
              next: {
                ...entry,
                nextAttemptAt: new Date(Date.now() + 30_000).toISOString(),
                error: "Wiki source update will retry.",
                updatedAt: new Date().toISOString(),
              },
              result: undefined,
            };
          });
        }
      }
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
    const latest = expression`(COALESCE(${projectTable.knowledgeState}->'sourceUpdates', '[]'::jsonb)->-1)`;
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
    const events = [...new Set(options.hookEvents ?? ["push"])].sort();
    const projects = rows.filter((row) => {
      const target = `${targetPrefix}${row.id}`;
      const branchFilter = events.length > 1 ? "*" : row.branch;
      const desiredDigest = sourceUpdateConfigDigest(
        target,
        branchFilter,
        events,
        wikiHookSecret(options.signingKey, row.id),
      );
      return (
        row.state !== "ready" || row.targetUrl !== target || row.configDigest !== desiredDigest
      );
    });
    for (const row of projects) {
      try {
        await ensure(row.id);
      } catch {
        /* Unsupported source is rejected, never read through Forgejo. */
      }
    }
    const drained = await drain();
    return projects.length > 0 || drained;
  }
  return { ensure, receive, drain, repair };
}
