import { createHmac, timingSafeEqual } from "node:crypto";
import { asc, eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { kabiroForgeSource } from "./forge-source";
import {
  type KnowledgeSourceUpdateRecord,
  latestKnowledgeGeneration,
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

async function readBoundedBody(request: Request, limit: number): Promise<Buffer | Response> {
  if (Number(request.headers.get("content-length")) > limit)
    return new Response(null, { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const value = await reader.read();
      if (value.done) break;
      size += value.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(value.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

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

export function createWikiSourceUpdates(options: {
  database: Database;
  forge: Forge;
  apiURL: string;
  publicURL?: string;
  owner: string;
  receiverURL: string;
  signingKey: string;
  reconcile(projectID: string): Promise<void>;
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
  let draining: Promise<void> | undefined;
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
  async function ensure(projectID: string) {
    const current = await project(projectID);
    const target = new URL(`/api/wiki/source-events/${projectID}`, receiver).href;
    const lease = crypto.randomUUID();
    // Persist deterministic external intent before querying or creating a hook.
    const claimed = await mutateLatestSourceUpdate(projectID, (existing) => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const base: KnowledgeSourceUpdateRecord = existing
        ? { ...existing, targetUrl: target, updatedAt: now }
        : {
            id: crypto.randomUUID(),
            projectId: projectID,
            state: "create-intended",
            targetUrl: target,
            hookId: null,
            eventVersion: "0",
            handledVersion: "0",
            nextAttemptAt: now,
            error: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            createdAt: now,
            updatedAt: now,
          };
      const leaseExpired = !base.leaseExpiresAt || Date.parse(base.leaseExpiresAt) < nowMs;
      if (!leaseExpired) return { next: base, result: false };
      return {
        next: {
          ...base,
          leaseOwner: lease,
          leaseExpiresAt: new Date(nowMs + 60_000).toISOString(),
        },
        result: true,
      };
    });
    if (!claimed) return;
    try {
      const matches = (await options.forge.listPushHooks(current.repository)).filter(
        (hook) => hook.targetURL === target,
      );
      if (matches.length > 1) throw new Error("Multiple Kabiro hooks share one identity");
      const secret = wikiHookSecret(options.signingKey, projectID);
      const events = options.hookEvents ?? ["push"];
      const branchFilter = events.length > 1 ? "*" : current.branch;
      const id = matches[0]
        ? await options.forge.configurePushHook(
            current.repository,
            matches[0].id,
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
      await mutateLatestSourceUpdate(projectID, (entry) => {
        if (entry?.leaseOwner !== lease) return { skip: true, result: undefined };
        return {
          next: {
            ...entry,
            state: "ready",
            error: null,
            hookId: id,
            updatedAt: new Date().toISOString(),
          },
          result: undefined,
        };
      });
    } catch {
      // Never blind-retry an ambiguous create. The next ensure discovers the exact target first.
      await mutateLatestSourceUpdate(projectID, (entry) => {
        if (entry?.leaseOwner !== lease) return { skip: true, result: undefined };
        return {
          next: {
            ...entry,
            state: "failed",
            error: "Wiki source hook setup needs retry.",
            updatedAt: new Date().toISOString(),
          },
          result: undefined,
        };
      });
    } finally {
      await mutateLatestSourceUpdate(projectID, (entry) => {
        if (entry?.leaseOwner !== lease) return { skip: true, result: undefined };
        return {
          next: { ...entry, leaseOwner: null, leaseExpiresAt: null },
          result: undefined,
        };
      });
    }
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
    const bodyOrError = await readBoundedBody(request, 1024 * 1024);
    if (bodyOrError instanceof Response) return bodyOrError;
    if (!isValidWebhookSignature(request, bodyOrError, options.signingKey, projectID))
      return new Response(null, { status: 403 });
    const event =
      request.headers.get("x-forgejo-event") ?? request.headers.get("x-gitea-event") ?? "";
    const deliveryID =
      request.headers.get("x-forgejo-delivery") ?? request.headers.get("x-gitea-delivery") ?? "";
    const parsedBody = parseWebhookJson(bodyOrError);
    if (!parsedBody.ok) return new Response(null, { status: 400 });
    if (event !== "push")
      return handleRepositoryEvent(projectID, event, deliveryID, parsedBody.value);
    return handlePushEvent(projectID, parsedBody.value);
  }
  async function drain() {
    if (draining) return draining;
    const task = (async () => {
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
          const generation = latestKnowledgeGeneration(state.generations);
          if (
            generation?.state !== "succeeded" ||
            generation.sourceCommitSha !== head.headSha ||
            head.name !== current.branch
          ) {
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
    })();
    draining = task;
    try {
      await task;
    } finally {
      if (draining === task) draining = undefined;
    }
  }
  async function repair() {
    const projects = await db
      .select({ id: projectTable.id })
      .from(projectTable)
      .orderBy(asc(projectTable.id));
    for (const row of projects) {
      try {
        await ensure(row.id);
      } catch {
        /* Unsupported source is rejected, never read through Forgejo. */
      }
    }
    await drain();
  }
  return { ensure, receive, drain, repair };
}
