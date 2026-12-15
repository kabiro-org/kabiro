import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { emergencyAdministratorID } from "#auth/policy";
import { hasActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { DEFAULT_SSH_PORT, parseWorkspaceSSHUsername } from "#domain/workspace";
import type { RuntimeIdentityPolicyReader } from "../../platform/access/runtime";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { logFailure } from "../../platform/server/failure-log";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { RuntimeSocketData } from "../runtime/api";
import { createWorkspaceComputeAccess } from "./compute-access";

const GATEWAY_SECRET_HEADER = "x-kabiro-ssh-gateway-secret";
const STREAM_TOKEN_HEADER = "x-kabiro-ssh-stream-token";
const PENDING_STREAM_TTL_MS = 30_000;
const STABLE_UPTIME_RESET_MS = 60_000;

export type PublicSSHGatewayConfig = { enabled: boolean; host: string; port: number };
type PendingStream = {
  attemptID: string;
  workspaceID: string;
  accessToken: string;
  userID: string;
  expiresAt: number;
};
type ReadyBanner = { listenAddr: string; hostKeyFingerprint: string };

function drainStream(stream: ReadableStream<Uint8Array>, keepTail = false) {
  const decoder = new TextDecoder();
  let tail = "";
  const done = (async () => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        if (keepTail) tail = (tail + decoder.decode(value, { stream: true })).slice(-4_096);
      }
      if (keepTail) tail = (tail + decoder.decode()).slice(-4_096);
    } catch {
      /* Subprocess exited. */
    } finally {
      reader.releaseLock();
    }
  })();
  return { recentText: () => tail.trim(), done };
}

async function terminateSubprocess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  await Promise.race([proc.exited, Bun.sleep(1_000)]);
}

async function readGatewayReadyLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<{ ready?: ReadyBanner; error?: unknown }> {
  const decoder = new TextDecoder();
  let buffered = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(Math.max(50, deadline - Date.now())).then(() => null),
    ]);
    if (!chunk || chunk.done) return {};
    buffered += decoder.decode(chunk.value, { stream: true });
    const nl = buffered.indexOf("\n");
    if (nl === -1) continue;
    try {
      return { ready: JSON.parse(buffered.slice(0, nl)) as ReadyBanner };
    } catch (error) {
      return { error };
    }
  }
  return {};
}

export function resolvePublicSSHConfig(
  kabiroOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): PublicSSHGatewayConfig {
  const raw = env["KABIRO_SSH_PORT"]?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  const port = Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
  return {
    enabled: port !== null,
    host: env["KABIRO_SSH_HOST"]?.trim() || new URL(kabiroOrigin).hostname,
    port: port ?? DEFAULT_SSH_PORT,
  };
}

export function createWorkspaceSSHGateway(services: {
  database: ReturnType<typeof createDatabase>;
  sshKeys: {
    resolveUserByFingerprint: (
      fingerprint: string,
    ) => Promise<{ userID: string; keyID: string } | null>;
  };
  runtimeHub: {
    ready: (attemptID: string) => boolean;
    sourceConnected: (attemptID: string) => boolean;
  };
  runtimeController: Parameters<typeof createWorkspaceComputeAccess>[2];
  runtimeAccess: {
    issue: (grant: {
      attemptID: string;
      channel: "app" | "ide";
      userID: string;
      sshKeyID: string;
      expires: number;
      mode: "embedded" | "top-level";
    }) => Promise<string>;
    revoke?: (token: string) => void;
    has?: (token: string) => boolean;
  };
  kabiroOrigin: string;
  policy?: RuntimeIdentityPolicyReader | undefined;
  hostKeySecret?: string | undefined;
  gatewaySecret?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}) {
  const env = services.env ?? process.env;
  const gatewaySecret = services.gatewaySecret ?? randomBytes(32).toString("hex");
  let closing = false;
  const demandCompute = createWorkspaceComputeAccess(
    services.database,
    services.runtimeHub,
    services.runtimeController,
    () => closing,
  );
  const pending = new Map<string, PendingStream>();
  let runningProcess: { stop: () => Promise<void> } | null = null;

  const pruneExpired = () => {
    const now = Date.now();
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now) {
        pending.delete(token);
        services.runtimeAccess.revoke?.(entry.accessToken);
      }
    }
  };
  const hasValidSecret = (request: Request) => {
    const left = Buffer.from(request.headers.get(GATEWAY_SECRET_HEADER) ?? "", "utf8");
    const right = Buffer.from(gatewaySecret, "utf8");
    return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
  };

  async function checkIdentityPolicy(userID: string): Promise<Response | null> {
    const currentPolicy = await services.policy?.();
    if (!currentPolicy || userID === emergencyAdministratorID) return null;
    if (currentPolicy.emergencyOnly)
      return json(
        { error: "Company sign-in is temporarily unavailable; SSH access is paused." },
        403,
      );
    if (
      currentPolicy.companySignIn &&
      !(await hasActivePolicySession(services.database.db, {
        userId: userID,
        policy: currentPolicy,
      }))
    )
      return json(
        { error: "Active company sign-in session required for SSH. Sign in to Kabiro and retry." },
        401,
      );
    return null;
  }

  return {
    secret: gatewaySecret,
    publicConfig: (): PublicSSHGatewayConfig => resolvePublicSSHConfig(services.kabiroOrigin, env),

    async authorize(request: Request): Promise<Response> {
      pruneExpired();
      if (!hasValidSecret(request)) return json({ error: "Forbidden" }, 403);
      try {
        const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const body = (parsed.value && typeof parsed.value === "object" ? parsed.value : {}) as {
          username?: unknown;
          fingerprint?: unknown;
        };
        const workspaceID =
          typeof body.username === "string" ? parseWorkspaceSSHUsername(body.username) : null;
        const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint : "";
        if (!workspaceID || !fingerprint) return json({ error: "Unauthorized" }, 401);

        const keyOwner = await services.sshKeys.resolveUserByFingerprint(fingerprint);
        if (!keyOwner) return json({ error: "Unauthorized" }, 401);

        const policyRejection = await checkIdentityPolicy(keyOwner.userID);
        if (policyRejection) return policyRejection;

        await services.database.client.begin((sql) =>
          workspaceAuthorityIn(sql, workspaceID, keyOwner.userID),
        );
        const attemptID = await demandCompute(workspaceID, keyOwner.userID, true);
        if (!services.runtimeHub.ready(attemptID))
          throw new CommandError("unavailable", "Workspace SSH runtime is not connected");

        const accessToken = await services.runtimeAccess.issue({
          attemptID,
          channel: "ide",
          userID: keyOwner.userID,
          sshKeyID: keyOwner.keyID,
          expires: Date.now() + 8 * 60 * 60 * 1000,
          mode: "top-level",
        });
        const streamToken = randomBytes(32).toString("hex");
        pending.set(streamToken, {
          attemptID,
          workspaceID,
          accessToken,
          userID: keyOwner.userID,
          expiresAt: Date.now() + PENDING_STREAM_TTL_MS,
        });
        return json({ streamToken }, 200);
      } catch (cause) {
        if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
        return json({ error: "SSH authorization failed" }, 500);
      }
    },

    authorizeStream(request: Request): RuntimeSocketData | Response {
      pruneExpired();
      if (!hasValidSecret(request)) return json({ error: "Forbidden" }, 403);
      const streamToken = request.headers.get(STREAM_TOKEN_HEADER) ?? "";
      const entry = pending.get(streamToken);
      if (!entry) return json({ error: "Unauthorized" }, 401);
      pending.delete(streamToken);
      if (entry.expiresAt <= Date.now()) {
        services.runtimeAccess.revoke?.(entry.accessToken);
        return json({ error: "SSH stream authorization expired" }, 401);
      }
      if (services.runtimeAccess.has && !services.runtimeAccess.has(entry.accessToken))
        return json({ error: "SSH access revoked" }, 401);
      if (!services.runtimeHub.ready(entry.attemptID)) {
        services.runtimeAccess.revoke?.(entry.accessToken);
        return json({ error: "Workspace SSH runtime is not connected" }, 503);
      }
      return {
        kind: "browser",
        attemptID: entry.attemptID,
        channel: "ssh",
        path: "/ssh",
        accessToken: entry.accessToken,
      };
    },

    async startProcess(options: {
      httpPort: number;
      listenHost?: string | undefined;
      listenPort: number;
      binaryPath?: string | undefined;
      restartBackoffBaseMs?: number | undefined;
      restartBackoffMaxMs?: number | undefined;
    }) {
      if (closing) throw new Error("SSH gateway is closing");
      const binary =
        options.binaryPath ??
        env["KABIRO_RUNTIME_CONNECTOR_BINARY"] ??
        (existsSync("/usr/local/bin/kabiro-runtime-connector")
          ? "/usr/local/bin/kabiro-runtime-connector"
          : "kabiro-runtime-connector");
      const baseBackoffMs = Math.max(10, options.restartBackoffBaseMs ?? 1_000);
      const maxBackoffMs = Math.max(baseBackoffMs, options.restartBackoffMaxMs ?? 30_000);
      const seedBase =
        services.hostKeySecret ??
        env["KABIRO_SSH_HOST_KEY"] ??
        env["KABIRO_AUTH_SECRET"] ??
        gatewaySecret;
      const configJSON = JSON.stringify({
        listenAddr: `${options.listenHost ?? "0.0.0.0"}:${options.listenPort}`,
        authorizeURL: `http://127.0.0.1:${options.httpPort}/internal/ssh-gateway/authorize`,
        streamURL: `ws://127.0.0.1:${options.httpPort}/internal/ssh-gateway/stream`,
        secret: gatewaySecret,
        hostKeySeed: createHmac("sha256", seedBase)
          .update("kabiro-ssh-gateway-host-key-v1")
          .digest("hex"),
      });

      async function spawnGatewayProcess() {
        const proc = Bun.spawn([binary, "ssh-gateway"], {
          stdin: new Blob([configJSON]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderrDrain = drainStream(proc.stderr, true);
        const reader = proc.stdout.getReader();
        const { ready, error: parseError } = await readGatewayReadyLine(reader, 10_000);
        if (!ready) {
          proc.kill();
          await Promise.race([proc.exited, Bun.sleep(500)]);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          await Promise.race([stderrDrain.done, Bun.sleep(500)]);
          throw new Error(
            `SSH gateway failed to start: ${stderrDrain.recentText() || (parseError instanceof Error ? parseError.message : "timed out")}`,
          );
        }
        void (async () => {
          try {
            while (!(await reader.read()).done) {}
          } catch {
            /* Closed. */
          } finally {
            reader.releaseLock();
          }
        })();
        return { proc, stderrDrain, ...ready };
      }

      const initial = await spawnGatewayProcess();
      let currentProc: ReturnType<typeof Bun.spawn> | null = initial.proc;
      let stopped = false;
      let restartAttempts = 0;
      let restartTimer: ReturnType<typeof setTimeout> | null = null;

      const handle = {
        listenAddr: initial.listenAddr,
        hostKeyFingerprint: initial.hostKeyFingerprint,
        async stop() {
          stopped = true;
          if (restartTimer !== null) clearTimeout(restartTimer);
          restartTimer = null;
          if (runningProcess === handle) runningProcess = null;
          const procToStop = currentProc;
          currentProc = null;
          if (procToStop) await terminateSubprocess(procToStop);
        },
      };

      function scheduleRestart(): void {
        if (stopped || closing) return;
        const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(restartAttempts, 10));
        restartAttempts++;
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (stopped || closing) return;
          void spawnGatewayProcess()
            .then((next) => {
              if (stopped || closing) return void terminateSubprocess(next.proc);
              currentProc = next.proc;
              handle.listenAddr = next.listenAddr;
              handle.hostKeyFingerprint = next.hostKeyFingerprint;
              console.info(
                `Kabiro SSH gateway restarted on ${next.listenAddr} (${next.hostKeyFingerprint})`,
              );
              watchProcess(next.proc, next.stderrDrain, Date.now());
            })
            .catch((cause) => {
              if (stopped || closing) return;
              logFailure("Kabiro SSH gateway restart failed; retrying with backoff", cause, {
                component: "ssh-gateway",
                attempt: restartAttempts,
              });
              scheduleRestart();
            });
        }, delayMs);
        restartTimer.unref();
      }

      function watchProcess(
        activeProc: ReturnType<typeof Bun.spawn>,
        stderrDrain: ReturnType<typeof drainStream>,
        startedAt: number,
      ): void {
        void activeProc.exited.then(async (exitCode) => {
          if (stopped || closing || currentProc !== activeProc) return;
          currentProc = null;
          await Promise.race([stderrDrain.done, Bun.sleep(200)]);
          const stderrText = stderrDrain.recentText();
          logFailure(
            "Kabiro SSH gateway exited unexpectedly; scheduling restart",
            new Error(
              stderrText
                ? `ssh-gateway exited with code ${exitCode}: ${stderrText}`
                : `ssh-gateway exited with code ${exitCode}`,
            ),
            { component: "ssh-gateway", exitCode },
          );
          if (Date.now() - startedAt >= STABLE_UPTIME_RESET_MS) restartAttempts = 0;
          scheduleRestart();
        });
      }

      runningProcess = handle;
      watchProcess(initial.proc, initial.stderrDrain, Date.now());
      return handle;
    },

    async close(): Promise<void> {
      closing = true;
      for (const [, entry] of pending) services.runtimeAccess.revoke?.(entry.accessToken);
      pending.clear();
      const proc = runningProcess;
      runningProcess = null;
      await proc?.stop();
    },
  };
}
