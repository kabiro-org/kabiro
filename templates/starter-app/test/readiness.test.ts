import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForPostgres } from "../src/db/readiness.ts";

test("waitForPostgres handles immediate ready, retries, bounded failure, and cancellation", async () => {
  let probes = 0;
  await waitForPostgres(
    async () => void ++probes,
    async () => assert.fail("Must not wait"),
  );
  assert.equal(probes, 1);

  const events: string[] = [];
  probes = 0;
  await waitForPostgres(
    async () => {
      events.push("query");
      if (++probes < 3) throw new Error("Starting");
    },
    async () => void events.push("wait"),
  );
  assert.deepEqual(events, ["query", "wait", "query", "wait", "query"]);

  let pauses = 0;
  probes = 0;
  await assert.rejects(
    waitForPostgres(
      async () => {
        probes++;
        throw new Error("Driver error includes a protected connection URL");
      },
      async () => void ++pauses,
    ),
    { message: "Starter PostgreSQL did not become ready" },
  );
  assert.equal(probes, 200);
  assert.equal(pauses, 199);

  probes = 0;
  await assert.rejects(
    waitForPostgres(
      async () => {
        probes++;
        throw new Error("Starting");
      },
      async () => {
        throw new Error("Cancelled");
      },
    ),
    { message: "Cancelled" },
  );
  assert.equal(probes, 1);
});
