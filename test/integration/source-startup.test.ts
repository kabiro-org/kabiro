import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  auditEvent,
  operation,
  project,
  substrateSource,
  workspaceSharedDocument,
} from "#db/schema";
import type { SetupInspectionOutput } from "#domain/project/setup";
import { sourceStartupConfiguration } from "../../apps/kabiro/src/workspace/source-startup";
import type { SubstrateSourceLease } from "../../apps/kabiro/src/workspace/substrate-source";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const revision = "a".repeat(40);
const systemPath = ".kabiro/system.json";
const templatePath = ".kabiro/actor-template.json";
const templateContent = await Bun.file(
  new URL("../fixtures/native-project/actor-template.json", import.meta.url),
).text();
const template = {
  path: templatePath,
  content: templateContent,
  sha256: createHash("sha256").update(templateContent).digest("hex"),
};
const contract = {
  version: 1 as const,
  primaryApp: "web",
  apps: [
    { id: "web", label: "Owned app", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
  ],
};
const proposal: SetupInspectionOutput = {
  purpose: "Owned Source startup fixture",
  services: [],
  uncertainty: [],
  questions: [],
  files: [
    { path: templatePath, content: templateContent },
    { path: systemPath, content: JSON.stringify(contract) },
    {
      path: ".forgejo/workflows/kabiro-verification.yml",
      content:
        "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
    },
  ],
};

function canonicalSource() {
  const files = new Map<string, string | Buffer>([
    ["README.md", "Original imported README\n"],
    ["src/server.mjs", "export const originalSource = true;\n"],
    [".git/HEAD", "ref: refs/heads/main\n"],
    [".git/refs/heads/main", `${revision}\n`],
    [".git/objects/owned-history", "Original Git history sentinel\n"],
  ]);
  const directories = new Set([
    "",
    ".",
    "src",
    ".git",
    ".git/refs",
    ".git/refs/heads",
    ".git/objects",
  ]);
  const calls: { operation: string; body: Record<string, unknown> }[] = [];
  const mutations = () => calls.filter(({ operation: op }) => ["mkdir", "write"].includes(op));
  const forward = async (op: string, body: Record<string, unknown>): Promise<Response> => {
    calls.push({ operation: op, body: { ...body } });
    const path = body["path"];
    if (typeof path !== "string") throw Error("Source requires a repository-relative path");
    const content = files.get(path);
    if (op === "read") {
      return content === undefined
        ? new Response(null, { status: 404 })
        : Response.json({
            content: Buffer.from(content).toString("base64"),
            version: createHash("sha256").update(content).digest("hex"),
          });
    }
    if (op === "stat") {
      return directories.has(path)
        ? Response.json({ kind: "directory" })
        : content !== undefined
          ? Response.json({ kind: "file" })
          : new Response(null, { status: 404 });
    }
    if (op === "mkdir") {
      directories.add(path);
      return new Response(null);
    }
    if (op === "write") {
      expect(body["version"]).toBe("");
      if (files.has(path)) return new Response(null, { status: 409 });
      if (!directories.has(path.split("/").slice(0, -1).join("/")))
        return new Response(null, { status: 404 });
      const encoded = body["content"];
      if (typeof encoded !== "string") throw Error("Source writes require base64 content");
      const text = Buffer.from(encoded, "base64").toString();
      files.set(path, text);
      return Response.json({
        content: encoded,
        version: createHash("sha256").update(text).digest("hex"),
      });
    }
    throw Error(`Unexpected Source operation: ${op}`);
  };
  return { files, calls, mutations, forward };
}

async function fixture() {
  const f = await substrateFixture(revision);
  try {
    const seed = {
      version: 1 as const,
      id: uid(),
      workspaceID: f.workspaceID,
      projectID: f.projectID,
      repositoryURL: "https://example.invalid/fixture.git",
      revision,
      branch: "main",
    };
    const seedConfirmedAt = new Date();
    await f.database.db.insert(substrateSource).values({
      workspaceId: f.workspaceID,
      actorUid: null,
      owner: "service",
      seed,
      serviceBase: seed.id,
    });
    await f.database.db
      .update(substrateSource)
      .set({ seedConfirmedAt })
      .where(eq(substrateSource.workspaceId, f.workspaceID));
    const lease: SubstrateSourceLease = {
      workspaceID: f.workspaceID,
      actorUID: null,
      owner: "service",
      writerEpoch: 1,
      writable: true,
      generation: 0,
      checkpointID: null,
      checkpoint: null,
      serviceBase: seed.id,
      seed,
      seedConfirmedAt,
    };
    return { ...f, seed, lease, source: canonicalSource() };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ForwardFn = Parameters<typeof sourceStartupConfiguration>[2];
type InspectionChanges = {
  projectId?: string;
  sourceCommit?: string;
  state?:
    | "inspecting"
    | "complete"
    | "proposal"
    | "failed"
    | "confirming"
    | "confirmed"
    | "superseded";
  output?: unknown;
  createdBy?: string;
};

async function withFixture<T>(fn: (f: Fixture) => Promise<T>) {
  const f = await fixture();
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

const run = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, () => withFixture(fn), 60_000);

const readConfig = (
  f: Fixture,
  lease = f.lease,
  path = templatePath,
  forward: ForwardFn = f.source.forward,
  sql: Parameters<typeof sourceStartupConfiguration>[0] = f.database.client,
) => sourceStartupConfiguration(sql, lease, forward, path);

const savedSystemContract = async (
  f: Fixture,
  lease = f.lease,
  forward: ForwardFn = f.source.forward,
  sql: Parameters<typeof sourceStartupConfiguration>[0] = f.database.client,
) => (await readConfig(f, lease, templatePath, forward, sql)).systemContract;

async function inspection(f: Fixture, changes: InspectionChanges = {}, confirmed = true) {
  const id = uid();
  const projectId = changes.projectId ?? f.projectID;
  const state = changes.state ?? "confirmed";
  const createdBy = changes.createdBy ?? f.userID;
  const active = ["inspecting", "proposal", "confirming"].includes(state);
  await f.database.db.insert(operation).values({
    id,
    kind: "project.setup_inspection",
    scopeType: "project",
    scopeId: projectId,
    idempotencyKey: `project.setup_inspection:${id}`,
    activeKey: active ? `project.setup_inspection:${projectId}` : null,
    state,
    payload: {
      projectId,
      sourceCommit: changes.sourceCommit ?? revision,
      output: changes.output !== undefined ? changes.output : proposal,
      failure: null,
      modelId: null,
      connectionId: null,
      connectionVersion: null,
      parentId: null,
      answers: {},
      createdBy,
    },
    createdBy,
    completedAt: active ? null : new Date(),
  });
  if (confirmed) {
    await f.database.db.insert(auditEvent).values({
      id: uid(),
      kind: "projects.setup_confirmation",
      scopeType: "project",
      scopeId: f.projectID,
      dedupeKey: `projects.setup_confirmation:${id}`,
      actorId: f.userID,
      payload: { inspectionId: id },
    });
  }
  return id;
}

test.each(["initial", "after Stop"] as const)(
  "native-template-only Source %s returns explicit contract absence without setup confirmation",
  (phase) =>
    withFixture(async (f) => {
      f.source.files.set(templatePath, templateContent);
      const before = new Map(f.source.files);
      const lease = phase === "initial" ? f.lease : { ...f.lease, actorUID: uid() };
      expect(await readConfig(f, lease)).toEqual({ systemContract: null, actorTemplate: template });
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
      expect(f.source.calls).toEqual([
        { operation: "read", body: { path: systemPath } },
        { operation: "read", body: { path: templatePath } },
      ]);
      expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    }),
  60_000,
);

run(
  "Source seeded before setup confirmation gains only missing approved files and retains README edits",
  async (f) => {
    const before = await f.database.db.select().from(substrateSource);
    const id = await inspection(f, { state: "proposal" }, false);
    f.source.files.set("README.md", "Human edit saved after Source was seeded — keep me.\n");
    await f.database.db.insert(workspaceSharedDocument).values({
      workspaceId: f.workspaceID,
      path: "README.md",
      yState: Buffer.alloc(0),
      diskVersion: "owned-readme-version",
      syncState: "dirty",
    });
    const original = new Map(f.source.files);
    await f.database.db.insert(auditEvent).values({
      id: uid(),
      kind: "projects.setup_confirmation",
      scopeType: "project",
      scopeId: f.projectID,
      dedupeKey: `projects.setup_confirmation:${id}`,
      actorId: f.userID,
      payload: { inspectionId: id },
    });
    await f.database.db
      .update(operation)
      .set({ state: "confirmed", activeKey: null, completedAt: new Date() })
      .where(eq(operation.id, id));
    expect(await readConfig(f)).toEqual({ systemContract: contract, actorTemplate: template });
    expect(f.source.files).toEqual(
      new Map([
        ...original,
        ...proposal.files.map(({ path, content }) => [path, content] as const),
      ]),
    );
    expect(
      f.source.calls
        .filter(({ operation: op }) => op === "write")
        .map(({ body }) => body["path"])
        .sort(),
    ).toEqual(proposal.files.map(({ path }) => path).sort());
    expect(f.source.calls.slice(-2)).toEqual([
      { operation: "read", body: { path: systemPath } },
      { operation: "read", body: { path: templatePath } },
    ]);
    expect(await f.database.db.select().from(substrateSource)).toEqual(before);
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
  },
);

run(
  "an interrupted partial setup copy recovers identical bytes through a transaction without rewriting",
  async (f) => {
    await inspection(f);
    const original = new Map(f.source.files);
    let interrupted = false;
    await expect(
      f.database.client.begin((sql) =>
        savedSystemContract(
          f,
          f.lease,
          async (op, body) => {
            const response = await f.source.forward(op, body);
            if (op === "write" && response.ok && !interrupted) {
              interrupted = true;
              throw Error("Owned setup write acknowledgement lost");
            }
            return response;
          },
          sql,
        ),
      ),
    ).rejects.toThrow("Owned setup write acknowledgement lost");
    expect(interrupted).toBe(true);
    expect(f.source.files.size).toBe(original.size + 1);
    expect(
      await f.database.client.begin((sql) =>
        savedSystemContract(f, f.lease, f.source.forward, sql),
      ),
    ).toEqual(contract);
    expect(f.source.files).toEqual(
      new Map([
        ...original,
        ...proposal.files.map(({ path, content }) => [path, content] as const),
      ]),
    );
    const writes = f.source.calls.filter(({ operation: op }) => op === "write");
    expect(writes).toHaveLength(proposal.files.length);
    expect(new Set(writes.map(({ body }) => body["path"])).size).toBe(proposal.files.length);
    const mutations = f.source.mutations().length;
    expect(await savedSystemContract(f)).toEqual(contract);
    expect(f.source.mutations()).toHaveLength(mutations);
  },
);

test.each([
  "proposal",
  "confirming",
  "missing confirmation",
  "other Project",
  "other revision",
  "seed Workspace mismatch",
  "open questions",
  "non-setup file",
] as const)(
  "initial startup never applies unapproved or invalid %s setup",
  (scenario) =>
    withFixture(async (f) => {
      const changes: InspectionChanges = {};
      if (scenario === "proposal" || scenario === "confirming") changes.state = scenario;
      if (scenario === "other revision") changes.sourceCommit = "b".repeat(40);
      if (scenario === "other Project") {
        changes.projectId = uid();
        await f.database.db.insert(project).values({
          id: changes.projectId,
          slug: `other-${changes.projectId}`,
          name: "Other Project",
          repositoryUrl: f.seed.repositoryURL,
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
          createdBy: f.userID,
        });
      }
      if (scenario === "open questions")
        changes.output = { ...proposal, questions: [{ id: "port", question: "Which port?" }] };
      if (scenario === "non-setup file") {
        changes.output = {
          ...proposal,
          files: [...proposal.files, { path: "README.md", content: "Unapproved replacement\n" }],
        };
      }
      await inspection(f, changes, scenario !== "missing confirmation");
      const lease =
        scenario === "seed Workspace mismatch"
          ? { ...f.lease, seed: { ...f.seed, workspaceID: uid() } }
          : f.lease;
      const before = new Map(f.source.files);
      const start = savedSystemContract(f, lease);
      if (["seed Workspace mismatch", "open questions", "non-setup file"].includes(scenario))
        await expect(start).rejects.toThrow();
      else expect(await start).toBeNull();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
    }),
  60_000,
);

test.each(proposal.files)(
  "initial setup refuses changed existing $path before copying any file",
  ({ path, content }) =>
    withFixture(async (f) => {
      await inspection(f);
      f.source.files.set(path, `${content}\n`);
      const before = new Map(f.source.files);
      await expect(savedSystemContract(f)).rejects.toThrow();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
    }),
  60_000,
);

test.each(
  proposal.files.flatMap(({ path }) => [
    { path, syncState: "dirty" as const },
    { path, syncState: "conflict" as const },
  ]),
)(
  "initial setup preserves shared config $path (syncState=$syncState)",
  (document) =>
    withFixture(async (f) => {
      await inspection(f);
      await f.database.db.insert(workspaceSharedDocument).values({
        workspaceId: f.workspaceID,
        ...document,
        yState: Buffer.alloc(0),
        diskVersion: "",
      });
      const documents = await f.database.db.select().from(workspaceSharedDocument);
      const before = new Map(f.source.files);
      await expect(savedSystemContract(f)).rejects.toThrow();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
      expect(await f.database.db.select().from(workspaceSharedDocument)).toEqual(documents);
    }),
  60_000,
);

run(
  "Source after Stop captures exact dirty saved configuration without replaying initial setup",
  async (f) => {
    await inspection(f);
    const canonical = {
      ...contract,
      apps: contract.apps.map((app) => ({ ...app, command: ["bun", "saved-app.ts"], port: 5123 })),
    };
    f.source.files.set(systemPath, JSON.stringify(canonical));
    const selectedPath = "config/native/selected-actor.json";
    const savedTemplate = `\uFEFF${templateContent
      .replace("registry.example.test/development", "registry.example.test/saved-development")
      .replaceAll("\n", "\r\n")}\r\n \t`;
    f.source.files.set(selectedPath, savedTemplate);
    f.source.files.set(templatePath, "An unrelated saved default — preserve me.\n");
    const before = new Map(f.source.files);
    expect(await readConfig(f, { ...f.lease, actorUID: uid() }, selectedPath)).toEqual({
      systemContract: canonical,
      actorTemplate: {
        path: selectedPath,
        content: savedTemplate,
        sha256: createHash("sha256").update(Buffer.from(savedTemplate)).digest("hex"),
      },
    });
    expect(f.source.files).toEqual(before);
    expect(f.source.mutations()).toEqual([]);
    expect(f.source.calls.map(({ operation: op, body }) => [op, body["path"]])).toEqual([
      ["read", systemPath],
      ["read", selectedPath],
    ]);
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
  },
);

test.each([undefined, "", "{invalid JSON", JSON.stringify({ ...contract, primaryApp: "missing" })])(
  "Source after Stop preserves absent or invalid canonical contract %# instead of restoring old setup",
  (content) =>
    withFixture(async (f) => {
      await inspection(f);
      if (content !== undefined) f.source.files.set(systemPath, content);
      const before = new Map(f.source.files);
      const start = savedSystemContract(f, { ...f.lease, actorUID: uid() });
      if (content === undefined) expect(await start).toBeNull();
      else await expect(start).rejects.toThrow();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
    }),
  60_000,
);

run("Source contract absence never masks access, transport or integrity failures", async (f) => {
  const before = new Map(f.source.files);
  for (const forward of [
    async () => new Response(null, { status: 403 }),
    async () => new Response(null, { status: 503 }),
    async () => {
      throw new Error("Owned Source reply lost");
    },
    async () => Response.json({ content: "", version: "unconfirmed" }),
    async () =>
      Response.json({
        content: Buffer.from(JSON.stringify(contract)).toString("base64"),
        version: "a".repeat(64),
      }),
  ])
    await expect(savedSystemContract(f, f.lease, forward)).rejects.toThrow();
  for (const lease of [
    { ...f.lease, writable: false },
    { ...f.lease, owner: "actor" as const },
    { ...f.lease, seed: null },
    { ...f.lease, seedConfirmedAt: null },
  ])
    await expect(savedSystemContract(f, lease)).rejects.toThrow();
  expect(f.source.files).toEqual(before);
  expect(f.source.mutations()).toEqual([]);
  expect(f.source.calls).toEqual([]);
});

test.each(["initial", "after Stop"] as const)(
  "Source %s treats the selected missing template as authoritative absence",
  (phase) =>
    withFixture(async (f) => {
      await inspection(f);
      for (const { path, content } of proposal.files) f.source.files.set(path, content);
      const selectedPath = "config/missing-actor-template.json";
      const lease = phase === "initial" ? f.lease : { ...f.lease, actorUID: uid() };
      const before = new Map(f.source.files);
      expect(await readConfig(f, lease, selectedPath)).toEqual({
        systemContract: contract,
        actorTemplate: null,
      });
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
      const expectedReads = [
        { operation: "read", body: { path: systemPath } },
        { operation: "read", body: { path: selectedPath } },
      ];
      expect(f.source.calls.slice(-2)).toEqual(expectedReads);
      expect(f.source.files.get(templatePath)).toBe(templateContent);
      if (phase === "after Stop") expect(f.source.calls).toEqual(expectedReads);
      expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    }),
  60_000,
);

run("Source after Stop does not recreate a removed approved native template", async (f) => {
  await inspection(f);
  f.source.files.set(systemPath, JSON.stringify(contract));
  const before = new Map(f.source.files);
  expect(await readConfig(f, { ...f.lease, actorUID: uid() })).toEqual({
    systemContract: contract,
    actorTemplate: null,
  });
  expect(f.source.files).toEqual(before);
  expect(f.source.mutations()).toEqual([]);
});

run(
  "Source captures opaque template UTF-8 bytes up to exactly 64 KiB without parsing or inference",
  async (f) => {
    for (const content of ["", "x".repeat(64 * 1024), `${"€".repeat(21_845)}x`]) {
      f.source.files.set(templatePath, content);
      expect(await readConfig(f)).toEqual({
        systemContract: null,
        actorTemplate: {
          path: templatePath,
          content,
          sha256: createHash("sha256").update(Buffer.from(content)).digest("hex"),
        },
      });
    }
    expect(f.source.mutations()).toEqual([]);
    expect(f.source.calls.map(({ operation: op }) => op)).toEqual(Array(6).fill("read"));
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
  },
);

run(
  "invalid saved selected template bytes fail before any approved missing-file writes",
  async (f) => {
    await inspection(f);
    const selectedPath = "config/selected-actor-template.json";
    for (const bytes of [
      Buffer.from([0xc3, 0x28]),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.from([0xf0, 0x9f, 0x92]),
      Buffer.alloc(64 * 1024 + 1, "x"),
      Buffer.from("é".repeat(32_769)),
      Buffer.alloc(64 * 1024 + 4, "x"),
    ]) {
      f.source.files.set(selectedPath, bytes);
      const before = new Map(f.source.files);
      await expect(readConfig(f, f.lease, selectedPath)).rejects.toThrow();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
    }
  },
);

run(
  "Source never treats selected template access, transport or integrity failures as absence",
  async (f) => {
    await inspection(f);
    const selectedPath = "config/selected-actor-template.json";
    const encoded = Buffer.from(templateContent).toString("base64");
    const invalidFiles: unknown[] = [
      null,
      { content: encoded },
      { content: encoded, version: 1 },
      { content: encoded, version: "unconfirmed" },
      { content: encoded, version: "a".repeat(64) },
      { content: 1, version: template.sha256 },
      ...["Zg", "Zh==", `${encoded}\n`, `${encoded}!`].map((content) => ({
        content,
        version: createHash("sha256").update(Buffer.from(content, "base64")).digest("hex"),
      })),
    ];
    const before = new Map(f.source.files);
    for (const reply of [
      async () => new Response(null, { status: 403 }),
      async () => new Response(null, { status: 503 }),
      async () => {
        throw Error("Owned selected template reply lost");
      },
      ...invalidFiles.map((file) => async () => Response.json(file)),
    ]) {
      await expect(
        readConfig(f, f.lease, selectedPath, (op, body) =>
          op === "read" && body["path"] === selectedPath ? reply() : f.source.forward(op, body),
        ),
      ).rejects.toThrow();
      expect(f.source.files).toEqual(before);
      expect(f.source.mutations()).toEqual([]);
    }
  },
);

run(
  "unsafe selected template paths are rejected before Source reads or setup writes",
  async (f) => {
    await inspection(f);
    const before = new Map(f.source.files);
    for (const path of [
      "",
      "/tmp/actor-template.json",
      "../actor-template.json",
      ".kabiro/../actor-template.json",
      "./actor-template.json",
      ".kabiro/./actor-template.json",
      ".kabiro//actor-template.json",
      ".kabiro/actor-template.json/",
      ".kabiro\\actor-template.json",
      "C:/actor-template.json",
      "actor\0-template.json",
      "actor\n-template.json",
      " .kabiro/actor-template.json",
      `${"a".repeat(500)}.json`,
    ]) {
      await expect(readConfig(f, f.lease, path)).rejects.toThrow(
        "ActorTemplate path must stay within the Project repository",
      );
    }
    expect(f.source.files).toEqual(before);
    expect(f.source.calls).toEqual([]);
    expect(f.source.mutations()).toEqual([]);
  },
);
