import { expect, test } from "bun:test";
import type {
  DeveloperIDEClient,
  DeveloperIDEObservation,
} from "#runtime-kubernetes/developer-ide";
import { DeveloperIDEIntentConflict } from "#runtime-kubernetes/developer-ide";
import { createDeveloperIDEController } from "../../apps/kabiro/src/workspace/developer-ide-controller";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

async function fixture(maxConnections = 10, developerID = crypto.randomUUID()) {
  const owned = await kabiroProcess();
  const database = owned.connect(maxConnections);
  const contributorID = crypto.randomUUID();
  const projects = [crypto.randomUUID(), crypto.randomUUID()] as const;
  for (const id of [developerID, contributorID])
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Editor fixture',${`${id}@kabiro.invalid`})`;
  for (const id of projects) {
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${id},${`editor-${id}`},'Editor fixture','https://forge.invalid/editor.git','main','.kabiro/actor-template.json',${developerID})`;
    for (const [user, role] of [
      [developerID, "developer"],
      [contributorID, "product-contributor"],
    ] as const)
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${id},${user},${role},${developerID})`;
  }
  const previous = process.env["KABIRO_DEVELOPER_IDE_IMAGE"];
  process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = `registry.invalid/editor@sha256:${"3".repeat(64)}`;
  return {
    database,
    developerID,
    contributorID,
    projectID: projects[0],
    secondProjectID: projects[1],
    async dispose() {
      if (previous === undefined) delete process.env["KABIRO_DEVELOPER_IDE_IMAGE"];
      else process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = previous;
      await database.client.end({ timeout: 2 });
      await owned.dispose();
    },
  };
}

test.each(["acquire", "release"] as const)(
  "an editor observer %s failure cannot strand the same pending editor intent",
  async (failure) => {
    const owned = await fixture();
    let interrupted = false;
    let preparations = 0;
    const observed: DeveloperIDEObservation = {
      namespaceUID: "retained-namespace",
      podUID: "retained-pod",
      ready: true,
      failed: false,
    };
    const editor = createDeveloperIDEController(
      {
        ...owned.database,
        coordination() {
          if (failure === "acquire" && !interrupted) {
            interrupted = true;
            throw new Error("Observer connection acquisition failed");
          }
          const connection = owned.database.coordination();
          const end = connection.end.bind(connection);
          connection.end = async (options) => {
            await end(options);
            if (failure === "release" && !interrupted) {
              interrupted = true;
              throw new Error("Observer cleanup acknowledgement failed");
            }
          };
          return connection;
        },
      },
      {
        async prepare() {
          preparations++;
          return { ...observed, ready: false };
        },
        async observe() {
          return observed;
        },
        async endpoint() {
          return "http://127.0.0.1:4400";
        },
        async stop() {
          throw new Error("An observation failure must not replace the editor");
        },
        close() {},
      },
    );
    try {
      const first = await editor.ensure(owned.projectID, owned.developerID);
      const ready = await eventually(
        () => editor.get(owned.developerID),
        (view) => view.state === "ready",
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
        await owned.database
          .client`SELECT scope_id AS user_id FROM kabiro.operation WHERE kind='workspace.developer_ide'`,
      ).toHaveLength(1);
    } finally {
      await editor.close();
      await owned.dispose();
    }
  },
  30_000,
);

test("persistent editor worker acquisition failures retain the unavailable bound and identity", async () => {
  const owned = await fixture();
  let elapsed = 0;
  let acquisitions = 0;
  const unexpected = async (): Promise<never> => {
    throw new Error("Unavailable observation must not create or replace resources");
  };
  const editor = createDeveloperIDEController(
    {
      ...owned.database,
      coordination() {
        elapsed += 160_000;
        acquisitions++;
        throw new Error("Observer acquisition remains unavailable");
      },
    },
    {
      prepare: unexpected,
      observe: unexpected,
      endpoint: unexpected,
      stop: unexpected,
      close() {},
    },
    () => performance.now() + elapsed,
  );
  try {
    const first = await editor.ensure(owned.projectID, owned.developerID);
    const failed = await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "failed",
      "An unavailable editor worker exceeded its existing observation bound",
      3_000,
    );
    expect(acquisitions).toBe(1);
    expect(failed).toMatchObject({ serviceID: first.serviceID, epoch: first.epoch });
    expect(failed.failure).toContain("could not be confirmed");
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 30_000);

test("separate installations never share an editor namespace even with the same administrator identity", async () => {
  const administratorID = crypto.randomUUID();
  const first = await fixture(10, administratorID);
  const second = await fixture(10, administratorID);
  const namespaces: string[] = [];
  const adapter: DeveloperIDEClient = {
    async prepare(input) {
      namespaces.push(input.identity.namespace);
      return {
        namespaceUID: `namespace-${namespaces.length}`,
        podUID: `pod-${namespaces.length}`,
        ready: true,
        failed: false,
      };
    },
    async observe() {
      throw new Error("Initial creation should not re-observe an unrecorded Pod");
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop() {},
    close() {},
  };
  const controllers = [
    createDeveloperIDEController(first.database, adapter),
    createDeveloperIDEController(second.database, adapter),
  ];
  try {
    await fixtureValue(controllers[0], "controllers[0]").ensure(first.projectID, administratorID);
    await fixtureValue(controllers[1], "controllers[1]").ensure(second.projectID, administratorID);
    await eventually(
      async () => Promise.all(controllers.map((controller) => controller.get(administratorID))),
      (views) => views.every((view) => view.state === "ready"),
      "Both independent editor intents must become ready",
    );
    expect(namespaces).toHaveLength(2);
    expect(new Set(namespaces).size).toBe(2);
  } finally {
    for (const controller of controllers) await controller.close();
    await second.dispose();
    await first.dispose();
  }
}, 30_000);

test.each([false, true])(
  "editor resource identity stays immutable across Stop and epochs, user-ID equality %s",
  async (matchesUserID) => {
    const owned = await fixture();
    const { database, developerID, projectID } = owned;
    const resourceID = matchesUserID ? developerID : crypto.randomUUID();
    const image = `registry.invalid/editor@sha256:${"3".repeat(64)}`;
    const nowIso = new Date().toISOString();
    await database.client`INSERT INTO kabiro.operation(
      id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
    VALUES(${crypto.randomUUID()},'workspace.developer_ide','user',${developerID},
      ${`workspace.developer_ide:${developerID}`},${`workspace.developer_ide.resource:${resourceID}`},
      'failed',${developerID},
      ${JSON.stringify({
        userId: developerID,
        serviceEpoch: 1,
        image,
        namespaceUid: "retained-namespace",
        podUid: null,
        failure: null,
        createIntendedAt: nowIso,
        createObservedAt: null,
        stopIntendedAt: null,
        stoppedAt: null,
        lastActiveAt: nowIso,
        resourceId: resourceID,
      })}::jsonb)`;
    const attempts: Array<{ namespace: string; resourceID: string }> = [];
    let stops = 0;
    const adapter: DeveloperIDEClient = {
      async prepare(input) {
        attempts.push(input.identity);
        expect(input.identity.resourceID).toBe(resourceID);
        expect(input.namespaceUID).toBe("retained-namespace");
        if (stops === 0) throw new DeveloperIDEIntentConflict("occupied");
        expect(stops).toBe(1);
        expect(input.identity.epoch).toBe(2);
        expect(input.podUID).toBeNull();
        return {
          namespaceUID: "retained-namespace",
          podUID: "next-epoch-pod",
          ready: true,
          failed: false,
        };
      },
      async observe() {
        throw new DeveloperIDEIntentConflict("occupied");
      },
      async endpoint() {
        return "http://127.0.0.1:4400";
      },
      async stop(input) {
        expect(input.identity.resourceID).toBe(resourceID);
        expect(input.namespaceUID).toBe("retained-namespace");
        expect(input.podUID).toBeNull();
        stops++;
      },
      close() {},
    };
    const editors = createDeveloperIDEController(database, adapter);
    try {
      await editors.ensure(projectID, developerID);
      await eventually(
        () => editors.get(developerID),
        (view) => view.state === "failed",
        "A known identity conflict must fail without waiting for the startup deadline",
      );
      expect((await editors.get(developerID)).failure).toContain(
        "Existing resources were not changed",
      );
      expect(stops).toBe(0);
      expect(attempts[0]?.resourceID).toBe(resourceID);
      await expect(
        (async () => {
          await database.client`UPDATE kabiro.operation
          SET payload=jsonb_set(payload,'{resourceId}',to_jsonb(${crypto.randomUUID()}::text))
          WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`;
        })(),
      ).rejects.toThrow("immutable");
      await editors.stop(developerID);
      await eventually(
        () => editors.get(developerID),
        (view) => view.state === "stopped",
        "The uncreated intent must be confirmed stopped",
      );
      await expect(
        (async () => {
          await database.client`UPDATE kabiro.operation
          SET state='create-intended',
            payload=payload || jsonb_build_object('serviceEpoch',2,'resourceId',${crypto.randomUUID()}::text)
          WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`;
        })(),
      ).rejects.toThrow("immutable");
      for (const update of [
        () => database.client`UPDATE kabiro.operation
        SET state='create-intended',
          payload=payload || jsonb_build_object('serviceEpoch',2,'namespaceUid','replacement-namespace'::text)
        WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`,
        () => database.client`UPDATE kabiro.operation
        SET state='create-intended',
          payload=payload || jsonb_build_object('serviceEpoch',2,'podUid','unconfirmed-pod'::text)
        WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`,
        () => database.client`UPDATE kabiro.operation
        SET state='create-intended',
          payload=payload || jsonb_build_object('serviceEpoch',3)
        WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`,
      ])
        await expect(Promise.resolve().then(update)).rejects.toThrow("Stop the Developer IDE");
      expect((await editors.get(developerID)).state).toBe("stopped");
      await editors.ensure(projectID, developerID);
      await eventually(
        () => editors.get(developerID),
        (view) => view.state === "ready",
        "The same resource identity must be ready in the next epoch after confirmed Stop",
      );
      expect(attempts).toHaveLength(2);
      expect(attempts[1]?.resourceID).toBe(resourceID);
      expect(attempts[1]?.namespace).toBe(attempts[0]?.namespace);
      expect((await editors.get(developerID)).epoch).toBe(2);
      const [retained] = await database.client`SELECT
        payload->>'resourceId' AS resource_id,
        payload->>'namespaceUid' AS namespace_uid,
        payload->>'podUid' AS pod_uid
      FROM kabiro.operation
      WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`;
      expect(retained).toEqual({
        resource_id: resourceID,
        namespace_uid: "retained-namespace",
        pod_uid: "next-epoch-pod",
      });
    } finally {
      await editors.close();
      await owned.dispose();
    }
  },
  20_000,
);

test("editor preparation keeps the application pool available with one connection", async () => {
  const owned = await fixture(1);
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const editors = createDeveloperIDEController(owned.database, {
    async prepare() {
      preparing.resolve();
      await release.promise;
      return { namespaceUID: "pool-namespace", podUID: "pool-pod", ready: true, failed: false };
    },
    async observe() {
      return null;
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop() {},
    close() {},
  });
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
    await eventually(
      () => editors.get(owned.developerID),
      (value) => value.state === "stopped",
      "Preparation overrode Stop",
    );
  } finally {
    release.resolve();
    // A failing pool-deadlock regression cannot reach the adapter's release gate.
    // Terminate only this fixture's client before waiting for its worker cleanup.
    await owned.database.client.end({ timeout: 1 });
    await editors.close();
    await owned.dispose();
  }
}, 30_000);

test("explicit editor retry observes a late ready Pod without replacing its recorded intent", async () => {
  const owned = await fixture();
  const { database, developerID, contributorID, projectID } = owned;
  const image = `registry.invalid/editor@sha256:${"3".repeat(64)}`;
  const resourceID = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const failure = "Editor preparation exceeded its deadline.";
  await database.client`INSERT INTO kabiro.operation(
    id,kind,scope_type,scope_id,idempotency_key,active_key,state,error,created_by,payload)
    VALUES(${crypto.randomUUID()},'workspace.developer_ide','user',${developerID},
      ${`workspace.developer_ide:${developerID}`},${`workspace.developer_ide.resource:${resourceID}`},
      'failed',${failure},${developerID},
      ${JSON.stringify({
        userId: developerID,
        serviceEpoch: 1,
        image,
        namespaceUid: "retained-namespace",
        podUid: "retained-pod",
        failure,
        createIntendedAt: nowIso,
        createObservedAt: null,
        stopIntendedAt: null,
        stoppedAt: null,
        lastActiveAt: nowIso,
        resourceId: resourceID,
      })}::jsonb)`;
  let observed = 0;
  const adapter: DeveloperIDEClient = {
    async prepare() {
      throw new Error("Retry must not replace an observed Pod");
    },
    async observe(input) {
      observed++;
      expect(input.namespaceUID).toBe("retained-namespace");
      expect(input.podUID).toBe("retained-pod");
      expect(input.identity.epoch).toBe(1);
      return {
        namespaceUID: "retained-namespace",
        podUID: "retained-pod",
        ready: true,
        failed: false,
      };
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop() {
      throw new Error("Retry must not Stop a late ready Pod");
    },
    close() {},
  };
  const editors = createDeveloperIDEController(database, adapter);
  try {
    await expect(editors.ensure(projectID, contributorID)).rejects.toThrow(
      "Developer access required",
    );
    await editors.ensure(projectID, developerID);
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "ready",
      "Explicit retry left the late ready editor failed",
      2_000,
    );
    expect(observed).toBeGreaterThan(0);
    expect(await editors.get(developerID)).toMatchObject({
      epoch: 1,
      state: "ready",
      failure: null,
    });
  } finally {
    await editors.close();
    await owned.dispose();
  }
}, 15_000);

test("developer editor persists intent, shares one backend across Projects and recovers lost acknowledgement", async () => {
  const owned = await fixture();
  const { database, developerID, contributorID, projectID, secondProjectID } = owned;
  let creates = 0;
  let live: DeveloperIDEObservation | null = null;
  const adapter: DeveloperIDEClient = {
    async prepare(input) {
      const [intent] = await database.client<
        Array<{ epoch: string; image: string }>
      >`SELECT payload->>'serviceEpoch' AS epoch,payload->>'image' AS image
        FROM kabiro.operation
        WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${input.identity.userID}`;
      expect(intent?.epoch).toBe(String(input.identity.epoch));
      expect(intent?.image).toBe(input.image);
      if (live) return live;
      live = {
        namespaceUID: "namespace",
        podUID: `pod-${input.identity.epoch}`,
        ready: true,
        failed: false,
      };
      creates++;
      if (creates === 1) throw new Error("Lost create acknowledgement");
      return live;
    },
    async observe() {
      return live;
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop(input) {
      expect(input.identity.userID).toBe(developerID);
      live = null;
    },
    close() {},
  };
  let editors = createDeveloperIDEController(database, adapter);
  try {
    const [a, b] = await Promise.all([
      editors.ensure(projectID, developerID),
      editors.ensure(secondProjectID, developerID),
    ]);
    expect(a.serviceID).toBe(b.serviceID);
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "ready",
      "Editor did not recover create",
    );
    expect(creates).toBe(1);
    await editors.close();
    editors = createDeveloperIDEController(database, adapter);
    await editors.recover();
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "ready",
      "Editor changed on recovery",
    );
    expect(creates).toBe(1);
    await expect(editors.ensure(projectID, contributorID)).rejects.toThrow(
      "Developer access required",
    );
    await expect(editors.get(contributorID)).rejects.toThrow("Developer access required");
    expect(
      await database.client`SELECT scope_id AS user_id FROM kabiro.operation
        WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${contributorID}`,
    ).toHaveLength(0);
    for (const relation of ["runtime_attempt", "agent_turn", "change", "development_workspace"])
      expect(await database.client.unsafe(`SELECT 1 FROM kabiro.${relation}`)).toHaveLength(0);
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.operation
          SET payload=jsonb_set(payload,'{podUid}','"replaced"'::jsonb)
          WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`;
      })(),
    ).rejects.toThrow("immutable");
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.operation
          SET payload=jsonb_set(payload,'{serviceEpoch}','2'::jsonb)
          WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`;
      })(),
    ).rejects.toThrow("Stop the Developer IDE");
    await editors.stop(developerID);
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "stopped",
      "Editor Stop did not finish",
    );
    expect((await editors.ensure(secondProjectID, developerID)).epoch).toBe(2);
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "ready",
      "New editor epoch did not start",
    );
    expect(creates).toBe(2);
    await database.client`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${developerID}`;
    await expect(editors.get(developerID)).rejects.toThrow("Account access is disabled");
    await database.client`UPDATE kabiro.account_access SET directory_disabled_at=NULL WHERE user_id=${developerID}`;
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${projectID} AND user_id=${developerID}`;
    await editors.revokeMember(projectID, developerID);
    expect((await editors.get(developerID)).state).toBe("ready");
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${secondProjectID} AND user_id=${developerID}`;
    await editors.revokeMember(secondProjectID, developerID);
    await expect(editors.get(developerID)).rejects.toThrow("Developer access required");
    await eventually(
      async () =>
        (
          await database.client<
            Array<{ state: string }>
          >`SELECT state FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`
        )[0]?.state,
      (state) => state === "stopped",
      "Last Developer revocation left editor running",
    );
  } finally {
    await editors.close();
    await owned.dispose();
  }
}, 30_000);

test("recorded editor readiness uses observation without repeating resource preparation", async () => {
  const owned = await fixture();
  const { database, developerID, projectID } = owned;
  let preparations = 0;
  let observations = 0;
  const adapter: DeveloperIDEClient = {
    async prepare() {
      preparations++;
      return { namespaceUID: "namespace", podUID: "pod", ready: false, failed: false };
    },
    async observe(input) {
      observations++;
      expect(input.namespaceUID).toBe("namespace");
      expect(input.podUID).toBe("pod");
      return { namespaceUID: "namespace", podUID: "pod", ready: true, failed: false };
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop() {},
    close() {},
  };
  let editors = createDeveloperIDEController(database, adapter);
  try {
    await editors.ensure(projectID, developerID);
    await eventually(
      () => editors.get(developerID),
      (view) => view.state === "ready",
      "Recorded editor was not observed ready",
    );
    await editors.close();
    editors = createDeveloperIDEController(database, adapter);
    await editors.recover();
    await eventually(
      async () => observations,
      (count) => count >= 2,
      "Editor recovery did not observe recorded identity",
    );
    expect(preparations).toBe(1);
  } finally {
    await editors.close();
    await owned.dispose();
  }
}, 30_000);

test("temporary editor observation failures recover the same resource without manual retry", async () => {
  const owned = await fixture();
  let preparations = 0;
  let observations = 0;
  const editor = createDeveloperIDEController(owned.database, {
    async prepare() {
      preparations++;
      return {
        namespaceUID: "retained-namespace",
        podUID: "retained-pod",
        ready: true,
        failed: false,
      };
    },
    async observe(input) {
      expect(input.podUID).toBe("retained-pod");
      expect(input.identity.epoch).toBe(1);
      observations++;
      if (observations <= 2) throw new Error("Temporary Kubernetes connection failure");
      return {
        namespaceUID: "retained-namespace",
        podUID: "retained-pod",
        ready: true,
        failed: false,
      };
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop() {
      throw new Error("A temporary read failure must not stop the editor");
    },
    close() {},
  });
  try {
    await editor.ensure(owned.projectID, owned.developerID);
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "ready",
      "Initial editor did not prepare",
    );
    await editor.recover();
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "failed" || (observations >= 3 && view.state === "ready"),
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
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 20_000);

test("a confirmed missing editor requires explicit restart instead of recreating its immutable Pod", async () => {
  const owned = await fixture();
  let preparations = 0;
  const editor = createDeveloperIDEController(owned.database, {
    async prepare() {
      preparations++;
      return {
        namespaceUID: "retained-namespace",
        podUID: `pod-${preparations}`,
        ready: true,
        failed: false,
      };
    },
    async observe() {
      return null;
    },
    async endpoint() {
      throw new Error("A missing editor must not connect");
    },
    async stop() {},
    close() {},
  });
  try {
    await editor.ensure(owned.projectID, owned.developerID);
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "ready",
      "Initial editor did not prepare",
    );
    await editor.recover();
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "failed",
      "Missing editor was not reported",
    );
    expect(preparations).toBe(1);
    const [row] = await owned.database
      .client`SELECT payload->>'podUid' AS pod_uid,(payload->>'serviceEpoch')::bigint AS service_epoch
        FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`;
    expect(row?.["pod_uid"]).toBe("pod-1");
    expect(Number(row?.["service_epoch"])).toBe(1);
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 20_000);

test("a healthy pending editor outlasts observation windows without a retry or new identity", async () => {
  const owned = await fixture();
  let elapsed = 0;
  let preparations = 0;
  let observations = 0;
  const editor = createDeveloperIDEController(
    owned.database,
    {
      async prepare() {
        preparations++;
        elapsed += 160_000;
        return { namespaceUID: "namespace", podUID: "pod", ready: false, failed: false };
      },
      async observe(input) {
        expect(input.namespaceUID).toBe("namespace");
        expect(input.podUID).toBe("pod");
        expect(input.identity.epoch).toBe(1);
        elapsed += 160_000;
        observations++;
        return {
          namespaceUID: "namespace",
          podUID: "pod",
          ready: observations === 3,
          failed: false,
        };
      },
      async endpoint() {
        return "http://127.0.0.1:4400";
      },
      async stop() {
        throw new Error("A healthy pending editor must not be stopped");
      },
      close() {},
    },
    () => performance.now() + elapsed,
  );
  try {
    await editor.ensure(owned.projectID, owned.developerID);
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "ready" || view.state === "failed",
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
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 20_000);

test("unavailable editor observations remain bounded without recreating an uncertain resource", async () => {
  const owned = await fixture();
  let elapsed = 0;
  let preparations = 0;
  const editor = createDeveloperIDEController(
    owned.database,
    {
      async prepare() {
        preparations++;
        throw new Error("Create acknowledgement lost");
      },
      async observe() {
        elapsed += 160_000;
        throw new Error("Kubernetes is unavailable");
      },
      async endpoint() {
        throw new Error("Not ready");
      },
      async stop() {
        throw new Error("Unknown create must not be replaced");
      },
      close() {},
    },
    () => performance.now() + elapsed,
  );
  try {
    await editor.ensure(owned.projectID, owned.developerID);
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "failed",
      "Unknown observations ran forever",
      5_000,
    );
    const current = await editor.get(owned.developerID);
    expect(current.epoch).toBe(1);
    expect(current.failure).toBeTruthy();
    await Bun.sleep(600);
    expect(preparations).toBe(1);
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 20_000);

test("Stop during editor create fences its outcome; failed teardown needs an explicit retry", async () => {
  const owned = await fixture();
  const { database, developerID, projectID } = owned;
  const creating = Promise.withResolvers<void>();
  const finishCreate = Promise.withResolvers<void>();
  let stops = 0;
  let failStop = true;
  const adapter: DeveloperIDEClient = {
    async prepare() {
      creating.resolve();
      await finishCreate.promise;
      return { namespaceUID: "namespace", podUID: "pod", ready: true, failed: false };
    },
    async observe() {
      return null;
    },
    async endpoint() {
      throw new Error("Not admitted");
    },
    async stop() {
      stops++;
      if (failStop) throw new Error("Stop failed");
    },
    close() {},
  };
  const editors = createDeveloperIDEController(database, adapter);
  try {
    await editors.ensure(projectID, developerID);
    await creating.promise;
    await editors.stop(developerID);
    finishCreate.resolve();
    await eventually(
      async () =>
        (
          await database.client<
            Array<{ state: string; failure: string | null }>
          >`SELECT state,error AS failure FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${developerID}`
        )[0],
      (value) => stops === 1 && value?.state === "stop-intended" && Boolean(value.failure),
      "Stop failure not retained",
    );
    const count = stops;
    await Bun.sleep(600);
    expect(stops).toBe(count);
    expect(stops).toBe(1);
    expect((await editors.get(developerID)).state).not.toBe("ready");
    failStop = false;
    await editors.stop(developerID);
    await eventually(
      () => editors.get(developerID),
      (value) => value.state === "stopped",
      "Explicit Stop retry failed",
    );
    expect(await editors.get(developerID)).toMatchObject({ state: "stopped", failure: null });
  } finally {
    finishCreate.resolve();
    await editors.close();
    await owned.dispose();
  }
}, 30_000);

test("an editor ensure waiting at admission cannot recreate the epoch stopped in the meantime", async () => {
  const owned = await fixture();
  const { database, developerID, projectID } = owned;
  const lock = database.coordination();
  const key = `developer-ide-intent:${developerID}`;
  const prepared: number[] = [];
  const stopped: number[] = [];
  const observed: DeveloperIDEObservation = {
    namespaceUID: "retained-namespace",
    podUID: "retained-pod",
    ready: true,
    failed: false,
  };
  const editor = createDeveloperIDEController(database, {
    async prepare(input) {
      prepared.push(input.identity.epoch);
      return observed;
    },
    async observe() {
      return observed;
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop(input) {
      stopped.push(input.identity.epoch);
    },
    close() {},
  });
  let late: ReturnType<typeof editor.ensure> | undefined;
  try {
    const first = await editor.ensure(projectID, developerID);
    await eventually(
      () => editor.get(developerID),
      (view) => view.state === "ready",
      "The original editor never became ready",
    );
    await lock`SELECT pg_advisory_lock(hashtextextended(${key}, 0))`;
    late = editor.ensure(projectID, developerID);
    await eventually(
      () => database.client<{ waiting: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM pg_locks
          WHERE locktype='advisory' AND NOT granted
          AND classid=((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
          AND objid=(hashtextextended(${key}, 0) & 4294967295)::oid
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting`,
      (rows) => rows[0]?.waiting === true,
      "The retained ensure never reached the admission gate",
    );
    await editor.stop(developerID);
    await eventually(
      () => editor.get(developerID),
      (view) => view.state === "stopped",
      "The owner Stop never completed",
    );
    await lock`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
    expect(await late).toMatchObject({ epoch: first.epoch, state: "stopped" });
    expect(await editor.get(developerID)).toMatchObject({
      epoch: first.epoch,
      state: "stopped",
    });
    expect(prepared).toEqual([first.epoch]);
    expect(stopped).toEqual([first.epoch]);
    // A new, intentional Open IDE after confirmed Stop still admits the next epoch.
    expect((await editor.ensure(projectID, developerID)).epoch).toBe(first.epoch + 1);
    await eventually(
      () => editor.get(developerID),
      (view) => view.state === "ready",
      "An explicit Open IDE after Stop did not prepare the next epoch",
    );
    expect(prepared).toEqual([first.epoch, first.epoch + 1]);
  } finally {
    await lock`SELECT pg_advisory_unlock_all()`;
    await late?.catch(() => undefined);
    await lock.end({ timeout: 1 });
    await editor.close();
    await owned.dispose();
  }
}, 20_000);

test("opening the IDE after an upgrade replaces a running editor that has an older image", async () => {
  const owned = await fixture();
  const stopped: string[] = [];
  const observed: DeveloperIDEObservation = {
    namespaceUID: "namespace",
    podUID: "pod",
    ready: true,
    failed: false,
  };
  const editor = createDeveloperIDEController(owned.database, {
    async prepare() {
      return observed;
    },
    async observe() {
      return observed;
    },
    async endpoint() {
      return "http://127.0.0.1:4400";
    },
    async stop(input) {
      stopped.push(input.image);
    },
    close() {},
  });
  try {
    const first = await editor.ensure(owned.projectID, owned.developerID);
    await eventually(
      () => editor.get(owned.developerID),
      (view) => view.state === "ready",
      "The first editor never became ready",
      5_000,
    );
    // Same image: opening the IDE again keeps the running editor.
    expect((await editor.ensure(owned.projectID, owned.developerID)).epoch).toBe(first.epoch);
    expect(stopped).toEqual([]);
    const upgraded = `registry.invalid/editor@sha256:${"4".repeat(64)}`;
    process.env["KABIRO_DEVELOPER_IDE_IMAGE"] = upgraded;
    const next = await editor.ensure(owned.projectID, owned.developerID);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toContain("3".repeat(64));
    expect(next.epoch).toBe(first.epoch + 1);
    const [row] = await owned.database
      .client`SELECT payload->>'image' AS image FROM kabiro.operation WHERE kind='workspace.developer_ide' AND scope_type='user' AND scope_id=${owned.developerID}`;
    expect(row?.["image"]).toBe(upgraded);
  } finally {
    await editor.close();
    await owned.dispose();
  }
}, 30_000);
