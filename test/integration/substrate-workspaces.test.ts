import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  hashConnectorToken,
  runtimeConnectorTokens,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";
import { removeRuntimeRepository } from "../../apps/kabiro/src/coding/runtime/git-http";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import { baseTagName } from "../../apps/kabiro/src/coding/runtime/substrate-configuration";
import { substrateBootstrapCA } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import {
  initGitRepo,
  seedDeveloper,
  uid,
  withOwnedResource,
  withTempDir,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import {
  createMockSubstrateStore,
  substrateInstallConfig as installConfig,
  makeRuntimeSocket,
  makeSubstrateRuntime as makeRuntime,
  markHubReady,
  type SubstrateFixtureHandle as SubFixture,
  substrateFixture,
  withEnv,
} from "../fixtures/substrate";

const testCA = "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n";
const secret = "owned-native-secret";
const webSystemJson = () =>
  JSON.stringify({
    version: 1,
    primaryApp: "web",
    apps: [
      { id: "web", label: "Web", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
    ],
  });

async function withRepoWorkspace<T>(
  opts: {
    prefix: string;
    files: Record<string, string>;
    kind?: "personal" | "ticket";
    revision?: string;
    resources?: { cpuMilli: number; memoryMiB: number };
  },
  run: (ctx: {
    f: SubFixture;
    sql: SubFixture["database"]["client"];
    config: SubstrateInstallationConfiguration;
    track: (id: string | undefined) => void;
  }) => Promise<T>,
) {
  return withTempDir(opts.prefix, async (dir) => {
    const repo = join(dir, "repository");
    const revision = await initGitRepo(repo, opts.files);
    const ca = join(dir, "ca.pem");
    await writeFile(ca, testCA);
    return withOwnedResource(
      () => substrateFixture(opts.revision ?? revision, opts.kind ?? "personal"),
      async (f) => {
        const sql = f.database.client;
        const config = installConfig(f, ca);
        if (opts.resources) config.resources = opts.resources;
        const tracked: string[] = [];
        try {
          await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
          return await run({
            f,
            sql,
            config,
            track: (id) => {
              if (id) tracked.push(id);
            },
          });
        } finally {
          for (const id of tracked) {
            f.hub.revoke(id);
            await removeRuntimeRepository(id);
          }
        }
      },
    );
  });
}

async function admitTicketTurn(f: SubFixture) {
  const [approval] = await f.database.client<{ revision: string }[]>`
    SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND approved_requirement_revision_id IS NOT NULL`;
  if (!approval) throw new Error("Approval missing");
  const turns = createAgentTurnStore(f.database);
  const { turn } = await turns.admit(
    {
      kind: "change-start",
      commandId: uid(),
      projectId: f.projectID,
      ticketId: f.ticketID,
      changeId: f.changeID,
      createdBy: f.userID,
      conversationId: null,
    },
    {
      mode: "build",
      modelId: "kabiro-coding-model",
      skillRevisionIds: [],
      requiredSkillRevisionIds: [],
      conversationVersion: null,
      requirementRevisionId: approval.revision,
    },
  );
  return { turns, turn };
}

test("Workspace bootstrap carries registry CA, rejects private keys, and serves exact actor assignment", async () => {
  await withOwnedResource(nativeRuntimeFixture, async (f) => {
    const registryCA = "-----BEGIN CERTIFICATE-----\nowned-ca\n-----END CERTIFICATE-----\n";
    const caFile = resolve(f.repository, "../registry-ca.pem");
    await writeFile(caFile, `${registryCA}-----BEGIN PRIVATE KEY-----\ninvalid`);
    await withEnv({ KABIRO_REGISTRY_CA_FILE: caFile }, async () => {
      expect(() => substrateBootstrapCA(f.configuration.kabiroCAFile)).toThrow(
        /public certificates only/,
      );
      await writeFile(caFile, registryCA);
      expect(substrateBootstrapCA(f.configuration.kabiroCAFile)).toContain(registryCA.trim());
    });
  });

  await withRepoWorkspace(
    {
      prefix: "kabiro-boot-",
      files: {
        README: "boot\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
        ".kabiro/system.json": webSystemJson(),
      },
    },
    async ({ f, sql, config, track }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const runtime = makeRuntime(f, config, store.call);
      const started = await runtime.start(f.projectID, f.userID, f.workspaceID);
      if (!started) throw new Error("Attempt missing");
      track(started.id);
      const [row] = await sql<
        { uid: string }[]
      >`SELECT actor_uid AS uid FROM kabiro.runtime_attempt WHERE id=${started.id}`;
      if (!row?.uid) throw new Error("Actor UID missing");
      const endpoint = createRuntimeBootstrapEndpoint(f.database, secret);
      const res = await endpoint(
        new Request("https://kabiro.test/internal/runtime-bootstrap", {
          headers: {
            authorization: `Bearer ${runtimeProjectParentBootstrapToken(secret, f.projectID)}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": row.uid,
          },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        attemptId: string;
        assignment: { channels: Array<{ name: string }> };
      };
      expect(body.attemptId).toBe(started.id);
      expect(body.assignment.channels.map((c) => c.name)).toEqual(["ide", "app", "agent"]);
      expect(
        (await endpoint(new Request("https://kabiro.test/internal/runtime-bootstrap"))).status,
      ).toBe(401);
    },
  );
});

test("Workspace start recovers lost Create replies idempotently without duplicating Substrate resources", () =>
  withRepoWorkspace(
    {
      prefix: "kabiro-lost-",
      files: {
        README: "x\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
        ".kabiro/system.json": webSystemJson(),
      },
    },
    async ({ f, config, track }) => {
      let lose: string | undefined = "CreateAtespace";
      const store = createMockSubstrateStore(f.config.runtime, {
        shouldLose: (m) => {
          if (m !== lose) return undefined;
          lose = undefined;
          return `lost ${m}`;
        },
      });
      const runtime = makeRuntime(f, config, store.call);
      await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
        "lost CreateAtespace",
      );
      const started = await runtime.start(f.projectID, f.userID, f.workspaceID);
      if (!started) throw new Error("Attempt missing");
      track(started.id);
      expect([
        store.creates.get("Atespace"),
        store.creates.get("ActorTemplate"),
        store.creates.get("Actor"),
      ]).toEqual([1, 1, 1]);
    },
  ));

test.each([
  ["valid repository configuration", null],
  ["missing repository contract", null],
  ["invalid repository contract", ".kabiro/system.json is not valid JSON"],
  ["missing repository template", "is required for Workspace Start"],
  ["invalid repository template", "Project ActorTemplate must be valid JSON"],
  ["unavailable revision", /Cannot read \.kabiro\/(system|actor-template)\.json/],
] as const)(
  "Workspace Start validates repository configuration: %s",
  (scenario, expectedFailure) => {
    const files: Record<string, string> = { README: "Saved\n" };
    if (scenario !== "missing repository template")
      files[nativeProjectTemplate.path] =
        scenario === "invalid repository template" ? "{bad" : nativeProjectTemplate.content;
    if (scenario !== "missing repository contract")
      files[".kabiro/system.json"] =
        scenario === "invalid repository contract" ? "{bad" : webSystemJson();
    return withRepoWorkspace(
      {
        prefix: "kabiro-repo-cfg-",
        files,
        ...(scenario === "unavailable revision" ? { revision: "e".repeat(40) } : {}),
      },
      async ({ f, config }) => {
        const runtime = makeRuntime(f, config, async (m: string) => {
          if (m.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
          throw new Error("provisioning-boundary");
        });
        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          expectedFailure ?? "provisioning-boundary",
        );
      },
    );
  },
  60_000,
);

test.each(["staging-never-tags", "personal-seeds-base-tag", "fallback-NotFound"] as const)(
  "Development env-versioned Project base tagging & SourceTag fallback (%s)",
  (scenario) =>
    withRepoWorkspace(
      {
        prefix: "substrate-base-tag-",
        kind: "ticket",
        resources: { cpuMilli: 1000, memoryMiB: 1024 },
        files: {
          README: "tag\n",
          [nativeProjectTemplate.path]: nativeProjectTemplate.content,
          ".kabiro/system.json": webSystemJson(),
        },
      },
      async ({ f, sql, config, track }) => {
        const store = createMockSubstrateStore(f.config.runtime);
        const runtime = makeRuntime(f, config, store.call);
        markHubReady(f);
        if (scenario !== "fallback-NotFound") {
          const started =
            scenario === "staging-never-tags"
              ? await runtime.ensureStaging(f.projectID, f.userID)
              : await runtime.start(f.projectID, f.userID);
          if (!started) throw new Error("Attempt missing");
          track(started.id);
          await runtime.status(started.id, "ready");
          expect([(await runtime.pause(started.id))?.state, store.creates.get("Tag") ?? 0]).toEqual(
            ["paused", scenario === "personal-seeds-base-tag" ? 1 : 0],
          );
          return;
        }
        const { turns, turn } = await admitTicketTurn(f);
        if (!(await turns.claimPending(turn.id, 60_000))?.ownerToken)
          throw new Error("Lease missing");
        const ws1 = await runtime.startPersisted(f.changeID, f.userID);
        if (!ws1) throw new Error("Ticket workspace missing");
        track(ws1.id);
        await runtime.status(ws1.id, "ready");
        await sql`UPDATE kabiro.agent_turn SET state='completed' WHERE id=${turn.id}`;
        expect((await runtime.pause(ws1.id))?.state).toBe("paused");
        const projSpace = `proj-${f.projectID.replaceAll("-", "")}`;
        const bucket = store.bucket(projSpace);
        const tplKey = [...bucket.keys()].find((k) => k.startsWith("ActorTemplate:tpl-"));
        if (!tplKey) throw new Error("Template missing");
        const tagV0 = baseTagName(tplKey.slice("ActorTemplate:".length), 0);
        if (!tagV0) throw new Error("Tag name missing");
        expect(bucket.has(`Tag:${tagV0}`)).toBe(true);

        const origCall = store.call;
        let injected = false;
        const fallbackRuntime = makeRuntime(f, config, async (method: string, req: unknown) => {
          if (
            method === "CreateActor" &&
            !injected &&
            (req as { actor?: { sourceTag?: unknown } })?.actor?.sourceTag
          ) {
            injected = true;
            throw new SubstrateRPCError("NotFound", "evicted");
          }
          return origCall(method, req);
        });
        const ws2 = await fallbackRuntime.start(f.projectID, f.userID);
        if (!ws2) throw new Error("Personal workspace missing");
        track(ws2.id);
        expect(injected).toBe(true);
      },
    ),
  60_000,
);

test(
  "Substrate adapter enforces personal Source RBAC, connector auth, lost-Create/Delete recovery, and async Suspend/Resume",
  () =>
    withOwnedResource(substrateFixture, async (f) => {
      const sql = f.database.client;
      let loseNext = "CreateActor";
      const store = createMockSubstrateStore(f.config.runtime, {
        onCreateActor: () => f.createdActor(),
        shouldLose: (m) => {
          if (loseNext !== m) return undefined;
          loseNext = "";
          return "lost Create reply";
        },
      });
      store.bucket(f.atespace).set("Atespace", structuredClone(f.space));
      store.bucket(f.atespace).set("ActorTemplate:runtime", structuredClone(f.template));
      let loseDelete = true;
      const c = await f.controller(async (method, req) => {
        if (method === "DeleteActor" && loseDelete) {
          loseDelete = false;
          await store.call(method, req);
          throw new SubstrateRPCError("Unavailable", "lost Delete reply");
        }
        return store.call(method, req);
      });

      // Lost Create reply recovers idempotently without allocating a second Actor
      await expect(c.start(f.projectID, f.userID)).rejects.toThrow("lost Create reply");
      const started = await c.start(f.projectID, f.userID);
      expect(runtimeAttemptSchema.parse(JSON.parse(JSON.stringify(started))).native).toMatchObject({
        engine: "substrate",
        state: "ACTOR_STATE_RUNNING",
      });
      expect(store.creates.get("Actor")).toBe(1);

      // Connector auth verifies exact Actor UID & personal Source forwarding enforces owner RBAC
      const tokens = runtimeConnectorTokens(secret, f.attemptID, 1);
      const headers = {
        authorization: `Bearer ${tokens.parent}`,
        "x-kabiro-runtime-attempt": f.attemptID,
        "x-kabiro-runtime-generation": "1",
        "x-kabiro-connector-role": "parent",
        "x-kabiro-runtime-actor-uid": started?.native?.actorUID ?? "",
      };
      const connReq = () =>
        new Request("https://kabiro.test/internal/runtime-connect", { headers });
      expect(f.hub.authorize(connReq(), hashConnectorToken)).not.toBeNull();
      expect(await c.authorizeConnector(connReq())).toBe(true);
      headers["x-kabiro-runtime-actor-uid"] = uid();
      expect(await c.authorizeConnector(connReq())).toBe(false);
      headers["x-kabiro-runtime-actor-uid"] = started?.native?.actorUID ?? "";

      const forwarded: Array<{ attemptID: string; path: string }> = [];
      f.hub.sourceConnected = () => true;
      f.hub.request = async (attemptID, channel, _req, path) => {
        expect(channel).toBe("source");
        forwarded.push({ attemptID, path });
        return Response.json({ confirmed: true });
      };
      const source = createWorkspaceSourceController(f.database, f.hub);
      try {
        for (const role of ["parent", "child"] as const) {
          const sock = makeRuntimeSocket({
            kind: "connector",
            role,
            attemptID: f.attemptID,
            generation: 1,
          });
          f.hub.open(sock);
          f.hub.message(sock, JSON.stringify({ type: "hello", role, channels: [] }));
        }
        await c.status(f.attemptID, "ready");
        const writeReq = () =>
          new Request("https://kabiro.test/source/write", {
            method: "POST",
            body: JSON.stringify({ path: "private.txt", content: "b3duZWQ=" }),
          });
        expect((await source.forward(f.workspaceID, f.userID, "write", writeReq())).status).toBe(
          200,
        );
        const other = await seedDeveloper(sql, f.projectID, f.userID, { name: "Other owner" });
        await expect(source.forward(f.workspaceID, other, "write", writeReq())).rejects.toThrow(
          "Workspace not found",
        );
        expect(forwarded).toHaveLength(1);
      } finally {
        await source.close();
      }

      // Pause & resume checkpoint cleanly, then Stop recovers idempotently from lost Delete reply
      expect((await c.pause(f.attemptID))?.state).toBe("paused");
      expect((await c.resumeForApp(f.attemptID, f.userID))?.native?.state).toBe(
        "ACTOR_STATE_RUNNING",
      );
      await expect(c.stop(f.attemptID)).rejects.toThrow("lost Delete reply");
      expect((await c.stop(f.attemptID))?.state).toBe("stopped");
      expect(await c.authorizeConnector(connReq())).toBe(false);
    }),
  60_000,
);
