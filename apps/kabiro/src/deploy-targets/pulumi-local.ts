import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunnerEnvironment, resolvePulumiStateBackend } from "./pulumi-env";
import {
  buildRunnerShellScript,
  parsePulumiExecutionOutput,
  scrubRunnerLogs,
} from "./pulumi-output";
import {
  DEFAULT_DEADLINE_SECONDS,
  type DeployRunnerRequest,
  type DeployRunnerResult,
} from "./pulumi-types";

const LOCAL_RUNNER_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export function buildLocalRunnerProcessEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  builtEnv: Readonly<Record<string, string>>,
  overrides: {
    repositoryCloneUrl: string;
    workdir: string;
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of LOCAL_RUNNER_ENV_ALLOWLIST) {
    const value = hostEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    ...builtEnv,
    KABIRO_REPO_CLONE_URL: overrides.repositoryCloneUrl,
    KABIRO_PULUMI_WORKDIR: overrides.workdir,
  };
}

export async function executeLocalPulumiCli(
  request: DeployRunnerRequest,
  options: { runtimeSecret: string; timeoutMs?: number },
): Promise<DeployRunnerResult> {
  const scratchDir = await mkdtemp(join(tmpdir(), "kabiro-pulumi-"));
  const secretsDir = join(scratchDir, "secrets");
  const repoWorkdir = join(scratchDir, "repo");
  const stateBackend = resolvePulumiStateBackend({
    projectId: request.projectId,
    target: request.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: secretsDir,
  });
  const built = buildRunnerEnvironment({
    request,
    stateBackend,
    secretMountDir: secretsDir,
  });

  try {
    await Bun.$`mkdir -p ${secretsDir}`.quiet();
    for (const [name, content] of Object.entries(built.files)) {
      const targetPath = join(secretsDir, name);
      await writeFile(targetPath, content, { mode: 0o600 });
      await chmod(targetPath, 0o600);
    }

    const script = buildRunnerShellScript({
      mode: request.mode,
      commitSha: request.commitSha,
      workingDir: request.target.workingDir || "infra",
      stackName: request.target.stackName,
      stackConfigEntries: built.stackConfigEntries,
      secretConfigEntries: built.secretConfigEntries,
    });

    const proc = Bun.spawn(["/bin/sh", "-c", script], {
      cwd: scratchDir,
      env: buildLocalRunnerProcessEnv(process.env, built.env, {
        repositoryCloneUrl: request.repositoryCloneUrl,
        workdir: repoWorkdir,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeoutMs = options.timeoutMs ?? DEFAULT_DEADLINE_SECONDS * 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    const combined = `${stdout}\n${stderr}`;
    const scrubbedLogs = scrubRunnerLogs(combined, built.secretsToScrub);

    if (timedOut) {
      return {
        status: request.mode === "apply" ? "uncertain" : "failed",
        error:
          request.mode === "apply"
            ? "Local Pulumi runner timed out during apply. Refresh state to verify live resources."
            : "Local Pulumi preview timed out.",
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    if (exitCode !== 0) {
      return {
        status: "failed",
        error: `Pulumi ${request.mode} exited with code ${exitCode}.`,
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    const parsed = parsePulumiExecutionOutput({
      rawLogs: combined,
      fallbackOutputs: {
        deployedVersion: request.releaseVersion,
        environment: request.target.environment,
        stateBackend:
          request.target.stateBackendMode === "external"
            ? (request.target.stateBackendUrl ?? "external")
            : "kabiro-garage-encrypted",
      },
    });
    return {
      status: "ok",
      plan: parsed.plan,
      liveUrls: parsed.liveUrls,
      logs: scrubbedLogs,
      executionMode: "local-pulumi",
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}
