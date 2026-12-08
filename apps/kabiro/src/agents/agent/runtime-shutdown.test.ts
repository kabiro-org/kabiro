import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { RuntimeHub } from "../../coding/runtime/hub";
import { waitForBuildSandbox } from "./runtime-readiness";
import { createCodingRuntimeShutdown } from "./runtime-shutdown";

const db = {} as ReturnType<typeof createDatabase>;
const a1 = "01994a7d-0000-7000-8000-000000000001";
const a2 = "01994a7d-0000-7000-8000-000000000002";

const mkHub = (connected = true) => {
  const effects: string[] = [];
  const hub = {
    connected: (id: string) => {
      effects.push(`connected:${id}`);
      return connected;
    },
    request: async (id: string, role: string, req: Request, path: string) => {
      effects.push(`request:${id}:${role}:${path}`);
      expect(req.method).toBe("GET");
      return Response.json({ data: [] });
    },
  } as unknown as RuntimeHub;
  return { effects, hub };
};

test("Coding shutdown is lazy, drains per attempt via agent channel, and blocks teardown", async () => {
  const f0 = mkHub();
  const never = async () => {
    throw Error("Unexpected call");
  };
  createCodingRuntimeShutdown(db, f0.hub, { drainAttempt: never, markUnavailable: never });
  expect(f0.effects).toEqual([]);

  const f1 = mkHub();
  const s1 = createCodingRuntimeShutdown(db, f1.hub, {
    drainAttempt: async (id, client) => {
      f1.effects.push(`drain:${id}`);
      expect(await client.session.inbox.list({ sessionID: "ses_owned_shutdown" })).toEqual([]);
    },
    markUnavailable: never,
  });
  await s1(a1);
  await s1(a2);
  expect(f1.effects).toEqual(
    [a1, a2].flatMap((id) => [
      `connected:${id}`,
      `drain:${id}`,
      `request:${id}:agent:/api/session/ses_owned_shutdown/inbox`,
    ]),
  );

  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let finished = false;
  const s2 = createCodingRuntimeShutdown(db, mkHub().hub, {
    drainAttempt: async (id) => {
      expect(id).toBe(a1);
      draining.resolve();
      await release.promise;
    },
    markUnavailable: never,
  });
  const pending = s2(a1).then(() => {
    finished = true;
  });
  try {
    await draining.promise;
    expect(finished).toBe(false);
  } finally {
    release.resolve();
    await pending;
  }
  expect(finished).toBe(true);
});

test.each([false, true])(
  "Coding shutdown handles failed drain and unrecorded unknown coverage (connected=%s)",
  async (connected) => {
    const f = mkHub(connected);
    const unavail = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let finished = false;
    const shut = createCodingRuntimeShutdown(db, f.hub, {
      drainAttempt: async (id) => {
        f.effects.push(`drain:${id}`);
        throw Error("Unreadable");
      },
      markUnavailable: async (id) => {
        f.effects.push(`unknown:${id}`);
        unavail.resolve();
        await release.promise;
      },
    });
    const pending = shut(a1).then(() => {
      finished = true;
    });
    try {
      await unavail.promise;
      expect(finished).toBe(false);
      expect(f.effects).toEqual([
        `connected:${a1}`,
        ...(connected ? [`drain:${a1}`] : []),
        `unknown:${a1}`,
      ]);
    } finally {
      release.resolve();
      await pending;
    }
    expect(finished).toBe(true);

    const fail = Error("Unretained");
    const rejectShut = createCodingRuntimeShutdown(db, mkHub(connected).hub, {
      drainAttempt: async () => {
        throw Error("Unavailable");
      },
      markUnavailable: async (id) => {
        expect(id).toBe(a1);
        throw fail;
      },
    });
    await expect(rejectShut(a1)).rejects.toBe(fail);
  },
);

test("waitForBuildSandbox follows lifecycle past poll counts and stops on terminal/changed/cancelled states", async () => {
  let obs = 0;
  const ready = await waitForBuildSandbox(
    "owned-attempt",
    async () => ({
      active: true,
      runtimeAttemptID: "owned-attempt",
      runtimeState: ++obs > 370 ? "ready" : "starting",
    }),
    () => false,
    async () => {},
  );
  expect([ready.runtimeAttemptID, obs]).toEqual(["owned-attempt", 371]);

  const cases = [
    ["owned-attempt", true, "failed", "failed before OpenCode", true],
    ["owned-attempt", true, "stopped", "failed before OpenCode", true],
    ["owned-attempt", true, "cleanup-failed", "failed before OpenCode", true],
    ["different-attempt", true, "ready", "generation changed", false],
    ["owned-attempt", false, "starting", "startup was stopped", false],
  ] as const;
  for (const [id, active, runtimeState, msg, forbidWait] of cases)
    await expect(
      waitForBuildSandbox(
        "owned-attempt",
        async () => ({ active, runtimeAttemptID: id, runtimeState }),
        () => false,
        forbidWait
          ? async () => {
              throw new Error("No repoll");
            }
          : undefined,
      ),
    ).rejects.toThrow(msg);

  let closed = false;
  await expect(
    waitForBuildSandbox(
      "owned-attempt",
      async () => ({ active: true, runtimeAttemptID: "owned-attempt", runtimeState: "starting" }),
      () => closed,
      async () => {
        closed = true;
      },
    ),
  ).rejects.toThrow("startup was stopped");
});
