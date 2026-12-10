import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { and, eq, sql as expression, gt } from "drizzle-orm";
import { emergencyAdministratorID } from "#auth/policy";
import type { createDatabase } from "#db/client";
import { authSession } from "#db/schema";
import { DEFAULT_SSH_PORT, parseWorkspaceSSHUsername } from "#domain/workspace";
import type { RuntimeIdentityPolicyReader } from "../../platform/access/runtime";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { RuntimeSocketData } from "../runtime/api";
import { createWorkspaceComputeAccess } from "./compute-access";

const GATEWAY_SECRET_HEADER = "x-kabiro-ssh-gateway-secret";
const STREAM_TOKEN_HEADER = "x-kabiro-ssh-stream-token";
const PENDING_STREAM_TTL_MS = 30_000;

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

        const auth = await services.database.client.begin((sql) =>
          workspaceAuthorityIn(sql, workspaceID, keyOwner.userID),
        );
        if (auth.permission !== "collaborate") {
          throw new CommandError("forbidden", "Developer Workspace access is required for SSH");
        }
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
    }): Promise<{
      listenAddr: string;
      hostKeyFingerprint: string;
      stop: () => Promise<void>;
    }> {
      const binary =
        options.binaryPath ??
        env["KABIRO_RUNTIME_CONNECTOR_BINARY"] ??
        (existsSync("/usr/local/bin/kabiro-runtime-connector")
          ? "/usr/local/bin/kabiro-runtime-connector"
          : "kabiro-runtime-connector");
      const listenHost = options.listenHost ?? "0.0.0.0";
      const configJSON = JSON.stringify({
        listenAddr: `${listenHost}:${options.listenPort}`,
        authorizeURL: `http://127.0.0.1:${options.httpPort}/internal/ssh-gateway/authorize`,
        streamURL: `ws://127.0.0.1:${options.httpPort}/internal/ssh-gateway/stream`,
        secret: gatewaySecret,
        hostKeySeed: hostKeySeed(),
      });

      const proc = Bun.spawn([binary, "ssh-gateway"], {
        stdin: new Blob([configJSON]),
        stdout: "pipe",
        stderr: "pipe",
      });

      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let ready: { listenAddr: string; hostKeyFingerprint: string } | undefined;
      const deadline = Date.now() + 10_000;
      while (!ready && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(Math.max(50, deadline - Date.now())).then(() => null),
        ]);
        if (!chunk || chunk.done) break;
        buffered += decoder.decode(chunk.value, { stream: true });
        const nl = buffered.indexOf("\n");
        if (nl !== -1) {
          ready = JSON.parse(buffered.slice(0, nl)) as {
            listenAddr: string;
            hostKeyFingerprint: string;
          };
          break;
        }
      }
      reader.releaseLock();
      if (!ready) {
        proc.kill();
        const errText = await new Response(proc.stderr).text().catch(() => "");
        throw new Error(`SSH gateway failed to start: ${errText.trim() || "timed out"}`);
      }

      const handle = {
        listenAddr: ready.listenAddr,
        hostKeyFingerprint: ready.hostKeyFingerprint,
        async stop() {
          if (runningProcess === handle) runningProcess = null;
          proc.kill("SIGTERM");
          await Promise.race([proc.exited, Bun.sleep(3_000)]);
          if (proc.exitCode === null) proc.kill("SIGKILL");
        },
      };
      runningProcess = handle;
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
