import { expect, test } from "bun:test";
import { createRuntimeDemand, runtimeDocumentRequest } from "./demand";

test("App navigation is demand, not background reads or socket reconnects", () => {
  expect(runtimeDocumentRequest(new Request("https://app/events"))).toBe(false);
  expect(
    runtimeDocumentRequest(
      new Request("https://app/", { headers: { "sec-fetch-mode": "navigate" } }),
    ),
  ).toBe(true);
  expect(
    runtimeDocumentRequest(
      new Request("https://app/", { method: "POST", headers: { "sec-fetch-mode": "navigate" } }),
    ),
  ).toBe(false);
});

test("App demand resumes exactly the original Attempt once and waits for readiness", async () => {
  let state = "paused",
    resumes = 0,
    time = 0,
    uses = 0;
  const demand = createRuntimeDemand(
    {
      get: async () => ({ state, failure: null }),
      async resumeForApp(attemptID, userID) {
        expect(attemptID).toBe("original");
        expect(userID).toBe("authorized-viewer");
        resumes++;
        state = "starting";
      },
    },
    {
      use() {
        uses++;
        return true;
      },
    },
    async (ms) => {
      time += ms;
      state = "ready";
    },
    () => time,
  );
  expect(await demand("original", "authorized-viewer")).toBe(true);
  expect(resumes).toBe(1);
  expect(uses).toBe(1);
});

test("App demand never replaces stopped or failed execution and never loops an unconfirmed resume", async () => {
  for (const initial of ["stopped", "failed", "paused"]) {
    let state = initial,
      resumes = 0;
    const demand = createRuntimeDemand(
      {
        get: async () => ({ state, failure: state === "failed" ? "Retained failure" : null }),
        async resumeForApp() {
          resumes++;
          state = "failed";
        },
      },
      { use: () => false },
    );
    expect(await demand("original", "viewer")).toBe(false);
    expect(resumes).toBe(initial === "paused" ? 1 : 0);
  }
});

test("App demand fast-returns immediately when hub.ready is true and hub.use succeeds without calling runtime.get", async () => {
  let gets = 0;
  let uses = 0;
  const demand = createRuntimeDemand(
    {
      get: async () => {
        gets++;
        return { state: "ready", failure: null };
      },
      resumeForApp: async () => {
        throw new Error("must not resume a ready runtime");
      },
    },
    {
      ready: () => true,
      use: () => {
        uses++;
        return true;
      },
    },
  );
  expect(await demand("original", "viewer")).toBe(true);
  expect(gets).toBe(0);
  expect(uses).toBe(1);
});

test("App demand falls back to runtime.get when hub.use rejects an idle-claimed runtime and uses throttled waitForUpdate", async () => {
  let state = "paused";
  let ready = true;
  let idleClaimed = true;
  let time = 0;
  const waitTimeouts: number[] = [];
  const demand = createRuntimeDemand(
    {
      get: async () => ({ state, failure: null }),
      async resumeForApp() {
        ready = false;
        idleClaimed = false;
        state = "resuming";
      },
    },
    {
      ready: () => ready,
      use: () => !idleClaimed,
      async waitForUpdate(_attemptID, timeoutMS) {
        waitTimeouts.push(timeoutMS);
        time += timeoutMS;
        if (waitTimeouts.length === 2) {
          ready = true;
          state = "ready";
        }
      },
    },
    undefined,
    () => time,
  );
  expect(await demand("original", "viewer")).toBe(true);
  expect(waitTimeouts).toEqual([250, 500]);
});
