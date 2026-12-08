import { expect } from "bun:test";
import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { nativeLifecycleWindowMS } from "#domain/runtime/timing";
import { nativeActor } from "#runtime-kubernetes/substrate-control";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";

const starterRetainedObservationSchema = z.object({
  attemptID: z.uuid(),
  workspaceID: z.uuid(),
  projectID: z.uuid(),
  generation: z.string().regex(/^[1-9][0-9]*$/),
  // Read-only observation can see transitions; qualification below still
  // requires ready -> paused/detached -> ready.
  state: z.string().min(1),
  actor: nativeActor,
  // Retained grant metadata, not current file availability on suspended compute.
  source: z
    .object({
      workspaceID: z.uuid(),
      actorUID: z.uuid(),
      owner: z.literal("actor"),
      writerEpoch: z.number().int().positive(),
      generation: z.number().int().nonnegative(),
      writable: z.literal(true),
      checkpointID: z.null(),
    })
    .passthrough(),
  inference: z.object({
    agentTurns: z.literal(0),
    agentSessions: z.literal(0),
    modelOperations: z.literal(0),
    modelUsageEntries: z.literal(0),
  }),
});
const checkoutFile = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  gitStatus: z.string().min(1),
});
export const starterActiveObservationSchema = starterRetainedObservationSchema.extend({
  dirtySource: checkoutFile,
  stagedSource: checkoutFile,
  untrackedSource: checkoutFile,
  // Created once on the owned image-backed rootfs, outside durable mounts.
  // The live collector must only read it after Resume, never recreate it.
  rootfs: z.object({
    path: z.templateLiteral(["/home/node/kabiro-starter-", z.uuid(), ".rootfs"]),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    // Decimal bigint serialization preserves nanoseconds without JS rounding.
    mtimeNs: z.string().regex(/^[1-9][0-9]*$/),
  }),
  // Collected from a live long-lived probe: the nonce exists only in RAM,
  // and a fresh challenge advances its counter. A PID or saved file is not proof.
  process: z.object({
    // Read inside the sandbox, not from its host/worker or a saved probe file.
    bootID: z.uuid(),
    pid: z.number().int().positive(),
    instanceID: z.uuid(),
    memoryNonce: z.uuid(),
    challenge: z.uuid(),
    counter: z.number().int().nonnegative(),
  }),
  compiler: z.object({
    commandID: z.uuid(),
    workspaceID: z.uuid(),
    attemptID: z.uuid(),
    state: z.literal("exited"),
    exitCode: z.literal(0),
    stdout: z.string().includes("tsc --noEmit").includes("fail 0"),
  }),
  appStatus: z.literal(200),
});

const workspace = z.object({
  workspaceID: z.uuid(),
  runtime: runtimeAttemptSchema.nullable(),
});
const file = z.object({
  content: z.string(),
  version: z.string().min(1),
  nextOffset: z.number().nullable(),
});
const command = z.object({
  commandID: z.uuid(),
  workspaceID: z.uuid(),
  attemptID: z.uuid(),
  state: z.string(),
  exitCode: z.number().int().nullable(),
});
const output = command.extend({
  stdout: z.string(),
  stderr: z.string(),
  outputAvailable: z.literal(true),
  outputLost: z.literal(false),
  stdoutFrom: z.number().int().nonnegative(),
  stderrFrom: z.number().int().nonnegative(),
  stdoutNext: z.number().int().nonnegative(),
  stderrNext: z.number().int().nonnegative(),
});

class StarterNativeToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function starterNativeLifecycle(client: Pick<Client, "callTool">) {
  async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
    const mayResume = name === "writeFile" || name === "readFile";
    const response = await client.callTool(
      { name, arguments: args },
      {
        timeout:
          mayResume || ["runCommand", "startWorkspace", "pauseWorkspace"].includes(name)
            ? nativeLifecycleWindowMS + 30_000
            : 30_000,
      },
    );
    const text = response.content.find((part) => part.type === "text");
    if (text?.type !== "text") throw Error(`Starter ${name} returned no MCP outcome`);
    if (response.isError) {
      const failure = z
        .object({ error: z.object({ code: z.string(), message: z.string() }) })
        .parse(JSON.parse(text.text));
      throw new StarterNativeToolError(failure.error.code, failure.error.message);
    }
    return schema.parse(JSON.parse(text.text));
  }
  return {
    workspace: (workspaceID: string) => call("getWorkspace", { workspaceID }, workspace),
    async file(workspaceID: string, path: string) {
      const value = await call("readFile", { workspaceID, path, limit: 16384 }, file);
      if (value.nextOffset !== null)
        throw Error("Starter proof file exceeds its single-page bound");
      return value;
    },
    async currentFile(workspaceID: string, path: string) {
      const value = await call(
        "readFile",
        { workspaceID, path, location: "container", limit: 16384 },
        file,
      );
      if (value.nextOffset !== null)
        throw Error("Current Starter file exceeds its single-page bound");
      return value;
    },
    save: (workspaceID: string, path: string, content: string, version: string) =>
      call("writeFile", { workspaceID, path, content, version }, z.unknown()),
    // The caller retains the ID before dispatch, including on a lost reply.
    // Reusing it observes that intent; this helper never retries or replaces it.
    start: (workspaceID: string, requestID: string) =>
      call(
        "startWorkspace",
        { workspaceID, requestID: z.uuid().parse(requestID) },
        runtimeAttemptSchema,
      ),
    pause: (workspaceID: string, requestID: string) =>
      call(
        "pauseWorkspace",
        { workspaceID, requestID: z.uuid().parse(requestID) },
        runtimeAttemptSchema,
      ),
    async command(input: { workspaceID: string; attemptID: string; command: string }) {
      const commandID = crypto.randomUUID();
      const started = performance.now();
      let completed = false;
      let stdout = "";
      let stderr = "";
      let stdoutCursor = 0;
      let stderrCursor = 0;
      const selected = {
        commandID,
        workspaceID: input.workspaceID,
        attemptID: input.attemptID,
      };
      try {
        // The shipped Linux Work image must provide GNU timeout. The remote
        // process tree is bounded too, not merely this observer's HTTP request.
        const bounded = `timeout --signal=TERM --kill-after=5s 300s /bin/sh -ec '${input.command.replaceAll("'", "'\\''")}'`;
        const admission = await call(
          "runCommand",
          { requestID: commandID, workspaceID: input.workspaceID, command: bounded, env: {} },
          command,
        );
        expect(admission).toMatchObject(selected);
        if (!["starting", "running", "exited"].includes(admission.state))
          throw Error(`Starter command ${commandID} admission is ${admission.state}`);
        const deadline = Date.now() + 360_000;
        while (Date.now() < deadline) {
          const page = await call(
            "readCommandOutput",
            { commandID, stdout: stdoutCursor, stderr: stderrCursor },
            output,
          );
          expect(page).toMatchObject(selected);
          expect(page.stdoutFrom).toBe(stdoutCursor);
          expect(page.stderrFrom).toBe(stderrCursor);
          stdout += page.stdout;
          stderr += page.stderr;
          stdoutCursor = page.stdoutNext;
          stderrCursor = page.stderrNext;
          if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 1_048_576)
            throw Error(`Starter command ${commandID} exceeds its output bound`);
          if (["exited", "cancelled", "failed", "interrupted"].includes(page.state)) {
            completed = true;
            expect(page.state).toBe("exited");
            expect(page.exitCode).toBe(0);
            return {
              ...selected,
              state: page.state,
              exitCode: page.exitCode,
              stdout,
              stderr,
              elapsedMS: Math.round(performance.now() - started),
            };
          }
          await Bun.sleep(250);
        }
        throw Error(`Starter command ${commandID} did not complete within its observation bound`);
      } catch (failure) {
        // A lost admission response does not mean no dispatch. Cancel the same
        // deterministic ID even then; never replay runCommand or Stop compute.
        if (!completed) {
          try {
            const cancelled = await call("cancelCommand", { commandID }, command);
            expect(cancelled).toMatchObject(selected);
            const deadline = Date.now() + 30_000;
            let observed = cancelled;
            while (!["exited", "cancelled", "failed", "interrupted"].includes(observed.state)) {
              if (Date.now() >= deadline)
                throw Error(`Starter command ${commandID} cancellation remains unconfirmed`);
              observed = await call("getCommand", { commandID }, command);
              expect(observed).toMatchObject(selected);
              await Bun.sleep(250);
            }
          } catch (cause) {
            // No recorded handle can be cancelled. Keep the original failure
            // or unknown outcome; this is not evidence of successful execution.
            if (!(cause instanceof StarterNativeToolError && cause.code === "not-found"))
              throw new AggregateError(
                [failure, cause],
                `Starter command ${commandID} failed and exact-command cancellation is unconfirmed`,
              );
          }
        }
        throw failure;
      }
    },
  };
}
