import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { emergencyAdministratorID } from "#auth/policy";
import { findActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { DEFAULT_SSH_PORT, parseWorkspaceSSHUsername } from "#domain/workspace";
import { timingSafeEqualString } from "../../agents/active-runs";
import type { RuntimeIdentityPolicyReader } from "../../platform/access/runtime";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { logFailure } from "../../platform/server/failure-log";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { RuntimeSocketData } from "../runtime/api";
import { createEnsureWorkspaceReady } from "../runtime/api";

const GATEWAY_SECRET_HEADER = "x-kabiro-ssh-gateway-secret";
const STREAM_TOKEN_HEADER = "x-kabiro-ssh-stream-token";
const SSH_GRANT_OWNER = "ssh-gateway";
const SSH_GRANT_TTL_MS = 8 * 60 * 60 * 1_000;

export type PublicSSHGatewayConfig = { enabled: boolean; host: string; port: number };
type ReadyBanner = { listenAddr: string; hostKeyFingerprint: string };

async function readBanner(stream: ReadableStream<Uint8Array>, timeoutMs: number) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(Math.max(50, deadline - Date.now())).then(() => null),
    ]);
    if (!chunk || chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const nl = buf.indexOf("\n");
    if (nl === -1) continue;
    const ready = JSON.parse(buf.slice(0, nl)) as ReadyBanner;
    void (async () => {
      try {
        while (!(await reader.read()).done) {}
      } catch {}
      reader.releaseLock();
    })();
    return ready;
  }
  await reader.cancel().catch(() => {});
  reader.releaseLock();
  return null;
}

async function stopProcess(proc: ReturnType<typeof Bun.spawn>) {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  await proc.exited;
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
    resolveUserByFingerprint: (fp: string) => Promise<{ userID: string; keyID: string } | null>;
  };
  runtimeHub: {
    ready: (attemptID: string) => boolean;
    sourceConnected: (attemptID: string) => boolean;
  };
  runtimeController: Parameters<typeof createEnsureWorkspaceReady>[2];
  ensureReady?: ReturnType<typeof createEnsureWorkspaceReady> | undefined;
  runtimeAccess: {
    issue: (grant: {
      attemptID: string;
      channel: "app" | "ide";
      userID: string;
      sessionID?: string;
      sessionExpiresAtMs?: number;
      sshKeyID: string;
      ownerToken?: string;
      expires: number;
      mode: "embedded" | "top-level";
    }) => Promise<string>;
    get: (token: string) =>
      | {
          attemptID: string;
          projectID: string;
          userID: string;
          sessionID?: string | undefined;
          expires: number;
          channel: "app" | "ide";
          ownerToken?: string | undefined;
        }
      | undefined;
    revoke: (token: string) => void;
    revokeOwner: (ownerToken: string) => void;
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
  const ensureReady =
    services.ensureReady ??
    createEnsureWorkspaceReady(
      services.database,
      services.runtimeHub,
      services.runtimeController,
      () => closing,
    );
  let runningProcess: { stop: () => Promise<void> } | null = null;
  const pending = new Set<Promise<unknown>>();
  let shutdown: Promise<void> | undefined;
  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  };
  const validSecret = (req: Request) =>
    gatewaySecret.length > 0 &&
    timingSafeEqualString(req.headers.get(GATEWAY_SECRET_HEADER), gatewaySecret);
  const resolvePolicySession = async (userID: string) => {
    const policy = services.policy?.();
    if (!policy?.companySignIn || userID === emergencyAdministratorID)
      return { ok: true as const, session: null };
    const session = await findActivePolicySession(services.database.db, { userId: userID, policy });
    return session ? { ok: true as const, session } : { ok: false as const };
  };
  const issueSSHGrant = async (
    workspaceID: string,
    keyOwner: { userID: string; keyID: string },
    activeSession: { id: string; expiresAtMs: number } | null,
  ) => {
    const attemptID = await ensureReady(workspaceID, keyOwner.userID, { write: true });
    if (!services.runtimeHub.ready(attemptID))
      throw new CommandError("unavailable", "Workspace SSH runtime is not connected");
    const expires = activeSession
      ? Math.min(Date.now() + SSH_GRANT_TTL_MS, activeSession.expiresAtMs)
      : Date.now() + SSH_GRANT_TTL_MS;
    return services.runtimeAccess.issue({
      attemptID,
      channel: "ide",
      userID: keyOwner.userID,
      ...(activeSession
        ? { sessionID: activeSession.id, sessionExpiresAtMs: activeSession.expiresAtMs }
        : {}),
      sshKeyID: keyOwner.keyID,
      ownerToken: SSH_GRANT_OWNER,
      expires,
      mode: "top-level",
    });
  };

  return {
    secret: gatewaySecret,
    publicConfig: () => resolvePublicSSHConfig(services.kabiroOrigin, env),
    async authorize(request: Request): Promise<Response> {
      if (!validSecret(request)) return json({ error: "Forbidden" }, 403);
      try {
        const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const { username, fingerprint, verifyOnly } = (parsed.value ?? {}) as Record<
          string,
          unknown
        >;
        const workspaceID =
          typeof username === "string" ? parseWorkspaceSSHUsername(username) : null;
        const keyOwner =
          workspaceID && typeof fingerprint === "string" && fingerprint
            ? await services.sshKeys.resolveUserByFingerprint(fingerprint)
            : null;
        if (!workspaceID || !keyOwner) return json({ error: "Unauthorized" }, 401);
        const policyCheck = await resolvePolicySession(keyOwner.userID);
        if (!policyCheck.ok)
          return json(
            {
              error:
                "Active company sign-in session required for SSH. Sign in to Kabiro and retry.",
            },
            401,
          );
        if (verifyOnly === true) {
          await resolveAuthorizedWorkspaceIn(
            services.database.db,
            { workspaceID, userID: keyOwner.userID },
            { write: true },
          );
          return json({ ok: true }, 200);
        }
        return json(
          { streamToken: await issueSSHGrant(workspaceID, keyOwner, policyCheck.session) },
          200,
        );
      } catch (cause) {
        return cause instanceof CommandError
          ? json({ error: cause.message }, cause.status)
          : json({ error: "SSH authorization failed" }, 500);
      }
    },
    authorizeStream(request: Request, subPath: "/exec" | "/tcp"): RuntimeSocketData | Response {
      if (!validSecret(request)) return json({ error: "Forbidden" }, 403);
      const token = request.headers.get(STREAM_TOKEN_HEADER) ?? "";
      const entry = token ? services.runtimeAccess.get(token) : undefined;
      if (entry?.channel !== "ide" || entry.ownerToken !== SSH_GRANT_OWNER)
        return json({ error: "Unauthorized" }, 401);
      if (!services.runtimeHub.ready(entry.attemptID))
        return json({ error: "Workspace SSH runtime is not connected" }, 503);
      return {
        attemptID: entry.attemptID,
        channel: "ssh",
        path: `${subPath}${subPath === "/tcp" ? new URL(request.url).search : ""}`,
        accessToken: token,
        owner: {
          userID: entry.userID,
          projectID: entry.projectID,
          ...(entry.sessionID ? { sessionID: entry.sessionID } : {}),
          expiresAtMs: entry.expires,
        },
      };
    },
    revoke(request: Request): Response {
      if (!validSecret(request)) return json({ error: "Forbidden" }, 403);
      const token = request.headers.get(STREAM_TOKEN_HEADER) ?? "";
      if (token) services.runtimeAccess.revoke(token);
      return new Response(null, { status: 204 });
    },
    startProcess(options: {
      httpPort: number;
      listenHost?: string | undefined;
      listenPort: number;
      binaryPath?: string | undefined;
      restartBackoffBaseMs?: number | undefined;
      restartBackoffMaxMs?: number | undefined;
    }) {
      return track(
        (async () => {
          if (closing) throw new Error("SSH gateway is closing");
          if (runningProcess || pending.size)
            throw new Error("SSH gateway is already starting or running");
          const binary =
            options.binaryPath ??
            (existsSync("/usr/local/bin/kabiro-runtime-connector")
              ? "/usr/local/bin/kabiro-runtime-connector"
              : "kabiro-runtime-connector");
          const baseMs = Math.max(10, options.restartBackoffBaseMs ?? 1_000);
          const maxMs = Math.max(baseMs, options.restartBackoffMaxMs ?? 30_000);
          const seed = services.hostKeySecret ?? env["KABIRO_AUTH_SECRET"] ?? gatewaySecret;
          const configJSON = JSON.stringify({
            listenAddr: `${options.listenHost ?? "0.0.0.0"}:${options.listenPort}`,
            authorizeURL: `http://127.0.0.1:${options.httpPort}/internal/ssh-gateway/authorize`,
            streamURL: `ws://127.0.0.1:${options.httpPort}/internal/ssh-gateway`,
            secret: gatewaySecret,
            hostKeySeed: createHmac("sha256", seed)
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
            const ready = await readBanner(proc.stdout, 10_000).catch((e) => e as Error);
            if (!ready || ready instanceof Error) {
              await stopProcess(proc);
              const detail = (await Promise.race([stderr, Bun.sleep(300).then(() => "")])).trim();
              throw new Error(
                `SSH gateway failed to start: ${detail || (ready instanceof Error ? ready.message : "timed out")}`,
              );
            }
            return { proc, stderr, ...ready };
          };

          const initial = await spawnGateway();
          if (closing) {
            await stopProcess(initial.proc);
            return;
          }
          let currentProc: ReturnType<typeof Bun.spawn> | null = initial.proc;
          let [stopped, attempts] = [false, 0];
          let timer: ReturnType<typeof setTimeout> | null = null;
          let stopping: Promise<void> | undefined;
          const handle = {
            listenAddr: initial.listenAddr,
            hostKeyFingerprint: initial.hostKeyFingerprint,
            stop() {
              if (stopping) return stopping;
              stopped = true;
              if (timer !== null) clearTimeout(timer);
              timer = null;
              if (runningProcess === handle) runningProcess = null;
              const p = currentProc;
              currentProc = null;
              stopping = track(
                (async () => {
                  if (p) await stopProcess(p);
                })(),
              );
              return stopping;
            },
          };
          const retry = (startedAt: number) => {
            if (stopped || closing) return;
            if (Date.now() - startedAt >= 60_000) attempts = 0;
            timer = setTimeout(
              () => {
                timer = null;
                if (stopped || closing) return;
                void track(
                  spawnGateway().then(
                    async (next) => {
                      if (stopped || closing) {
                        await stopProcess(next.proc);
                        return;
                      }
                      currentProc = next.proc;
                      handle.listenAddr = next.listenAddr;
                      handle.hostKeyFingerprint = next.hostKeyFingerprint;
                      watch(next.proc, next.stderr, Date.now());
                    },
                    (cause) => {
                      if (stopped || closing) return;
                      logFailure(
                        "Kabiro SSH gateway restart failed; retrying with backoff",
                        cause,
                        {
                          component: "ssh-gateway",
                          attempt: attempts,
                        },
                      );
                      retry(startedAt);
                    },
                  ),
                );
              },
              Math.min(maxMs, baseMs * 2 ** Math.min(attempts++, 10)),
            );
            timer.unref();
          };
          const watch = (
            proc: ReturnType<typeof Bun.spawn>,
            stderr: Promise<string>,
            startedAt: number,
          ) => {
            void track(
              proc.exited.then(async (exitCode) => {
                if (stopped || closing || currentProc !== proc) return;
                currentProc = null;
                services.runtimeAccess.revokeOwner(SSH_GRANT_OWNER);
                const err = (await Promise.race([stderr, Bun.sleep(200).then(() => "")])).trim();
                logFailure(
                  "Kabiro SSH gateway exited unexpectedly; scheduling restart",
                  new Error(`ssh-gateway exited with code ${exitCode}${err ? `: ${err}` : ""}`),
                  { component: "ssh-gateway", exitCode },
                );
                retry(startedAt);
              }),
            );
          };

          runningProcess = handle;
          watch(initial.proc, initial.stderr, Date.now());
          return handle;
        })(),
      );
    },
    close() {
      if (shutdown) return shutdown;
      closing = true;
      services.runtimeAccess.revokeOwner(SSH_GRANT_OWNER);
      const proc = runningProcess;
      runningProcess = null;
      shutdown = (async () => {
        await proc?.stop();
        while (pending.size) await Promise.allSettled([...pending]);
      })();
      return shutdown;
    },
  };
}
