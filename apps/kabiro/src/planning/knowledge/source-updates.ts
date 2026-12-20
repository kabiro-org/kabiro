import { createHmac } from "node:crypto";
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
import { kabiroForgeSource } from "./forge-source";
import { mutateProjectKnowledgeState } from "./repository-source";

type Forge = Pick<
  ReturnType<typeof createForgejoClient>,
  "listPushHooks" | "createPushHook" | "configurePushHook"
>;

const pushPayload = z.object({
  ref: z.string().max(300),
  after: z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/),
  repository: z.object({ full_name: z.string().max(300), default_branch: z.string().max(200) }),
});
const repositoryEnvelope = z.object({ repository: z.object({ full_name: z.string().max(300) }) });

const forgeHeader = (request: Request, name: string) =>
  request.headers.get(`x-forgejo-${name}`) ?? request.headers.get(`x-gitea-${name}`) ?? "";

export const wikiHookSecret = (key: string, projectID: string) =>
  createHmac("sha256", key).update(`kabiro-wiki-push:${projectID}`).digest("hex");

export function createWikiSourceUpdates(options: {
  database: ReturnType<typeof createDatabase>;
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
  const reconcileQueue = createKeyedQueue();
  const desiredEvents = [...new Set(options.hookEvents ?? ["push"])].sort();

  async function project(projectID: string) {
    const [row] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: kabiroForgeSource(row.url) };
  }

  async function ensure(projectID: string) {
    const current = await project(projectID);
    const target = `${targetPrefix}${projectID}`;
    try {
      const matches = (await options.forge.listPushHooks(current.repository)).filter(
        (h) => h.targetURL === target,
      );
      if (matches.length > 1) throw new Error("Multiple Kabiro hooks share one identity");
      const secret = wikiHookSecret(options.signingKey, projectID);
      const branchFilter = desiredEvents.length > 1 ? "*" : current.branch;
      const observed = matches[0];
      const matchesDesired =
        observed?.active &&
        observed.targetURL === target &&
        observed.branchFilter === branchFilter &&
        observed.events.length === desiredEvents.length &&
        desiredEvents.every((e) => observed.events.includes(e));
      const hookId = observed
        ? matchesDesired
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
      await mutateProjectKnowledgeState(options.database, projectID, (state) => {
        const prev = state.sourceUpdate;
        return prev?.state === "ready" && prev.targetUrl === target && prev.hookId === hookId
          ? { skip: true, result: undefined }
          : {
              state: { ...state, sourceUpdate: { state: "ready", targetUrl: target, hookId } },
              result: undefined,
            };
      });
    } catch {
      await mutateProjectKnowledgeState(options.database, projectID, (state) => ({
        state: {
          ...state,
          sourceUpdate: {
            state: "failed",
            targetUrl: target,
            hookId: state.sourceUpdate?.hookId ?? null,
          },
        },
        result: undefined,
      }));
    }
  }

  async function routeEvent(
    request: Request,
    projectID: string,
    value: unknown,
  ): Promise<Response> {
    const event = forgeHeader(request, "event");
    if (event === "push") {
      const parsed = pushPayload.safeParse(value);
      if (!parsed.success) return new Response(null, { status: 400 });
      const cur = await project(projectID);
      if (
        parsed.data.repository.full_name !== `${cur.repository.owner}/${cur.repository.name}` ||
        parsed.data.repository.default_branch !== cur.branch
      )
        return new Response(null, { status: 403 });
      if (parsed.data.ref !== `refs/heads/${cur.branch}` || /^0+$/.test(parsed.data.after))
        return new Response(null, { status: 204 });
      void reconcileQueue
        .run(projectID, () => options.reconcile(projectID))
        .catch(reportFailure("Wiki event reconciliation needs retry"));
      return new Response(null, { status: 202 });
    }
    const env = options.onRepositoryEvent ? repositoryEnvelope.safeParse(value) : undefined;
    if (!env?.success) return new Response(null, { status: 400 });
    const cur = await project(projectID);
    if (env.data.repository.full_name !== `${cur.repository.owner}/${cur.repository.name}`)
      return new Response(null, { status: 403 });
    const outcome = await options.onRepositoryEvent?.({
      projectID,
      event,
      deliveryID: forgeHeader(request, "delivery"),
      payload: value,
    });
    return new Response(null, { status: outcome?.disposition === "ignored" ? 204 : 202 });
  }

  async function receive(request: Request, projectID: string): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const bodyRes = await readBoundedRequestBody(request, { maxBytes: 1024 * 1024 });
    if (!bodyRes.ok)
      return new Response(null, { status: bodyRes.reason === "too-large" ? 413 : 400 });
    const body = Buffer.from(bodyRes.bytes);
    const sig = forgeHeader(request, "signature");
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
    return routeEvent(request, projectID, value);
  }

  async function repair(): Promise<boolean> {
    const latest = expression`${projectTable.knowledgeState}->'sourceUpdate'`;
    const rows = await db
      .select({
        id: projectTable.id,
        state: expression<string>`COALESCE(${latest}->>'state', '')`,
        targetUrl: expression<string>`COALESCE(${latest}->>'targetUrl', '')`,
      })
      .from(projectTable)
      .orderBy(asc(projectTable.id));
    const pending = rows.filter(
      (r) => r.state !== "ready" || r.targetUrl !== `${targetPrefix}${r.id}`,
    );
    await runBounded(pending, 6, async (row) => {
      try {
        await ensure(row.id);
      } catch {
        /* Unsupported source is rejected, never read through Forgejo. */
      }
    });
    return pending.length > 0;
  }

  return { ensure, receive, repair };
}
