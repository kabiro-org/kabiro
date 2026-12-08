import { expect, test } from "bun:test";
import type { SessionTransferData } from "@opencode/client";
import { memoryPrivateObjects } from "../../../../../test/fixtures/private-objects";
import upstream from "../../../../../upstream.json";
import { agentViewSchema } from "./contracts";
import { createOpenCodeClient } from "./opencode-adapter";
import {
  importNativeSessionArchive,
  readNativeSessionArchive,
  saveNativeSessionArchive,
} from "./session-archive";

const sessionID = "ses_owned_archive";
const promptID = "msg_owned_archive";
const cp = {
  turnID: "11111111-1111-4111-8111-111111111111",
  runtimeAttemptID: "22222222-2222-4222-8222-222222222222",
  sessionID,
  promptID,
};
const payload = (): SessionTransferData => ({
  info: {
    id: sessionID,
    projectID: "project_owned",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 3 },
    location: { directory: "/workspace/project" },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    metadata: { privateGrant: "not-to-restore" },
  },
  messages: [
    { id: promptID, type: "user", time: { created: 1 }, text: "Exact approved input" },
    {
      id: "msg_owned_result",
      type: "assistant",
      time: { created: 2, completed: 3 },
      agent: "build",
      model: { id: "owned", providerID: "kabiro" },
      finish: "stop",
      content: [{ type: "text", text: "Exact completed result" }],
    },
  ],
});

function mkClient(native = payload(), version = upstream.openCode.version) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const api = createOpenCodeClient(async (req, path) => {
    calls.push({ path, method: req.method, body: req.method === "POST" ? await req.json() : null });
    const dir = "/workspaces/replacement";
    return Response.json(
      path === "/api/info"
        ? { version }
        : path === "/api/location"
          ? { directory: dir, project: { directory: dir } }
          : { data: req.method === "POST" ? native.info : native },
    );
  });
  return { api, calls };
}

test("save/read chunks transcripts, trims later turns, checks checksums, rejects unfinished/unpinned, and strips grants on import", async () => {
  const big = payload();
  big.messages[0] = {
    id: promptID,
    type: "user",
    text: "x".repeat(2 * 1024 ** 2),
    time: { created: 1 },
  };
  const c1 = mkClient(big);
  const o1 = memoryPrivateObjects();
  const s1 = await saveNativeSessionArchive(c1.api, o1, cp, { revision: "a".repeat(40) });
  expect([
    s1.manifest.chunks.length,
    "text" in s1.summary,
    s1.summary.messages,
    c1.calls[1]?.path.includes("sanitize=false"),
  ]).toEqual([3, false, 2, true]);
  expect((await readNativeSessionArchive(o1, s1.key, s1.manifestSHA256)).native).toEqual(big);

  const extra = payload();
  extra.messages.push({ id: "msg_later", type: "user", time: { created: 4 }, text: "Later" });
  const o2 = memoryPrivateObjects();
  const s2 = await saveNativeSessionArchive(mkClient(extra).api, o2, cp, {});
  const r2 = await readNativeSessionArchive(o2, s2.key, s2.manifestSHA256);
  expect([r2.native.messages.map((m) => m.id), s2.manifest.checkpoint.throughMessageID]).toEqual([
    [promptID, "msg_owned_result"],
    "msg_owned_result",
  ]);
  const chunk = s2.manifest.chunks[0];
  if (!chunk) throw new Error("Missing chunk");
  o2.blobs.set(chunk.key, new TextEncoder().encode("corrupt"));
  await expect(readNativeSessionArchive(o2, s2.key, s2.manifestSHA256)).rejects.toThrow("checksum");

  const unfinished = payload();
  unfinished.messages.pop();
  const o3 = memoryPrivateObjects();
  await expect(saveNativeSessionArchive(mkClient(unfinished).api, o3, cp, {})).rejects.toThrow(
    "no completed turn",
  );
  await expect(
    saveNativeSessionArchive(mkClient(payload(), "2.0.28").api, o3, cp, {}),
  ).rejects.toThrow("pinned");
  expect(o3.blobs.size).toBe(0);

  const imp = mkClient();
  await importNativeSessionArchive(imp.api, payload());
  expect(imp.calls.map((c) => [c.method, c.path])).toEqual([
    ["GET", "/api/info"],
    ["GET", "/api/location"],
    ["POST", "/api/experimental/session/import"],
  ]);
  const impJson = JSON.stringify(imp.calls[2]?.body);
  expect(imp.calls[2]?.body).toMatchObject({
    info: { id: sessionID, location: { directory: "/workspaces/replacement" } },
  });
  expect([impJson.includes("privateGrant"), impJson.includes("permissions")]).toEqual([
    false,
    false,
  ]);

  const proj = agentViewSchema.parse({
    state: "idle",
    messages: [],
    messagesAvailable: true,
    sessionAvailable: false,
    runtimeConnected: false,
    stopPending: false,
    stopId: null,
    transcriptArchive: {
      latest: { turnID: cp.turnID, state: "failed", attempts: 1, lastError: "Retry pending" },
      lastSaved: null,
      recovery: "Last successfully saved checkpoint only",
      manifestKey: "private-must-not-leak",
      transcript: "private-must-not-leak",
    },
  });
  expect([
    proj.transcriptArchive?.latest?.state,
    JSON.stringify(proj).includes("private-must-not-leak"),
  ]).toEqual(["failed", false]);
});
