import { expect, test } from "bun:test";
import { createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { installControlledStarterCatalog } from "../fixtures/starter";

const baseOptions = (
  database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>,
  forge: ReturnType<typeof createForgejoClient>,
  onCreated = async () => {},
) => ({
  database,
  forge,
  forgeOwner: "owned",
  forgeOrigin: "https://git.native.test",
  signingKey: "owned-native-setup",
  importOrigins: [],
  secrets: {
    configured: false,
    read: async () => undefined,
    create: async () => {},
    remove: async () => {},
  },
  createProjectIn,
  onCreated,
});

test("Starter setup enforces System Manager RBAC, persists Project identity, and recovers exact files", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const manager = crypto.randomUUID();
  const outsider = crypto.randomUUID();
  let restoreStarterCatalog = () => {};
  let creates = 0;
  let initializes = 0;
  let ready = 0;
  let repository: { defaultBranch: string; empty: boolean } | null = null;
  let initialized: readonly { path: string; content: string }[] = [];
  const forge = createForgejoClient({
    apiURL: "http://127.0.0.1:9/api/v1",
    token: "unused",
    fetch: async () => {
      throw new Error("Uncontrolled Forge request");
    },
  });
  forge.setupRepository = async () => repository;
  forge.createSetupRepository = async () => {
    creates++;
    repository = { defaultBranch: "main", empty: true };
    return repository;
  };
  forge.getBranch = async () =>
    initialized.length ? { name: "main", headSha: "a".repeat(40) } : null;
  forge.createSetupFiles = async (input) => {
    initializes++;
    initialized = input.files;
    repository = { defaultBranch: "main", empty: false };
    throw new ForgeAmbiguousWriteError("Owned lost Starter response");
  };
  forge.listFiles = async () =>
    initialized.map((f) => ({
      path: f.path,
      sha: "a".repeat(40),
      size: Buffer.byteLength(f.content),
    }));
  forge.getFile = async (_repo, path) => {
    const file = initialized.find((f) => f.path === path);
    if (!file) throw new Error("Missing owned Starter file");
    return file.content;
  };
  try {
    restoreStarterCatalog = await installControlledStarterCatalog(process.nativeConfiguration);
    for (const id of [manager, outsider])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned user',${`${id}@native-setup.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    const opts = baseOptions(database, forge, async () => {
      ready++;
    });
    const controller = createProjectSetupController(opts);
    const draft = await controller.begin(manager);
    if (!draft) throw new Error("Missing setup");
    const saved = await controller.save(manager, {
      id: draft.id,
      version: draft.version,
      name: "Native Starter",
      slug: "native-starter",
      kind: "starter",
      sourceURL: "",
    });
    const command = { id: draft.id, version: saved?.version, commandID: crypto.randomUUID() };
    await expect(controller.create(outsider, command)).rejects.toThrow("System Manager");
    expect((await controller.create(manager, command))?.state).toBe("checking");
    expect([creates, initializes]).toEqual([1, 1]);
    expect(initialized).toEqual(await starterFiles());

    const restarted = createProjectSetupController(opts);
    await restarted.recover();
    const projectID = (await restarted.view(manager))?.projectID;
    const [project] = await database.client`SELECT id,repository_url FROM kabiro.project`;
    expect(project).toEqual({
      id: projectID,
      repository_url: "https://git.native.test/owned/native-starter",
    });
    expect(ready).toBe(1);
    await restarted.create(manager, command);
    expect([creates, initializes]).toEqual([1, 1]);
  } finally {
    restoreStarterCatalog();
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 30_000);

test("independent setup drafts allocate distinct Project identities without adopting existing Projects", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const [manager, otherManager, existingID] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  const forge = createForgejoClient({
    apiURL: "http://127.0.0.1:9/api/v1",
    token: "unused",
    fetch: async () => {
      throw new Error("No Forge effect allowed");
    },
  });
  try {
    for (const id of [manager, otherManager]) {
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned manager',${`${id}@native-setup.test`})`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
    }
    await database.client`INSERT INTO kabiro.project(id,name,slug,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${existingID},'Retained','retained','https://git.native.test/owned/retained','main','.kabiro/actor-template.json',${manager})`;
    const controller = createProjectSetupController(baseOptions(database, forge));
    for (const id of [manager, otherManager]) {
      const draft = await controller.begin(id);
      if (!draft) throw new Error("Missing setup");
      const saved = await controller.save(id, {
        id: draft.id,
        version: draft.version,
        name: "New Starter",
        slug: `new-starter-${id}`,
        kind: "starter",
        sourceURL: "",
      });
      await controller.create(id, {
        id: draft.id,
        version: saved?.version,
        commandID: crypto.randomUUID(),
      });
    }
    const intents = await database.client<{ projectID: string }[]>`
      SELECT i->>'projectID' AS "projectID"
      FROM kabiro.installation_setting s,
        jsonb_array_elements(COALESCE(s.payload->'intents', '[]'::jsonb)) AS i
      WHERE s.key='project_setup_repository_intents'`;
    expect(intents).toHaveLength(2);
    expect(new Set(intents.map((i) => i.projectID)).size).toBe(2);
    expect(intents.every((i) => i.projectID !== existingID)).toBe(true);
  } finally {
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 30_000);
