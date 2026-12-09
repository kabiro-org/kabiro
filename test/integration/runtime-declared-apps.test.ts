import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";

describe("native declared Apps and bootstrap", () => {
  test.each(["personal", "ticket", "staging"] as const)(
    "native %s retains every declared App before its original Actor Create",
    async (kind) => {
      const f = await nativeRuntimeFixture(kind === "ticket" ? "ticket" : "personal");
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      let starting: Promise<unknown> | undefined;
      try {
        f.beforeCall(async (method) => {
          if (method === "CreateActor") {
            entered.resolve();
            await release.promise;
          }
        });
        const runtime = f.controller();
        starting =
          kind === "personal"
            ? runtime.start(f.projectID, f.userID)
            : kind === "ticket"
              ? runtime.startPersisted(f.changeID, f.userID)
              : runtime.ensureStaging(f.projectID, f.userID);
        void starting.catch(entered.reject);
        await entered.promise;
        const [saved] = await f.database.client<
          { id: string; state: string; revision: string; apps: string[]; attempted: boolean }[]
        >`
        SELECT attempt.id,attempt.state,attempt.revision,attempt.declared_apps AS apps,
          (attempt.meta->>'createAttemptedAt') IS NOT NULL AS attempted
        FROM kabiro.runtime_attempt attempt WHERE attempt.project_id=${f.projectID} AND attempt.atespace IS NOT NULL`;
        expect(saved).toMatchObject({
          state: "create-intended",
          revision: f.revision,
          apps: ["app", "app-editor", "app-api"],
          attempted: true,
        });
        expect(f.calls.filter((call) => call.method === "ResumeActor")).toHaveLength(0);
        release.resolve();
        await starting;
        expect((await runtime.get(saved?.id ?? ""))?.revision).toBe(f.revision);
        expect(f.calls.filter((call) => call.method === "CreateActor")).toHaveLength(1);
      } finally {
        release.resolve();
        await starting?.catch(() => {});
        await f.dispose();
      }
    },
    60_000,
  );

  test("native Staging refuses missing App declaration before retaining a Preview or making external creates", async () => {
    const f = await nativeRuntimeFixture("personal", false);
    try {
      await expect(f.controller().ensureStaging(f.projectID, f.userID)).rejects.toThrow(
        ".kabiro/system.json",
      );
      expect(
        await f.database
          .client`SELECT id FROM kabiro.project WHERE id=${f.projectID} AND staging_preview IS NOT NULL`,
      ).toHaveLength(0);
      expect(f.calls.filter((call) => call.method.startsWith("Create"))).toHaveLength(0);
    } finally {
      await f.dispose();
    }
  }, 60_000);

  test("native terminal bootstrap failure supersedes an earlier uncertain observation and is not revived by reconnect", async () => {
    const f = await nativeRuntimeFixture();
    try {
      const runtime = f.controller(),
        attempt = await runtime.start(f.projectID, f.userID);
      if (!attempt) throw Error("Owned native Runtime missing");
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET failure='Owned lost observation' WHERE id=${attempt.id}`;
      const cause = "Dev Container build failed: actual native bootstrap cause";
      await runtime.status(attempt.id, "failed", cause);
      expect(await runtime.get(attempt.id)).toMatchObject({ state: "failed", failure: cause });
      const dispatched = f.calls.filter((call) =>
        ["CreateActor", "ResumeActor"].includes(call.method),
      ).length;
      await runtime.status(attempt.id, "reconnecting", "Still observing original Actor");
      expect(await runtime.get(attempt.id)).toMatchObject({ state: "failed", failure: cause });
      expect(
        f.calls.filter((call) => ["CreateActor", "ResumeActor"].includes(call.method)),
      ).toHaveLength(dispatched);
    } finally {
      await f.dispose();
    }
  }, 60_000);
});

describe("native published App origins", () => {
  for (const recovered of [false, true])
    test.each(["personal", "ticket", "staging"] as const)(
      `native ${recovered ? "lost-reply continuation" : "startup"} freezes published App origins for %s`,
      async (kind) => {
        const f = await nativeRuntimeFixture(kind === "ticket" ? "ticket" : "personal");
        const previous = process.env["KABIRO_BASE_URL"];
        try {
          const start = (runtime: ReturnType<typeof f.controller>) =>
            kind === "personal"
              ? runtime.start(f.projectID, f.userID)
              : kind === "ticket"
                ? runtime.startPersisted(f.changeID, f.userID)
                : runtime.ensureStaging(f.projectID, f.userID);
          process.env["KABIRO_BASE_URL"] = "https://irrelevant-browser.example";
          if (recovered) {
            f.loseNext("CreateAtespace");
            await expect(start(f.controller())).rejects.toThrow("Owned lost native reply");
            process.env["KABIRO_BASE_URL"] = "https://changed-browser.example";
          }
          const runtime = f.controller();
          const attempt = await start(runtime);
          if (!attempt) throw Error("Owned native App runtime was not admitted");
          const template = z
            .object({
              containers: z.array(
                z.object({
                  env: z.array(z.object({ name: z.string(), value: z.string() })),
                }),
              ),
            })
            .parse(f.resources.get(`fa-${attempt.id.replaceAll("-", "")}`)?.get("ActorTemplate"));
          const encoded = template.containers
            .flatMap((container) => container.env)
            .find((env) => env.name === "KABIRO_SUBSTRATE_BOOTSTRAP")?.value;
          const bootstrap = z
            .object({
              assignment: z.object({
                runtimeAttemptId: z.string(),
                processes: z.array(
                  z.object({ name: z.string(), env: z.record(z.string(), z.string()).optional() }),
                ),
              }),
            })
            .parse(JSON.parse(encoded ?? "null"));
          const origin = `https://${new URL(f.configuration.connectorURL).host}`;
          const expected = {
            "4321": appRuntimeOrigin(origin, attempt.id, "app"),
            "3002": appRuntimeOrigin(origin, attempt.id, "app-editor"),
            "3001": appRuntimeOrigin(origin, attempt.id, "app-api"),
          };
          expect(bootstrap.assignment.runtimeAttemptId).toBe(attempt.id);
          for (const name of ["app", "app-editor", "app-api"])
            expect(
              bootstrap.assignment.processes.find((process) => process.name === name)?.env?.[
                "KABIRO_APP_ORIGINS"
              ],
            ).toBe(JSON.stringify(expected));
          for (const process of bootstrap.assignment.processes.filter(
            (process) => !process.name.startsWith("app"),
          ))
            expect(process.env?.["KABIRO_APP_ORIGINS"]).toBeUndefined();
          const creates = f.calls.filter((call) => call.method === "CreateActor").length;
          expect((await start(f.controller()))?.id).toBe(attempt.id);
          expect(f.calls.filter((call) => call.method === "CreateActor")).toHaveLength(creates);
          expect(f.calls.filter((call) => call.method === "ResumeActor")).toHaveLength(1);
          expect(
            await f.database.client`SELECT to_regclass('kabiro.runtime_artifact_intent') AS legacy`,
          ).toEqual(expect.arrayContaining([{ legacy: null }]));
        } finally {
          if (previous === undefined) delete process.env["KABIRO_BASE_URL"];
          else process.env["KABIRO_BASE_URL"] = previous;
          await f.dispose();
        }
      },
      60_000,
    );
});
