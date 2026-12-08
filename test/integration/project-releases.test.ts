import { expect, test } from "bun:test";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { releaseContract, releasePackageOwner } from "#domain/project/release";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime/identity";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import { freezeRuntimeEnvironment } from "../../apps/kabiro/src/coding/environments/runtime";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import type { ReleaseCredential } from "../../apps/kabiro/src/coding/releases/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

const uid = () => crypto.randomUUID();

const attemptPayload = (id: string, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    releaseId: id,
    commandId: id,
    ordinal: 1,
    dispatchIntendedAt: null,
    runId: null,
    runnerId: null,
    runnerUuid: null,
    runnerToken: null,
    jobHandle: null,
    runtimeAttemptId: null,
    cleanedAt: null,
    ...overrides,
  });

const mapSecrets = (store: Map<string, ReleaseCredential>, rejectConflict = false) => ({
  configured: true,
  read: async (key: string) => store.get(key),
  create: async (key: string, value: ReleaseCredential) => {
    if (rejectConflict && store.has(key)) throw new Error("CAS conflict");
    store.set(key, value);
  },
});

test("release recovery retains immutable intent, never depends on a consumer and never replays dispatch", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const userID = uid(),
    viewerID = uid(),
    projectID = uid(),
    releaseID = uid();
  const sha = "a".repeat(40);
  const signingKey = kabiroSigningSecret();
  const configuration = {
    KABIRO_FORGEJO_API_URL: "http://forgejo.internal:3000/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://forge.example",
    KABIRO_FORGEJO_OWNER: "kabiro",
  };
  const previous = new Map(Object.keys(configuration).map((k) => [k, process.env[k]]));
  let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  let unblock = () => {};
  let pendingCredentials: Promise<Response> | undefined;
  let pendingEnd: Promise<void> | undefined;
  let creates = 0,
    dispatches = 0,
    delivered = false;

  const makeController = (overrides: Partial<Parameters<typeof createReleaseController>[0]>) =>
    createReleaseController({
      database,
      signingKey: "owned-test-signing-key",
      secrets: {
        configured: false,
        read: async () => undefined,
        create: async () => {
          throw new Error("not configured");
        },
      },
      runtime: { startPublication: async () => {}, stop: async () => {} },
      forge: {} as ReturnType<typeof createForgejoClient>,
      publication: {} as ReturnType<typeof createForgejoReleases>,
      apiURL: "https://forge.example/api/v1/",
      publicURL: "https://forge.example",
      owner: "kabiro",
      ...overrides,
    });

  const insertAttempt = (id: string, state: string, overrides: Record<string, unknown> = {}) =>
    database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
      VALUES(${id},'releases.attempt','project_release',${id},${`releases.attempt:${id}`},
        ${`releases.attempt.ordinal:${id}:1`},${state},${attemptPayload(id, overrides)}::jsonb,${userID})`;

  const controller = makeController({
    apiURL: "http://forgejo.internal:3000/api/v1/",
    runtime: {
      startPublication: async () => {
        throw new Error("Source release must not start runtime");
      },
      stop: async () => {},
    },
    forge: {
      getDefaultBranch: async () => ({ headSha: sha }),
      listFiles: async () => [],
    } as unknown as ReturnType<typeof createForgejoClient>,
    publication: {
      configuredAccess: false,
      dispatch: async () => {
        dispatches++;
        throw new Error("not used by source releases");
      },
      ensureRelease: async (_repo: unknown, version: string, commit: string, body: string) => {
        expect(version).toBe("1.2.3");
        expect(commit).toBe(sha);
        expect(body).toContain(`kabiro-release:${releaseID}`);
        if (!delivered) {
          creates++;
          delivered = true;
          throw new Error("lost response after native creation");
        }
        return "https://forge.example/kabiro/project/releases/tag/v1.2.3";
      },
    } as unknown as ReturnType<typeof createForgejoReleases>,
  });

  try {
    Object.assign(process.env, configuration);
    for (const [id, role] of [
      [userID, "developer"],
      [viewerID, "product-contributor"],
    ] as const) {
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Release proof',${`${id}@kabiro.invalid`},true)`;
      await database.client`INSERT INTO kabiro.account_access(user_id) VALUES(${id}) ON CONFLICT DO NOTHING`;
      if (id === userID)
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectID},${`release-${projectID.slice(0, 8)}`},'Release proof','https://forge.example/kabiro/project.git','main','.kabiro/actor-template.json',${userID})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${projectID},${id},${role},${id === userID},${userID})`;
    }
    await database.client`UPDATE kabiro.project SET repository_url='http://forgejo.internal:3000/kabiro/project.git' WHERE id=${projectID}`;
    expect(await controller.view(userID, projectID)).toMatchObject({
      repositoryURL: "https://forge.example/kabiro/project.git",
      registryURL: "https://forge.example",
    });
    expect(
      (
        await database.client<
          { url: string }[]
        >`SELECT repository_url AS url FROM kabiro.project WHERE id=${projectID}`
      )[0]?.url,
    ).toBe("http://forgejo.internal:3000/kabiro/project.git");
    await database.client`UPDATE kabiro.project SET repository_url='https://forge.example/kabiro/project.git' WHERE id=${projectID}`;
    const publishInput = { commandID: uid(), version: "1.2.3", commitSHA: sha, notes: "" };
    await expect(controller.publish(viewerID, projectID, publishInput)).rejects.toThrow(
      "Developer",
    );
    await expect(
      controller.publish(userID, projectID, { ...publishInput, commandID: uid() }),
    ).rejects.toThrow("Staging");

    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by)
      VALUES(${releaseID},${projectID},${releaseID},'1.2.3',${sha},'approved notes',${userID})`;
    await insertAttempt(releaseID, "pending");
    await controller.reconcile(userID, projectID, releaseID);
    expect((await controller.view(userID, projectID)).releases[0]?.state).toBe("uncertain");
    await controller.recover();
    const result = await controller.view(userID, projectID);
    expect(result.releases[0]?.state).toBe("published");
    expect(result.lastVersion).toBe("1.2.3");
    expect(creates).toBe(1);
    expect(dispatches).toBe(0);
    await controller.recover();
    expect(creates).toBe(1);
    await expect(
      controller.createAccess(viewerID, projectID, {
        commandID: uid(),
        name: "denied",
        scope: "git",
      }),
    ).rejects.toThrow();

    const publicationID = uid();
    const identity = runtimeIdentity(publicationID, 1);
    const contract = releaseContract.parse({ schemaVersion: 1, images: ["web"] });
    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,workflow,contract,notes,state,created_by)
      VALUES(${publicationID},${projectID},${publicationID},'1.2.4',${sha},'.forgejo/workflows/kabiro-release.yml',${JSON.stringify(contract)}::text::jsonb,'admitted fixture','running',${userID})`;
    await database.client`INSERT INTO kabiro.project_environment(project_id,environment,version,manifest,secret_key,updated_by)
      VALUES(${projectID},'development',1,${JSON.stringify({ variables: [] })}::jsonb,'synthetic-development-secrets',${userID})`;
    await insertAttempt(publicationID, "running", {
      dispatchIntendedAt: new Date().toISOString(),
      runId: 71,
      runnerUuid: uid(),
      runnerToken: "owned-publication-runner-token",
      jobHandle: "owned-job-handle",
    });
    jobs = await nativeJobsFixture(database, projectID);
    const execution = jobs;
    expect(await execution.startPublication(publicationID, userID)).toBe(identity.attemptID);
    const [bound] = await database.client`
      SELECT provision.owner_id,provision.intent->'environment' AS environment,
        provision.intent->>'jobHandle' AS job, attempt.actor_uid IS NOT NULL AS actor
      FROM kabiro.substrate_provision provision JOIN kabiro.runtime_attempt attempt ON attempt.id=provision.runtime_attempt_id
      WHERE provision.kind IN ('staging','publication') AND provision.runtime_attempt_id=${identity.attemptID}`;
    expect(bound).toEqual({
      owner_id: publicationID,
      environment: { environment: "development", version: 0, secretKey: null },
      job: "owned-job-handle",
      actor: true,
    });
    expect(
      await database.client.begin((sql) => freezeRuntimeEnvironment(sql, identity.attemptID)),
    ).toEqual({
      environment: "development",
      version: 0,
      secretKey: null,
    });

    const atGate = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    unblock = () => gate.resolve();
    let issued = 0,
      revoked = 0,
      cleanupAvailable = false;
    const store = new Map<string, ReleaseCredential>();
    const makeRun = (
      id: number,
      releaseId: string,
      version: string,
      status: string,
      index_in_repo: number,
    ) => ({
      id,
      index_in_repo,
      commit_sha: sha,
      event: "workflow_dispatch",
      workflow_id: "kabiro-release.yml",
      status,
      html_url: "https://forge.example/owned",
      trigger_user: { login: "kabiro" },
      event_payload: JSON.stringify({
        inputs: {
          kabiro_release_id: releaseId,
          version,
          package_owner: releasePackageOwner(projectID),
        },
      }),
    });
    const controlled = makeController({
      signingKey,
      secrets: mapSecrets(store, true),
      runtime: {
        startPublication: async () => {
          throw Error("Credential vending and End cannot commission another native publication");
        },
        stop: async (id) => {
          if (!cleanupAvailable) throw Error("Owned native publication cleanup is unavailable");
          await execution.stop(id);
        },
      },
      publication: {
        configuredAccess: true,
        run: async () => makeRun(71, publicationID, "1.2.4", "running", 7),
        attestTask: async () => {
          atGate.resolve();
          await gate.promise;
          return true;
        },
        versionExists: async () => false,
        ensureMachine: async () => 1,
        packageGrant: async () => {},
        issueToken: async () => ({ id: ++issued, sha1: "synthetic-publication-token" }),
        revokeMachine: async () => {
          revoked++;
        },
      } as unknown as ReturnType<typeof createForgejoReleases>,
    });

    const credReq = () =>
      new Request(`https://kabiro.example/internal/releases/${publicationID}/credentials`, {
        method: "POST",
        headers: { authorization: `Bearer ${runtimePublicationToken(signingKey, publicationID)}` },
      });
    const vending = controlled.credentials(credReq(), publicationID);
    pendingCredentials = vending;
    await atGate.promise;
    const ending = controlled.end(userID, projectID, publicationID);
    pendingEnd = ending;
    await Bun.sleep(25);
    expect(
      (
        await database.client`SELECT ended_at FROM kabiro.project_release WHERE id=${publicationID}`
      )[0]?.["ended_at"],
    ).toBeNull();
    unblock();
    const response = await vending;
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("password");
    await expect(ending).rejects.toThrow("Owned native publication cleanup is unavailable");
    expect(issued).toBe(1);
    const [unsettled] = await database.client`SELECT release.ended_at IS NOT NULL AS ended,
      attempt.completed_at IS NOT NULL AS cleaned,runtime.deleted_at IS NOT NULL AS deleted
      FROM kabiro.project_release release
      JOIN kabiro.operation attempt ON attempt.kind='releases.attempt' AND attempt.scope_type='project_release' AND attempt.scope_id=release.id::text
      JOIN kabiro.runtime_attempt runtime ON runtime.id::text=attempt.payload->>'runtimeAttemptId'
      WHERE release.id=${publicationID}`;
    expect(unsettled).toEqual({ ended: true, cleaned: false, deleted: false });
    expect(
      (
        await controlled.credentials(
          new Request(credReq(), { headers: { authorization: `Bearer ${"é".repeat(43)}` } }),
          publicationID,
        )
      ).status,
    ).toBe(403);
    expect(revoked).toBe(1);
    expect((await controlled.credentials(credReq(), publicationID)).status).toBe(409);
    expect(issued).toBe(1);
    cleanupAvailable = true;
    await controlled.recover();
    expect(revoked).toBe(1);
    expect(
      (
        await database.client`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${identity.attemptID}`
      )[0],
    ).toEqual({
      confirmed: true,
    });
    expect(
      await database.client`SELECT id FROM kabiro.operation WHERE id=${publicationID} AND kind='releases.attempt' AND completed_at IS NOT NULL`,
    ).toHaveLength(1);
    expect(execution.calls.filter((c) => c.method === "CreateActor")).toHaveLength(1);
    expect(execution.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);

    const artifactID = uid(),
      grantID = uid();
    const artifactContract = releaseContract.parse({
      schemaVersion: 1,
      files: [{ name: "client", filename: "client.txt" }],
    });
    const digest = `sha256:${"e".repeat(64)}`;
    const artifactRun = makeRun(72, artifactID, "1.2.5", "success", 8);
    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,workflow,contract,notes,created_by)
      VALUES(${artifactID},${projectID},${artifactID},'1.2.5',${sha},'.forgejo/workflows/kabiro-release.yml',${JSON.stringify(artifactContract)}::text::jsonb,'admitted artifact recovery',${userID})`;
    await insertAttempt(artifactID, "pending");
    await database.client`INSERT INTO kabiro.release_access_grant(id,project_id,active_key,state,payload,created_by)
      VALUES(${grantID},${projectID},${`releases.access.publish:${artifactID}`},'active',
        ${JSON.stringify({
          id: grantID,
          projectId: projectID,
          commandId: grantID,
          name: "retained publisher",
          scope: "publish",
          username: `fr-${grantID}`,
          secretKey: `release-access/${projectID}/${grantID}`,
          createdBy: userID,
          releaseId: artifactID,
          revokedAt: null,
          tokenId: null,
          replacesId: null,
        })}::jsonb,${userID})`;
    store.set(`release-publish/${projectID}/${grantID}`, {
      username: `fr-${grantID}`,
      password: "synthetic-password",
      token: "synthetic-package-token",
    });
    let artifactDispatches = 0,
      nativeCreates = 0,
      createdRelease = false;
    const artifactRecovery = makeController({
      signingKey: "owned-artifact-key",
      secrets: mapSecrets(store),
      runtime: {
        startPublication: async () => {
          throw new Error("Must not replay the completed run");
        },
        stop: async () => {},
      },
      publication: {
        configuredAccess: true,
        protectReleaseTags: async () => {},
        dispatch: async () => {
          artifactDispatches++;
          throw new Error("Lost native dispatch response");
        },
        runs: async () => [
          { ...artifactRun, id: 90, trigger_user: { login: "another-human" } },
          artifactRun,
        ],
        run: async () => artifactRun,
        genericFile: async () => digest,
        ensureRelease: async (_repo: unknown, _version: string, _sha: string, body: string) => {
          expect(body).toContain(digest);
          if (!createdRelease) {
            createdRelease = true;
            nativeCreates++;
            throw new Error("Lost final native response");
          }
          return "https://forge.example/releases/v1.2.5";
        },
        revokeMachine: async () => {},
      } as unknown as ReturnType<typeof createForgejoReleases>,
    });
    await artifactRecovery.reconcile(userID, projectID, artifactID);
    expect(
      (await database.client`SELECT state FROM kabiro.project_release WHERE id=${artifactID}`)[0]?.[
        "state"
      ],
    ).toBe("uncertain");
    await artifactRecovery.reconcile(userID, projectID, artifactID);
    expect(
      (
        await database.client`SELECT state,failure,artifacts FROM kabiro.project_release WHERE id=${artifactID}`
      )[0],
    ).toMatchObject({
      state: "uncertain",
      failure:
        "Publication outcome needs reconciliation. Existing artifacts have not been rolled back.",
      artifacts: [{ kind: "file", name: "client", filename: "client.txt", digest }],
    });
    await artifactRecovery.reconcile(userID, projectID, artifactID);
    expect(
      (await database.client`SELECT state FROM kabiro.project_release WHERE id=${artifactID}`)[0]?.[
        "state"
      ],
    ).toBe("published");
    expect(artifactDispatches).toBe(1);
    expect(nativeCreates).toBe(1);

    const accessStore = new Map<string, ReleaseCredential>();
    let readTokens = 0;
    const removed: string[] = [];
    const accessController = makeController({
      signingKey: "owned-read-access-key",
      secrets: mapSecrets(accessStore),
      publication: {
        configuredAccess: true,
        ensureMachine: async () => 1,
        gitGrant: async (_repo: unknown, username: string) => {
          expect(username).toMatch(/^fr-/);
        },
        issueToken: async (_repo: unknown, _u: string, _p: string, scope: string) => {
          expect(scope).toBe("git");
          return { id: ++readTokens, sha1: `synthetic-read-token-${readTokens}` };
        },
        revokeMachine: async (_repo: unknown, _owner: string, username: string) => {
          removed.push(username);
        },
      } as unknown as ReturnType<typeof createForgejoReleases>,
    });
    const readID = uid(),
      rotationID = uid();
    const readInput = { commandID: readID, name: "External Git reader", scope: "git" as const };
    expect((await accessController.createAccess(userID, projectID, readInput)).token).toBe(
      "synthetic-read-token-1",
    );
    expect((await accessController.createAccess(userID, projectID, readInput)).token).toBeNull();
    expect([...accessStore.values()].every((s) => !s.token)).toBe(true);
    await expect(
      accessController.createAccess(userID, projectID, { ...readInput, scope: "packages" }),
    ).rejects.toThrow("identity");
    expect((await accessController.rotateAccess(userID, projectID, readID, rotationID)).token).toBe(
      "synthetic-read-token-2",
    );
    expect(removed).toHaveLength(1);
    expect(
      (await accessController.rotateAccess(userID, projectID, readID, rotationID)).token,
    ).toBeNull();
    await accessController.revokeAccess(userID, projectID, rotationID);
    await accessController.revokeAccess(userID, projectID, rotationID);
    expect(readTokens).toBe(2);
    expect(removed).toHaveLength(2);
  } finally {
    unblock();
    await Promise.allSettled([pendingCredentials, pendingEnd]);
    try {
      await jobs?.close();
      await database.client.end();
      await fixture.dispose();
    } finally {
      for (const [k, v] of previous)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  }
}, 60_000);
