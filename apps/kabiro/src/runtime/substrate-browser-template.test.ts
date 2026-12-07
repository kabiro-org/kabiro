import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { createDesktopVncHandler, type DesktopVncSocketData } from "./desktop-vnc";
import { renderSubstrateBrowserTemplate } from "./substrate-browser-template";

const input = () => ({
  atespace: `fa-${"a".repeat(32)}`,
  image: `registry.test/browser@sha256:${"b".repeat(64)}`,
  workerSelector: { "kabiro.dev/deployment": "owned" },
  runtimeAttemptId: crypto.randomUUID(),
  generation: 1,
  sessionId: crypto.randomUUID(),
  turnId: crypto.randomUUID(),
  agentSessionId: "ses_owned",
  ownerId: "c".repeat(64),
  token: "d".repeat(64),
  apps: [{ name: "app", kind: "app" as const, target: "http://127.0.0.1:3000" }],
});

test("native Browser template has its own Actor, immutable image and no Project/credential mounts", () => {
  const admitted = input();
  const before = structuredClone(admitted);
  const template = renderSubstrateBrowserTemplate(admitted);
  expect(template.metadata).toEqual({
    atespace: admitted.atespace,
    name: `browser-${admitted.sessionId.replaceAll("-", "")}`,
  });
  expect(admitted).toEqual(before);
  expect(template.containers).toHaveLength(1);
  expect(template.containers[0]?.command).toEqual(["/usr/local/bin/kabiro-native-browser"]);
  expect(template.containers[0]?.image).toBe(admitted.image);
  expect(template.volumes).toHaveLength(1);
  expect(template.volumes[0]?.name).toBe("identity");
  expect(JSON.stringify(template)).not.toMatch(
    /docker|devcontainer|workspace|"source"|podCertificate|credentialFile|modelToken|router-ca/,
  );
  expect(template.containers[0]?.securityContext.capabilities).toEqual({
    drop: ["ALL"],
    add: ["SETUID", "SETGID", "CHOWN", "KILL", "NET_BIND_SERVICE"],
  });
  expect(template.resources.limits.cpuMillicores).toBe("1500");
  expect(template.resources.limits.memoryBytes).toBe(String(1536 * 1024 ** 2));
  const custom = renderSubstrateBrowserTemplate({
    ...admitted,
    resources: { cpuMilli: 3000, memoryMiB: 3072 },
  });
  expect(custom.resources.limits).toEqual({
    cpuMillicores: "3000",
    memoryBytes: String(3072 * 1024 ** 2),
  });
  expect(template.snapshotConfig.goldenSnapshotConfig.mode).toBe("GOLDEN_SNAPSHOT_MODE_DISABLED");
  expect(template.containers[0]?.wakeupProbe.httpGet.port).toBe(80);
});

test.each([
  "https://127.0.0.1:3000",
  "http://foreign.test:3000",
  "http://127.0.0.1:3000/private",
  "http://user:pass@127.0.0.1:3000",
  "http://127.0.0.1:3000?authority=extra",
  "http://127.0.0.1:3000#extra",
])("native Browser refuses an unadmitted App destination: %s", (target) => {
  expect(() =>
    renderSubstrateBrowserTemplate({ ...input(), apps: [{ name: "app", kind: "app", target }] }),
  ).toThrow("unique declared local Apps");
});

test("native Browser refuses mutable images and duplicate App identities without mutating input", () => {
  expect(() =>
    renderSubstrateBrowserTemplate({ ...input(), image: "registry.test/browser:latest" }),
  ).toThrow();
  const admitted = input();
  expect(() =>
    renderSubstrateBrowserTemplate({ ...admitted, apps: [...admitted.apps, ...admitted.apps] }),
  ).toThrow("unique declared local Apps");
});

test("desktop VNC handler enforces read-only QA mode and schedules preview idle cleanup", async () => {
  const opened: Array<{ sessionId: string; readOnly: boolean }> = [];
  const sentToBackend: Uint8Array[] = [];
  const closedStreams: string[] = [];
  const idleCleaned: string[] = [];

  const handler = createDesktopVncHandler(
    {
      async openVnc(sessionId, options) {
        opened.push({ sessionId, readOnly: options.readOnly });
        options.onData(new Uint8Array([82, 70, 66]));
        return {
          send(chunk) {
            sentToBackend.push(chunk);
          },
          close() {
            closedStreams.push(sessionId);
          },
        };
      },
      findLiveSessionForAttempt(attemptId) {
        return attemptId === "attempt-1" ? "session-preview" : undefined;
      },
      sessionBelongsToChange(sessionId, changeId) {
        return sessionId === "session-qa" && changeId === "change-1";
      },
    },
    {
      idleTimeoutMs: 25,
      onPreviewIdle(attemptID) {
        idleCleaned.push(attemptID);
      },
    },
  );

  const makeSocket = (data: DesktopVncSocketData) => {
    const received: Uint8Array[] = [];
    const closed: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    let state = 1;
    const socket = {
      data,
      get readyState() {
        return state;
      },
      sendBinary(chunk: Uint8Array) {
        received.push(chunk);
        return chunk.byteLength;
      },
      close(code?: number, reason?: string) {
        state = 3;
        closed.push({ code, reason });
      },
    } as unknown as ServerWebSocket<DesktopVncSocketData>;
    return { socket, received, closed };
  };

  expect(handler.hasLiveSessionForChange("session-qa", "change-1")).toBe(true);
  expect(handler.hasLiveSessionForChange("session-qa", "change-other")).toBe(false);
  expect(handler.hasLiveSessionForChange("session-unknown", "change-1")).toBe(false);

  // QA live mode forces readOnly: true even if caller passed readOnly: false
  const qa = makeSocket({
    kind: "desktop-vnc",
    mode: "qa-live",
    readOnly: false,
    userID: "u1",
    sessionId: "session-qa",
  });
  handler.open(qa.socket);
  await Bun.sleep(10);
  expect(opened[0]).toEqual({ sessionId: "session-qa", readOnly: true });
  expect(qa.received[0]).toEqual(new Uint8Array([82, 70, 66]));
  handler.close(qa.socket);
  expect(closedStreams).toContain("session-qa");

  // Interactive preview mode tracks viewers and triggers idle cleanup after last viewer leaves
  const preview = makeSocket({
    kind: "desktop-vnc",
    mode: "preview",
    readOnly: false,
    userID: "u1",
    attemptID: "attempt-1",
  });
  handler.open(preview.socket);
  await Bun.sleep(10);
  expect(opened[1]).toEqual({ sessionId: "session-preview", readOnly: false });
  expect(handler.activePreviewViewers("attempt-1")).toBe(1);
  handler.message(preview.socket, Buffer.from([1, 2, 3]));
  expect(sentToBackend[0]).toEqual(new Uint8Array([1, 2, 3]));
  handler.close(preview.socket);
  expect(handler.activePreviewViewers("attempt-1")).toBe(0);
  await Bun.sleep(45);
  expect(idleCleaned).toEqual(["attempt-1"]);

  // Disconnecting mid-cold-start still schedules idle cleanup so no Actor leaks
  const coldCleaned: string[] = [];
  const coldHandler = createDesktopVncHandler(
    {
      async openVnc() {
        return { send() {}, close() {} };
      },
      findLiveSessionForAttempt: () => undefined,
      sessionBelongsToChange: () => false,
    },
    {
      idleTimeoutMs: 20,
      async ensurePreviewSession() {
        await Bun.sleep(15);
        return "session-cold";
      },
      onPreviewIdle(id) {
        coldCleaned.push(id);
      },
    },
  );
  const earlyClose = makeSocket({
    kind: "desktop-vnc",
    mode: "preview",
    readOnly: false,
    userID: "u1",
    attemptID: "attempt-cold",
  });
  coldHandler.open(earlyClose.socket);
  earlyClose.socket.close(1000, "tab closed");
  await Bun.sleep(60);
  expect(coldCleaned).toEqual(["attempt-cold"]);
});
