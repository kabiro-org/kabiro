import { afterAll, beforeAll, expect, test } from "bun:test";
import type { EnvironmentBundle } from "#domain/project";
import {
  runtimeConnectorTokens,
  runtimeIdentity,
  runtimeProjectEntryTokenV2,
} from "#domain/runtime";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type {
  EnvironmentSecrets,
  StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "../../apps/kabiro/src/coding/environments/runtime";
import {
  applyEnv,
  createMemorySecrets,
  sha,
  sha256,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { ownedPostgresServer } from "../fixtures/postgres-server";
import {
  recordRuntimeEnvironmentIntent,
  recordUncreatedWorkspaceAttempt,
  substrateFixture,
} from "../fixtures/substrate";

const secret = "owned-native-project-entry-secret";
const connectorURL = "wss://kabiro.test/internal/runtime-connect";
let restorePostgresEnv: (() => void) | undefined;
let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  if (!process.env["KABIRO_TEST_POSTGRES"]) {
    postgres = await ownedPostgresServer();
    restorePostgresEnv = applyEnv({ KABIRO_TEST_POSTGRES: JSON.stringify(postgres.identity) });
  }
}, 60_000);
afterAll(async () => {
  restorePostgresEnv?.();
  await postgres?.dispose();
});

function makeEntryTransport(
  database: Awaited<ReturnType<typeof substrateFixture>>["database"],
  secrets: EnvironmentSecrets,
  projectID: string,
  attemptID: string,
  actorUID: string,
  initialConnected = true,
) {
  let connected = initialConnected;
  const endpoint = createRuntimeEnvironmentByActorEndpoint(database, secrets, secret, {
    sourceConnected: (requested: string) => requested === attemptID && connected,
  });
  const request = (overrides: Record<string, string | null> = {}, method = "GET") => {
    const headers = new Headers({
      authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, projectID, "work")}`,
      "X-Kabiro-Project-ID": projectID,
      "X-Kabiro-Runtime-Actor-UID": actorUID,
      "X-Kabiro-Runtime-Container": "work",
    });
    for (const [k, v] of Object.entries(overrides))
      if (v === null) headers.delete(k);
      else headers.set(k, v);
    return new Request("https://kabiro.test/internal/runtime-environment/by-actor", {
      method,
      headers,
    });
  };
  return {
    request,
    setSourceConnected: (v: boolean) => {
      connected = v;
    },
    entry: (overrides?: Record<string, string | null>, method?: string) =>
      endpoint(request(overrides, method)),
  };
}

const containerOverrides = (projectID: string, container: string) => ({
  "X-Kabiro-Runtime-Container": container,
  authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, projectID, container)}`,
});

async function entryFixture(
  options: {
    kind?: "personal" | "ticket";
    generation?: number;
    provision?: boolean;
    projectTemplate?: unknown;
    variables?: EnvironmentBundle["variables"];
    sourceConnected?: boolean;
  } = {},
) {
  const f = await substrateFixture(sha("a"), options.kind);
  try {
    const stored = new Map<string, StoredEnvironment>();
    let reads = 0;
    const secrets: EnvironmentSecrets = createMemorySecrets(stored, {
      onRead: () => {
        reads++;
      },
    });
    await f.database
      .client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const environments = createEnvironmentController(f.database, secrets);
    const variables = [
      { name: "RUNTIME", runtime: true, verification: false },
      { name: "UNUSED", runtime: false, verification: false },
      { name: "VERIFIED_RUNTIME", runtime: true, verification: true },
      { name: "VERIFICATION_ONLY", runtime: false, verification: true },
    ]
      .map((v) => ({ ...v, value: `owned-${v.name}-value` }))
      .concat(options.variables ?? []);
    await environments.save(f.projectID, f.userID, "development", {
      commandID: uid(),
      version: 0,
      variables,
    });
    reads = 0;
    const generation = options.generation ?? 1;
    const attemptID = runtimeIdentity(f.workspaceID, generation).attemptID;
    const actorUID = uid();
    await f.database.client.begin(async (sql) => {
      const spec =
        options.provision !== false && generation === 1
          ? JSON.stringify({
              connectorURL,
              egressHosts: [],
              workerSelector: {},
              projectTemplate:
                "projectTemplate" in options ? options.projectTemplate : nativeProjectTemplate,
            })
          : null;
      await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_name,actor_uid,spec)
        VALUES(${attemptID},${f.projectID},${f.workspaceID},${f.kind === "ticket" ? f.changeID : null},${generation},${sha("a")},'starting',${f.userID},${`fa-${attemptID.replaceAll("-", "")}`},${`runtime-${attemptID.replaceAll("-", "")}`},${actorUID},${spec}::text::jsonb)`;
      await recordRuntimeEnvironmentIntent(sql, attemptID);
      if (f.kind === "ticket")
        await sql`UPDATE kabiro.change SET runtime_attempt_id=${attemptID} WHERE id=${f.changeID}`;
    });
    return {
      ...f,
      ...makeEntryTransport(
        f.database,
        secrets,
        f.projectID,
        attemptID,
        actorUID,
        options.sourceConnected ?? true,
      ),
      attemptID,
      actorUID,
      tokens: runtimeConnectorTokens(secret, attemptID, generation),
      secrets,
      stored,
      variables,
      environments,
      reads: () => reads,
    };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

async function isolatedEntryFixture(
  kind: "verification" | "staging" | "publication",
  projectTemplate: unknown = nativeProjectTemplate,
) {
  const f = await entryFixture({ kind: "ticket" });
  const restoreForgeEnv = applyEnv({ KABIRO_FORGEJO_PUBLIC_URL: "https://kabiro.test" });
  try {
    await f.database
      .client`UPDATE kabiro.project SET repository_url='https://kabiro.test/owned-runtime-fixture/fixture.git' WHERE id=${f.projectID}`;
    if (kind === "staging")
      await f.environments.save(f.projectID, f.userID, "main-preview", {
        commandID: uid(),
        version: 0,
        variables: f.variables,
      });
    const ownerID =
      kind === "staging" ? runtimeIdentity(`staging:${f.projectID}`, 1).attemptID : uid();
    const attemptID = runtimeIdentity(ownerID, 1).attemptID;
    const [actorUID, runnerUUID] = [uid(), uid()];
    await f.database.client.begin(async (sql) => {
      const envName = kind === "staging" ? "main-preview" : "development";
      const [scope] = await sql<{ version: number; secretKey: string | null }[]>`
        SELECT (environments->${envName}->>'version')::int AS version, environments->${envName}->>'secretKey' AS "secretKey"
        FROM kabiro.project WHERE id=${f.projectID} AND environments ? ${envName}`;
      if (!scope) throw new Error("Isolated environment missing");
      const environment = {
        environment: envName,
        version: kind === "publication" ? 0 : scope.version,
        secretKey: kind === "publication" ? null : scope.secretKey,
      };
      if (kind === "verification")
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
          VALUES(${ownerID},${f.changeID},${sha("a")},1,1,${f.userID},${JSON.stringify({ runnerUuid: runnerUUID, runnerToken: "owned-runner-token", runnerJobHandle: "owned-entry-job" })}::text::jsonb)`;
      else if (kind === "publication")
        await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,run_id,runner_uuid,runner_token,job_handle,created_by)
          VALUES(${ownerID},${f.projectID},${uid()},'1.0.0',${sha("a")},'Pub','running',1,${runnerUUID},'owned-runner-token','owned-entry-job',${f.userID})`;
      const spec = {
        connectorURL,
        egressHosts: [new URL(connectorURL).hostname],
        workerSelector: {},
        projectTemplate,
        environment,
      };
      await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,isolated_kind,isolated_owner_id,verification_id,generation,revision,state,created_by,atespace,actor_name,actor_uid,spec)
        VALUES(${attemptID},${f.projectID},${kind},${kind === "verification" ? null : ownerID},${kind === "verification" ? ownerID : null},1,${sha("a")},'starting',${f.userID},${`fa-${attemptID.replaceAll("-", "")}`},${`runtime-${attemptID.replaceAll("-", "")}`},${actorUID},${JSON.stringify(spec)}::text::jsonb)`;
      await recordRuntimeEnvironmentIntent(sql, attemptID);
      if (kind === "verification")
        await sql`UPDATE kabiro.verification SET runtime_attempt_id=${attemptID} WHERE id=${ownerID}`;
      else if (kind === "publication")
        await sql`UPDATE kabiro.project_release SET runtime_attempt_id=${attemptID} WHERE id=${ownerID}`;
      else
        await sql`UPDATE kabiro.project SET staging_attempt_id=${attemptID},updated_at=now() WHERE id=${f.projectID}`;
    });
    return {
      ...f,
      ...makeEntryTransport(f.database, f.secrets, f.projectID, attemptID, actorUID, true),
      attemptID,
      actorUID,
      async dispose() {
        restoreForgeEnv();
        await f.dispose();
      },
    };
  } catch (cause) {
    restoreForgeEnv();
    await f.dispose();
    throw cause;
  }
}

const withEntry = <T>(
  fn: (f: Awaited<ReturnType<typeof entryFixture>>) => Promise<T>,
  options?: Parameters<typeof entryFixture>[0],
) => withOwnedResource(() => entryFixture(options), fn);

test("native v2 entry authenticates container/capability/UID, enforces frozen env, presence, disconnect, and stop", () => {
  const password = {
    name: "POSTGRES_PASSWORD",
    value: "owned-native-database-password",
    runtime: true,
    verification: true,
  };
  return withEntry(
    async (f) => {
      // Wait for trusted Parent Source + missing transport check.
      const disconnected = await f.entry();
      expect([disconnected.status, disconnected.headers.get("cache-control"), f.reads()]).toEqual([
        409,
        "no-store",
        0,
      ]);
      expect(
        (await createRuntimeEnvironmentByActorEndpoint(f.database, f.secrets, secret)(f.request()))
          .status,
      ).toBe(409);

      f.setSourceConnected(true);
      const work = await f.entry();
      expect([work.status, work.headers.get("cache-control")]).toEqual([200, "no-store"]);
      const expected = { version: 1, bundle: { variables: f.variables.filter((v) => v.runtime) } };
      const body = await work.json();
      expect(body.environment).toEqual(expected);
      expect(body.environment.bundle.variables).toContainEqual(password);
      expect(body.environment.bundle).not.toHaveProperty("registries");

      // Auth & container rejection matrix without extra secret reads.
      const before = f.reads();
      for (const overrides of [
        { authorization: null },
        { authorization: "Bearer wrong" },
        { authorization: `Bearer ${f.tokens.parent}` },
        { authorization: `Bearer ${f.tokens.child}` },
        { authorization: `Bearer ${runtimeProjectEntryTokenV2("other", f.projectID, "work")}` },
        { authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, uid(), "work")}` },
        { "X-Kabiro-Project-ID": null },
        { "X-Kabiro-Runtime-Actor-UID": null },
        { "X-Kabiro-Runtime-Container": null },
        { "X-Kabiro-Runtime-Container": "" },
        { "X-Kabiro-Runtime-Container": "Work" },
        { "X-Kabiro-Runtime-Container": "a".repeat(64) },
        { "X-Kabiro-Runtime-Container": "database" },
      ])
        expect((await f.entry(overrides)).status).toBe(401);
      expect((await f.entry({ "X-Kabiro-Runtime-Actor-UID": uid() })).status).toBe(404);
      expect((await f.entry({}, "POST")).status).toBe(401);
      expect((await f.entry(containerOverrides(f.projectID, "not-admitted"))).status).toBe(403);
      expect(f.reads()).toBe(before);
      expect(
        (await (await f.entry(containerOverrides(f.projectID, "database"))).json()).environment
          .bundle.variables,
      ).toContainEqual(password);

      // Frozen runtime variables ignore later project/environment edits and omit non-runtime / secret values.
      await f.database
        .client`UPDATE kabiro.project SET actor_template_path='.kabiro/replaced.json' WHERE id=${f.projectID}`;
      await f.environments.save(f.projectID, f.userID, "development", {
        commandID: uid(),
        version: 1,
        variables: [
          { name: "NEW_RUNTIME", value: "not-admitted", runtime: true, verification: true },
        ],
      });
      const wire = JSON.stringify((await (await f.entry()).json()).environment);
      expect(JSON.parse(wire)).toEqual(expected);
      for (const forbidden of [
        "VERIFICATION_ONLY",
        "UNUSED",
        "not-admitted",
        f.tokens.parent,
        f.tokens.child,
        secret,
      ])
        expect(wire).not.toContain(forbidden);

      // Missing OpenBao secret returns 503 no-store; disconnect mid-read returns 409; stop fails closed with 404.
      const [key, original] = [...f.stored.entries()][0] ?? [];
      if (!key || !original) throw new Error("Environment missing");
      f.stored.delete(key);
      const missing = await f.entry();
      expect([missing.status, missing.headers.get("cache-control")]).toEqual([503, "no-store"]);
      expect(await missing.text()).not.toContain("owned-RUNTIME-value");
      f.stored.set(key, original);

      const origRead = f.secrets.read;
      f.secrets.read = async (k) => {
        f.setSourceConnected(false);
        return origRead(k);
      };
      expect((await f.entry()).status).toBe(409);
      f.secrets.read = origRead;
      f.setSourceConnected(true);
      const readsBeforeStop = f.reads();
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
      expect((await f.entry()).status).toBe(404);
      expect(f.reads()).toBe(readsBeforeStop);
    },
    { variables: [password], sourceConnected: false },
  );
}, 30_000);

test.each([
  [true, 403],
  [false, 200],
] as const)(
  "native v2 entry transport-override names (runtime=%s -> HTTP %d)",
  (runtime, expectedStatus) =>
    withEntry(
      async (f) => {
        const res = await f.entry();
        expect(res.status).toBe(expectedStatus);
        if (runtime) expect(await res.text()).not.toContain("never-admit");
        else
          expect((await res.json()).environment.bundle.variables).toEqual(
            f.variables.filter((v) => v.runtime),
          );
      },
      {
        variables: [
          "ATE_IDENTITY",
          "SSL_CERT_FILE",
          "ssl_cert_file",
          "GIT_SSL_CAINFO",
          "NODE_EXTRA_CA_CERTS",
          "HTTP_PROXY",
          "http_proxy",
          "HTTPS_PROXY",
          "NO_PROXY",
          "ALL_PROXY",
        ].map((name) => ({ name, value: "never-admit", runtime, verification: true })),
      },
    ),
  30_000,
);

test.each([
  ["missing provisioning", { provision: false }, [403, 404]],
  ["missing frozen template", { projectTemplate: null }, [403]],
  [
    "metadata without raw bytes",
    { projectTemplate: { path: nativeProjectTemplate.path, sha256: nativeProjectTemplate.sha256 } },
    [403],
  ],
  ["malformed raw bytes", { projectTemplate: { content: "{", sha256: sha256("{") } }, [403]],
  ["invalid Project template", { projectTemplate: { content: "{}", sha256: sha256("{}") } }, [403]],
  ["another Workspace generation", { generation: 2 }, [403, 404]],
  ["stopped state", { state: "stopped" }, [401, 403, 404]],
  ["failed state", { state: "failed" }, [401, 403, 404]],
  ["paused state", { state: "paused" }, [401, 403, 404]],
  ["newer failed attempt", { state: "newer-failed-attempt" }, [401, 403, 404]],
] as const)(
  "native v2 entry fails closed for %s without reading secrets",
  (_name, options, statuses) =>
    withEntry(
      async (f) => {
        if ("state" in options) {
          const sql = f.database.client;
          if (options.state !== "newer-failed-attempt")
            await sql`UPDATE kabiro.runtime_attempt SET state=${options.state} WHERE id=${f.attemptID}`;
          else {
            await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
            await recordUncreatedWorkspaceAttempt(f.database, {
              workspaceID: f.workspaceID,
              generation: 2,
              createdBy: f.userID,
              connectorURL,
              state: "failed",
            });
            await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
          }
        }
        const res = await f.entry();
        expect<number[]>([...statuses]).toContain(res.status);
        expect([res.headers.get("cache-control"), f.reads()]).toEqual(["no-store", 0]);
      },
      "state" in options ? undefined : options,
    ),
  30_000,
);

test.each(["verification", "staging", "publication"] as const)(
  "native v2 %s entry enforces exact product grant, frozen template membership, Parent Source wait, and stop",
  (kind) => {
    const template = JSON.parse(nativeProjectTemplate.content);
    template.containers[1].name = "frozen-service";
    const content = `${JSON.stringify(template)}\n`;
    return withOwnedResource(
      () =>
        isolatedEntryFixture(kind, {
          path: nativeProjectTemplate.path,
          content,
          sha256: sha256(content),
        }),
      async (f) => {
        const before = f.reads();
        f.setSourceConnected(false);
        expect((await f.entry()).status).toBe(409);
        expect(f.reads()).toBe(before);
        expect((await f.entry({ "X-Kabiro-Runtime-Actor-UID": uid() })).status).toBe(404);
        f.setSourceConnected(true);

        const res = await f.entry();
        expect([res.status, res.headers.get("cache-control")]).toEqual([200, "no-store"]);
        const variables =
          kind === "publication"
            ? []
            : f.variables.filter((v) => v.runtime && (kind !== "verification" || v.verification));
        expect((await res.json()).environment).toEqual({
          version: kind === "publication" ? 0 : 1,
          bundle: { variables },
        });

        await f.database
          .client`UPDATE kabiro.project SET actor_template_path='.kabiro/replaced.json' WHERE id=${f.projectID}`;
        const beforeContainer = f.reads();
        expect((await f.entry(containerOverrides(f.projectID, "database"))).status).toBe(403);
        expect(f.reads()).toBe(beforeContainer);
        expect((await f.entry(containerOverrides(f.projectID, "frozen-service"))).status).toBe(200);

        await f.database
          .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
        const reads = f.reads();
        expect((await f.entry()).status).toBe(404);
        f.setSourceConnected(false);
        expect((await f.entry()).status).toBe(404);
        expect(f.reads()).toBe(reads);
      },
    );
  },
  30_000,
);
