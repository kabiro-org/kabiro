import { expect, test } from "bun:test";
import { isDesktopBackgroundKey } from "#domain/interface";
import { createForgejoClient } from "#forge/forge";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import type { ImportCredential } from "../../apps/kabiro/src/platform/setup/controller";
import {
  assertRepositoryIntentMutable,
  createProjectSetupController,
} from "../../apps/kabiro/src/platform/setup/controller";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
type SetupOpts = Parameters<typeof createProjectSetupController>[0];
type Db = SetupOpts["database"];

async function withSetupDb<T>(
  maxConnections: number,
  run: (ctx: {
    db: Db;
    mgr: string;
    contrib: string;
    makeCtrl: (over?: Partial<SetupOpts>) => ReturnType<typeof createProjectSetupController>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess(),
    db = host.connect(maxConnections);
  const mgr = uid(),
    contrib = uid();
  const makeCtrl = (over: Partial<SetupOpts> = {}) =>
    createProjectSetupController({
      database: db,
      forge: createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-fixture",
        fetch: async () => {
          throw new Error("Unexpected forge request");
        },
      }),
      forgeOwner: "kabiro",
      forgeOrigin: "https://forge.test",
      signingKey: "owned-setup-key",
      importOrigins: ["https://github.com"],
      secrets: {
        configured: true,
        read: async () => undefined,
        create: async () => {},
        remove: async () => {},
      },
      createProjectIn,
      onCreated: async () => {},
      ...over,
    });
  try {
    for (const id of [mgr, contrib])
      await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned user',${`${id}@setup.test`})`;
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${mgr}`;
    return await run({ db, mgr, contrib, makeCtrl });
  } finally {
    await db.client.end({ timeout: 2 });
    await host.dispose();
  }
}

test("retained setup and ambiguous import recover without duplicate repositories with one application connection", async () => {
  await withSetupDb(1, async ({ db, mgr, contrib, makeCtrl }) => {
    const creds = new Map<string, ImportCredential>();
    let repo: unknown,
      creates = 0,
      removed = 0,
      ready = 0,
      loseRes = true;
    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1/",
      token: "kabiro-fixture",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          const [intent] = await db.client`
            SELECT i->>'state' AS state, i->>'sourceURL' AS source_url, i->>'credentialKey' AS credential_key
            FROM kabiro.installation_setting s,
              jsonb_array_elements(COALESCE(s.payload->'intents', '[]'::jsonb)) AS i
            WHERE s.key='project_setup_repository_intents'`;
          expect(intent).toMatchObject({
            state: "create-intended",
            source_url: "https://github.com/team/private.git",
          });
          expect(creds.has(String(intent?.["credential_key"]))).toBe(true);
          creates++;
          expect(body).toMatchObject({
            mirror: false,
            auth_token: "private-source-token",
            clone_addr: "https://github.com/team/private.git",
          });
          repo = {
            name: body.repo_name,
            owner: { login: body.repo_owner },
            default_branch: "trunk",
            private: true,
            mirror: false,
            empty: false,
            description: body.description,
          };
          if (loseRes) {
            loseRes = false;
            throw new DOMException("owned response loss", "AbortError");
          }
          return Response.json(repo);
        }
        if (String(url).includes("/branches/"))
          return Response.json({ name: "trunk", commit: { id: "a".repeat(40) } });
        return repo ? Response.json(repo) : new Response(null, { status: 404 });
      },
    });
    const baseOpts: Partial<SetupOpts> = {
      forge,
      signingKey: "owned-fingerprint",
      onCreated: async () => {
        ready++;
      },
    };
    const ctrl = makeCtrl({
      ...baseOpts,
      secrets: {
        configured: true,
        read: async (k) => creds.get(k),
        create: async (k, val) => {
          const [intent] = await db.client`
            SELECT i->>'state' AS state, i->>'commandID' AS command_id, i->>'fingerprint' AS fingerprint
            FROM kabiro.installation_setting s,
              jsonb_array_elements(COALESCE(s.payload->'intents', '[]'::jsonb)) AS i
            WHERE s.key='project_setup_repository_intents' AND i->>'credentialKey'=${k}`;
          expect(intent).toMatchObject({
            state: "credential-intended",
            command_id: val.commandID,
            fingerprint: val.fingerprint,
          });
          creds.set(k, val);
        },
        remove: async (k) => {
          removed++;
          creds.delete(k);
        },
      },
    });

    await expect(ctrl.begin(contrib)).rejects.toThrow("System Manager");
    const draft = await ctrl.begin(mgr);
    expect(draft?.state).toBe("draft");
    expect((await ctrl.begin(mgr))?.id).toBe(draft?.id);
    expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);
    if (!draft) throw new Error("Owned draft missing");
    expect(
      (
        await ctrl.save(mgr, {
          id: draft.id,
          version: draft.version,
          name: "Private product",
          slug: "private-product",
          kind: "import",
          sourceURL: "https://github.com/team/private.git",
        })
      )?.version,
    ).toBe(2);
    await expect(
      ctrl.save(mgr, {
        id: draft.id,
        version: 1,
        name: "Stale",
        slug: "stale",
        kind: "starter",
        sourceURL: "",
      }),
    ).rejects.toThrow("changed");
    const cmd = { id: draft.id, version: 2, commandID: uid(), importToken: "private-source-token" };
    expect((await ctrl.create(mgr, cmd))?.state).toBe("checking");
    expect(creates).toBe(1);
    expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);

    const restarted = makeCtrl({
      ...baseOpts,
      secrets: {
        configured: true,
        read: async (k) => creds.get(k),
        create: async () => {
          throw new Error("must not rewrite");
        },
        remove: async (k) => {
          removed++;
          creds.delete(k);
        },
      },
    });
    await restarted.recover();
    const finished = await restarted.view(mgr);
    expect(finished?.state).toBe("created");
    const [createdProj] = await db.client<
      { id: string; key: string }[]
    >`SELECT id,desktop_background_key AS key FROM kabiro.project`;
    if (!createdProj || !finished?.projectID) throw new Error("Created Project is missing");
    expect(createdProj.id).toBe(finished.projectID);
    expect(isDesktopBackgroundKey(createdProj.key)).toBe(true);
    expect([creates, creds.size, removed, ready]).toEqual([1, 0, 1, 1]);
    expect(
      (
        await db.client`SELECT role,manage_project FROM kabiro.project_membership WHERE user_id=${mgr}`
      )[0],
    ).toMatchObject({ role: "developer", manage_project: true });

    await restarted.create(mgr, { ...cmd, importToken: undefined });
    expect([
      ...(await db.client<
        { id: string; key: string }[]
      >`SELECT id,desktop_background_key AS key FROM kabiro.project`),
    ]).toEqual([createdProj]);
    expect(creates).toBe(1);
    const intentRows = await db.client<{ intent: Record<string, unknown> }[]>`
      SELECT setup_state->'repositoryIntent' AS intent
      FROM kabiro.project
      WHERE setup_state->'repositoryIntent' IS NOT NULL`;
    expect(JSON.stringify(intentRows)).not.toContain("private-source-token");
    const saved = intentRows[0]?.intent;
    if (!saved) throw new Error("Saved repository intent missing");
    expect(() =>
      assertRepositoryIntentMutable(
        {
          commandID: String(saved["commandID"]),
          setupID: String(saved["setupID"]),
          userID: String(saved["userID"]),
          projectID: String(saved["projectID"]),
          name: String(saved["name"]),
          slug: String(saved["slug"]),
          kind: saved["kind"] as "starter" | "import",
          sourceURL: String(saved["sourceURL"]),
          credentialKey: (saved["credentialKey"] as string | null) ?? null,
          fingerprint: String(saved["fingerprint"]),
          state: saved["state"] as "committed",
          defaultBranch: (saved["defaultBranch"] as string | null) ?? null,
          credentialRemovedAt: (saved["credentialRemovedAt"] as string | null) ?? null,
          createdAt: new Date(String(saved["createdAt"])),
          completedAt: saved["completedAt"] ? new Date(String(saved["completedAt"])) : null,
        },
        { sourceURL: "https://evil.test/repo" },
      ),
    ).toThrow("immutable");
    const next = await restarted.begin(mgr);
    expect(next?.id).not.toBe(draft.id);
    expect(next).toMatchObject({
      version: 1,
      name: "",
      slug: "",
      kind: "starter",
      sourceURL: "",
      state: "draft",
      projectID: null,
      commandID: null,
      failure: null,
    });
  });
}, 30_000);

test("setup draft compare-and-swap keeps one winner under real row-lock contention", async () => {
  await withSetupDb(4, async ({ db, mgr, makeCtrl }) => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let blockerPID = 0;
    let lock: Promise<unknown> | undefined,
      saves: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const ctrl = makeCtrl({
      forgeOwner: "owned",
      signingKey: "owned-cas",
      importOrigins: [],
      secrets: {
        configured: false,
        read: async () => undefined,
        create: async () => {},
        remove: async () => {},
      },
    });
    try {
      const draft = await ctrl.begin(mgr);
      if (!draft) throw new Error("Owned draft missing");
      await db.client`UPDATE kabiro.account_access SET setup_draft = setup_draft || jsonb_build_object('updatedAt', '2001-01-01T00:00:00.000Z'::text), updated_at='2001-01-01' WHERE user_id=${mgr}`;
      const [before] =
        await db.client`SELECT setup_draft, updated_at FROM kabiro.account_access WHERE user_id=${mgr}`;
      expect(await ctrl.begin(mgr)).toEqual(draft);
      expect(
        (
          await db.client`SELECT setup_draft, updated_at FROM kabiro.account_access WHERE user_id=${mgr}`
        )[0],
      ).toEqual(before);
      lock = db.client.begin(async (tx) => {
        await tx`SELECT user_id FROM kabiro.account_access WHERE user_id=${mgr} FOR UPDATE`;
        const [backend] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!backend) throw new Error("Owned draft lock backend is missing");
        blockerPID = backend.pid;
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      saves = Promise.allSettled(
        ["first", "second"].map((name) =>
          ctrl.save(mgr, {
            id: draft.id,
            version: draft.version,
            name,
            slug: name,
            kind: "starter",
            sourceURL: "",
          }),
        ),
      );
      await eventually(
        async () =>
          (
            await db.client<{ count: number }[]>`
              WITH RECURSIVE queued(pid) AS (
                SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND ${blockerPID}=ANY(pg_blocking_pids(pid))
                UNION
                SELECT a.pid FROM pg_stat_activity a JOIN queued ON queued.pid=ANY(pg_blocking_pids(a.pid)) WHERE a.datname=current_database()
              )
              SELECT count(*)::integer AS count FROM queued`
          )[0]?.count,
        (n) => n === 2,
        "Both draft saves did not contend on the retained row",
        3000,
      );
      release.resolve();
      await lock;
      const results = await saves;
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      const cur = await ctrl.view(mgr);
      if (!cur) throw new Error("Owned draft missing after CAS");
      expect(cur.version).toBe(2);
      expect(["first", "second"]).toContain(cur.name);
      expect(
        (await db.client`SELECT updated_at FROM kabiro.account_access WHERE user_id=${mgr}`)[0]?.[
          "updated_at"
        ],
      ).not.toEqual(before?.["updated_at"]);
    } finally {
      release.resolve();
      await lock;
      await saves;
    }
  });
}, 10_000);

test("a rejected private import can start another setup without discarding or replaying the old intent", async () => {
  await withSetupDb(1, async ({ db, mgr, contrib, makeCtrl }) => {
    const creds = new Map<string, ImportCredential>();
    const repos = new Map<string, { empty: boolean }>();
    let creates = 0;
    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1/",
      token: "owned-fixture",
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (init?.method === "POST") {
          creates++;
          const b = JSON.parse(String(init.body));
          const r = {
            name: b.repo_name,
            owner: { login: b.repo_owner },
            default_branch: "main",
            private: true,
            mirror: false,
            empty: !b.auth_token,
            description: b.description,
          };
          repos.set(b.repo_name, r);
          return Response.json(r, { status: b.auth_token ? 201 : 422 });
        }
        const name = path.split("/")[5];
        const r = name ? repos.get(name) : undefined;
        if (path.endsWith("/branches/main"))
          return r?.empty
            ? new Response(null, { status: 404 })
            : Response.json({ name: "main", commit: { id: "a".repeat(40) } });
        return r ? Response.json(r) : new Response(null, { status: 404 });
      },
    });
    const ctrl = makeCtrl({
      forge,
      signingKey: "owned-recovery",
      secrets: {
        configured: true,
        read: async (k) => creds.get(k),
        create: async (k, v) => {
          creds.set(k, v);
        },
        remove: async (k) => {
          creds.delete(k);
        },
      },
    });
    const first = await ctrl.begin(mgr);
    if (!first) throw new Error("Missing draft");
    await expect(ctrl.startAnother(contrib, first.id)).rejects.toThrow("System Manager");
    await expect(ctrl.startAnother(mgr, first.id)).rejects.toThrow("changed");
    const saved = await ctrl.save(mgr, {
      id: first.id,
      version: first.version,
      name: "Private app",
      slug: "first-import",
      kind: "import",
      sourceURL: "https://github.com/team/private.git",
    });
    if (!saved) throw new Error("Missing saved draft");
    expect(
      (await ctrl.create(mgr, { id: first.id, version: saved.version, commandID: uid() }))?.state,
    ).toBe("failed");
    const [orig] = await db.client`
      SELECT i->>'commandID' AS command_id, i->>'sourceURL' AS source_url
      FROM kabiro.installation_setting s,
        jsonb_array_elements(COALESCE(s.payload->'intents', '[]'::jsonb)) AS i
      WHERE s.key='project_setup_repository_intents'`;
    await db.client`UPDATE kabiro.installation_setting
      SET payload = jsonb_set(
        payload,
        '{intents}',
        (
          SELECT jsonb_agg(i || jsonb_build_object('state', 'uncertain', 'completedAt', NULL))
          FROM jsonb_array_elements(COALESCE(payload->'intents', '[]'::jsonb)) AS i
        )
      )
      WHERE key='project_setup_repository_intents'`;
    await db.client`UPDATE kabiro.account_access SET setup_draft = setup_draft || jsonb_build_object('state', 'checking'::text) WHERE user_id=${mgr}`;
    const second = await ctrl.startAnother(mgr, first.id);
    if (!second) throw new Error("Missing new draft");
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe("draft");
    await expect(ctrl.startAnother(mgr, first.id)).rejects.toThrow("changed");
    const updated = await ctrl.save(mgr, {
      id: second.id,
      version: second.version,
      name: "Private app",
      slug: "second-import",
      kind: "import",
      sourceURL: "https://github.com/team/private.git",
    });
    if (!updated) throw new Error("Missing updated draft");
    expect(
      (
        await ctrl.create(mgr, {
          id: second.id,
          version: updated.version,
          commandID: uid(),
          importToken: "owned-private-token",
        })
      )?.state,
    ).toBe("created");
    await ctrl.recover();
    expect([creates, repos.size, creds.size]).toEqual([2, 2, 0]);
    const prevRepo = repos.get("first-import");
    if (!prevRepo) throw new Error("Previous repository was discarded");
    prevRepo.empty = false;
    await ctrl.recover();
    const [retained] = await db.client`
      SELECT setup_state->'repositoryIntent'->>'state' AS state,
        setup_state->'repositoryIntent'->>'commandID' AS command_id,
        setup_state->'repositoryIntent'->>'sourceURL' AS source_url
      FROM kabiro.project
      WHERE setup_state->'repositoryIntent'->>'setupID'=${first.id}`;
    expect(retained).toMatchObject({
      state: "committed",
      command_id: orig?.["command_id"],
      source_url: orig?.["source_url"],
    });
    expect((await ctrl.view(mgr))?.id).toBe(second.id);
    expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(2);
    expect(creates).toBe(2);
  });
}, 30_000);

test("an import URL outside the approved hosts is refused with its reason and keeps the draft editable", async () => {
  await withSetupDb(1, async ({ db, mgr, makeCtrl }) => {
    const ctrl = makeCtrl({ signingKey: "owned-refusal" });
    const draft = await ctrl.begin(mgr);
    if (!draft) throw new Error("Missing draft");
    for (const sourceURL of [
      "https://127.0.0.1/team/none.git",
      "https://evil.example/team/none.git",
    ]) {
      const cur = await ctrl.view(mgr);
      if (!cur) throw new Error("Missing current draft");
      const saved = await ctrl.save(mgr, {
        id: draft.id,
        version: cur.version,
        name: "Refused import",
        slug: "refused-import",
        kind: "import",
        sourceURL,
      });
      if (!saved) throw new Error("Missing saved draft");
      await expect(
        ctrl.create(mgr, { id: draft.id, version: saved.version, commandID: uid() }),
      ).rejects.toThrow(
        "Use a Git URL from an approved HTTPS repository host, without credentials.",
      );
      expect((await ctrl.view(mgr))?.state).toBe("draft");
    }
    expect(
      await db.client`
        SELECT i->>'commandID' AS id
        FROM kabiro.installation_setting s,
          jsonb_array_elements(COALESCE(s.payload->'intents', '[]'::jsonb)) AS i
        WHERE s.key='project_setup_repository_intents'`,
    ).toHaveLength(0);
  });
}, 30_000);
