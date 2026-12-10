import { expect, test } from "bun:test";
import type {
  DeveloperIDEClient,
  DeveloperIDEObservation,
} from "#runtime-kubernetes/developer-ide";
import { DeveloperIDEIntentConflict } from "#runtime-kubernetes/developer-ide";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

type IdeFixture = Awaited<ReturnType<typeof fixture>>;
type IdeCtl = ReturnType<typeof createDeveloperIDEController>;

const uid = () => crypto.randomUUID();
const defaultImage = `registry.invalid/editor@sha256:${"3".repeat(64)}`;
const obs = (
  namespaceUID = "retained-namespace",
  podUID = "retained-pod",
  ready = true,
): DeveloperIDEObservation => ({ namespaceUID, podUID, ready, failed: false });

function mockClient(overrides: Partial<DeveloperIDEClient> = {}): DeveloperIDEClient {
  return {
    prepare: async () => obs(),
    observe: async () => obs(),
    endpoint: async () => "http://127.0.0.1:4400",
    stop: async () => {},
    close() {},
    ...overrides,
  };
}

const waitState = (ctl: IdeCtl, userID: string, state: string, message: string, timeout?: number) =>
  eventually(
    () => ctl.get(userID),
    (v) => v.state === state,
    message,
    timeout,
  );

async function fixture(maxConnections = 10, developerID: string = uid()) {
  const owned = await kabiroProcess();
  const database = owned.connect(maxConnections);
  const sql = database.client;
  const contributorID = uid();
  const projects = [uid(), uid()] as const;
  for (const id of [developerID, contributorID])
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Editor fixture',${`${id}@kabiro.invalid`})`;
  for (const id of projects) {
    await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${id},${`editor-${id}`},'Editor fixture','https://forge.invalid/editor.git','main','.kabiro/actor-template.json',${developerID})`;
    for (const [user, role] of [
      [developerID, "developer"],
      [contributorID, "product-contributor"],
    ] as const) {
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${id},${user},${role},${developerID})`;
    }
  }
  const previous = process.env["KABIRO_DEVELOPER_IDE_IMAGE"];
  process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = defaultImage;
  return {
    database,
    sql,
    developerID,
    contributorID,
    projectID: projects[0],
    secondProjectID: projects[1],
    async dispose() {
      if (previous === undefined) delete process.env["KABIRO_DEVELOPER_IDE_IMAGE"];
      else process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = previous;
      await sql.end({ timeout: 2 });
      await owned.dispose();
    },
  };
}

async function withIde<T>(
  fn: (owned: IdeFixture) => Promise<T>,
  maxConnections?: number,
  developerID?: string,
) {
  const owned = await fixture(maxConnections, developerID);
  try {
    return await fn(owned);
  } finally {
    await owned.dispose();
  }
}

async function withEditor<T>(
  client: Partial<DeveloperIDEClient> | ((owned: IdeFixture) => Partial<DeveloperIDEClient>),
  fn: (owned: IdeFixture, editor: IdeCtl) => Promise<T>,
  opts: {
    maxConnections?: number;
    now?: () => number;
    database?: (owned: IdeFixture) => IdeFixture["database"];
  } = {},
) {
  return withIde(async (owned) => {
    const editor = createDeveloperIDEController(
      opts.database ? opts.database(owned) : owned.database,
      mockClient(typeof client === "function" ? client(owned) : client),
      opts.now,
    );
    try {
      return await fn(owned, editor);
    } finally {
      await editor.close();
    }
  }, opts.maxConnections);
}

async function seedFailedEditor(
  owned: IdeFixture,
  {
    resourceID = uid() as string,
    podUID = null as string | null,
    failure = null as string | null,
  } = {},
) {
  const nowIso = new Date().toISOString();
  await owned.sql`INSERT INTO kabiro.operation(
    id,kind,scope_type,scope_id,idempotency_key,active_key,state,error,created_by,payload)
  VALUES(${uid()},'workspace.developer_ide','user',${owned.developerID},
    ${`workspace.developer_ide:${owned.developerID}`},${`workspace.developer_ide.resource:${resourceID}`},
    'failed',${failure},${owned.developerID},
    ${JSON.stringify({
      userId: owned.developerID,
      serviceEpoch: 1,
      image: defaultImage,
      namespaceUid: "retained-namespace",
      podUid: podUID,
      failure,
      createIntendedAt: nowIso,
      createObservedAt: null,
      stopIntendedAt: null,
      stoppedAt: null,
      lastActiveAt: nowIso,
      resourceId: resourceID,
    })}::jsonb)`;
  return resourceID;
}

test.each(["acquire", "release"] as const)(
  "an editor observer %s failure cannot strand the same pending editor intent",
  async (failure) => {
    let interrupted = false;
    let preparations = 0;
    await withEditor(
      {
        prepare: async () => {
          preparations++;
          return obs("retained-namespace", "retained-pod", false);
        },
        stop: async () => {
          throw new Error("An observation failure must not replace the editor");
        },
      },
      async (owned, editor) => {
        const first = await editor.ensure(owned.projectID, owned.developerID);
        const ready = await waitState(
          editor,
          owned.developerID,
          "ready",
          "An interrupted worker left the running editor preparing until a human wakeup",
          3_000,
        );
        expect(interrupted).toBe(true);
        expect(ready).toMatchObject({
          serviceID: first.serviceID,
          epoch: first.epoch,
          failure: null,
        });
        expect(preparations).toBe(1);
        expect(
          await owned.sql`SELECT scope_id AS user_id FROM kabiro.operation WHERE kind='workspace.developer_ide'`,
        ).toHaveLength(1);
      },
      {
        database: (owned) => ({
          ...owned.database,
          coordination() {
            if (failure === "acquire" && !interrupted) {
              interrupted = true;
              throw new Error("Observer connection acquisition failed");
            }
            const conn = owned.database.coordination();
            const end = conn.end.bind(conn);
            conn.end = async (options) => {
              await end(options);
              if (failure === "release" && !interrupted) {
                interrupted = true;
                throw new Error("Observer cleanup acknowledgement failed");
              }
            };
            return conn;
          },
        }),
      },
    );
  },
  30_000,
);

test("persistent editor worker acquisition failures retain the unavailable bound and identity", async () => {
  let elapsed = 0;
  let acquisitions = 0;
  const unexpected = async (): Promise<never> => {
    throw new Error("Unavailable observation must not create or replace resources");
  };
  await withEditor(
    { prepare: unexpected, observe: unexpected, endpoint: unexpected, stop: unexpected },
    async (owned, editor) => {
      const first = await editor.ensure(owned.projectID, owned.developerID);
      const failed = await waitState(
        editor,
        owned.developerID,
        "failed",
        "An unavailable editor worker exceeded its existing observation bound",
        3_000,
      );
      expect(acquisitions).toBe(1);
      expect(failed).toMatchObject({ serviceID: first.serviceID, epoch: first.epoch });
      expect(failed.failure).toContain("could not be confirmed");
    },
    {
      now: () => performance.now() + elapsed,
      database: (owned) => ({
        ...owned.database,
        coordination() {
          elapsed += 160_000;
          acquisitions++;
          throw new Error("Observer acquisition remains unavailable");
        },
      }),
    },
  );
}, 30_000);

test("separate installations never share an editor namespace even with the same administrator identity", async () => {
  const adminID = uid();
  const [first, second] = [await fixture(10, adminID), await fixture(10, adminID)];
  const namespaces: string[] = [];
  const adapter = mockClient({
    async prepare(input) {
      namespaces.push(input.identity.namespace);
      return obs(`namespace-${namespaces.length}`, `pod-${namespaces.length}`);
    },
    async observe() {
      throw new Error("Initial creation should not re-observe an unrecorded Pod");
    },
  });
  const controllers = [
    createDeveloperIDEController(first.database, adapter),
    createDeveloperIDEController(second.database, adapter),
  ];
  try {
    await fixtureValue(controllers[0], "controllers[0]").ensure(first.projectID, adminID);
    await fixtureValue(controllers[1], "controllers[1]").ensure(second.projectID, adminID);
    await eventually(
      async () => Promise.all(controllers.map((c) => c.get(adminID))),
      (views) => views.every((v) => v.state === "ready"),
      "Both independent editor intents must become ready",
    );
    expect(namespaces).toHaveLength(2);
    expect(new Set(namespaces).size).toBe(2);
  } finally {
    for (const c of controllers) await c.close();
    await second.dispose();
    await first.dispose();
  }
}, 30_000);

test.each([false, true])(
  "editor resource identity stays immutable across Stop and epochs, user-ID equality %s",
  async (matchesUserID) => {
    const attempts: Array<{ namespace: string; resourceID: string }> = [];
    let stops = 0;
    let resourceID = "";
    await withIde(async (owned) => {
      resourceID = await seedFailedEditor(owned, {
        resourceID: matchesUserID ? owned.developerID : uid(),
      });
      const editors = createDeveloperIDEController(
        owned.database,
        mockClient({
          async prepare(input) {
            attempts.push(input.identity);
            expect(input.identity.resourceID).toBe(resourceID);
            expect(input.namespaceUID).toBe("retained-namespace");
            if (stops === 0) throw new DeveloperIDEIntentConflict("occupied");
            expect(stops).toBe(1);
            expect(input.identity.epoch).toBe(2);
            expect(input.podUID).toBeNull();
            return obs("retained-namespace", "next-epoch-pod");
          },
          async observe() {
            throw new DeveloperIDEIntentConflict("occupied");
          },
          async stop(input) {
            expect(input.identity.resourceID).toBe(resourceID);
            expect(input.namespaceUID).toBe("retained-namespace");
            expect(input.podUID).toBeNull();
            stops++;
          },
        }),
      );
      try {
        await editors.ensure(owned.projectID, owned.developerID);
        await waitState(
          editors,
          owned.developerID,
          "failed",
          "A known identity conflict must fail without waiting for the startup deadline",
        );
        expect((await editors.get(owned.developerID)).failure).toContain(
          "Existing resources were not changed",
        );
        expect(stops).toBe(0);
        expect(attempts[0]?.resourceID).toBe(resourceID);
        await editors.stop(owned.developerID);
        await waitState(
          editors,
          owned.developerID,
          "stopped",
          "The uncreated intent must be confirmed stopped",
        );
        expect((await editors.get(owned.developerID)).state).toBe("stopped");
        await editors.ensure(owned.projectID, owned.developerID);
        await waitState(
          editors,
          owned.developerID,
          "ready",
          "The same resource identity must be ready in the next epoch after confirmed Stop",
        );
        expect(attempts).toHaveLength(2);
        expect(attempts[1]?.resourceID).toBe(resourceID);
        expect(attempts[1]?.namespace).toBe(attempts[0]?.namespace);
        expect((await editors.get(owned.developerID)).epoch).toBe(2);
        const [retained] = await owned.sql`SELECT
          payload->>'resourceId' AS resource_id,payload->>'namespaceUid' AS namespace_uid,payload->>'podUid' AS pod_uid
          FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`;
        expect(retained).toEqual({
          resource_id: resourceID,
          namespace_uid: "retained-namespace",
          pod_uid: "next-epoch-pod",
        });
      } finally {
        await editors.close();
      }
    });
  },
  20_000,
);

test("editor preparation keeps the application pool available with one connection", async () => {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await withIde(async (owned) => {
    const editors = createDeveloperIDEController(
      owned.database,
      mockClient({
        async prepare() {
          preparing.resolve();
          await release.promise;
          return obs("pool-namespace", "pool-pod");
        },
        observe: async () => null,
      }),
    );
    try {
      await editors.ensure(owned.projectID, owned.developerID);
      await Promise.race([
        preparing.promise,
        Bun.sleep(1000).then(() => {
          throw new Error("Editor preparation deadlocked the application pool");
        }),
      ]);
      const current = await Promise.race([
        editors.get(owned.developerID),
        Bun.sleep(1000).then(() => {
          throw new Error("Editor preparation starved application reads");
        }),
      ]);
      expect(current.state).toBe("create-intended");
      await editors.stop(owned.developerID);
      release.resolve();
      await waitState(editors, owned.developerID, "stopped", "Preparation overrode Stop");
    } finally {
      release.resolve();
      await owned.sql.end({ timeout: 1 });
      await editors.close();
    }
  }, 1);
}, 30_000);

test("explicit editor retry observes a late ready Pod without replacing its recorded intent", async () => {
  let observed = 0;
  await withEditor(
    {
      prepare: async () => {
        throw new Error("Retry must not replace an observed Pod");
      },
      async observe(input) {
        observed++;
        expect(input.namespaceUID).toBe("retained-namespace");
        expect(input.podUID).toBe("retained-pod");
        expect(input.identity.epoch).toBe(1);
        return obs();
      },
      stop: async () => {
        throw new Error("Retry must not Stop a late ready Pod");
      },
    },
    async (owned, editors) => {
      await seedFailedEditor(owned, {
        podUID: "retained-pod",
        failure: "Editor preparation exceeded its deadline.",
      });
      await expect(editors.ensure(owned.projectID, owned.contributorID)).rejects.toThrow(
        "Developer access required",
      );
      await editors.ensure(owned.projectID, owned.developerID);
      await waitState(
        editors,
        owned.developerID,
        "ready",
        "Explicit retry left the late ready editor failed",
        2_000,
      );
      expect(observed).toBeGreaterThan(0);
      expect(await editors.get(owned.developerID)).toMatchObject({
        epoch: 1,
        state: "ready",
        failure: null,
      });
    },
  );
}, 15_000);

test(
  "developer editor persists intent, shares one backend across Projects and recovers lost acknowledgement",
  () =>
    withIde(async (owned) => {
      const { database, sql, developerID, contributorID, projectID, secondProjectID } = owned;
      let creates = 0;
      let live: DeveloperIDEObservation | null = null;
      const adapter = mockClient({
        async prepare(input) {
          const [intent] = await sql<Array<{ epoch: string; image: string }>>`
          SELECT payload->>'serviceEpoch' AS epoch,payload->>'image' AS image
          FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${input.identity.userID}`;
          expect(intent?.epoch).toBe(String(input.identity.epoch));
          expect(intent?.image).toBe(input.image);
          if (live) return live;
          live = obs("namespace", `pod-${input.identity.epoch}`);
          if (++creates === 1) throw new Error("Lost create acknowledgement");
          return live;
        },
        observe: async () => live,
        async stop(input) {
          expect(input.identity.userID).toBe(developerID);
          live = null;
        },
      });
      let editors = createDeveloperIDEController(database, adapter);
      try {
        const [a, b] = await Promise.all([
          editors.ensure(projectID, developerID),
          editors.ensure(secondProjectID, developerID),
        ]);
        expect(a.serviceID).toBe(b.serviceID);
        await waitState(editors, developerID, "ready", "Editor did not recover create");
        expect(creates).toBe(1);
        await editors.close();
        editors = createDeveloperIDEController(database, adapter);
        await editors.recover();
        await waitState(editors, developerID, "ready", "Editor changed on recovery");
        expect(creates).toBe(1);
        await expect(editors.ensure(projectID, contributorID)).rejects.toThrow(
          "Developer access required",
        );
        await expect(editors.get(contributorID)).rejects.toThrow("Developer access required");
        expect(
          await sql`SELECT scope_id AS user_id FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${contributorID}`,
        ).toHaveLength(0);
        for (const relation of ["runtime_attempt", "agent_turn", "change", "development_workspace"])
          expect(await sql.unsafe(`SELECT 1 FROM kabiro.${relation}`)).toHaveLength(0);
        await editors.stop(developerID);
        await waitState(editors, developerID, "stopped", "Editor Stop did not finish");
        expect((await editors.ensure(secondProjectID, developerID)).epoch).toBe(2);
        await waitState(editors, developerID, "ready", "New editor epoch did not start");
        expect(creates).toBe(2);
        await sql`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${developerID}`;
        await expect(editors.get(developerID)).rejects.toThrow("Account access is disabled");
        await sql`UPDATE kabiro.account_access SET directory_disabled_at=NULL WHERE user_id=${developerID}`;
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${projectID} AND user_id=${developerID}`;
        await editors.revokeMember(projectID, developerID);
        expect((await editors.get(developerID)).state).toBe("ready");
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${secondProjectID} AND user_id=${developerID}`;
        await editors.revokeMember(secondProjectID, developerID);
        await expect(editors.get(developerID)).rejects.toThrow("Developer access required");
        await eventually(
          async () =>
            (
              await sql<Array<{ state: string }>>`
              SELECT state FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`
            )[0]?.state,
          (state) => state === "stopped",
          "Last Developer revocation left editor running",
        );
      } finally {
        await editors.close();
      }
    }),
  30_000,
);

test(
  "recorded editor readiness uses observation without repeating resource preparation",
  () =>
    withIde(async (owned) => {
      let preparations = 0;
      let observations = 0;
      const adapter = mockClient({
        async prepare() {
          preparations++;
          return obs("namespace", "pod", false);
        },
        async observe(input) {
          observations++;
          expect(input.namespaceUID).toBe("namespace");
          expect(input.podUID).toBe("pod");
          return obs("namespace", "pod");
        },
      });
      let editors = createDeveloperIDEController(owned.database, adapter);
      try {
        await editors.ensure(owned.projectID, owned.developerID);
        await waitState(
          editors,
          owned.developerID,
          "ready",
          "Recorded editor was not observed ready",
        );
        await editors.close();
        editors = createDeveloperIDEController(owned.database, adapter);
        await editors.recover();
        await eventually(
          async () => observations,
          (count) => count >= 2,
          "Editor recovery did not observe recorded identity",
        );
        expect(preparations).toBe(1);
      } finally {
        await editors.close();
      }
    }),
  30_000,
);

test("temporary editor observation failures recover the same resource without manual retry", async () => {
  let preparations = 0;
  let observations = 0;
  await withEditor(
    {
      async prepare() {
        preparations++;
        return obs();
      },
      async observe(input) {
        expect(input.podUID).toBe("retained-pod");
        expect(input.identity.epoch).toBe(1);
        if (++observations <= 2) throw new Error("Temporary Kubernetes connection failure");
        return obs();
      },
      stop: async () => {
        throw new Error("A temporary read failure must not stop the editor");
      },
    },
    async (owned, editor) => {
      await editor.ensure(owned.projectID, owned.developerID);
      await waitState(editor, owned.developerID, "ready", "Initial editor did not prepare");
      await editor.recover();
      await eventually(
        () => editor.get(owned.developerID),
        (v) => v.state === "failed" || (observations >= 3 && v.state === "ready"),
        "The recorded editor did not finish observation",
        5_000,
      );
      expect(await editor.get(owned.developerID)).toMatchObject({
        state: "ready",
        epoch: 1,
        failure: null,
      });
      expect(preparations).toBe(1);
      expect(observations).toBe(3);
    },
  );
}, 20_000);

test("a confirmed missing editor requires explicit restart instead of recreating its immutable Pod", async () => {
  let preparations = 0;
  await withEditor(
    {
      async prepare() {
        preparations++;
        return obs("retained-namespace", `pod-${preparations}`);
      },
      observe: async () => null,
      endpoint: async () => {
        throw new Error("A missing editor must not connect");
      },
    },
    async (owned, editor) => {
      await editor.ensure(owned.projectID, owned.developerID);
      await waitState(editor, owned.developerID, "ready", "Initial editor did not prepare");
      await editor.recover();
      await waitState(editor, owned.developerID, "failed", "Missing editor was not reported");
      expect(preparations).toBe(1);
      const [row] = await owned.sql`
        SELECT payload->>'podUid' AS pod_uid,(payload->>'serviceEpoch')::bigint AS service_epoch
        FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`;
      expect(row?.["pod_uid"]).toBe("pod-1");
      expect(Number(row?.["service_epoch"])).toBe(1);
      // Explicit IDE reopen (ensure) after confirmed Pod eviction boots a fresh epoch automatically.
      await editor.ensure(owned.projectID, owned.developerID);
      await waitState(
        editor,
        owned.developerID,
        "ready",
        "Missing editor did not self-heal on ensure",
      );
      expect(preparations).toBe(2);
      const [healed] = await owned.sql`
        SELECT payload->>'podUid' AS pod_uid,(payload->>'serviceEpoch')::bigint AS service_epoch
        FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`;
      expect(healed?.["pod_uid"]).toBe("pod-2");
      expect(Number(healed?.["service_epoch"])).toBe(2);
    },
  );
}, 20_000);

test("a healthy pending editor outlasts observation windows without a retry or new identity", async () => {
  let elapsed = 0;
  let preparations = 0;
  let observations = 0;
  await withEditor(
    {
      async prepare() {
        preparations++;
        elapsed += 160_000;
        return obs("namespace", "pod", false);
      },
      async observe(input) {
        expect(input.namespaceUID).toBe("namespace");
        expect(input.podUID).toBe("pod");
        expect(input.identity.epoch).toBe(1);
        elapsed += 160_000;
        return obs("namespace", "pod", ++observations === 3);
      },
      stop: async () => {
        throw new Error("A healthy pending editor must not be stopped");
      },
    },
    async (owned, editor) => {
      await editor.ensure(owned.projectID, owned.developerID);
      await eventually(
        () => editor.get(owned.developerID),
        (v) => v.state === "ready" || v.state === "failed",
        "Editor observation did not settle",
        5_000,
      );
      expect(await editor.get(owned.developerID)).toMatchObject({
        epoch: 1,
        state: "ready",
        failure: null,
      });
      expect(preparations).toBe(1);
      expect(observations).toBe(3);
    },
    { now: () => performance.now() + elapsed },
  );
}, 20_000);

test("unavailable editor observations remain bounded without recreating an uncertain resource", async () => {
  let elapsed = 0;
  let preparations = 0;
  await withEditor(
    {
      async prepare() {
        preparations++;
        throw new Error("Create acknowledgement lost");
      },
      async observe() {
        elapsed += 160_000;
        throw new Error("Kubernetes is unavailable");
      },
      endpoint: async () => {
        throw new Error("Not ready");
      },
      stop: async () => {
        throw new Error("Unknown create must not be replaced");
      },
    },
    async (owned, editor) => {
      await editor.ensure(owned.projectID, owned.developerID);
      await waitState(
        editor,
        owned.developerID,
        "failed",
        "Unknown observations ran forever",
        5_000,
      );
      const current = await editor.get(owned.developerID);
      expect(current.epoch).toBe(1);
      expect(current.failure).toBeTruthy();
      await Bun.sleep(600);
      expect(preparations).toBe(1);
    },
    { now: () => performance.now() + elapsed },
  );
}, 20_000);

test("Stop during editor create fences its outcome; failed teardown needs an explicit retry", async () => {
  const creating = Promise.withResolvers<void>();
  const finishCreate = Promise.withResolvers<void>();
  let stops = 0;
  let failStop = true;
  await withEditor(
    {
      async prepare() {
        creating.resolve();
        await finishCreate.promise;
        return obs("namespace", "pod");
      },
      observe: async () => null,
      endpoint: async () => {
        throw new Error("Not admitted");
      },
      async stop() {
        stops++;
        if (failStop) throw new Error("Stop failed");
      },
    },
    async (owned, editors) => {
      try {
        await editors.ensure(owned.projectID, owned.developerID);
        await creating.promise;
        await editors.stop(owned.developerID);
        finishCreate.resolve();
        await eventually(
          async () =>
            (
              await owned.sql<Array<{ state: string; failure: string | null }>>`
                SELECT state,error AS failure FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`
            )[0],
          (v) => stops === 1 && v?.state === "stop-intended" && Boolean(v.failure),
          "Stop failure not retained",
        );
        await Bun.sleep(600);
        expect(stops).toBe(1);
        expect((await editors.get(owned.developerID)).state).not.toBe("ready");
        failStop = false;
        await editors.stop(owned.developerID);
        await waitState(editors, owned.developerID, "stopped", "Explicit Stop retry failed");
        expect(await editors.get(owned.developerID)).toMatchObject({
          state: "stopped",
          failure: null,
        });
      } finally {
        finishCreate.resolve();
      }
    },
  );
}, 30_000);

test("an editor ensure waiting at admission cannot recreate the epoch stopped in the meantime", async () => {
  const prepared: number[] = [];
  const stopped: number[] = [];
  await withEditor(
    {
      async prepare(input) {
        prepared.push(input.identity.epoch);
        return obs();
      },
      async stop(input) {
        stopped.push(input.identity.epoch);
      },
    },
    async (owned, editor) => {
      const { sql, developerID, projectID } = owned;
      const lock = owned.database.coordination();
      const key = `developer-ide-intent:${developerID}`;
      let late: ReturnType<typeof editor.ensure> | undefined;
      try {
        const first = await editor.ensure(projectID, developerID);
        await waitState(editor, developerID, "ready", "The original editor never became ready");
        await lock`SELECT pg_advisory_lock(hashtextextended(${key}, 0))`;
        late = editor.ensure(projectID, developerID);
        await eventually(
          () => sql<{ waiting: boolean }[]>`
            SELECT EXISTS(SELECT 1 FROM pg_locks
              WHERE locktype='advisory' AND NOT granted
              AND classid=((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
              AND objid=(hashtextextended(${key}, 0) & 4294967295)::oid
              AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting`,
          (rows) => rows[0]?.waiting === true,
          "The retained ensure never reached the admission gate",
        );
        await editor.stop(developerID);
        await waitState(editor, developerID, "stopped", "The owner Stop never completed");
        await lock`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
        expect(await late).toMatchObject({ epoch: first.epoch, state: "stopped" });
        expect(await editor.get(developerID)).toMatchObject({
          epoch: first.epoch,
          state: "stopped",
        });
        expect(prepared).toEqual([first.epoch]);
        expect(stopped).toEqual([first.epoch]);
        expect((await editor.ensure(projectID, developerID)).epoch).toBe(first.epoch + 1);
        await waitState(
          editor,
          developerID,
          "ready",
          "An explicit Open IDE after Stop did not prepare the next epoch",
        );
        expect(prepared).toEqual([first.epoch, first.epoch + 1]);
      } finally {
        await lock`SELECT pg_advisory_unlock_all()`;
        await late?.catch(() => undefined);
        await lock.end({ timeout: 1 });
      }
    },
  );
}, 20_000);

test("opening the IDE after an upgrade replaces a running editor that has an older image", async () => {
  const stopped: string[] = [];
  await withEditor(
    {
      prepare: async () => obs("namespace", "pod"),
      observe: async () => obs("namespace", "pod"),
      async stop(input) {
        stopped.push(input.image);
      },
    },
    async (owned, editor) => {
      const first = await editor.ensure(owned.projectID, owned.developerID);
      await waitState(
        editor,
        owned.developerID,
        "ready",
        "The first editor never became ready",
        5_000,
      );
      expect((await editor.ensure(owned.projectID, owned.developerID)).epoch).toBe(first.epoch);
      expect(stopped).toEqual([]);
      const upgraded = `registry.invalid/editor@sha256:${"4".repeat(64)}`;
      process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = upgraded;
      const next = await editor.ensure(owned.projectID, owned.developerID);
      expect(stopped).toHaveLength(1);
      expect(stopped[0]).toContain("3".repeat(64));
      expect(next.epoch).toBe(first.epoch + 1);
      expect(
        (
          await owned.sql`SELECT payload->>'image' AS image FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`
        )[0]?.["image"],
      ).toBe(upgraded);
    },
  );
}, 30_000);

test("unauthorized ensure rejects before observing or stopping an existing editor", async () => {
  let observeCalls = 0;
  let stopCalls = 0;
  await withEditor(
    {
      prepare: async () => obs("namespace", "pod"),
      async observe() {
        observeCalls++;
        return null;
      },
      async stop() {
        stopCalls++;
      },
    },
    async (owned, editor) => {
      await editor.ensure(owned.projectID, owned.developerID);
      await waitState(editor, owned.developerID, "ready", "Initial editor never became ready");
      expect([observeCalls, stopCalls]).toEqual([0, 0]);

      await owned.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.developerID}`;
      await expect(editor.ensure(owned.projectID, owned.developerID)).rejects.toThrow(
        "Developer access required",
      );
      expect([observeCalls, stopCalls]).toEqual([0, 0]);

      process.env["KABIRO_DEVELOPER_IDE_IMAGE"] =
        `registry.invalid/editor@sha256:${"4".repeat(64)}`;
      await expect(editor.ensure(owned.projectID, owned.developerID)).rejects.toThrow(
        "Developer access required",
      );
      await Bun.sleep(200);
      expect([observeCalls, stopCalls]).toEqual([0, 0]);
      expect((await editor.get(owned.developerID)).state).toBe("ready");
    },
  );
}, 20_000);
