import { expect, test } from "bun:test";
import { isDesktopBackgroundKey } from "#domain/interface";
import { createForgejoClient } from "#forge/forge";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import type { ImportCredential } from "../../apps/kabiro/src/platform/setup/controller";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
type SetupOpts = Parameters<typeof createProjectSetupController>[0];

async function withSetupDb<T>(
  maxConnections: number,
  run: (ctx: {
    db: SetupOpts["database"];
    mgr: string;
    contrib: string;
    makeCtrl: (over?: Partial<SetupOpts>) => ReturnType<typeof createProjectSetupController>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess();
  const db = host.connect(maxConnections);
  const [mgr, contrib] = [uid(), uid()];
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

test(
  "private import enforces System Manager RBAC, recovers without duplicates, and cleans up credentials",
  () =>
    withSetupDb(1, async ({ db, mgr, contrib, makeCtrl }) => {
      const creds = new Map<string, ImportCredential>();
      let repo: unknown;
      let creates = 0;
      let removed = 0;
      let ready = 0;
      let loseRes = true;
      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "kabiro-fixture",
        fetch: async (url, init) => {
          if (init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            creates++;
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
      const ctrl = makeCtrl({
        forge,
        secrets: {
          configured: true,
          read: async (k) => creds.get(k),
          create: async (k, v) => {
            creds.set(k, v);
          },
          remove: async (k) => {
            removed++;
            creds.delete(k);
          },
        },
        onCreated: async () => {
          ready++;
        },
      });

      await expect(ctrl.begin(contrib)).rejects.toThrow("System Manager");
      const draft = await ctrl.begin(mgr);
      if (!draft) throw new Error("Draft missing");
      expect((await ctrl.begin(mgr))?.id).toBe(draft.id);
      await expect(ctrl.startAnother(contrib, draft.id)).rejects.toThrow("System Manager");

      const saved = await ctrl.save(mgr, {
        id: draft.id,
        version: draft.version,
        name: "Private product",
        slug: "private-product",
        kind: "import",
        sourceURL: "https://github.com/team/private.git",
      });
      expect(saved?.version).toBe(2);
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

      const cmd = {
        id: draft.id,
        version: 2,
        commandID: uid(),
        importToken: "private-source-token",
      };
      expect((await ctrl.create(mgr, cmd))?.state).toBe("checking");
      expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);

      await ctrl.recover();
      const finished = await ctrl.view(mgr);
      expect(finished?.state).toBe("created");
      const [createdProj] = await db.client<
        { id: string; key: string }[]
      >`SELECT id,desktop_background_key AS key FROM kabiro.project`;
      expect(createdProj?.id ?? null).toBe(finished?.projectID ?? null);
      expect(isDesktopBackgroundKey(createdProj?.key ?? "")).toBe(true);
      expect([creates, creds.size, removed, ready]).toEqual([1, 0, 1, 1]);
      expect(
        (
          await db.client`SELECT role,manage_project FROM kabiro.project_membership WHERE user_id=${mgr}`
        )[0],
      ).toMatchObject({
        role: "developer",
        manage_project: true,
      });

      await ctrl.create(mgr, { ...cmd, importToken: undefined });
      expect([creates, (await db.client`SELECT id FROM kabiro.project`).length]).toEqual([1, 1]);
      expect((await ctrl.begin(mgr))?.id).not.toBe(draft.id);
    }),
  30_000,
);

test(
  "concurrent setup draft saves enforce optimistic versioning with one winner",
  () =>
    withSetupDb(4, async ({ mgr, makeCtrl }) => {
      const ctrl = makeCtrl({ importOrigins: [] });
      const draft = await ctrl.begin(mgr);
      if (!draft) throw new Error("Draft missing");
      const results = await Promise.allSettled(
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
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect((await ctrl.view(mgr))?.version).toBe(2);
    }),
  15_000,
);

test.each(["https://127.0.0.1/team/none.git", "https://evil.example/team/none.git"] as const)(
  "unapproved import URL is refused and keeps draft editable: %s",
  (sourceURL) =>
    withSetupDb(1, async ({ db, mgr, makeCtrl }) => {
      const ctrl = makeCtrl();
      const draft = await ctrl.begin(mgr);
      if (!draft) throw new Error("Draft missing");
      const saved = await ctrl.save(mgr, {
        id: draft.id,
        version: draft.version,
        name: "Refused",
        slug: "refused",
        kind: "import",
        sourceURL,
      });
      if (!saved) throw new Error("Saved draft missing");
      await expect(
        ctrl.create(mgr, { id: draft.id, version: saved.version, commandID: uid() }),
      ).rejects.toThrow(
        "Use a Git URL from an approved HTTPS repository host, without credentials.",
      );
      expect((await ctrl.view(mgr))?.state).toBe("draft");
      expect(
        await db.client`SELECT i FROM kabiro.installation_setting s, jsonb_array_elements(COALESCE(s.payload->'intents','[]'::jsonb)) AS i WHERE s.key='project_setup_repository_intents'`,
      ).toHaveLength(0);
    }),
  30_000,
);
