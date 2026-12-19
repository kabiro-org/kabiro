import type { CodingReasoning, ModelProvider } from "#domain/models";

// Fixed Kabiro tools from the native read-only image volume. This selects a
// shipped ABI, never a Project executable, copied payload or runtime provider.
function nativeToolShell() {
  return `unset BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH
for kabiro_var in $(env | awk -F= '/^(BUN_INSPECT|BUN_CONFIG|LD_)[A-Za-z0-9_]*=/ {print $1}' 2>/dev/null); do unset "$kabiro_var"; done
unset kabiro_var
kabiro_runtime=
kabiro_libc=
for kabiro_musl in /lib/ld-musl-*.so.1; do
  if [ -e "$kabiro_musl" ] && [ -x /opt/kabiro-tools/opt/kabiro/opencode/musl/bun ]; then
    kabiro_libc=musl
    kabiro_runtime=/opt/kabiro-tools/opt/kabiro/opencode/musl/bun
    break
  fi
done
unset kabiro_musl
if [ -z "$kabiro_runtime" ]; then
  for kabiro_glibc in /lib/*/libc.so.6 /lib64/ld-linux-*.so.* /lib/ld-linux-*.so.*; do
    if [ -e "$kabiro_glibc" ] && [ -x /opt/kabiro-tools/opt/kabiro/opencode/glibc/bun ]; then
      kabiro_libc=glibc
      kabiro_runtime=/opt/kabiro-tools/opt/kabiro/opencode/glibc/bun
      break
    fi
  done
  unset kabiro_glibc
fi
if [ -z "$kabiro_runtime" ]; then
  for kabiro_try in glibc musl; do
    kabiro_candidate="/opt/kabiro-tools/opt/kabiro/opencode/$kabiro_try/bun"
    if "$kabiro_candidate" --version >/dev/null 2>&1; then
      kabiro_libc="$kabiro_try"
      kabiro_runtime="$kabiro_candidate"
      break
    fi
  done
  unset kabiro_try kabiro_candidate
fi
if [ -z "$kabiro_runtime" ]; then
  printf '%s\\n' 'Kabiro bun requires the read-only tools image and a supported glibc or musl Project runtime.' >&2
  exit 1
fi`;
}

// Reviewed Azure model/version: gpt-6.1-sol-2026-09-29. Keep the selected
// deployment's native context independent of a retained models.dev cache.
// https://learn.microsoft.com/azure/foundry/openai/how-to/reasoning
function openCodeModelMetadata(provider: ModelProvider | undefined, modelID: string) {
  if (
    (provider ?? "openai") === "openai" &&
    ["gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"].includes(modelID)
  )
    return {
      name: modelID,
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    };
  // A deployment alias is not proof of its underlying model or capabilities.
  return { name: modelID };
}

const PROVIDER_PACKAGES: Record<Exclude<ModelProvider, "openai">, string> = {
  anthropic: "@opencode/ai/providers/anthropic",
  deepseek: "@opencode/ai/providers/deepseek",
  google: "@opencode/ai/providers/google",
};

// Used by both the native access probe and the runtime composition. Absence of
// reasoning identifies a frozen historical configuration, never a new default.
export function openCodeModelConfiguration(input: {
  provider?: ModelProvider;
  modelID: string;
  reasoningEffort?: CodingReasoning;
}) {
  const provider = input.provider ?? "openai";
  if (provider !== "openai") return { package: PROVIDER_PACKAGES[provider], settings: {} };
  return {
    package: input.reasoningEffort
      ? "@opencode/ai/providers/openai/responses"
      : "@opencode/ai/providers/openai/chat",
    settings: input.reasoningEffort
      ? {
          reasoningEffort: input.reasoningEffort,
          store: false,
          include: ["reasoning.encrypted_content"],
        }
      : input.modelID === "gpt-5.6-terra"
        ? { reasoningEffort: "none" as const }
        : {},
  };
}

interface RuntimeAgentConfiguration {
  readonly modelBaseURL: string;
  readonly modelToken: string;
  readonly modelID: string;
  readonly modelIDs: readonly string[];
  readonly provider?: ModelProvider;
  readonly reasoningEffort?: CodingReasoning;
  readonly browserURL: string;
  readonly browserToken: string;
}

// The pinned OpenCode process inside the native Work container.
export function runtimeAgentProcess(agent: RuntimeAgentConfiguration) {
  const modelConfig = openCodeModelConfiguration(agent);
  return {
    name: "agent",
    command: [
      "/bin/sh",
      "-c",
      `umask 077; git_dir=$(git rev-parse --absolute-git-dir) || exit; export OPENCODE_DB="$git_dir/kabiro-opencode.db"
[ -f "$OPENCODE_DB" ] || cp /opt/kabiro-tools/opt/kabiro/opencode/server/template.db "$OPENCODE_DB" 2>/dev/null || true
${nativeToolShell()}
export KABIRO_NATIVE_LIBC="$kabiro_libc"
export KABIRO_OPENCODE_CONFIG_DIR=/opt/kabiro-tools/opt/kabiro/opencode/server/config
kabiro_aot="/opt/kabiro-tools/opt/kabiro/opencode/server/opencode-server-$kabiro_libc.aot"
if [ -f "$kabiro_aot" ]; then
  exec "$kabiro_runtime" --aot-program-file "$kabiro_aot"
fi
kabiro_entry=/opt/kabiro-tools/opt/kabiro/opencode/server/dist/server.js
[ -f "$kabiro_entry" ] || kabiro_entry=/opt/kabiro-tools/opt/kabiro/opencode/server/server.mjs
exec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install "$kabiro_entry"`,
    ],
    env: {
      KABIRO_BUILD_BROWSER_URL: agent.browserURL,
      KABIRO_BUILD_BROWSER_TOKEN: agent.browserToken,
      OPENCODE_PASSWORD: agent.modelToken,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      KABIRO_OPENCODE_TOKEN: agent.modelToken,
      KABIRO_OPENCODE_CONFIG: JSON.stringify({
        skills: ["/run/kabiro-skills/admitted"],
        model: `kabiro/${agent.modelID}`,
        providers: {
          kabiro: {
            package: modelConfig.package,
            canonical: agent.provider ?? "openai",
            env: ["KABIRO_OPENCODE_TOKEN"],
            name: "Kabiro",
            settings: {
              transport: "http",
              compaction: { type: "summary" },
              baseURL: agent.modelBaseURL,
              apiKey: agent.modelToken,
              ...modelConfig.settings,
            },
            models: Object.fromEntries(
              agent.modelIDs.map((id) => [id, openCodeModelMetadata(agent.provider, id)]),
            ),
          },
        },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    },
  };
}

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

interface RuntimeVerification {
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
  const registryURL = publication ? new URL(publication.registryURL ?? input.forgeURL) : undefined;
  const publicationEnvironment =
    publication && registryURL
      ? {
          // Node's fetch must use the existing native egress proxy. This enables
          // its standard proxy support without changing destinations or TLS trust.
          NODE_USE_ENV_PROXY: "1",
          KABIRO_RELEASE_ID: publication.id,
          KABIRO_RELEASE_VERSION: publication.version,
          KABIRO_RELEASE_CREDENTIAL_URL: publication.credentialURL,
          KABIRO_RELEASE_CREDENTIAL_TOKEN: publication.credentialToken,
          KABIRO_RELEASE_REGISTRY: registryURL.host,
          KABIRO_RELEASE_REGISTRY_URL: registryURL.origin,
        }
      : {};
  return {
    name: "verification",
    command: [
      "/bin/sh",
      "-c",
      `umask 077; mkdir -p "$HOME/.kabiro-runner" || exit
${nativeToolShell()}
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
        "      fetch_interval: 250ms",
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
