import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { RuntimeHub } from "../../apps/kabiro/src/runtime/hub";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { createChangeWriterController } from "../../apps/kabiro/src/writer/writer-controller";
import { eventually } from "../fixtures/kabiro-process";
import { substrateFixture } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status) throw new Error(`Owned source ${args[0]} failed: ${error.slice(-1200)}`);
  return output.trim();
}

test("native source rejects timed-out human saves after Agent takeover and retains files through service restart", async () => {
  const owner = crypto.randomUUID();
  const container = `kabiro-owned-writer-source-${owner}`;
  const imageTag = `kabiro-owned-writer-source:${owner}`;
  const temporary = await mkdtemp(join(tmpdir(), "kabiro-writer-source-"));
  const owned = await substrateFixture("a".repeat(40), "ticket");
  const sql = owned.database.client;
  let sources: ReturnType<typeof createWorkspaceSourceController> | undefined;
  try {
    const [workspace] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
    if (!workspace) throw new Error("Owned source Workspace missing");
    await mkdir(join(temporary, "project"));
    const access = {
      workspaceId: workspace.id,
      serviceId: "owned-source",
      epoch: 1,
      token: "owned-source-capability-with-thirty-two-characters",
      ownerEpoch: 1,
      writerEpoch: 1,
      readOnly: false,
    };
    await writeFile(join(temporary, "access.json"), JSON.stringify(access), { mode: 0o644 });
    await docker(
      "build",
      "--label",
      `kabiro.owned-writer-source=${owner}`,
      "--tag",
      imageTag,
      "--file",
      "test/fixtures/native-source-service.Dockerfile",
      ".",
    );
    const image = await docker("image", "inspect", "--format", "{{.Id}}", imageTag);
    if (!/^sha256:[a-f0-9]{64}$/.test(image))
      throw Error("Owned native Source image identity missing");
    const evidence = join(".kabiro/test-results/change-writer-source", owner);
    await mkdir(evidence, { recursive: true });
    await writeFile(
      join(evidence, "intent.json"),
      JSON.stringify({ owner, container, image, temporary }),
    );
    await docker(
      "run",
      "--detach",
      "--name",
      container,
      "--label",
      `kabiro.owned-writer-source=${owner}`,
      "--volume",
      `${temporary}:/workspace`,
      "--publish",
      "127.0.0.1::4600",
      image,
    );
    let origin = `http://127.0.0.1:${(await docker("port", container, "4600/tcp")).split(":").at(-1)}`;
    const native = (operation: string, body: unknown, epoch?: string) =>
      fetch(`${origin}/v1/workspaces/${workspace.id}/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${access.token}`,
          "content-type": "application/json",
          "X-Kabiro-Source-Service": access.serviceId,
          "X-Kabiro-Source-Epoch": "1",
          ...(epoch ? { "X-Kabiro-Writer-Epoch": epoch } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3_000),
      });
    const waitReady = (message: string) =>
      eventually(
        () => native("stat", { path: "" }).catch(() => null),
        (v) => v?.ok === true,
        message,
      );
    await waitReady("Native source did not start");
    const hub = new RuntimeHub(async () => {});
    hub.sourceConnected = () => true;
    hub.request = async (_attempt, channel, request, path) => {
      expect(channel).toBe("source");
      return native(
        path.split("/").at(-1) ?? "",
        await request.json(),
        request.headers.get("X-Kabiro-Writer-Epoch") ?? undefined,
      );
    };
    const actorUID = crypto.randomUUID();
    await sql.begin(async (tx) => {
      await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${owned.workspaceID},'workspace','{}')`;
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at)
        VALUES(${owned.attemptID},${owned.projectID},${owned.workspaceID},${owned.changeID},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${owned.userID},${owned.atespace},${`runtime-${owned.attemptID.replaceAll("-", "")}`},'{}',${actorUID},now())`;
      await tx`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${owned.attemptID}`;
      await tx`UPDATE kabiro.change SET runtime_attempt_id=${owned.attemptID} WHERE id=${owned.changeID}`;
    });
    const source = createSubstrateSources(owned.database, hub);
    await sql`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actorUID} WHERE id=${workspace.id} AND source_owner IS NULL`;
    sources = createWorkspaceSourceController(owned.database, hub, source);
    await sources.ensure(workspace.id, owned.userID);
    await eventually(
      () => fixtureValue(sources, "sources").get(workspace.id, owned.userID),
      (v) => v.state === "ready",
      "Source SQL not ready",
    );
    const writers = createChangeWriterController({
      database: owned.database,
      agentUsername: "owned-agent",
      runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
      stopAgent: async () => {},
      protect: async () => {},
      fenceSource: sources.fenceChange,
    });
    const human = await writers.takeOver(owned.changeID, owned.userID, crypto.randomUUID());
    const save = (text: string) =>
      new Request("http://kabiro.invalid/write", {
        method: "POST",
        body: JSON.stringify({
          path: "human.txt",
          content: Buffer.from(text).toString("base64"),
          version: "",
        }),
      });
    expect(
      (await sources.forward(workspace.id, owned.userID, "write", save("retained human work"))).ok,
    ).toBe(true);
    const turnID = crypto.randomUUID();
    await sql.begin((tx) => claimAgentWriterIn(tx, owned.changeID, turnID, owned.userID));
    await writers.prepareAgent(owned.changeID, turnID);
    const lateWrite = () =>
      native(
        "write",
        { path: "late.txt", content: Buffer.from("late").toString("base64") },
        String(human.epoch),
      );
    expect((await lateWrite()).status).toBe(409);
    expect((await native("read", { path: "human.txt" })).ok).toBe(true);
    await expect(
      sources.forward(workspace.id, owned.userID, "write", save("late")),
    ).rejects.toThrow("observation-only");
    const [writer] = await sql<{ epoch: number; writable: boolean }[]>`
      SELECT writer_epoch::float8 AS epoch,writer_state='human' AS writable FROM kabiro.change WHERE id=${owned.changeID}`;
    if (!writer) throw Error("Owned native Source writer disappeared");
    access.writerEpoch = writer.epoch;
    access.readOnly = !writer.writable;
    await writeFile(join(temporary, "access.json"), JSON.stringify(access), { mode: 0o644 });
    const previousStart = await docker("inspect", "--format", "{{.State.StartedAt}}", container);
    const restart = Bun.spawn(["docker", "restart", "--timeout", "0", container], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const restartOutput = Promise.all([
      new Response(restart.stdout).text(),
      new Response(restart.stderr).text(),
    ]);
    try {
      await eventually(
        () => docker("inspect", "--format", "{{.State.StartedAt}}", container),
        (started) => started !== previousStart,
        "The owned source process did not restart",
        30_000,
      );
    } finally {
      if (restart.exitCode === null) restart.kill("SIGKILL");
      await restart.exited;
      await restartOutput;
    }
    origin = `http://127.0.0.1:${(await docker("port", container, "4600/tcp")).split(":").at(-1)}`;
    await waitReady("Restarted source unavailable");
    expect((await lateWrite()).status).toBe(409);
    const retained = await (await native("read", { path: "human.txt" })).json();
    expect(Buffer.from(retained.content, "base64").toString()).toBe("retained human work");
  } finally {
    await sources?.close();
    const existing = await docker(
      "container",
      "ls",
      "--all",
      "--filter",
      `name=^/${container}$`,
      "--format",
      "{{.Names}}",
    );
    if (existing) {
      expect(existing).toBe(container);
      expect(
        await docker(
          "inspect",
          "--format",
          '{{index .Config.Labels "kabiro.owned-writer-source"}}',
          container,
        ),
      ).toBe(owner);
      await docker("exec", container, "chmod", "-R", "a+rwX", "/workspace/project");
      await docker("rm", "--force", container);
    }
    if (await docker("image", "ls", "--quiet", imageTag)) {
      expect(
        await docker(
          "image",
          "inspect",
          "--format",
          '{{index .Config.Labels "kabiro.owned-writer-source"}}',
          imageTag,
        ),
      ).toBe(owner);
      await docker("image", "rm", imageTag);
    }
    await owned.dispose();
    await rm(temporary, { recursive: true, force: true });
  }
}, 300_000);
