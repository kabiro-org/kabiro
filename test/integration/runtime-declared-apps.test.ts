import { describe, expect, test } from "bun:test";
import { runtimeIdentity, runtimeProjectParentBootstrapToken } from "#domain/runtime";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { uid, withEnv, withOwnedResource } from "../fixtures/integration-helpers";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { recordUncreatedWorkspaceAttempt, substrateFixture } from "../fixtures/substrate";

type NativeFixture = Awaited<ReturnType<typeof nativeRuntimeFixture>>;
type NativeKind = "personal" | "ticket" | "staging";

const startNative = (kind: NativeKind, f: NativeFixture, runtime = f.controller()) =>
  kind === "personal"
    ? runtime.start(f.projectID, f.userID)
    : kind === "ticket"
      ? runtime.startPersisted(f.changeID, f.userID)
      : runtime.ensureStaging(f.projectID, f.userID);

describe("native declared Apps and bootstrap", () => {
  test.each(["personal", "ticket", "staging"] as const)(
    "native %s retains declared Apps before CreateActor and freezes published App origins across startup & lost-reply recovery",
    (kind) =>
      withOwnedResource(
        () => nativeRuntimeFixture(kind === "ticket" ? "ticket" : "personal"),
        async (f) => {
          const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          let starting: Promise<unknown> | undefined;
          await withEnv({ KABIRO_BASE_URL: "https://irrelevant-browser.example" }, async () => {
            try {
              f.loseNext("CreateAtespace");
              await expect(startNative(kind, f)).rejects.toThrow("Owned lost native reply");
              process.env["KABIRO_BASE_URL"] = "https://changed-browser.example";

              f.beforeCall(async (method) => {
                if (method === "CreateActor") {
                  entered.resolve();
                  await release.promise;
                }
              });
              const runtime = f.controller();
              starting = startNative(kind, f, runtime);
              void starting.catch(entered.reject);
              await entered.promise;

              const [saved] = await f.database.client<Record<string, unknown>[]>`
                SELECT id,state,revision,declared_apps AS apps,actor_name AS "actorName",actor_uid AS "actorUID"
                FROM kabiro.runtime_attempt WHERE project_id=${f.projectID} AND atespace IS NOT NULL`;
              expect(saved).toMatchObject({
                state: "starting",
                revision: f.revision,
                apps: ["app", "app-editor", "app-api"],
                actorName: expect.stringMatching(/^runtime-/),
                actorUID: null,
              });
              expect(f.calls.filter((c) => c.method === "ResumeActor")).toHaveLength(0);
              release.resolve();
              const attempt = (await starting) as { id: string } | null;
              if (!attempt) throw Error("Runtime was not admitted");

              // Bootstrap template & published App origins.
              const projectSpace = f.resources.get(`proj-${f.projectID.replaceAll("-", "")}`);
              const tpl = [...(projectSpace?.entries() ?? [])].find(([k]) =>
                k.startsWith("ActorTemplate:tpl-"),
              )?.[1] as {
                containers: Array<{ env: Array<{ name: string; value: string }> }>;
              };
              const encoded = tpl.containers
                .flatMap((c) => c.env)
                .find((e) => e.name === "KABIRO_SUBSTRATE_BOOTSTRAP")?.value;
              expect(JSON.parse(encoded ?? "null")).toMatchObject({
                version: 2,
                projectId: f.projectID,
              });
              expect(encoded).not.toContain("KABIRO_APP_ORIGINS");

              const [row] = await f.database.client<
                { actorUID: string }[]
              >`SELECT actor_uid AS "actorUID" FROM kabiro.runtime_attempt WHERE id=${attempt.id}`;
              const signingSecret = "owned-native-runtime-private-signing-secret-0123456789";
              const bootRes = await createRuntimeBootstrapEndpoint(
                f.database,
                signingSecret,
              )(
                new Request("https://kabiro.test/internal/runtime-bootstrap", {
                  headers: {
                    authorization: `Bearer ${runtimeProjectParentBootstrapToken(signingSecret, f.projectID)}`,
                    "X-Kabiro-Project-ID": f.projectID,
                    "X-Kabiro-Runtime-Actor-UID": row?.actorUID ?? "",
                  },
                }),
              );
              expect(bootRes.status).toBe(200);
              const boot = (await bootRes.json()) as {
                assignment: {
                  runtimeAttemptId: string;
                  processes: Array<{ name: string; env?: Record<string, string> }>;
                };
              };
              const origin = `https://${new URL(f.configuration.connectorURL).host}`;
              const expected = JSON.stringify({
                "4321": appRuntimeOrigin(origin, attempt.id, "app"),
                "3002": appRuntimeOrigin(origin, attempt.id, "app-editor"),
                "3001": appRuntimeOrigin(origin, attempt.id, "app-api"),
              });
              expect(boot.assignment.runtimeAttemptId).toBe(attempt.id);
              for (const name of ["app", "app-editor", "app-api"])
                expect(
                  boot.assignment.processes.find((p) => p.name === name)?.env?.[
                    "KABIRO_APP_ORIGINS"
                  ],
                ).toBe(expected);
              for (const proc of boot.assignment.processes.filter((p) => !p.name.startsWith("app")))
                expect(proc.env?.["KABIRO_APP_ORIGINS"]).toBeUndefined();

              expect((await startNative(kind, f))?.id).toBe(attempt.id);
              expect(f.calls.filter((c) => c.method === "CreateActor")).toHaveLength(1);
              expect(f.calls.filter((c) => c.method === "ResumeActor")).toHaveLength(1);
            } finally {
              release.resolve();
              await starting?.catch(() => {});
            }
          });
        },
      ),
    60_000,
  );

  test("Staging refuses missing system.json, terminal failure is not revived by reconnect, and uncreated fixture bindings are deterministic", async () => {
    await withOwnedResource(
      () => nativeRuntimeFixture("personal", false),
      async (f) => {
        await expect(f.controller().ensureStaging(f.projectID, f.userID)).rejects.toThrow(
          ".kabiro/system.json",
        );
        expect(
          await f.database
            .client`SELECT id FROM kabiro.project WHERE id=${f.projectID} AND staging_attempt_id IS NOT NULL`,
        ).toHaveLength(0);
        expect(f.calls.filter((c) => c.method.startsWith("Create"))).toHaveLength(0);

        const runtime = f.controller();
        const attempt = await runtime.start(f.projectID, f.userID);
        if (!attempt) throw Error("Runtime missing");
        await f.database
          .client`UPDATE kabiro.runtime_attempt SET failure='Lost observation' WHERE id=${attempt.id}`;
        const cause = "Dev Container build failed: actual native bootstrap cause";
        await runtime.status(attempt.id, "failed", cause);
        expect(await runtime.get(attempt.id)).toMatchObject({ state: "failed", failure: cause });
        const dispatched = f.calls.filter((c) =>
          ["CreateActor", "ResumeActor"].includes(c.method),
        ).length;
        await runtime.status(attempt.id, "reconnecting", "Still observing");
        expect(await runtime.get(attempt.id)).toMatchObject({ state: "failed", failure: cause });
        expect(
          f.calls.filter((c) => ["CreateActor", "ResumeActor"].includes(c.method)),
        ).toHaveLength(dispatched);
      },
    );

    await withOwnedResource(substrateFixture, async (f) => {
      const attemptID = await recordUncreatedWorkspaceAttempt(f.database, {
        workspaceID: f.workspaceID,
        generation: 1,
        createdBy: f.userID,
        connectorURL: "wss://owned.kabiro.invalid/internal/runtime-connect",
      });
      expect(attemptID).toBe(runtimeIdentity(f.workspaceID, 1).attemptID);
      const [saved] = await f.database.client`
        SELECT state,atespace,actor_uid,(spec#>>'{environment,version}')::float8 AS version
        FROM kabiro.runtime_attempt WHERE id=${attemptID} AND NULLIF(spec->'environment', 'null'::jsonb) IS NOT NULL`;
      expect(saved).toMatchObject({
        state: "ready",
        atespace: `proj-${f.projectID.replaceAll("-", "")}`,
        actor_uid: null,
        version: 0,
      });
      await expect(
        recordUncreatedWorkspaceAttempt(f.database, {
          workspaceID: uid(),
          generation: 1,
          createdBy: f.userID,
          connectorURL: "wss://owned.kabiro.invalid/internal/runtime-connect",
        }),
      ).rejects.toThrow("owned database and Workspace");
      expect(
        await f.database
          .client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`,
      ).toHaveLength(1);
    });
  }, 60_000);
});
