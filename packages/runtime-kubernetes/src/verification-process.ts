import { nativeToolShell } from "./native-tool";

// Runs inside the native Work container. The upstream runner stays unmodified;
// its failure must terminate Kabiro-owned managed process, not leave a healthy shell.
const verificationSupervisor = `
const { spawn } = require("node:child_process");
const { openSync, writeFileSync } = require("node:fs");
const directory = require("node:os").homedir() + "/.kabiro-runner/";
let config = process.env.KABIRO_RUNNER_CONFIG;
// The Connector starts this process in the selected checkout, after Work path remapping.
config = config.replace("  envs:\\n", envs => {
  process.env.KABIRO_CHECKOUT_ROOT = process.cwd();
  let values = "    KABIRO_CHECKOUT_ROOT: " + JSON.stringify(process.env.KABIRO_CHECKOUT_ROOT) + "\\n";
  if (config.includes("    KABIRO_RELEASE_ID: ")) {
    process.env.KABIRO_RELEASE_SOURCE = process.env.KABIRO_CHECKOUT_ROOT;
    values += "    KABIRO_RELEASE_SOURCE: " + JSON.stringify(process.env.KABIRO_RELEASE_SOURCE) + "\\n";
  }
  return envs + values;
});
writeFileSync(directory + "config.yml", config, { mode: 0o600 });
const runnerEnv = { ...process.env };
delete runnerEnv.KABIRO_RUNNER_CONFIG;
delete process.env.KABIRO_RUNNER_CONFIG;
const log = openSync(directory + "runner.log", "a", 0o600);
const runner = spawn("/opt/kabiro-tools/usr/local/bin/forgejo-runner", ["one-job", "--wait", ...(process.env.KABIRO_RUNNER_HANDLE ? ["--handle", process.env.KABIRO_RUNNER_HANDLE] : []), "--config", directory + "config.yml"], {
  env: runnerEnv,
  stdio: ["ignore", log, log],
});
let healthy = false;
const server = require("node:http").createServer((request, response) => {
  response.writeHead(request.url === "/health" ? (healthy ? 200 : 503) : 404);
  response.end();
});
function fail() {
  healthy = false;
  console.error("Verification runner failed; inspect its runtime log");
  runner.kill();
  setTimeout(() => process.exit(1), 500).unref();
  server.close(() => process.exit(1));
  server.closeAllConnections?.();
}
runner.once("spawn", () => { healthy = true; });
runner.once("error", fail);
runner.once("exit", code => {
  if (code !== 0) fail();
  // A completed one-job runner keeps the channel until Kabiro records the exact verdict and Stops.
});
server.once("error", fail);
server.listen(4500, "127.0.0.1");
`;

export interface RuntimeVerification {
  readonly forgeURL: string;
  readonly runnerUUID: string;
  readonly runnerToken: string;
  readonly runnerLabel: string;
  readonly handle?: string;
  readonly publication?: {
    id: string;
    version: string;
    credentialURL: string;
    credentialToken: string;
    registryURL?: string;
  };
}

// The pinned one-job owner inside the Substrate-owned native Work container.
export function runtimeVerificationProcess(input: RuntimeVerification) {
  const publication = input.publication;
  const publicationEnvironment = publication
    ? {
        // Node's fetch must use the existing native egress proxy. This enables
        // its standard proxy support without changing destinations or TLS trust.
        NODE_USE_ENV_PROXY: "1",
        KABIRO_RELEASE_ID: publication.id,
        KABIRO_RELEASE_VERSION: publication.version,
        KABIRO_RELEASE_CREDENTIAL_URL: publication.credentialURL,
        KABIRO_RELEASE_CREDENTIAL_TOKEN: publication.credentialToken,
        KABIRO_RELEASE_REGISTRY: new URL(publication.registryURL ?? input.forgeURL).host,
        KABIRO_RELEASE_REGISTRY_URL: new URL(publication.registryURL ?? input.forgeURL).origin,
      }
    : {};
  return {
    name: "verification",
    command: [
      "sh",
      "-c",
      `umask 077; mkdir -p "$HOME/.kabiro-runner" || exit
${nativeToolShell("bun")}
exec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install -e '${verificationSupervisor}'`,
    ],
    env: {
      ...(input.handle ? { KABIRO_RUNNER_HANDLE: input.handle } : {}),
      ...publicationEnvironment,
      KABIRO_RUNNER_CONFIG: [
        "log:",
        "  level: info",
        "  job_level: info",
        "runner:",
        "  capacity: 1",
        "  timeout: 30m",
        "  shutdown_timeout: 1m",
        "  envs:",
        ...Object.entries(publicationEnvironment).map(
          ([key, value]) => `    ${key}: ${JSON.stringify(value)}`,
        ),
        "cache:",
        "  enabled: false",
        "host:",
        "  workdir_parent: /tmp/kabiro-actions",
        "server:",
        "  connections:",
        "    kabiro:",
        `      url: ${JSON.stringify(input.forgeURL)}`,
        `      uuid: ${JSON.stringify(input.runnerUUID)}`,
        `      token: ${JSON.stringify(input.runnerToken)}`,
        "      fetch_interval: 1s",
        "      labels:",
        `        - ${JSON.stringify(`${input.runnerLabel}:host`)}`,
        ...(publication
          ? [`        - ${JSON.stringify(`kabiro-release-${publication.id}:host`)}`]
          : []),
        "",
      ].join("\n"),
    },
  };
}
