import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeIdentity, runtimeProjectParentBootstrapToken } from "#domain/runtime";
import { createForgejoClient } from "#forge/forge";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createTicketTrashController } from "../../apps/kabiro/src/coding/change/trash";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { readRepositoryFileAtRevision } from "../../apps/kabiro/src/coding/runtime/git-http";
import {
  authorizeRuntimeSourceIn,
  substrateVerificationAuthorityIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
} from "../../apps/kabiro/src/coding/runtime/substrate-authority";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import {
  type SqlExecutor,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { nativeProjectDefinition, nativeProjectTemplate } from "../fixtures/native-project";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { createMockSubstrateStore, substrateFixture, withEnv } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

const seedCommittedSession = (
  sql: SqlExecutor,
  changeID: string,
  attemptID: string,
  userID: string,
  sessionID: string,
) =>
  sql`UPDATE kabiro.change SET state='active',session_runtime_attempt_id=${attemptID},opencode_session_id=${sessionID},session_state='committed',session_created_by=${userID},session_updated_at=now(),meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text, 'sessionCreatedAt', now()::text) WHERE id=${changeID}`;

test(
  "native Verification provisions isolated Actor, handles capacity retry, preserves workloadImage on upgrade, and cleans up on stop",
  () =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const sql = f.database.client;
        const directory = await mkdtemp(join(tmpdir(), "native-verification-"));
        const repo = join(directory, "repository");
        await Bun.$`git init -b main ${repo}`.quiet();
        await mkdir(join(repo, ".kabiro"));
        const commitTemplate = async (content: string, message: string) => {
          await writeFile(join(repo, nativeProjectTemplate.path), content);
          await Bun.$`git -C ${repo} add .`.quiet();
          await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m ${message}`.quiet();
          return (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
        };
        const revision = await commitTemplate(nativeProjectTemplate.content, "initial");
        const distinctContent = `${nativeProjectTemplate.content}\n`;
        const distinctTemplate = {
          ...nativeProjectTemplate,
          content: distinctContent,
          sha256: createHash("sha256").update(distinctContent).digest("hex"),
        };
        const distinctRevision = await commitTemplate(distinctContent, "distinct");

        const ca = join(directory, "ca.pem");
        await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n");
        const registryCA =
          "-----BEGIN CERTIFICATE-----\nowned-extra-registry-ca\n-----END CERTIFICATE-----\n";
        const registryCAFile = join(directory, "registry-ca.pem");
        await writeFile(registryCAFile, registryCA);

        let verificationID = uid();
        const attemptID = runtimeIdentity(verificationID, 1).attemptID;
        let provisioningAttemptID = attemptID;
        try {
          await withMockHttpServer(
            async (request) => {
              const url = new URL(request.url);
              const path = url.pathname.slice("/api/v1/repos/owned/native-verification/".length);
              const tree = path.startsWith("git/trees/");
              const ref = tree
                ? path.slice("git/trees/".length)
                : (url.searchParams.get("ref") ?? "");
              if (path === "contents/.kabiro/system.json")
                return new Response(null, { status: 404 });
              const sha = (
                await Bun.$`git -C ${repo} rev-parse ${`${ref}:${nativeProjectTemplate.path}`}`.text()
              ).trim();
              if (tree)
                return Response.json({
                  tree: [{ path: nativeProjectTemplate.path, type: "blob", sha }],
                });
              const content = await readRepositoryFileAtRevision(
                `file://${repo}`,
                ref,
                nativeProjectTemplate.path,
              );
              return Response.json({
                content: Buffer.from(content).toString("base64"),
                encoding: "base64",
                sha,
              });
            },
            ({ url: forgeOrigin }) =>
              withEnv(
                {
                  KABIRO_FORGEJO_API_URL: `${forgeOrigin}/api/v1/`,
                  KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
                  KABIRO_FORGEJO_OWNER: "owned",
                  KABIRO_REGISTRY_CA_FILE: registryCAFile,
                },
                async () => {
                  const repository = `${forgeOrigin}/owned/native-verification.git`;
                  const configuration: SubstrateInstallationConfiguration = {
                    deployment: "owned-test",
                    database: f.config.database,
                    connection: f.config.connection,
                    provisioner: { ...f.config.connection, tokenFile: "/owner-token" },
                    editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
                    connectorURL: f.config.connectorURL,
                    kabiroCAFile: ca,
                    workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
                    resources: { cpuMilli: 2000, memoryMiB: 4096 },
                    profile: f.config.profile,
                    runtime: f.config.runtime,
                    workerSelector: {
                      "kabiro.runtime/profile": f.config.profile,
                      "kabiro.dev/deployment": "owned",
                    },
                    egressHosts: ["git.native.test"],
                  };

                  const deletedActors: Array<{
                    atespace: string;
                    name: string;
                    uid: string;
                    version: string;
                  }> = [];
                  let rejectInitialResume = true;
                  const store = createMockSubstrateStore(f.config.runtime, {
                    deletedActors,
                    onResume: () => {
                      if (rejectInitialResume) {
                        rejectInitialResume = false;
                        throw new SubstrateRPCError(
                          "ResourceExhausted",
                          "no worker has room for the actor",
                        );
                      }
                      return undefined;
                    },
                  });
                  const controller = (selected: SubstrateInstallationConfiguration) =>
                    createRuntimeController(f.database, f.hub, "owned-native-secret", {
                      configuration: selected,
                      call: store.call,
                      provisionerCall: store.call,
                      forge: envForgejoClient(),
                    });

                  let runtime = controller(configuration);
                  await sql`UPDATE kabiro.change SET state='active',head_sha=${revision} WHERE id=${f.changeID}`;
                  await sql`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
                  await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
                  VALUES(${verificationID},${f.changeID},${revision},1,1,${f.userID},
                    ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-private-runner-token", runnerJobHandle: "owned-exact-job" })}::jsonb)`;

                  await expect(runtime.startVerification(verificationID, uid())).rejects.toThrow();
                  expect(store.creates.size).toBe(0);

                  await expect(runtime.startVerification(verificationID, f.userID)).rejects.toThrow(
                    "no worker has room for the actor",
                  );
                  const [started, coalesced] = await Promise.all([
                    runtime.startVerification(verificationID, f.userID),
                    runtime.startVerification(verificationID, f.userID),
                  ]);
                  expect(coalesced?.id).toBe(attemptID);
                  expect(started).toMatchObject({
                    id: attemptID,
                    state: "starting",
                    revision,
                    workspaceId: null,
                    changeId: null,
                    native: { state: "ACTOR_STATE_RUNNING", portable: false },
                  });

                  const readSource = (id = attemptID) =>
                    sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, id));
                  expect(
                    await sql.begin((tx) => substrateVerificationPrincipalIn(tx, attemptID)),
                  ).toBe(f.userID);
                  expect(await readSource()).toBe(repository);
                  for (const kind of ["Atespace", "AtespaceAccessPolicy", "ActorTemplate", "Actor"])
                    expect(store.creates.get(kind)).toBe(1);

                  const projectSpace = store.bucket(`proj-${f.projectID.replaceAll("-", "")}`);
                  const [gen1Row] = await sql<{ actorUID: string; templateName: string }[]>`
                  SELECT actor_uid AS "actorUID", provision_resources#>>'{template,value,metadata,name}' AS "templateName"
                  FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
                  const template = projectSpace.get(`ActorTemplate:${gen1Row?.templateName}`) as {
                    containers: { env: { value: string }[] }[];
                  };
                  const templateBootstrap = JSON.parse(
                    template.containers[0]?.env[0]?.value ?? "null",
                  );
                  const kabiroCA = await Bun.file(configuration.kabiroCAFile ?? "").text();
                  expect(templateBootstrap.version).toBe(2);
                  expect(templateBootstrap.kabiroCA).toBe(`${kabiroCA.trimEnd()}\n${registryCA}`);
                  expect(JSON.stringify(template)).not.toContain("owned-private-runner-token");
                  const bootstrapRes = await createRuntimeBootstrapEndpoint(
                    f.database,
                    "owned-native-secret",
                  )(
                    new Request("https://kabiro.test/internal/runtime-bootstrap", {
                      headers: {
                        authorization: `Bearer ${runtimeProjectParentBootstrapToken("owned-native-secret", f.projectID)}`,
                        "X-Kabiro-Project-ID": f.projectID,
                        "X-Kabiro-Runtime-Actor-UID": gen1Row?.actorUID ?? "",
                      },
                    }),
                  );
                  expect(bootstrapRes.status).toBe(200);
                  const bootstrap = await bootstrapRes.json();
                  expect(bootstrap.assignment.revision).toBe(revision);
                  expect(bootstrap.assignment.processes[0].env.KABIRO_RUNNER_HANDLE).toBe(
                    "owned-exact-job",
                  );
                  const [persisted] =
                    await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE verification_id=${verificationID} AND isolated_kind='verification'`;
                  expect(JSON.stringify(persisted)).not.toContain("owned-private-runner-token");

                  f.hub.ready = () => true;
                  await runtime.status(attemptID, "ready");
                  expect((await runtime.get(attemptID))?.state).toBe("ready");
                  await expect(readSource()).rejects.toThrow("Verification Source grant required");

                  const upgradedImage = `registry.test/native@sha256:${"b".repeat(64)}`;
                  runtime = controller({
                    ...configuration,
                    workloadImage: upgradedImage,
                    resources: { cpuMilli: 3000, memoryMiB: 6144 },
                  });
                  expect((await runtime.startVerification(verificationID, f.userID))?.id).toBe(
                    attemptID,
                  );
                  expect(store.creates.get("Actor")).toBe(1);

                  expect((await runtime.stop(attemptID))?.state).toBe("stopped");
                  expect(deletedActors).toHaveLength(1);
                  await expect(
                    sql.begin((tx) => substrateVerificationPrincipalIn(tx, attemptID)),
                  ).rejects.toThrow("Verification principal is unavailable");

                  await sql`UPDATE kabiro.verification SET state='pending',runtime_attempt_id=NULL,meta=meta||jsonb_build_object('runnerUuid',${uid()}::text,'runnerToken','owned-successor-token','retryablePredecessorAttemptId',${attemptID}::text) WHERE id=${verificationID}`;
                  const successorID = runtimeIdentity(verificationID, 2).attemptID;
                  provisioningAttemptID = successorID;
                  expect(await runtime.startVerification(verificationID, f.userID)).toMatchObject({
                    id: successorID,
                    state: "starting",
                    generation: "2",
                    revision,
                  });
                  const [gen2Row] = await sql<{ templateName: string }[]>`
                  SELECT provision_resources#>>'{template,value,metadata,name}' AS "templateName"
                  FROM kabiro.runtime_attempt WHERE id=${successorID}`;
                  const successorTemplate = projectSpace.get(
                    `ActorTemplate:${gen2Row?.templateName}`,
                  ) as { containers: { name: string; image: string }[] };
                  expect(
                    successorTemplate.containers.map(({ name, image }) => ({ name, image })),
                  ).toEqual([
                    { name: "kabiro-control", image: upgradedImage },
                    ...nativeProjectDefinition.containers.map(({ name, image }) => ({
                      name,
                      image,
                    })),
                  ]);
                  expect((await runtime.stop(successorID))?.state).toBe("stopped");
                  expect(deletedActors).toHaveLength(2);

                  await sql`UPDATE kabiro.verification SET state='cancelled',completed_at=now() WHERE id=${verificationID}`;
                  await sql`UPDATE kabiro.change SET head_sha=${distinctRevision} WHERE id=${f.changeID}`;
                  verificationID = uid();
                  provisioningAttemptID = runtimeIdentity(verificationID, 1).attemptID;
                  await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
                  VALUES(${verificationID},${f.changeID},${distinctRevision},2,102,${f.userID},
                    ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-distinct-runner-token", runnerJobHandle: "owned-distinct-job" })}::jsonb)`;
                  runtime = controller(configuration);
                  expect((await runtime.startVerification(verificationID, f.userID))?.id).toBe(
                    provisioningAttemptID,
                  );
                  const [distinctProvision] =
                    await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE id=${provisioningAttemptID}`;
                  expect(distinctProvision?.["intent"].projectTemplate).toEqual(distinctTemplate);
                  expect(distinctProvision?.["intent"].sourceTag).toBeUndefined();

                  const checkGrant = () =>
                    sql.begin((tx) =>
                      substrateVerificationGrantIn(
                        tx,
                        f.projectID,
                        verificationID,
                        provisioningAttemptID,
                        f.userID,
                      ),
                    );
                  await checkGrant();
                  for (const [label, patch] of [
                    [
                      "rejected-template",
                      () =>
                        sql`UPDATE kabiro.runtime_attempt SET provision_resources = jsonb_set(provision_resources, '{template,rejected}', 'true'::jsonb) WHERE id=${provisioningAttemptID}`,
                    ],
                    [
                      "mismatched-jobHandle",
                      () =>
                        sql`UPDATE kabiro.runtime_attempt SET provision_intent = jsonb_set(provision_intent, '{jobHandle}', '"tampered-job"'::jsonb) WHERE id=${provisioningAttemptID}`,
                    ],
                    [
                      "mismatched-projectID",
                      () =>
                        sql`UPDATE kabiro.runtime_attempt SET provision_intent = jsonb_set(provision_intent, '{configuration,projectID}', ${JSON.stringify(uid())}::jsonb) WHERE id=${provisioningAttemptID}`,
                    ],
                  ] as const) {
                    const [snapshot] = await sql<{ intent: unknown; resources: unknown }[]>`
                    SELECT provision_intent AS intent, provision_resources AS resources
                    FROM kabiro.runtime_attempt WHERE id=${provisioningAttemptID}`;
                    await patch();
                    await expect(checkGrant(), label).rejects.toThrow(
                      "Confirmed native Verification provisioning is required",
                    );
                    await sql`UPDATE kabiro.runtime_attempt
                    SET provision_intent=${JSON.stringify(snapshot?.intent)}::jsonb,
                        provision_resources=${JSON.stringify(snapshot?.resources)}::jsonb
                    WHERE id=${provisioningAttemptID}`;
                  }

                  expect((await runtime.stop(provisioningAttemptID))?.state).toBe("stopped");
                },
              ),
          );
        } finally {
          f.hub.revoke(attemptID);
          f.hub.revoke(provisioningAttemptID);
          await rm(directory, { recursive: true, force: true });
        }
      },
    ),
  120_000,
);

test.each([
  ...[
    { boundary: "workflow", failedRevocation: false },
    { boundary: "action run", failedRevocation: false },
    { boundary: "runner registration", failedRevocation: false },
    { boundary: "runner registration", failedRevocation: true },
  ].map((item) => ({ ...item, trash: false })),
  ...["workflow", "action run", "runner registration"].map((boundary) => ({
    boundary,
    failedRevocation: false,
    trash: true,
  })),
])(
  "cancellation during $boundary, failed revocation=$failedRevocation, trash=$trash",
  ({ boundary, failedRevocation, trash }) =>
    withOwnedResource(
      () => nativeRuntimeFixture("ticket"),
      async (owned) => {
        const { database } = owned;
        const sql = database.client;
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let held = false;
        const hold = async (at: typeof boundary) => {
          if (boundary !== at || held) return;
          held = true;
          entered.resolve();
          await release.promise;
        };
        let starts = 0;
        let registrations = 0;
        const removed: number[] = [];
        const stopped: string[] = [];
        let reconciliation: Promise<void> | undefined;
        let trashController: ReturnType<typeof createTicketTrashController> | undefined;
        try {
          const other = await fixture(undefined, undefined, database);
          const native = owned.controller();
          const [coding, personal, staging] = [
            await native.startPersisted(owned.changeID, owned.userID),
            await native.start(owned.projectID, owned.userID),
            await native.ensureStaging(owned.projectID, owned.userID),
          ];
          if (!coding || !personal || !staging)
            throw Error("Owned native cancellation controls missing");
          await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id IN (${coding.id},${personal.id},${staging.id})`;
          await seedCommittedSession(
            sql,
            owned.changeID,
            coding.id,
            owned.userID,
            "ses_owned_cancellation",
          );
          const commitSHA = "d".repeat(40);
          await sql`UPDATE kabiro.change SET head_sha=${commitSHA}, failure=NULL, meta=meta || jsonb_build_object(
            'committedAt', now()::text, 'commitSource', 'agent',
            'pullRequest', jsonb_build_object(
              'id', ${uid()}::text, 'state', 'succeeded', 'repositoryOwner', 'owned', 'repositoryName', 'build',
              'baseBranch', 'main', 'headBranch', branch_name, 'commitSha', ${commitSHA}::text, 'firstHeadSha', ${commitSHA}::text,
              'title', 'Owned', 'body', '', 'number', 1, 'url', 'http://forge.invalid/pr/1', 'error', NULL::text,
              'createdBy', created_by::text, 'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
            )
          ) WHERE id=${owned.changeID}`;
          await sql`UPDATE kabiro.project SET repository_url='http://forge.invalid/owned/build.git' WHERE id=${owned.projectID}`;
          let rejectedRevocations = 0;
          const forge = {
            ...createForgejoClient({
              apiURL: "http://127.0.0.1:9/api/v1/",
              token: "owned-unused",
            }),
            getPullRequest: async () => ({
              number: 1,
              url: "http://forge.invalid/pr/1",
              headSha: commitSHA,
              merged: false,
              state: "open",
              baseBranch: "main",
              baseSha: owned.revision,
              headBranch: "kabiro/owned",
            }),
            getFile: async () => {
              await hold("workflow");
              return "owned protected workflow";
            },
            listActionRuns: async () => {
              await hold("action run");
              return [
                {
                  id: 1,
                  workflowID: "kabiro-verification.yml",
                  event: "pull_request",
                  status: "waiting",
                  commitSha: commitSHA,
                  url: "http://forge.invalid/run/1",
                },
              ];
            },
            registerEphemeralRunner: async () => {
              registrations += 1;
              await hold("runner registration");
              return { id: 17, uuid: uid(), token: "owned-ephemeral-token" };
            },
            deleteRunner: async (_repository: unknown, id: number) => {
              if (id === 17 && failedRevocation && rejectedRevocations++ === 0)
                throw new Error("Owned runner revocation response unavailable");
              removed.push(id);
            },
          };
          const stopAttempt = async (id: string) => {
            stopped.push(id);
            await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
            return null;
          };
          const delivery = createDeliveryController(
            database,
            {
              startVerification: async () => {
                starts += 1;
                return null;
              },
              startStagingReplacement: async () => null,
              pause: async () => {
                throw new Error("Verification cancellation must stop only isolated compute");
              },
              stop: stopAttempt,
            },
            {
              prompt: async () => {
                throw new Error("Cancelled work must not repair");
              },
            },
            async () => {},
            { client: forge, owner: "owned" },
          );
          reconciliation = delivery.reconcile(owned.changeID);
          await Promise.race([
            entered.promise,
            reconciliation.then(() => {
              throw Error(
                `Verification completed without reaching the controlled ${boundary} boundary`,
              );
            }),
          ]);
          if (trash) {
            trashController = createTicketTrashController(
              database,
              { stop: async (id) => void (await stopAttempt(id)) },
              { stop: createChangeAgentStop(database, owned.hub).persist },
              delivery,
            );
            await trashController.trash(owned.ticketID, owned.userID);
            await expect(trashController.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
              "stop confirmation",
            );
          } else {
            await sql`UPDATE kabiro.change SET state='cancelling',cancel_requested_at=now() WHERE id=${owned.changeID}`;
            await delivery.cancel(owned.changeID);
          }
          release.resolve();
          await reconciliation;
          if (trash) {
            await eventually(
              async () =>
                (
                  await sql`SELECT trash_stop_pending FROM kabiro.ticket WHERE id=${owned.ticketID}`
                )[0],
              (ticket) => ticket?.["trash_stop_pending"] === false,
              "Trash did not quiesce Verification",
            );
            if (!trashController) throw new Error("Trash controller missing");
            await trashController.restore(owned.ticketID, owned.userID, 2);
          }
          await delivery.reconcile(owned.changeID);
          const verifications = await sql<Array<{ state: string; runnerID: string | null }>>`
            SELECT state,meta->>'runnerId' AS "runnerID" FROM kabiro.verification WHERE change_id=${owned.changeID}`;
          expect(starts).toBe(0);
          expect(verifications.every((v) => v.state === "cancelled" && v.runnerID === null)).toBe(
            true,
          );
          expect(registrations).toBe(boundary === "runner registration" ? 1 : 0);
          if (registrations) expect(removed).toContain(17);
          const readState = async (id: string) =>
            (
              await sql<
                { state: string }[]
              >`SELECT state FROM kabiro.runtime_attempt WHERE id=${id}`
            )[0]?.state;
          expect(await readState(owned.attemptID)).toBe(trash ? "stopped" : "ready");
          for (const id of [other.attemptID, personal.id, staging.id]) {
            expect(await readState(id)).toBe("ready");
            expect(stopped).not.toContain(id);
          }
          const [preview] = await sql<{ id: string }[]>`
            SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id=${owned.projectID}`;
          expect(preview?.id).toBe(staging.id);
          if (boundary === "workflow") expect(verifications).toHaveLength(0);
        } finally {
          release.resolve();
          trashController?.close();
          await reconciliation?.catch(() => undefined);
        }
      },
    ),
  60_000,
);

test.each(["verification", "change", "trashed", "restored-stop"] as const)(
  "runtime admission rejects cancelled %s before creating resources",
  (cancelled) =>
    withOwnedResource(
      () => nativeRuntimeFixture("ticket"),
      async (owned) => {
        const { database } = owned;
        const sql = database.client;
        const runtime = owned.controller();
        await runtime.startPersisted(owned.changeID, owned.userID);
        const owner = process.env["KABIRO_FORGEJO_OWNER"];
        const forge =
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] ?? process.env["KABIRO_FORGEJO_API_URL"];
        if (!owner || !forge) throw new Error("Owned Verification Forge configuration is missing");
        const repository = new URL(
          `/${encodeURIComponent(owner)}/owned-cancelled-admission`,
          forge,
        );
        await sql`UPDATE kabiro.project SET repository_url=${repository.href} WHERE id=${owned.projectID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${owned.attemptID}`;
        await seedCommittedSession(
          sql,
          owned.changeID,
          owned.attemptID,
          owned.userID,
          "ses_owned_cancelled_admission",
        );
        const sources = [
          ...(await sql`SELECT id,source_branch,source_revision FROM kabiro.development_workspace ORDER BY id`),
        ];
        owned.calls.splice(0);
        const verificationID = uid();
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
          VALUES(${verificationID},${owned.changeID},${"d".repeat(40)},1,1,${owned.userID},
            ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-token", runnerJobHandle: "owned-exact-job" })}::jsonb)`;
        const authorized = await sql.begin((tx) =>
          substrateVerificationAuthorityIn(tx, owned.projectID, verificationID, owned.userID),
        );
        expect(authorized.revision).toBe("d".repeat(40));
        if (cancelled === "verification")
          await sql`UPDATE kabiro.verification SET state='cancelled',completed_at=now() WHERE id=${verificationID}`;
        else if (cancelled === "change")
          await sql`UPDATE kabiro.change SET state='cancelling',cancel_requested_at=now() WHERE id=${owned.changeID}`;
        else if (cancelled === "trashed")
          await sql`UPDATE kabiro.ticket SET trashed_at=now(),trashed_by=${owned.userID} WHERE id=${owned.ticketID}`;
        else await createChangeAgentStop(database, owned.hub).persist(owned.changeID);
        await expect(runtime.startVerification(verificationID, owned.userID)).rejects.toThrow(
          "Verification authority",
        );
        expect(
          await sql`SELECT id FROM kabiro.runtime_attempt WHERE verification_id=${verificationID}`,
        ).toHaveLength(0);
        expect(owned.calls).toHaveLength(0);
        expect([
          ...(await sql`SELECT id,source_branch,source_revision FROM kabiro.development_workspace ORDER BY id`),
        ]).toEqual(sources);
        expect(
          (await sql`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`)[0]?.[
            "state"
          ],
        ).toBe("ready");
      },
    ),
  60_000,
);
