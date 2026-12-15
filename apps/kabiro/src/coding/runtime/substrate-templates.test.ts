import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createDesktopVncHandler, type DesktopVncSocketData } from "./desktop-vnc";
import {
  renderSubstrateBrowserTemplate,
  renderSubstrateTemplate,
  substrateBootstrapCA,
  substrateTemplateSHA256,
} from "./substrate-template";

const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;
const BROWSER_IMAGE = `registry.test/browser@sha256:${"b".repeat(64)}`;

describe("native Actor & Browser template rendering", () => {
  test("renders control + Project containers, transport env, trust mounts, and deterministic SHA256", () => {
    const bootstrap = nativeProjectBootstrap();
    const t1 = renderSubstrateTemplate(
      "proj-1",
      { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } },
      bootstrap,
      nativeProjectDefinition,
    );
    const t2 = renderSubstrateTemplate(
      "proj-1",
      { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } },
      bootstrap,
      nativeProjectDefinition,
    );
    expect(substrateTemplateSHA256(t1)).toBe(substrateTemplateSHA256(t2));
    expect(t1.metadata.name).toMatch(/^tpl-[a-f0-9]{16}$/);
    expect(t1.containers.map((c) => c.name)).toEqual(["kabiro-control", "work", "database"]);
    expect(t1.containers[0]?.wakeupProbe).toEqual({
      httpGet: { path: "/readyz", port: 18081 },
      timeoutSeconds: 300,
    });
    expect(t1.containers[1]?.volumeMounts.some((m) => m.name === "kabiro-skills")).toBe(true);
    expect(t1.containers[2]?.volumeMounts.some((m) => m.name === "kabiro-skills")).toBe(false);
    expect(t1.resources).toEqual({
      limits: { cpuMillicores: "1500", memoryBytes: String(1024 * 1024 ** 2) },
    });
  });

  test("fails closed on missing tokens, reserved volumes, shadowing mounts, and private CA keys", () => {
    const baseCfg = { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } };
    expect(() =>
      renderSubstrateTemplate(
        "proj-1",
        baseCfg,
        { ...nativeProjectBootstrap(), entryTokens: {} },
        nativeProjectDefinition,
      ),
    ).toThrow(/entry token/);

    const badVol = structuredClone(nativeProjectDefinition);
    badVol.volumes.push({ name: "kabiro-state", durableDir: {} });
    expect(() =>
      renderSubstrateTemplate("proj-1", baseCfg, nativeProjectBootstrap(), badVol),
    ).toThrow(/Kabiro control/);

    const shadow = structuredClone(nativeProjectDefinition);
    shadow.containers[0]?.volumeMounts?.push({
      name: "source",
      mountPath: "/opt/kabiro-tools/bin",
    });
    expect(() =>
      renderSubstrateTemplate("proj-1", baseCfg, nativeProjectBootstrap(), shadow),
    ).toThrow(/overlap/);

    const dir = mkdtempSync(join(tmpdir(), "kabiro-ca-test-"));
    try {
      const badPem = join(dir, "priv.pem");
      writeFileSync(
        badPem,
        "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\n",
      );
      expect(() => substrateBootstrapCA(badPem)).toThrow(/public certificates only/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders Browser Actor template and rejects unadmitted targets or duplicates", () => {
    const sessionId = crypto.randomUUID();
    const base = {
      atespace: "proj-1",
      image: BROWSER_IMAGE,
      workerSelector: { pool: "owned" },
      runtimeAttemptId: crypto.randomUUID(),
      generation: 1,
      sessionId,
      turnId: crypto.randomUUID(),
      agentSessionId: "ses_1",
      ownerId: "a".repeat(64),
      token: "b".repeat(64),
      apps: [{ name: "app", kind: "app" as const, target: "http://127.0.0.1:3000/" }],
    };
    const rendered = renderSubstrateBrowserTemplate(base);
    expect(rendered.metadata.name).toBe(`browser-${sessionId.replaceAll("-", "")}`);
    expect(rendered.containers[0]?.wakeupProbe).toEqual({
      httpGet: { path: "/readyz", port: 80 },
      timeoutSeconds: 120,
    });
    expect(() => renderSubstrateBrowserTemplate({ ...base, image: "browser:latest" })).toThrow();
    expect(() =>
      renderSubstrateBrowserTemplate({
        ...base,
        apps: [{ name: "app", kind: "app", target: "http://evil.test:3000/" }],
      }),
    ).toThrow();
    expect(() =>
      renderSubstrateBrowserTemplate({
        ...base,
        apps: [
          { name: "app", kind: "app", target: "http://127.0.0.1:3000/" },
          { name: "app-2", kind: "app", target: "http://127.0.0.1:3000/" },
        ],
      }),
    ).toThrow(/unique/);
  });

  test("desktop VNC handler streams preview sessions, cleans up idle viewers, and revokes access", async () => {
    const [opened, sent, closed, cleaned] = [
      [] as string[],
      [] as Uint8Array[],
      [] as string[],
      [] as string[],
    ];
    const handler = createDesktopVncHandler(
      {
        async openVnc(sessionId, opts) {
          opened.push(sessionId);
          opts.onData(new Uint8Array([82, 70, 66]));
          return { send: (c) => sent.push(c), close: () => closed.push(sessionId) };
        },
        findLiveSessionForAttempt: (id) => (id === "a1" ? "s1" : undefined),
      },
      {
        idleTimeoutMs: 20,
        onPreviewIdle: (id) => {
          cleaned.push(id);
        },
      },
    );
    const makeSock = (data: DesktopVncSocketData) => {
      const rx: Uint8Array[] = [];
      let [state, closeReason] = [1, ""];
      const socket = {
        data,
        get readyState() {
          return state;
        },
        sendBinary: (c: Uint8Array) => {
          rx.push(c);
          return c.byteLength;
        },
        close: (_code?: number, reason?: string) => {
          state = 3;
          closeReason = reason ?? "";
        },
      } as unknown as ServerWebSocket<DesktopVncSocketData>;
      return { socket, rx, reason: () => closeReason };
    };

    const s1 = makeSock({ kind: "desktop-vnc", userID: "u1", attemptID: "a1" });
    handler.open(s1.socket);
    await Bun.sleep(10);
    expect([opened[0], s1.rx[0], handler.activePreviewViewers("a1")]).toEqual([
      "s1",
      new Uint8Array([82, 70, 66]),
      1,
    ]);
    handler.message(s1.socket, Buffer.from([1, 2, 3]));
    expect(sent[0]).toEqual(new Uint8Array([1, 2, 3]));
    handler.revokeUser("u1", "User disabled");
    expect(s1.reason()).toBe("User disabled");
    handler.close(s1.socket);
    expect([closed.includes("s1"), handler.activePreviewViewers("a1")]).toEqual([true, 0]);
    await Bun.sleep(35);
    expect(cleaned).toEqual(["a1"]);
  });
});
