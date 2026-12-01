import { expect, test } from "bun:test";
import { appResponseNotice, boundedCause, previewStatus } from "./preview-status";

const app = { label: "App", port: 3000, state: "ready" };

test("starting compute is named before the App is awaited", () => {
  const status = previewStatus({
    attempt: { state: "starting" },
    app,
    waited: 5_000,
    phase: "loading",
  });
  expect(status.headline).toContain("Starting preview");
});

test.each(["pausing", "paused", "resuming"])(
  "a %s Workspace is resumed before its App is awaited",
  (state) => {
    const status = previewStatus({ attempt: { state }, app, waited: 0, phase: "loading" });
    expect(status.headline).toBe("Waking preview…");
    expect(status.detail).toContain("as soon as the app responds");
  },
);

test("a running compute names the App and its port, then admits it has not answered", () => {
  const waiting = previewStatus({
    attempt: { state: "ready" },
    app,
    waited: 5_000,
    phase: "loading",
  });
  expect(waiting.headline).toBe("Waiting for the app on port 3000…");
  const slow = previewStatus({
    attempt: { state: "ready" },
    app,
    waited: 31_000,
    phase: "loading",
  });
  expect(slow.headline).toBe("The app on port 3000 hasn't responded yet. You can keep waiting.");
  expect(slow.detail).toContain("Still waiting");
});

test("without a known App the generic opening and slow texts remain", () => {
  expect(previewStatus({ waited: 0, phase: "loading" }).headline).toBe("Opening preview…");
  expect(previewStatus({ waited: 31_000, phase: "loading" }).headline).toBe(
    "Preview is taking longer than usual. You can keep waiting.",
  );
});

test("capacity waits keep their own explanation", () => {
  expect(
    previewStatus({
      attempt: { state: "create-intended", computeWait: "capacity" },
      waited: 0,
      phase: "loading",
    }).headline,
  ).toContain("available workspace");
});

test.each([
  [{ state: "failed", exitCode: 1 }, "exited with code 1"],
  [{ state: "stopped" }, "isn't running"],
])("an exited App process is the recorded cause %j", (process, cause) => {
  const status = previewStatus({
    attempt: { state: "ready" },
    app: { ...app, process },
    waited: 1_000,
    phase: "failed",
  });
  expect(status.cause).toContain(cause);
  expect(status.detail).toContain("restarts automatically");
});

test("a recorded runtime failure wins over a generic transport cause", () => {
  const status = previewStatus({
    attempt: { state: "failed", failure: "Health check timed out after 120 s" },
    app,
    waited: 1_000,
    phase: "failed",
    unreachable: true,
  });
  expect(status.cause).toBe("Health check timed out after 120 s");
});

test("an unreachable App and a refused request are told apart", () => {
  const unreachable = previewStatus({
    attempt: { state: "ready" },
    app,
    waited: 60_000,
    phase: "failed",
    unreachable: true,
  });
  expect(unreachable.cause).toContain("port 3000");
  expect(unreachable.cause).toContain("health check");
  const refused = previewStatus({ attempt: { state: "ready" }, app, waited: 0, phase: "failed" });
  expect(refused.cause).toContain("Could not reach the preview");
  expect(refused.detail).toContain("reloading the view");
});

test("an App-served 5xx page is described as the App's answer, never a Factory failure", () => {
  expect(appResponseNotice(503, app)).toContain("returned HTTP 503");
  expect(appResponseNotice(503, app)).toContain("(:3000)");
  expect(appResponseNotice(200, app)).toBeUndefined();
  expect(appResponseNotice(undefined, app)).toBeUndefined();
});

test("a native failure log is bounded before it reaches the Preview", () => {
  const log = `restore failed: ${"criu failed: type NOTIFY errno 0 log file /var/lib/sysbox/store ".repeat(20)}`;
  const cause = previewStatus({
    attempt: { state: "resuming", failure: log },
    waited: 0,
    phase: "failed",
  }).cause;
  expect(cause?.length).toBeLessThanOrEqual(241);
  expect(cause?.endsWith("…")).toBe(true);
  expect(boundedCause("App exited with code 7: missing configuration")).toBe(
    "App exited with code 7: missing configuration",
  );
});
