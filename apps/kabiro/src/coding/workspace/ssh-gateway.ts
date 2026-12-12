import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { and, eq, sql as expression, gt } from "drizzle-orm";
import { emergencyAdministratorID } from "#auth/policy";
import type { createDatabase } from "#db/client";
import { authSession } from "#db/schema";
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
const DEFAULT_RESTART_BACKOFF_BASE_MS = 1_000;
const DEFAULT_RESTART_BACKOFF_MAX_MS = 30_000;
const STABLE_UPTIME_RESET_MS = 60_000;
const STDERR_TAIL_MAX_CHARS = 4_096;

type PipeDrain = {
  recentText: () => string;
  done: Promise<void>;
};

function drainReadableStream(stream: ReadableStream<Uint8Array>): PipeDrain {
  const decoder = new TextDecoder();
  let tail = "";
  const done = (async () => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        const text = decoder.decode(value, { stream: true });
        if (text) tail = (tail + text).slice(-STDERR_TAIL_MAX_CHARS);
      }
      const remaining = decoder.decode();
      if (remaining) tail = (tail + remaining).slice(-STDERR_TAIL_MAX_CHARS);
    } catch {
      // Stream closed when subprocess exited.
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    recentText: () => tail.trim(),
    done,
  };
}

function drainRemainingReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void (async () => {
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // Stream closed when subprocess exited.
    } finally {
      reader.releaseLock();
    }
  })();
}

async function terminateSubprocess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  await Promise.race([proc.exited, Bun.sleep(1_000)]);
}

type ReadyBanner = {
  listenAddr: string;
  hostKeyFingerprint: string;
};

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

export type PublicSSHGatewayConfig = {
  enabled: boolean;
  host: string;
  port: number;
};

type PendingStream = {
  attemptID: string;
  workspaceID: string;
  accessToken: string;
  userID: string;
  expiresAt: number;
};

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseConfiguredPort(raw: string | undefined): number | null {
  if (!raw?.trim()) return null;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

export function resolvePublicSSHConfig(
  kabiroOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): PublicSSHGatewayConfig {
  const port = parseConfiguredPort(env["KABIRO_SSH_PORT"]);
  const host = env["KABIRO_SSH_HOST"]?.trim() || new URL(kabiroOrigin).hostname;
  return {
    enabled: port !== null,
    host,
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

  function pruneExpired(): void {
    const now = Date.now();
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now) {
        pending.delete(token);
        services.runtimeAccess.revoke?.(entry.accessToken);
      }
    }
  }

  function hasValidSecret(request: Request): boolean {
    const provided = request.headers.get(GATEWAY_SECRET_HEADER) ?? "";
    return provided.length > 0 && constantTimeEquals(provided, gatewaySecret);
  }

  function hostKeySeed(): string {
    const base =
      services.hostKeySecret ??
      env["KABIRO_SSH_HOST_KEY"] ??
      env["KABIRO_AUTH_SECRET"] ??
      gatewaySecret;
    return createHmac("sha256", base).update("kabiro-ssh-gateway-host-key-v1").digest("hex");
  }

  async function checkIdentityPolicy(userID: string): Promise<Response | null> {
    const currentPolicy = await services.policy?.();
    if (!currentPolicy || userID === emergencyAdministratorID) return null;
    if (currentPolicy.emergencyOnly) {
      return json(
        { error: "Company sign-in is temporarily unavailable; SSH access is paused." },
        403,
      );
    }
    if (!currentPolicy.companySignIn) return null;
    const ssoSessions = await services.database.db
      .select({ id: authSession.id })
      .from(authSession)
      .where(
        and(
          eq(authSession.userId, userID),
          gt(authSession.expiresAt, expression`now()`),
          eq(authSession.loginMethod, "sso"),
          gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
        ),
      )
      .limit(1);
    if (!ssoSessions.length) {
      return json(
        {
          error: "Active company sign-in session required for SSH. Sign in to Kabiro and retry.",
        },
        401,
      );
    }
    return null;
  }

  async function parseAuthorizeBody(
    request: Request,
  ): Promise<{ workspaceID: string; fingerprint: string } | Response> {
    const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    const body = (parsed.value && typeof parsed.value === "object" ? parsed.value : {}) as {
      username?: unknown;
      fingerprint?: unknown;
    };
    const username = typeof body.username === "string" ? body.username : "";
    const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint : "";
    const workspaceID = parseWorkspaceSSHUsername(username);
    if (!workspaceID || !fingerprint) return json({ error: "Unauthorized" }, 401);
    return { workspaceID, fingerprint };
  }

  return {
    secret: gatewaySecret,

    publicConfig(): PublicSSHGatewayConfig {
      return resolvePublicSSHConfig(services.kabiroOrigin, env);
    },

    async authorize(request: Request): Promise<Response> {
      pruneExpired();
      if (!hasValidSecret(request)) {
        return json({ error: "Forbidden" }, 403);
      }
      try {
        const credentials = await parseAuthorizeBody(request);
        if (credentials instanceof Response) return credentials;
        const { workspaceID, fingerprint } = credentials;

        const keyOwner = await services.sshKeys.resolveUserByFingerprint(fingerprint);
        if (!keyOwner) {
          return json({ error: "Unauthorized" }, 401);
        }

        const policyRejection = await checkIdentityPolicy(keyOwner.userID);
        if (policyRejection) return policyRejection;

        await services.database.client.begin((sql) =>
          workspaceAuthorityIn(sql, workspaceID, keyOwner.userID),
        );
        const attemptID = await demandCompute(workspaceID, keyOwner.userID, true);
        if (!services.runtimeHub.ready(attemptID)) {
          throw new CommandError("unavailable", "Workspace SSH runtime is not connected");
        }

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
      if (!hasValidSecret(request)) {
        return json({ error: "Forbidden" }, 403);
      }
      const streamToken = request.headers.get(STREAM_TOKEN_HEADER) ?? "";
      const entry = pending.get(streamToken);
      if (!entry) {
        return json({ error: "Unauthorized" }, 401);
      }
      pending.delete(streamToken);
      if (entry.expiresAt <= Date.now()) {
        services.runtimeAccess.revoke?.(entry.accessToken);
        return json({ error: "SSH stream authorization expired" }, 401);
      }
      if (services.runtimeAccess.has && !services.runtimeAccess.has(entry.accessToken)) {
        return json({ error: "SSH access revoked" }, 401);
      }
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
    }): Promise<{
      listenAddr: string;
      hostKeyFingerprint: string;
      stop: () => Promise<void>;
    }> {
      if (closing) throw new Error("SSH gateway is closing");
      const binary =
        options.binaryPath ??
        env["KABIRO_RUNTIME_CONNECTOR_BINARY"] ??
        (existsSync("/usr/local/bin/kabiro-runtime-connector")
          ? "/usr/local/bin/kabiro-runtime-connector"
          : "kabiro-runtime-connector");
      const listenHost = options.listenHost ?? "0.0.0.0";
      const baseBackoffMs = Math.max(
        10,
        options.restartBackoffBaseMs ?? DEFAULT_RESTART_BACKOFF_BASE_MS,
      );
      const maxBackoffMs = Math.max(
        baseBackoffMs,
        options.restartBackoffMaxMs ?? DEFAULT_RESTART_BACKOFF_MAX_MS,
      );
      const configJSON = JSON.stringify({
        listenAddr: `${listenHost}:${options.listenPort}`,
        authorizeURL: `http://127.0.0.1:${options.httpPort}/internal/ssh-gateway/authorize`,
        streamURL: `ws://127.0.0.1:${options.httpPort}/internal/ssh-gateway/stream`,
        secret: gatewaySecret,
        hostKeySeed: hostKeySeed(),
      });

      async function spawnGatewayProcess() {
        const proc = Bun.spawn([binary, "ssh-gateway"], {
          stdin: new Blob([configJSON]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderrDrain = drainReadableStream(proc.stderr);
        const reader = proc.stdout.getReader();
        const { ready, error: parseError } = await readGatewayReadyLine(reader, 10_000);
        if (!ready) {
          proc.kill();
          await Promise.race([proc.exited, Bun.sleep(500)]);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          await Promise.race([stderrDrain.done, Bun.sleep(500)]);
          const detail =
            stderrDrain.recentText() ||
            (parseError instanceof Error ? parseError.message : "timed out");
          throw new Error(`SSH gateway failed to start: ${detail}`);
        }
        drainRemainingReader(reader);
        return {
          proc,
          stderrDrain,
          listenAddr: ready.listenAddr,
          hostKeyFingerprint: ready.hostKeyFingerprint,
        };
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
          if (restartTimer !== null) {
            clearTimeout(restartTimer);
            restartTimer = null;
          }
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
              if (stopped || closing) {
                void terminateSubprocess(next.proc);
                return;
              }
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
        stderrDrain: PipeDrain,
        startedAt: number,
      ): void {
        void activeProc.exited.then(async (exitCode) => {
          if (stopped || closing || currentProc !== activeProc) return;
          currentProc = null;
          await Promise.race([stderrDrain.done, Bun.sleep(200)]);
          const stderrText = stderrDrain.recentText();
          const detail = stderrText
            ? `ssh-gateway exited with code ${exitCode}: ${stderrText}`
            : `ssh-gateway exited with code ${exitCode}`;
          logFailure(
            "Kabiro SSH gateway exited unexpectedly; scheduling restart",
            new Error(detail),
            {
              component: "ssh-gateway",
              exitCode,
            },
          );
          if (Date.now() - startedAt >= STABLE_UPTIME_RESET_MS) {
            restartAttempts = 0;
          }
          scheduleRestart();
        });
      }

      runningProcess = handle;
      watchProcess(initial.proc, initial.stderrDrain, Date.now());
      return handle;
    },

    async close(): Promise<void> {
      closing = true;
      for (const [, entry] of pending) {
        services.runtimeAccess.revoke?.(entry.accessToken);
      }
      pending.clear();
      const proc = runningProcess;
      runningProcess = null;
      await proc?.stop();
    },
  };
}
