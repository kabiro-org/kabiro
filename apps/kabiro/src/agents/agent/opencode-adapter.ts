import { posix } from "node:path";
import { ClientError, OpenCode } from "@opencode/client";
import { z } from "zod";
import { listOpenCodeSessionTree } from "../../platform/usage/api";
import { runBounded } from "../../shared/run-bounded";

type AgentTransport = (request: Request, path: string) => Promise<Response>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;

type RecordedInput = {
  readonly sessionID: string;
  readonly promptID: string;
  readonly text: string;
  readonly bootstrap: boolean;
  readonly skills?: readonly { id: string }[];
};

export type OpenCodeAdmission = {
  readonly id: string;
  readonly sessionID: string;
  readonly state: "queued" | "promoted";
};

const nativeDirectory = z
  .string()
  .refine(
    (v) =>
      posix.isAbsolute(v) &&
      posix.normalize(v) === v &&
      v !== "/" &&
      !v.endsWith("/") &&
      !/[\0\r\n]/.test(v),
    "OpenCode workspace directory is invalid",
  );

const timeout5s = () => ({ signal: AbortSignal.timeout(5_000) });

const admissionInput = z.object({
  id: z.string().min(1),
  sessionID: z.string().min(1),
  type: z.literal("user"),
  time: z.object({ created: z.number().int().nonnegative() }),
  delivery: z.literal("queue"),
  payload: z.object({
    text: z.string(),
    files: z.array(z.unknown()).max(0).optional(),
    agents: z.array(z.unknown()).max(0).optional(),
    skills: z
      .array(
        z
          .object({ id: z.string(), name: z.string().optional(), text: z.string().optional() })
          .strict(),
      )
      .max(16)
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
});

const permissionsInput = (sessionID: string) =>
  z.object({
    id: z.literal(sessionID),
    permissions: z
      .array(
        z
          .object({
            action: z.string(),
            resource: z.string(),
            effect: z.enum(["allow", "deny", "ask"]),
          })
          .strict(),
      )
      .optional(),
  });

const isMissingSession = (cause: unknown, sessionID: string) => {
  const res = z
    .object({ _tag: z.literal("SessionNotFoundError"), sessionID: z.string() })
    .safeParse(cause);
  return res.success && res.data.sessionID === sessionID;
};

export async function readOpenCodeWorkspace(client: OpenCodeClient) {
  const context = await client.location.get(undefined, timeout5s());
  const directory = nativeDirectory.parse(context.directory);
  const checkoutDirectory = nativeDirectory.parse(context.project.directory);
  if (directory !== checkoutDirectory && !directory.startsWith(`${checkoutDirectory}/`)) {
    throw new Error("OpenCode workspace is outside its native checkout");
  }
  return { location: { directory }, checkoutDirectory };
}

export const isOpenCodeObservationTransportError = (error: unknown) =>
  (error instanceof ClientError && error.reason === "Transport") ||
  (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name));

export const installedOpenCodeSkillIDs = (skills: readonly { id: string; path: string }[]) =>
  skills
    .filter((s) => s.path !== `skill://${s.id}/SKILL.md`)
    .map((s) => s.id)
    .sort();

export function decodeOpenCodeAdmission(
  value: unknown,
  expected: RecordedInput,
): OpenCodeAdmission {
  const result = admissionInput.safeParse(value);
  if (!result.success) throw new Error("OpenCode returned an invalid durable admission");
  const admitted = result.data;
  if (
    admitted.id !== expected.promptID ||
    admitted.sessionID !== expected.sessionID ||
    admitted.payload.text !== expected.text ||
    JSON.stringify((admitted.payload.skills ?? []).map((s) => ({ id: s.id }))) !==
      JSON.stringify(expected.skills ?? []) ||
    (expected.bootstrap && admitted.payload.metadata?.["kabiroBootstrap"] !== true)
  ) {
    throw new Error("OpenCode durable admission does not match its recorded input");
  }
  return { id: admitted.id, sessionID: admitted.sessionID, state: "queued" };
}

export async function readOpenCodeInputMessages(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
  signal = AbortSignal.timeout(5_000),
) {
  const data: Awaited<ReturnType<typeof client.message.list>>["data"][number][] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await client.message.list(
      { sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" as const }) },
      { signal },
    );
    for (const msg of page.data) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      data.push(msg);
      if (msg.id === promptID) return { data };
    }
    cursor = page.cursor?.next ?? undefined;
    if (!cursor) return { data };
    if (cursors.has(cursor)) throw new Error("OpenCode repeated a message cursor");
    cursors.add(cursor);
  }
}

export async function syncOpenCodeInputGuidance(
  client: OpenCodeClient,
  input: {
    sessionID: string;
    skills: readonly { id: string }[];
    skillManifest: { files: readonly { path: string; body: string }[] };
  },
) {
  const prefix = "kabiro-skill-";
  const expected = new Map<string, string>(
    input.skills.map((skill) => {
      const file = input.skillManifest.files.find((f) => f.path === `${skill.id}/SKILL.md`);
      if (!file) throw new Error("Admitted native guidance has no exact Skill package");
      return [`${prefix}${skill.id}`, Buffer.from(file.body, "base64").toString("utf8")] as const;
    }),
  );
  const entries = await client.session.instructions.entry.list(
    { sessionID: input.sessionID },
    timeout5s(),
  );
  const existing = new Map(entries.map((entry) => [entry.key, entry.value]));
  const operations: Promise<unknown>[] = [];
  for (const entry of entries) {
    if (!entry.key.startsWith(prefix) || expected.has(entry.key)) continue;
    operations.push(
      client.session.instructions.entry.remove(
        { sessionID: input.sessionID, key: entry.key },
        timeout5s(),
      ),
    );
  }
  for (const [key, value] of expected) {
    if (existing.get(key) === value) continue;
    operations.push(
      client.session.instructions.entry.put(
        { sessionID: input.sessionID, key, value },
        timeout5s(),
      ),
    );
  }
  if (operations.length) await Promise.all(operations);
}

export async function promptRecordedOpenCodeInput(
  client: OpenCodeClient,
  input: RecordedInput,
  resume: boolean,
) {
  const admitted = await client.session.prompt({
    sessionID: input.sessionID,
    id: input.promptID,
    text: input.text,
    ...(input.skills?.length ? { skills: input.skills } : {}),
    ...(input.bootstrap ? { metadata: { kabiroBootstrap: true } } : {}),
    delivery: "queue",
    resume,
  });
  const receipt = decodeOpenCodeAdmission(admitted, input);
  if (resume) return receipt;
  const inbox = await client.session.inbox.list({ sessionID: input.sessionID });
  return inbox.some((item) => item.id === input.promptID)
    ? receipt
    : { ...receipt, state: "promoted" };
}

const hasQuestionDenyTail = (
  permissions: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[],
) => {
  const last = permissions.at(-1);
  return last?.action === "question" && last.resource === "*" && last.effect === "deny";
};

export async function ensureOpenCodeMessageBoundary(
  client: OpenCodeClient,
  sessionID: string,
  knownSession?: unknown,
) {
  const deadline = Date.now() + 30_000;
  let messages: Awaited<ReturnType<typeof client.message.list>>;
  for (;;) {
    try {
      messages = await client.message.list({ sessionID, limit: 1 });
      break;
    } catch (error) {
      const unavailable = z
        .object({ cause: z.object({ status: z.literal(503) }) })
        .safeParse(error);
      if (!unavailable.success || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
  if (messages.data.length === 0) await client.session.switchAgent({ sessionID, agent: "build" });
  const known =
    knownSession !== undefined ? permissionsInput(sessionID).safeParse(knownSession) : null;
  if (known?.success && hasQuestionDenyTail(known.data.permissions ?? [])) return;
  const result = permissionsInput(sessionID).safeParse(
    await client.session.get({ sessionID }, timeout5s()),
  );
  if (!result.success) throw new Error("OpenCode interaction boundary could not be confirmed");
  const current = result.data.permissions ?? [];
  if (hasQuestionDenyTail(current)) return;
  await client.session.update(
    {
      sessionID,
      permissions: [...current, { action: "question", resource: "*", effect: "deny" as const }],
    },
    timeout5s(),
  );
}

export async function observeOpenCodeWork(client: OpenCodeClient, root: string) {
  const session = await client.session.get({ sessionID: root }, timeout5s());
  if (session.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
  const location = { directory: nativeDirectory.parse(session.location.directory) };
  const [tree, rawShells, rawActive] = await Promise.all([
    listOpenCodeSessionTree(client, root, location.directory),
    client.shell.list({ location }, timeout5s()),
    client.session.active(timeout5s()),
  ]);
  const sessionIDs = new Set(tree);
  const shells = z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.literal("running"),
        metadata: z.object({ sessionID: z.string().optional() }),
      }),
    )
    .parse(rawShells.data);
  const active = z.record(z.string(), z.object({ type: z.literal("running") })).parse(rawActive);
  const ownedShells = shells.filter(
    (s) => s.metadata.sessionID && sessionIDs.has(s.metadata.sessionID),
  );
  const unknownShell = shells.some((s) => !s.metadata.sessionID);
  const sessionsRunning = [...sessionIDs].some((id) => Object.hasOwn(active, id));
  return {
    location,
    sessionIDs: [...sessionIDs],
    shells: ownedShells,
    running: unknownShell || ownedShells.length > 0 || sessionsRunning,
    sessionsRunning,
    unknownShell,
  };
}

const OPENCODE_CHILD_CONCURRENCY = 4;

async function isEmptyQuiescentSession(client: OpenCodeClient, sessionID: string) {
  const [inbox, session] = await Promise.all([
    client.session.inbox.list({ sessionID }, timeout5s()),
    client.session.get({ sessionID }, timeout5s()),
  ]);
  return Array.isArray(inbox) && inbox.length === 0 && session.id === sessionID && !session.revert;
}

export async function confirmSettledOpenCodeInput(
  client: OpenCodeClient,
  sessionID: string,
  _promptID: string,
  options?: { requireEmpty?: boolean },
) {
  try {
    if (!(await isEmptyQuiescentSession(client, sessionID))) return false;
    if (options?.requireEmpty) {
      const messages = await client.message.list({ sessionID, limit: 1 }, timeout5s());
      if (messages.data.length !== 0) return false;
    }
    const work = await observeOpenCodeWork(client, sessionID);
    if (work.running) return false;
    let quiescent = true;
    await runBounded(
      work.sessionIDs,
      OPENCODE_CHILD_CONCURRENCY,
      async (child) => {
        if (!(await isEmptyQuiescentSession(client, child))) quiescent = false;
      },
      { shouldStop: () => !quiescent },
    );
    return quiescent;
  } catch (cause) {
    return isMissingSession(cause, sessionID);
  }
}

export async function interruptOpenCodeSession(client: OpenCodeClient, sessionID: string) {
  try {
    const result = await client.session.interrupt({ sessionID }, timeout5s());
    const work = await observeOpenCodeWork(client, sessionID);
    const children = work.sessionIDs.toReversed().filter((child) => child !== sessionID);
    await Promise.all([
      runBounded(children, OPENCODE_CHILD_CONCURRENCY, async (child) => {
        await client.session.interrupt({ sessionID: child }, timeout5s());
        const inbox = await client.session.inbox.list({ sessionID: child }, timeout5s());
        await Promise.all(
          inbox.map((input) =>
            client.session.inbox.cancel({ sessionID: child, inboxID: input.id }, timeout5s()),
          ),
        );
      }),
      runBounded(work.shells, OPENCODE_CHILD_CONCURRENCY, async (shell) => {
        await client.shell.remove({ id: shell.id, location: work.location }, timeout5s());
      }),
    ]);
    if (work.shells.length || work.sessionIDs.length > 1) {
      await client.session.interrupt({ sessionID }, timeout5s());
    }
    if (work.unknownShell) return "unconfirmed";
    if (result.interrupted) return "interrupted";
    return (await observeOpenCodeWork(client, sessionID)).running ? "unconfirmed" : "interrupted";
  } catch (cause) {
    if (isMissingSession(cause, sessionID)) return "absent";
    throw cause;
  }
}

export async function cancelQueuedOpenCodeInput(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
) {
  const inbox = await client.session.inbox.list({ sessionID });
  if (inbox.some((item) => item.id === promptID)) {
    await client.session.inbox.cancel({ sessionID, inboxID: promptID });
  }
  return confirmSettledOpenCodeInput(client, sessionID, promptID);
}

export function createOpenCodeClient(transport: AgentTransport) {
  const runtimeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    const url = new URL(request.url);
    return transport(request, `${url.pathname}${url.search}`);
  }) as typeof fetch;
  return OpenCode.make({ baseUrl: "http://opencode.runtime", fetch: runtimeFetch });
}
