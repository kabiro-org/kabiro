import { describe, expect, test } from "bun:test";
import { type createDatabase, drizzleTransaction } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import { verificationReceipt } from "../../../../test/fixtures/verification";
import { createDeliveryController } from "./controller";

function fixture(delivered = false, repair = false, superseded = false, protectedBranch = false) {
  const baseSHA = "a".repeat(40);
  const commitSHA = "b".repeat(40);
  let state = delivered ? "delivered" : "active";
  let mergeState = "ambiguous";
  let cleanupError: string | null = "Delivery cleanup pending";
  let mergeCalls = 0;
  let stopCalls = 0;
  let failStop = false;
  let failPause = false;
  let defaultHead = commitSHA;
  let failMergePersistence = false;
  let sessionState = "committed";
  let rejectPrompt = false;
  let promptCalls = 0;
  let repairAcknowledged = false;
  let actionStatus = "failure";
  let diagnosisKind = "check-failed";
  let recordedDiagnosis: unknown;
  let supersededState = "runner-starting";
  let supersededRunner = "42";
  let supersededStopped = false;
  const stoppedAttempts: string[] = [];
  const pausedAttempts: string[] = [];
  const deletedRunners: number[] = [];
  const retiredBranches: string[] = [];
  const verificationID = crypto.randomUUID();
  const repairCommands: Array<{ id: string; repair: boolean | undefined }> = [];
  const client = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join("?");
      if (query.includes("FOR UPDATE OF change,ticket"))
        return [{ projectID: "project", available: state === "active" }];
      if (query.includes("FROM kabiro.change_writer WHERE"))
        return [
          {
            state: "unassigned",
            epoch: "1",
            userID: null,
            turnID: null,
            fenceAttemptID: null,
            fenceRequired: false,
            requestedBy: null,
            requestID: null,
            handoffKind: "takeover",
          },
        ];
      if (query.includes("commit_sha <>")) {
        if (
          !superseded ||
          (supersededState === "cancelled" && !supersededRunner && supersededStopped)
        )
          return [];
        expect(values).toContain(commitSHA);
        supersededState = "cancelled";
        return [
          {
            id: "old-verification",
            runtimeAttemptID: "old-verification-runtime",
            runnerID: supersededRunner || null,
          },
        ];
      }
      if (query.includes("UPDATE kabiro.verification SET runner_id = NULL")) supersededRunner = "";
      if (query.includes("SELECT state,stop_intended_at IS NOT NULL AS stopping")) {
        expect(values).toEqual(["old-verification-runtime"]);
        return [{ state: supersededStopped ? "stopped" : "ready", stopping: false }];
      }
      if (query.includes("AS active")) return [{ active: state === "active" }];
      if (
        query.includes("UPDATE kabiro.verification SET state") &&
        query.includes("RETURNING diagnosis")
      ) {
        const encoded = values.find(
          (value) => typeof value === "string" && value.startsWith('{"kind":'),
        );
        recordedDiagnosis = encoded ? JSON.parse(String(encoded)) : null;
        return [{ diagnosis: recordedDiagnosis }];
      }
      if (query.includes("ticket.title, ticket.description"))
        return [
          {
            id: "change",
            projectID: "project",
            ticketID: "ticket",
            title: "Ticket",
            description: "",
            branchName: "factory/change",
            baseSHA,
            state,
            userID: "user",
            repositoryURL: "http://forge/factory/repo.git",
            defaultBranch: "main",
            commitSHA,
            runtimeAttemptID: "ticket-runtime",
          },
        ];
      if (query.includes("FROM kabiro.operation") && values.includes("delivery.pull_request"))
        return [{ id: "pr", state: "succeeded", number: "1", url: "http://forge/pr/1" }];
      if (query.includes("FROM kabiro.operation") && values.includes("delivery.merge"))
        return [{ id: "merge", state: mergeState, commitSHA, baseSHA, pullRequestNumber: "1" }];
      if (query.includes("SELECT EXISTS(")) return [{ exists: !repair }];
      if (query.includes("FROM kabiro.verification verification"))
        return [
          {
            id: verificationID,
            state: recordedDiagnosis ? "failed" : "running",
            actionRunID: "1",
            repairPromptedAt: repairAcknowledged ? "now" : null,
            diagnosis: recordedDiagnosis,
          },
        ];
      if (query.includes("SELECT state FROM kabiro.change_agent_session"))
        return [{ state: sessionState }];
      if (query.includes("SELECT COUNT(*)::integer AS count FROM kabiro.verification"))
        return [{ count: 0 }];
      if (query.includes("UPDATE kabiro.verification SET repair_prompted_at = now()"))
        repairAcknowledged = true;
      if (query.includes("FROM kabiro.current_promotion promotion"))
        return state === "delivered"
          ? [
              {
                id: "promotion",
                state: "succeeded",
                lastError: cleanupError,
                previousAttemptID: "old-staging",
                replacementAttemptID: "new-staging",
                replacementState: "ready",
                commitSHA,
              },
            ]
          : [];
      if (
        query.includes("UPDATE kabiro.operation SET state = 'succeeded'") &&
        values.includes("delivery.merge")
      ) {
        if (failMergePersistence) {
          failMergePersistence = false;
          throw new Error("database write lost after merge");
        }
        mergeState = "succeeded";
      }
      if (query.includes("Delivery gate moved before merge")) mergeState = "failed";
      if (query.includes("UPDATE kabiro.change SET state = 'delivering'")) state = "delivering";
      if (
        query.includes("UPDATE kabiro.operation SET error = NULL") &&
        values.includes("delivery.promotion")
      )
        cleanupError = null;
      else if (
        query.includes("UPDATE kabiro.operation SET error =") &&
        values.includes("delivery.promotion")
      )
        cleanupError = String(values[0]);
      return [];
    },
    {
      begin: async <T>(operation: (sql: unknown) => Promise<T>) => operation(client),
      unsafe(text: string, parameters: unknown[]) {
        async function execute(): Promise<unknown[][] & { count?: number }> {
          if (text.startsWith('select "runtime_attempt_id", "runner_id"'))
            return state === "delivered" ? [["delivery-verification-runtime", "42"]] : [];
          if (text.startsWith("select") && text.includes("from kabiro.current_promotion promotion"))
            return state === "delivered"
              ? [
                  [
                    "promotion",
                    commitSHA,
                    "succeeded",
                    cleanupError,
                    "old-staging",
                    "new-staging",
                    "ready",
                    null,
                  ],
                ]
              : [];
          if (text.startsWith("select") && text.includes("count(*)")) return [[0]];
          if (
            text.startsWith("select exists") &&
            text.includes('from "kabiro"."operation"') &&
            parameters.includes("delivery.merge")
          )
            return [[!repair]];
          if (
            text.startsWith("select") &&
            text.includes('from "kabiro"."change" "change"') &&
            text.includes('for update of "change", "ticket"')
          )
            return [["project", state === "active"]];
          if (text.startsWith("select") && text.includes('from "kabiro"."change_writer"'))
            return [["unassigned", "1", null, null, null, false, null, null, "takeover"]];
          if (text.startsWith("select") && text.includes('inner join "kabiro"."ticket"'))
            return [
              [
                "change",
                "project",
                "ticket",
                "Ticket",
                "",
                "factory/change",
                baseSHA,
                state,
                false,
                "user",
                "http://forge/factory/repo.git",
                "main",
                commitSHA,
                "ticket-runtime",
                null,
                null,
              ],
            ];
          if (text.startsWith('update "kabiro"."verification"') && text.includes("returning")) {
            if (text.includes('returning "diagnosis"')) {
              const encoded = parameters.find(
                (value) => typeof value === "string" && value.startsWith('{"kind":'),
              );
              recordedDiagnosis = encoded ? JSON.parse(String(encoded)) : null;
              return [[recordedDiagnosis]];
            }
            if (
              !superseded ||
              (supersededState === "cancelled" && !supersededRunner && supersededStopped)
            )
              return [];
            expect(parameters).toContain(commitSHA);
            supersededState = "cancelled";
            return [["old-verification", "old-verification-runtime", supersededRunner || null]];
          }
          if (
            text.startsWith("select") &&
            text.includes('from "kabiro"."operation"') &&
            parameters.includes("delivery.pull_request")
          )
            return [["pr", "succeeded", "1", "http://forge/pr/1"]];
          if (
            text.startsWith("select") &&
            text.includes('from "kabiro"."operation"') &&
            parameters.includes("delivery.merge")
          )
            return [["merge", mergeState, commitSHA, baseSHA, "1", null, null]];
          if (text.startsWith("select") && text.includes('from "kabiro"."runtime_attempt"')) {
            expect(parameters).toEqual(["old-verification-runtime"]);
            return [[supersededStopped ? "stopped" : "ready", false]];
          }
          if (text.startsWith('select "id", "runtime_attempt_id", "runner_id"'))
            return state === "delivered"
              ? [["delivery-verification", "delivery-verification-runtime", "42"]]
              : [];
          if (text.startsWith("select") && text.includes('from "kabiro"."verification"')) {
            if (parameters.includes("succeeded")) return [];
            return [
              [
                verificationID,
                recordedDiagnosis ? "failed" : "running",
                "1",
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                repairAcknowledged ? "now" : null,
                recordedDiagnosis,
              ],
            ];
          }
          if (text.startsWith("select") && text.includes('from "kabiro"."change_agent_session"'))
            return text.includes("stop_pending") ? [[sessionState, false]] : [[sessionState]];
          if (text.startsWith('update "kabiro"."verification"')) {
            if (text.includes('"runner_id" = $1') && parameters[0] === null) supersededRunner = "";
            if (text.includes('"repair_prompted_at" = now()')) repairAcknowledged = true;
          }
          if (
            text.startsWith('update "kabiro"."operation"') &&
            parameters.includes("delivery.merge")
          ) {
            const stateMatch = /"state" = \$(\d+)/.exec(text);
            const nextState = stateMatch ? parameters[Number(stateMatch[1]) - 1] : undefined;
            if (nextState === "succeeded" && failMergePersistence) {
              failMergePersistence = false;
              throw new Error("database write lost after merge");
            }
            if (typeof nextState === "string") mergeState = nextState;
          }
          if (text.startsWith('update "kabiro"."change"') && parameters.includes("delivering"))
            state = "delivering";
          if (
            text.startsWith('update "kabiro"."operation"') &&
            parameters.includes("delivery.promotion")
          ) {
            const errorMatch = /"error" = \$(\d+)/.exec(text);
            if (errorMatch) {
              const value = parameters[Number(errorMatch[1]) - 1];
              cleanupError = value === null ? null : String(value);
            }
          }
          return Object.assign([], { count: 1 });
        }
        const result = execute();
        return Object.assign(result, { values: () => result });
      },
    },
  );
  const forge = {
    observeVerification: async () => verificationReceipt(commitSHA),
    listFiles: async () => [{ path: "src/app.ts", sha: commitSHA }],
    getPullRequest: async () => ({ number: 1, headSha: commitSHA, merged: !repair }),
    listActionRuns: async () => [
      {
        id: 1,
        workflowID: "kabiro-verification.yml",
        event: "pull_request",
        status: actionStatus,
        url: "http://forge/runs/1",
      },
    ],
    diagnoseVerification: async () => ({
      kind: diagnosisKind,
      summary: "Project checks: test failed",
      jobs:
        diagnosisKind === "check-failed"
          ? [
              {
                id: 1,
                attempt: 1,
                name: "Checks",
                step: 1,
                stepName: "test",
                output: "Expected 200, got 500",
              },
            ]
          : [],
    }),
    getDefaultBranch: async () => ({ headSha: defaultHead }),
    mergeFastForward: async () => {
      mergeCalls += 1;
      defaultHead = commitSHA;
      return { headSha: commitSHA };
    },
    deleteBranch: async () => {
      if (protectedBranch) throw new Error("Forge request failed with HTTP 403");
    },
    deleteRunner: async (_repository: unknown, id: number) => {
      deletedRunners.push(id);
    },
  } as unknown as ReturnType<typeof createForgejoClient>;
  const runtime = {
    startVerification: async () => null,
    startStagingReplacement: async () => null,
    pause: async (attemptID: string) => {
      pausedAttempts.push(attemptID);
      if (failPause) throw new Error("pause failed");
      return null;
    },
    stop: async (attemptID: string) => {
      stopCalls += 1;
      stoppedAttempts.push(attemptID);
      if (failStop) throw new Error("stop failed");
      if (attemptID === "old-verification-runtime") supersededStopped = true;
      return null;
    },
  };
  const database = { client } as unknown as ReturnType<typeof createDatabase>;
  database.db = drizzleTransaction(database.client);
  const controller = createDeliveryController(
    database,
    runtime,
    {
      prompt: async (_changeID, _text, _userID, commandID, repair) => {
        repairCommands.push({ id: commandID, repair });
        promptCalls += 1;
        if (rejectPrompt) throw new Error("Prompt not sent");
      },
    },
    async (changeID: string) => {
      retiredBranches.push(changeID);
    },
    { client: forge, owner: "factory" },
  );
  return {
    controller,
    mergeState: () => mergeState,
    mergeCalls: () => mergeCalls,
    cleanupError: () => cleanupError,
    stopCalls: () => stopCalls,
    failStop: (value: boolean) => {
      failStop = value;
    },
    failPause: (value: boolean) => {
      failPause = value;
    },
    setDefaultHead: (value: string) => {
      defaultHead = value;
    },
    setMergeState: (value: string) => {
      mergeState = value;
    },
    failPersistenceOnce: () => {
      failMergePersistence = true;
    },
    promptCalls: () => promptCalls,
    repairCommands,
    verificationID,
    repairAcknowledged: () => repairAcknowledged,
    setSessionState: (value: string) => {
      sessionState = value;
    },
    rejectPrompt: (value: boolean) => {
      rejectPrompt = value;
    },
    stoppedAttempts,
    pausedAttempts,
    deletedRunners,
    supersededState: () => supersededState,
    retiredBranches,
    setActionStatus: (value: string) => {
      actionStatus = value;
    },
    setDiagnosisKind: (value: string) => {
      diagnosisKind = value;
    },
  };
}

describe("Delivery recovery", () => {
  test("successful Delivery pauses Coding but stops only the old Preview and Verification", async () => {
    const f = fixture(true);
    await f.controller.reconcile("change");
    expect(f.pausedAttempts).toEqual(["ticket-runtime"]);
    expect(f.stoppedAttempts).toEqual(["old-staging", "delivery-verification-runtime"]);
    expect(f.deletedRunners).toEqual([42]);
    expect(f.retiredBranches).toEqual(["change"]);
    expect(f.cleanupError()).toBeNull();
    await f.controller.reconcile("change");
    expect(f.pausedAttempts).toEqual(["ticket-runtime"]);
    expect(f.stoppedAttempts).toEqual(["old-staging", "delivery-verification-runtime"]);
  });

  test("failed Coding Pause retains Delivery cleanup for retry without stopping its Workspace", async () => {
    const f = fixture(true);
    f.failPause(true);
    await f.controller.reconcile("change");
    expect(f.cleanupError()).toBe("pause failed");
    expect(f.pausedAttempts).toEqual(["ticket-runtime"]);
    expect(f.stoppedAttempts).toEqual(["old-staging", "delivery-verification-runtime"]);
    expect(f.retiredBranches).toEqual(["change"]);
    f.failPause(false);
    await f.controller.reconcile("change");
    expect(f.pausedAttempts).toEqual(["ticket-runtime", "ticket-runtime"]);
    expect(f.stoppedAttempts).toEqual([
      "old-staging",
      "delivery-verification-runtime",
      "old-staging",
      "delivery-verification-runtime",
    ]);
    expect(f.cleanupError()).toBeNull();
    expect(f.retiredBranches).toEqual(["change", "change"]);
    await f.controller.reconcile("change");
    expect(f.pausedAttempts).toHaveLength(2);
  });

  test.each(["cancelled", "skipped", "execution-failed", "unavailable"])(
    "%s cannot commission an application-code correction",
    async (kind) => {
      const f = fixture(false, true);
      f.setDiagnosisKind(kind);
      f.setActionStatus(["cancelled", "skipped"].includes(kind) ? kind : "failure");
      await f.controller.reconcile("change");
      expect(f.promptCalls()).toBe(0);
      expect(f.repairAcknowledged()).toBe(false);
    },
  );
  test("retires a delivered protected branch without opening a deletion permission gap", async () => {
    const f = fixture(true, false, false, true);
    await f.controller.reconcile("change");
    expect(f.retiredBranches).toEqual(["change"]);
    expect(f.cleanupError()).toBeNull();
    await f.controller.reconcile("change");
    expect(f.retiredBranches).toEqual(["change"]);
  });
  test("a newer commit cancels and cleans only the superseded Verification once", async () => {
    const f = fixture(false, false, true);
    await f.controller.reconcile("change");
    expect(f.supersededState()).toBe("cancelled");
    expect(f.stoppedAttempts).toEqual(["old-verification-runtime"]);
    expect(f.deletedRunners).toEqual([42]);
    await f.controller.reconcile("change");
    expect(f.stoppedAttempts).toEqual(["old-verification-runtime"]);
    expect(f.deletedRunners).toEqual([42]);
  });
  test("superseded cleanup retries a failed Stop without deleting a newer runner", async () => {
    const f = fixture(false, false, true);
    f.failStop(true);
    await f.controller.reconcile("change");
    expect(f.supersededState()).toBe("cancelled");
    expect(f.deletedRunners).toEqual([42]);
    f.failStop(false);
    await f.controller.reconcile("change");
    expect(f.stoppedAttempts).toEqual(["old-verification-runtime", "old-verification-runtime"]);
    expect(f.deletedRunners).toEqual([42]);
    await f.controller.reconcile("change");
    expect(f.stoppedAttempts).toHaveLength(2);
  });
  test("does not acknowledge or dispatch automatic repair after Stop", async () => {
    const f = fixture(false, true);
    f.setSessionState("stopped");
    await f.controller.reconcile("change");
    expect(f.promptCalls()).toBe(0);
    expect(f.repairAcknowledged()).toBe(false);
  });

  test("acknowledges repair only after the Agent accepts the prompt", async () => {
    const f = fixture(false, true);
    f.rejectPrompt(true);
    await f.controller.reconcile("change");
    expect(f.promptCalls()).toBe(1);
    expect(f.repairAcknowledged()).toBe(false);
    f.rejectPrompt(false);
    await f.controller.reconcile("change");
    expect(f.promptCalls()).toBe(2);
    expect(f.repairCommands).toEqual([
      { id: f.verificationID, repair: true },
      { id: f.verificationID, repair: true },
    ]);
    expect(f.repairAcknowledged()).toBe(true);
    await f.controller.reconcile("change");
    expect(f.promptCalls()).toBe(2);
  });

  test("recovers external merge success after its database write fails", async () => {
    const f = fixture();
    f.setDefaultHead("a".repeat(40));
    f.failPersistenceOnce();
    await f.controller.reconcile("change");
    expect(f.mergeState()).not.toBe("succeeded");
    await f.controller.reconcile("change");
    expect(f.mergeState()).toBe("succeeded");
    expect(f.mergeCalls()).toBe(1);
  });

  test("does not mistake unrelated default-branch movement for a confirmed merge outcome", async () => {
    const f = fixture();
    f.setDefaultHead("c".repeat(40));
    await f.controller.reconcile("change");
    expect(f.mergeState()).toBe("ambiguous");
    expect(f.mergeCalls()).toBe(0);
  });
  test("rejects an undispatched merge when its default-branch basis moved", async () => {
    const f = fixture();
    f.setMergeState("pending");
    f.setDefaultHead("c".repeat(40));
    await f.controller.reconcile("change");
    expect(f.mergeState()).toBe("failed");
    expect(f.mergeCalls()).toBe(0);
  });
  test("recovers the exact merge when default already points to the approved commit", async () => {
    const f = fixture();
    await f.controller.reconcile("change");
    expect(f.mergeCalls()).toBe(0);
    expect(f.mergeState()).toBe("succeeded");
  });

  test("retries delivered cleanup after failure and stops retrying after intent is dispatched", async () => {
    const f = fixture(true);
    f.failStop(true);
    await f.controller.reconcile("change");
    expect(f.cleanupError()).toBe("stop failed");
    f.failStop(false);
    await f.controller.reconcile("change");
    expect(f.cleanupError()).toBeNull();
    const stopped = f.stopCalls();
    await f.controller.reconcile("change");
    expect(f.stopCalls()).toBe(stopped);
  });
});
