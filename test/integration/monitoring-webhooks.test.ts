import { expect, test } from "bun:test";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import {
  monitoringDigest,
  monitoringSignals,
} from "../../apps/kabiro/src/integrations/monitoring/payload";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

test("monitoring binds a shared source and Project, deduplicates occurrences and fences changed delegation", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const manager = uid(),
    contributor = uid(),
    project = uid(),
    foreign = uid(),
    connection = uid(),
    revision = uid(),
    hook = uid();
  const woken: string[] = [];
  const controller = createMonitoringController(
    database,
    "owned-monitoring-key",
    "https://kabiro.example",
    (id) => woken.push(id),
  );
  const routes = createMonitoringRoutes(controller);
  const post = (url: string, value: unknown, extra: RequestInit = {}) =>
    routes.intake(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
        ...extra,
      }),
    );
  const alert = {
    title: "Application exception",
    fingerprint: "owned-defect",
    projectId: foreign,
    context: { stack: "src/invoice.ts:17", token: "must-not-persist" },
  };
  try {
    for (const id of [manager, contributor])
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Owned monitoring account',${`${id}@monitoring.test`},true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    for (const id of [project, foreign])
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`monitoring-${id}`},'Owned monitoring Project','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${manager})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${project},${contributor},'product-contributor',true,${manager})`;
    await database.client`INSERT INTO kabiro.library_item(id,kind,scope,project_id) VALUES(${connection},'mcp','project',${project})`;
    await database.client`INSERT INTO kabiro.library_revision(id,kind,library_id,revision,content,content_digest,created_by)
      VALUES(${revision},'mcp',${connection},1,${JSON.stringify({ name: "Owned source", description: "Read monitoring data", provider: "custom", endpoint: "https://source.example/mcp", authentication: "none", roles: ["planning", "build"] })}::jsonb,${"a".repeat(64)},${manager})`;
    const tool = {
      name: "read_issue",
      description: "Read an issue",
      inputSchema: { type: "object" },
      digest: "b".repeat(64),
      readOnlyHint: true,
    };
    await database.client`UPDATE kabiro.library_item
      SET connection_revision_id=${revision},connection_state='ready',connection_version=2,credential_epoch=${uid()},
          tools=${JSON.stringify([tool])}::jsonb,allowed_tools=${JSON.stringify([{ name: tool.name, digest: tool.digest }])}::jsonb,authorized_by=${manager}
      WHERE kind='mcp' AND id=${connection}`;

    const input = {
      id: hook,
      commandId: uid(),
      expectedVersion: 0,
      name: "Owned alerts",
      connectionIds: [connection],
      enabled: true,
      delegation: "application-fix-and-delivery" as const,
    };
    await expect(controller.save(foreign, manager, input)).rejects.toThrow("another Project");
    const created = await controller.save(project, manager, input);
    const url = fixtureValue(created.url, "created.url");
    expect(url).toMatch(/^https:\/\/kabiro.example\/hooks\/inputs\//);
    expect((await controller.view(project, manager)).hooks[0]?.delegation).toBe("prepare-ticket");
    expect((await controller.view(project, manager)).canDelegate).toBe(false);
    expect(
      (
        await post(url.replace("/hooks/inputs/", "/hooks/monitoring/"), {
          title: "Retained URL route check",
          status: "resolved",
        })
      )?.status,
    ).toBe(202);
    await expect(controller.save(project, manager, input)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      controller.save(project, manager, { ...input, name: "Changed command" }),
    ).rejects.toMatchObject({ code: "conflict" });

    const key = fixtureValue(url.split("/").at(-1), "key");
    expect((await post(url.replace(key, "x".repeat(43)), alert))?.status).toBe(404);
    expect(
      (
        await post(url, alert, {
          headers: { origin: "https://foreign.example", "content-type": "application/json" },
        })
      )?.status,
    ).toBe(404);
    for (const r of await Promise.all(Array.from({ length: 8 }, () => post(url, alert))))
      expect(r?.status).toBe(202);
    let view = await controller.view(project, manager);
    expect(view.incidents).toHaveLength(1);
    expect(view.incidents[0]?.occurrences).toBe(8);
    expect(woken).toEqual([project]);
    expect((await controller.view(foreign, manager)).incidents).toEqual([]);
    const [incident] = await database.client<{ id: string; context: string; projectId: string }[]>`
      SELECT id,meta->>'context' AS context,project_id AS "projectId" FROM kabiro.monitoring_incident WHERE hook_id=${hook}`;
    const incidentId = fixtureValue(incident, "incident").id;
    expect(incident?.context).not.toContain("must-not-persist");
    expect(incident?.projectId).toBe(project);
    expect((await controller.authorize(incidentId)).assignments[0]?.connectionId).toBe(connection);
    expect(
      (await post(url, { ...alert, status: "resolved", fingerprint: "resolved" }))?.status,
    ).toBe(202);
    expect((await post(url, [], {}))?.status).toBe(400);
    expect((await post(url, alert, { body: "{" }))?.status).toBe(400);
    expect((await post(url, alert, { body: "x".repeat(128 * 1024 + 1) }))?.status).toBe(409);

    await database.client`UPDATE kabiro.monitoring_hook SET received_count=119,received_window=now() WHERE id=${hook}`;
    expect((await post(url, alert))?.status).toBe(202);
    expect((await post(url, alert))?.status).toBe(429);
    const rotated = await controller.change(project, hook, manager, "rotate", {
      commandId: uid(),
      expectedVersion: 1,
    });
    const rotatedUrl = fixtureValue(rotated.url, "rotated.url");
    expect(rotatedUrl).not.toBe(url);
    await expect(controller.authorize(incidentId)).rejects.toThrow("disabled");
    expect((await post(url, alert))?.status).toBe(404);
    expect((await post(rotatedUrl, alert))?.status).toBe(404);

    await controller.save(project, manager, { ...input, commandId: uid(), expectedVersion: 2 });
    await database.client`UPDATE kabiro.monitoring_hook SET received_count=0 WHERE id=${hook}`;
    expect((await post(rotatedUrl, alert))?.status).toBe(202);
    view = await controller.view(project, manager);
    expect(view.incidents[0]?.occurrences).toBe(10);
    await expect(controller.authorize(incidentId)).rejects.toThrow("delegation");
    const [stored] = await database.client<
      { data: string }[]
    >`SELECT row_to_json(hook)::text AS data FROM kabiro.monitoring_hook hook WHERE id=${hook}`;
    expect(stored?.data).not.toContain(key);
    expect(stored?.data).not.toContain(rotatedUrl.split("/").at(-1));
    expect((await post(rotatedUrl, { ...alert, fingerprint: "second-defect" }))?.status).toBe(202);
    const newest = fixtureValue(
      (await controller.view(project, manager)).incidents[0],
      "newest incident",
    );
    await database.client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE kind='mcp' AND id=${connection}`;
    await expect(controller.authorize(newest.id)).rejects.toThrow("Reconnect");
    expect(await controller.view(project, contributor)).toMatchObject({
      canManage: true,
      canDelegate: false,
      canDisable: true,
    });
    await controller.change(project, hook, contributor, "disable", {
      commandId: uid(),
      expectedVersion: 3,
    });
    expect((await controller.view(project, contributor)).hooks[0]?.enabled).toBe(false);
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
});

test("Input intake serializes the fifty-unsettled bound, rolls back overflow and still counts duplicates", async () => {
  const f = await monitoringFixture();
  const key = fixtureValue(f.url.split("/").at(-1), "owned webhook key");
  const receive = (fingerprints: string[]) =>
    f.controller.receive(
      f.hookId,
      key,
      monitoringDigest(fingerprints),
      fingerprints.flatMap((fp) =>
        monitoringSignals({ title: "Owned bounded request", fingerprint: fp }),
      ),
    );
  const count = async () =>
    (
      await f.database.client<
        { count: number }[]
      >`SELECT count(*)::integer AS count FROM kabiro.monitoring_incident WHERE hook_id=${f.hookId}`
    )[0]?.count;
  try {
    expect(await receive(Array.from({ length: 49 }, (_, i) => `request-${i}`))).toMatchObject({
      accepted: 49,
    });
    for (const [state, fp] of [
      ["diagnosing", "request-0"],
      ["implementing", "request-1"],
    ] as const)
      await f.database.client`UPDATE kabiro.monitoring_incident SET state=${state}
        WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: fp })[0]?.fingerprint ?? ""}`;
    await expect(receive(["overflow-first", "overflow-second"])).rejects.toThrow("50 unsettled");
    expect(await count()).toBe(49);
    const [rate] = await f.database.client<
      { receivedCount: number }[]
    >`SELECT received_count AS "receivedCount" FROM kabiro.monitoring_hook WHERE id=${f.hookId}`;
    expect(rate?.receivedCount).toBe(1);

    const competing = await Promise.allSettled([receive(["last-a"]), receive(["last-b"])]);
    expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(competing.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await count()).toBe(50);
    expect(await receive(["request-0"])).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await count()).toBe(50);
    expect(
      await f.controller.receive(
        f.hookId,
        key,
        monitoringDigest("resolved"),
        monitoringSignals({ title: "Owned resolved", fingerprint: "ignored", status: "resolved" }),
      ),
    ).toMatchObject({ accepted: 0, duplicates: 0, ignored: 1 });

    await f.database.client`UPDATE kabiro.monitoring_incident SET state='prepared'
      WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: "request-1" })[0]?.fingerprint ?? ""}`;
    expect(await receive(["after-settlement"])).toMatchObject({ accepted: 1 });
    expect(await count()).toBe(51);
    await f.database
      .client`UPDATE kabiro.monitoring_hook SET received_count=120,received_window=now()-interval '2 minutes' WHERE id=${f.hookId}`;
    expect(await receive(["request-0"])).toMatchObject({ limited: false, duplicates: 1 });
    const [reset] = await f.database.client<{ count: number; current: boolean }[]>`
      SELECT received_count AS count,received_window > now()-interval '1 minute' AS current FROM kabiro.monitoring_hook WHERE id=${f.hookId}`;
    expect(reset).toEqual({ count: 1, current: true });
  } finally {
    await f.dispose();
  }
});
