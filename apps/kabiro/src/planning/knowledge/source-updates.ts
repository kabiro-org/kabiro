import { createHmac } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { timingSafeEqualString } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { kabiroForgeSource } from "./forge-source";

type Forge = Pick<
  ReturnType<typeof createForgejoClient>,
  "listPushHooks" | "createPushHook" | "configurePushHook"
>;

const pushPayload = z.object({
  ref: z.string().max(300),
  after: z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/),
  repository: z.object({ full_name: z.string().max(300), default_branch: z.string().max(200) }),
});
const repoEnvelope = z.object({ repository: z.object({ full_name: z.string().max(300) }) });
const forgeHeader = (req: Request, name: string) =>
  req.headers.get(`x-forgejo-${name}`) ?? req.headers.get(`x-gitea-${name}`) ?? "";

export const wikiHookSecret = (key: string, projectID: string) =>
  createHmac("sha256", key).update(`kabiro-wiki-push:${projectID}`).digest("hex");

export function createWikiSourceUpdates(options: {
  database: ReturnType<typeof createDatabase>;
  forge: Forge;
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
  const queue = createKeyedQueue();
  const running = new Set<Promise<unknown>>();
  let closed = false;
  const track = <T>(work: Promise<T>): Promise<T> => {
    running.add(work);
    void work.then(
      () => running.delete(work),
      () => running.delete(work),
    );
    return work;
  };
  const desiredEvents = [...new Set(options.hookEvents ?? ["push"])].sort();

  async function project(projectID: string) {
    const [row] = await db
      .select({
        url: projectTable.repositoryUrl,
        branch: projectTable.defaultBranch,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: kabiroForgeSource(row.url) };
  }

  async function ensure(projectID: string) {
    const cur = await project(projectID);
    const target = `${targetPrefix}${projectID}`;
    const matches = (await options.forge.listPushHooks(cur.repository)).filter(
      (h) => h.targetURL === target,
    );
    if (matches.length > 1) throw new Error("Multiple Kabiro hooks share one identity");
    const secret = wikiHookSecret(options.signingKey, projectID);
    const branchFilter = desiredEvents.length > 1 ? "*" : cur.branch;
    const obs = matches[0];
    const matchesDesired =
      obs?.active &&
      obs.targetURL === target &&
      obs.branchFilter === branchFilter &&
      obs.events.length === desiredEvents.length &&
      desiredEvents.every((e) => obs.events.includes(e));
    if (obs) {
      if (!matchesDesired)
        await options.forge.configurePushHook(
          cur.repository,
          obs.id,
          target,
          secret,
          branchFilter,
          desiredEvents,
        );
    } else {
      await options.forge.createPushHook(
        cur.repository,
        target,
        secret,
        branchFilter,
        desiredEvents,
      );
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
      if (closed) return new Response(null, { status: 503 });
      void track(
        queue
          .run(projectID, () => (closed ? Promise.resolve() : options.reconcile(projectID)))
          .catch(reportFailure("Wiki event reconciliation needs retry")),
      );
      return new Response(null, { status: 202 });
    }
    return routeRepositoryEvent(request, projectID, value);
  }

  async function routeRepositoryEvent(request: Request, projectID: string, value: unknown) {
    const env = options.onRepositoryEvent ? repoEnvelope.safeParse(value) : undefined;
    if (!env?.success) return new Response(null, { status: 400 });
    const cur = await project(projectID);
    if (env.data.repository.full_name !== `${cur.repository.owner}/${cur.repository.name}`)
      return new Response(null, { status: 403 });
    if (closed) return new Response(null, { status: 503 });
    const outcome = await options.onRepositoryEvent?.({
      projectID,
      event: forgeHeader(request, "event"),
      deliveryID: forgeHeader(request, "delivery"),
      payload: value,
    });
    return new Response(null, { status: outcome?.disposition === "ignored" ? 204 : 202 });
  }

  async function receive(request: Request, projectID: string): Promise<Response> {
    if (closed) return new Response(null, { status: 503 });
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
    try {
      return routeEvent(request, projectID, JSON.parse(body.toString("utf8")));
    } catch {
      return new Response(null, { status: 400 });
    }
  }

  async function repair(): Promise<boolean> {
    const rows = await db
      .select({ id: projectTable.id })
      .from(projectTable)
      .orderBy(asc(projectTable.id));
    await runBounded(rows, 6, (row) =>
      ensure(row.id).catch(reportFailure("Repository hook needs attention")),
    );
    return rows.length > 0;
  }

  return {
    ensure: (projectID: string) => (closed ? Promise.resolve() : track(ensure(projectID))),
    receive: (request: Request, projectID: string) => track(receive(request, projectID)),
    repair: () => (closed ? Promise.resolve(false) : track(repair())),
    async close() {
      closed = true;
      while (running.size) await Promise.allSettled([...running]);
    },
  };
}
