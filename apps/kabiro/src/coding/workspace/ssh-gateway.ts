import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { emergencyAdministratorID } from "#auth/policy";
import { hasActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { DEFAULT_SSH_PORT, parseWorkspaceSSHUsername } from "#domain/workspace";
import { timingSafeEqualString } from "../../agents/turn-authority/api";
import type { RuntimeIdentityPolicyReader } from "../../platform/access/runtime";
import { logFailure } from "../../platform/server/failure-log";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { RuntimeSocketData } from "../runtime/api";
import { createEnsureWorkspaceReady } from "./compute-access";

const GATEWAY_SECRET_HEADER = "x-kabiro-ssh-gateway-secret";
const STREAM_TOKEN_HEADER = "x-kabiro-ssh-stream-token";
const PENDING_STREAM_TTL_MS = 30_000;

export type PublicSSHGatewayConfig = { enabled: boolean; host: string; port: number };
type ReadyBanner = { listenAddr: string; hostKeyFingerprint: string };

async function readLineJSON<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<T | null> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(Math.max(50, deadline - Date.now())).then(() => null),
    ]);
    if (!chunk || chunk.done) return null;
    buf += decoder.decode(chunk.value, { stream: true });
    const nl = buf.indexOf("\n");
    if (nl !== -1) return JSON.parse(buf.slice(0, nl)) as T;
  }
  return null;
}

async function stopProcess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  await Promise.race([proc.exited, Bun.sleep(1_000)]);
}

export function resolvePublicSSHConfig(
  kabiroOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): PublicSSHGatewayConfig {
  const parsed = Number(env["KABIRO_SSH_PORT"]?.trim() ?? "");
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
  runtimeController: Parameters<typeof createEnsureWorkspaceReady>[2];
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
  const ensureReady = createEnsureWorkspaceReady(
    services.database,
    services.runtimeHub,
    services.runtimeController,
    () => closing,
  );
  const pending = new Map<string, { attemptID: string; accessToken: string; expiresAt: number }>();
  let runningProcess: { stop: () => Promise<void> } | null = null;

  const pruneExpired = () => {
    const now = Date.now();
    for (const [token, entry] of pending)
      if (entry.expiresAt <= now) {
        pending.delete(token);
        services.runtimeAccess.revoke?.(entry.accessToken);
      }
  };
  const hasValidSecret = (req: Request) =>
    gatewaySecret.length > 0 &&
    timingSafeEqualString(req.headers.get(GATEWAY_SECRET_HEADER), gatewaySecret);

  const hasPolicyAccess = async (userID: string) => {
    const policy = services.policy?.();
    return (
      !policy?.companySignIn ||
      userID === emergencyAdministratorID ||
      (await hasActivePolicySession(services.database.db, { userId: userID, policy }))
    );
  };

  return {
    secret: gatewaySecret,
    publicConfig: () => resolvePublicSSHConfig(services.kabiroOrigin, env),
    async authorize(request: Request): Promise<Response> {
      pruneExpired();
      if (!hasValidSecret(request)) return json({ error: "Forbidden" }, 403);
      try {
        const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const body = (parsed.value ?? {}) as { username?: unknown; fingerprint?: unknown };
        const workspaceID =
          typeof body.username === "string" ? parseWorkspaceSSHUsername(body.username) : null;
        const keyOwner =
          workspaceID && typeof body.fingerprint === "string" && body.fingerprint
            ? await services.sshKeys.resolveUserByFingerprint(body.fingerprint)
            : null;
        if (!workspaceID || !keyOwner) return json({ error: "Unauthorized" }, 401);
        if (!(await hasPolicyAccess(keyOwner.userID)))
          return json(
            {
              error:
                "Active company sign-in session required for SSH. Sign in to Kabiro and retry.",
            },
            401,
          );
        const attemptID = await ensureReady(workspaceID, keyOwner.userID, { write: true });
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
          accessToken,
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
      const entry = pending.get(request.headers.get(STREAM_TOKEN_HEADER) ?? "");
      if (!entry) return json({ error: "Unauthorized" }, 401);
      pending.delete(request.headers.get(STREAM_TOKEN_HEADER) ?? "");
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

      const spawnGateway = async () => {
        const proc = Bun.spawn([binary, "ssh-gateway"], {
          stdin: new Blob([configJSON]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderr = new Response(proc.stderr).text().catch(() => "");
        const reader = proc.stdout.getReader();
        let ready: ReadyBanner | null = null;
        let parseErr: unknown;
        try {
          ready = await readLineJSON<ReadyBanner>(reader, 10_000);
        } catch (cause) {
          parseErr = cause;
        }
        if (!ready) {
          await stopProcess(proc);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          const detail = (await Promise.race([stderr, Bun.sleep(300).then(() => "")])).trim();
          throw new Error(
            `SSH gateway failed to start: ${detail || (parseErr instanceof Error ? parseErr.message : "timed out")}`,
          );
        }
        void (async () => {
          try {
            while (!(await reader.read()).done) {}
          } catch {
          } finally {
            reader.releaseLock();
          }
        })();
        return { proc, stderr, ...ready };
      };

      const initial = await spawnGateway();
      let currentProc: ReturnType<typeof Bun.spawn> | null = initial.proc;
      let stopped = false;
      let attempts = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const handle = {
        listenAddr: initial.listenAddr,
        hostKeyFingerprint: initial.hostKeyFingerprint,
        async stop() {
          stopped = true;
          if (timer !== null) clearTimeout(timer);
          timer = null;
          if (runningProcess === handle) runningProcess = null;
          const p = currentProc;
          currentProc = null;
          if (p) await stopProcess(p);
        },
      };

      const scheduleRestart = (startedAt: number) => {
        if (Date.now() - startedAt >= 60_000) attempts = 0;
        const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempts++, 10));
        timer = setTimeout(() => {
          timer = null;
          if (stopped || closing) return;
          void spawnGateway().then(
            (next) => {
              if (stopped || closing) return void stopProcess(next.proc);
              currentProc = next.proc;
              handle.listenAddr = next.listenAddr;
              handle.hostKeyFingerprint = next.hostKeyFingerprint;
              watch(next.proc, next.stderr, Date.now());
            },
            (cause) => {
              if (stopped || closing) return;
              logFailure("Kabiro SSH gateway restart failed; retrying with backoff", cause, {
                component: "ssh-gateway",
                attempt: attempts,
              });
              scheduleRestart(startedAt);
            },
          );
        }, delay);
        timer.unref();
      };

      const watch = (
        proc: ReturnType<typeof Bun.spawn>,
        stderr: Promise<string>,
        startedAt: number,
      ) => {
        void proc.exited.then(async (exitCode) => {
          if (stopped || closing || currentProc !== proc) return;
          currentProc = null;
          const errText = (await Promise.race([stderr, Bun.sleep(200).then(() => "")])).trim();
          logFailure(
            "Kabiro SSH gateway exited unexpectedly; scheduling restart",
            new Error(`ssh-gateway exited with code ${exitCode}${errText ? `: ${errText}` : ""}`),
            { component: "ssh-gateway", exitCode },
          );
          scheduleRestart(startedAt);
        });
      };

      runningProcess = handle;
      watch(initial.proc, initial.stderr, Date.now());
      return handle;
    },
    async close() {
      closing = true;
      for (const [, entry] of pending) services.runtimeAccess.revoke?.(entry.accessToken);
      pending.clear();
      const proc = runningProcess;
      runningProcess = null;
      await proc?.stop();
    },
  };
}
