import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeParentOperationError } from "#domain/runtime";
import {
  connectSubstrateBrowser,
  createBrowserHttpObserver,
  type SubstrateBrowserConfiguration,
} from "./substrate-browser";

const uuid = () => crypto.randomUUID();
let [dir, cert, key, cred] = ["", "", "", ""];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "kabiro-native-browser-tls-"));
  const kp = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  await writeFile(join(dir, "key.pem"), kp.privateKey, { mode: 0o600 });
  const cmd = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-new",
      "-key",
      join(dir, "key.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=atenet-router.ate-system.svc",
      "-addext",
      "subjectAltName=DNS:atenet-router.ate-system.svc",
      "-addext",
      "extendedKeyUsage=serverAuth,clientAuth",
      "-out",
      join(dir, "ca.pem"),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await cmd.exited) !== 0) throw new Error(await new Response(cmd.stderr).text());
  [cert, key, cred] = [
    await readFile(join(dir, "ca.pem"), "utf8"),
    await readFile(join(dir, "key.pem"), "utf8"),
    join(dir, "credential.pem"),
  ];
  await writeFile(cred, cert + key, { mode: 0o600 });
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const scope = (
  overrides: Partial<SubstrateBrowserConfiguration> = {},
): SubstrateBrowserConfiguration => {
  const sessionId = uuid();
  return {
    routerURL: "",
    caFile: join(dir, "ca.pem"),
    credentialFile: cred,
    atespace: "proj-test",
    actorName: `browser-${sessionId.replaceAll("-", "")}`,
    actorUID: uuid(),
    sessionId,
    token: "b".repeat(64),
    ...overrides,
  };
};

test("connectSubstrateBrowser dispatches HTTP operations, streams recordings, and enforces bounds", async () => {
  let opCalls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert, key, ca: cert },
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/readyz") return new Response("ok", { status: 200 });
      if (url.pathname === "/operation" && req.method === "POST") {
        opCalls++;
        const op = (await req.json()) as { operationId: string; action: string };
        if (op.action === "browser-fail")
          return Response.json({ operationId: op.operationId, action: op.action, error: "boom" });
        return Response.json({
          operationId: op.operationId,
          action: op.action,
          data: JSON.stringify({ ok: true }),
        });
      }
      if (url.pathname === "/recording")
        return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]), {
          headers: { "content-type": "video/webm", "content-length": "7" },
        });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const cfg = scope({ routerURL: `wss://127.0.0.1:${server.port}` });
    const attemptID = uuid();
    const client = await connectSubstrateBrowser(cfg);
    const res = await client.operation({
      operationId: uuid(),
      action: "browser-call",
      runtimeAttemptId: attemptID,
      data: "{}",
    });
    expect(res.data).toBe('{"ok":true}');
    await expect(
      client.operation({
        operationId: uuid(),
        action: "browser-fail",
        runtimeAttemptId: attemptID,
        data: "{}",
      }),
    ).rejects.toBeInstanceOf(RuntimeParentOperationError);
    const openStream = await client.openRecordingStream(64);
    expect((await new Response(openStream.body).arrayBuffer()).byteLength).toBe(7);
    await expect(client.openRecordingStream(4)).rejects.toThrow("exceeds its bound");
    expect(opCalls).toBe(2);
    client.close();
    await expect(
      client.operation({
        operationId: uuid(),
        action: "browser-call",
        runtimeAttemptId: attemptID,
        data: "{}",
      }),
    ).rejects.toThrow("ended");
  } finally {
    await server.stop(true);
  }
});

test("createBrowserHttpObserver tracks bounded metadata without cookie values", () => {
  const obs = createBrowserHttpObserver();
  for (let i = 0; i < 70; i++) {
    const h = new Headers({ "content-type": "application/json; charset=utf-8" });
    h.append("set-cookie", `s=${i}; HttpOnly`);
    obs.observe(
      "app",
      new Request(`http://app.test/items/${i}`),
      `/items/${i}?secret=1`,
      new Response(null, { status: 200, headers: h }),
    );
  }
  const page = obs.page("app", 0);
  expect(page.observations).toHaveLength(8);
  expect(page.observations[0]?.path).toBe("/items/6");
  expect(page.observations[0]?.setCookieCount).toBe(1);
  expect(page.more).toBe(true);
  expect(obs.page("app", 1).historyTruncated).toBe(true);
});

test.each([1, 3, 5])(
  "native router readiness probes %s times without replaying operations",
  async (readyAt) => {
    let probes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert, key, ca: cert },
      fetch(req) {
        expect(new URL(req.url).pathname).toBe("/readyz");
        expect(req.headers.get("ate-target-actor")).toStartWith("proj-test/browser-");
        return new Response(null, { status: ++probes >= readyAt ? 200 : 503 });
      },
    });
    try {
      const client = await connectSubstrateBrowser(
        scope({ routerURL: `https://127.0.0.1:${server.port}` }),
      );
      expect(probes).toBe(readyAt);
      client.close();
    } finally {
      await server.stop(true);
    }
  },
);
