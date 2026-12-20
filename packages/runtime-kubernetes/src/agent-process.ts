import type { CodingReasoning, ModelProvider } from "#domain/models";

const NATIVE_TOOL_SHELL = `unset BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH
for v in $(env | awk -F= '/^(BUN_INSPECT|BUN_CONFIG|LD_)[A-Za-z0-9_]*=/ {print $1}' 2>/dev/null); do unset "$v"; done
unset v; kabiro_runtime=; kabiro_libc=
for m in /lib/ld-musl-*.so.1; do
  [ -e "$m" ] && [ -x /opt/kabiro-tools/opt/kabiro/opencode/musl/bun ] && { kabiro_libc=musl; kabiro_runtime=/opt/kabiro-tools/opt/kabiro/opencode/musl/bun; break; }
done
if [ -z "$kabiro_runtime" ]; then
  for g in /lib/*/libc.so.6 /lib64/ld-linux-*.so.* /lib/ld-linux-*.so.*; do
    [ -e "$g" ] && [ -x /opt/kabiro-tools/opt/kabiro/opencode/glibc/bun ] && { kabiro_libc=glibc; kabiro_runtime=/opt/kabiro-tools/opt/kabiro/opencode/glibc/bun; break; }
  done
fi
if [ -z "$kabiro_runtime" ]; then
  for c in glibc musl; do
    cand="/opt/kabiro-tools/opt/kabiro/opencode/$c/bun"
    "$cand" --version >/dev/null 2>&1 && { kabiro_libc="$c"; kabiro_runtime="$cand"; break; }
  done
fi
[ -n "$kabiro_runtime" ] || { printf '%s\\n' 'Kabiro bun requires the read-only tools image and a supported glibc or musl Project runtime.' >&2; exit 1; }`;

const openCodeModelMetadata = (provider: ModelProvider | undefined, modelID: string) =>
  (provider ?? "openai") === "openai" && ["gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"].includes(modelID)
    ? {
        name: modelID,
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      }
    : { name: modelID };

const PROVIDER_PACKAGES: Record<Exclude<ModelProvider, "openai">, string> = {
  anthropic: "@opencode/ai/providers/anthropic",
  deepseek: "@opencode/ai/providers/deepseek",
  google: "@opencode/ai/providers/google",
};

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

export function runtimeAgentProcess(agent: RuntimeAgentConfiguration) {
  const modelConfig = openCodeModelConfiguration(agent);
  return {
    name: "agent",
    command: [
      "/bin/sh",
      "-c",
      `umask 077; git_dir=$(git rev-parse --absolute-git-dir) || exit; export OPENCODE_DB="$git_dir/kabiro-opencode.db"
[ -f "$OPENCODE_DB" ] || cp /opt/kabiro-tools/opt/kabiro/opencode/server/template.db "$OPENCODE_DB" 2>/dev/null || true
${NATIVE_TOOL_SHELL}
export KABIRO_NATIVE_LIBC="$kabiro_libc" KABIRO_OPENCODE_CONFIG_DIR=/opt/kabiro-tools/opt/kabiro/opencode/server/config
kabiro_aot="/opt/kabiro-tools/opt/kabiro/opencode/server/opencode-server-$kabiro_libc.aot"
[ -f "$kabiro_aot" ] && exec "$kabiro_runtime" --aot-program-file "$kabiro_aot"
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

const verificationSupervisor = `
const { spawn } = require("node:child_process"), { openSync, writeFileSync } = require("node:fs");
const dir = require("node:os").homedir() + "/.kabiro-runner/";
let cfg = process.env.KABIRO_RUNNER_CONFIG.replace("  envs:\\n", envs => {
  process.env.KABIRO_CHECKOUT_ROOT = process.cwd();
  let v = "    KABIRO_CHECKOUT_ROOT: " + JSON.stringify(process.env.KABIRO_CHECKOUT_ROOT) + "\\n";
  if (process.env.KABIRO_RUNNER_CONFIG.includes("    KABIRO_RELEASE_ID: ")) {
    process.env.KABIRO_RELEASE_SOURCE = process.env.KABIRO_CHECKOUT_ROOT;
    v += "    KABIRO_RELEASE_SOURCE: " + JSON.stringify(process.env.KABIRO_RELEASE_SOURCE) + "\\n";
  }
  return envs + v;
});
writeFileSync(dir + "config.yml", cfg, { mode: 0o600 });
const env = { ...process.env }; delete env.KABIRO_RUNNER_CONFIG; delete process.env.KABIRO_RUNNER_CONFIG;
const log = openSync(dir + "runner.log", "a", 0o600);
const runner = spawn("/opt/kabiro-tools/usr/local/bin/forgejo-runner", ["one-job", "--wait", ...(process.env.KABIRO_RUNNER_HANDLE ? ["--handle", process.env.KABIRO_RUNNER_HANDLE] : []), "--config", dir + "config.yml"], { env, stdio: ["ignore", log, log] });
let healthy = false;
const server = require("node:http").createServer((req, res) => { res.writeHead(req.url === "/health" ? (healthy ? 200 : 503) : 404); res.end(); });
const fail = () => { healthy = false; console.error("Verification runner failed; inspect its runtime log"); runner.kill(); setTimeout(() => process.exit(1), 500).unref(); server.close(() => process.exit(1)); server.closeAllConnections?.(); };
runner.once("spawn", () => { healthy = true; }); runner.once("error", fail); runner.once("exit", c => { if (c !== 0) fail(); });
server.once("error", fail); server.listen(4500, "127.0.0.1");`;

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

export function runtimeVerificationProcess(input: RuntimeVerification) {
  const pub = input.publication;
  const reg = pub ? new URL(pub.registryURL ?? input.forgeURL) : undefined;
  const pubEnv =
    pub && reg
      ? {
          NODE_USE_ENV_PROXY: "1",
          KABIRO_RELEASE_ID: pub.id,
          KABIRO_RELEASE_VERSION: pub.version,
          KABIRO_RELEASE_CREDENTIAL_URL: pub.credentialURL,
          KABIRO_RELEASE_CREDENTIAL_TOKEN: pub.credentialToken,
          KABIRO_RELEASE_REGISTRY: reg.host,
          KABIRO_RELEASE_REGISTRY_URL: reg.origin,
        }
      : {};
  return {
    name: "verification",
    command: [
      "/bin/sh",
      "-c",
      `umask 077; mkdir -p "$HOME/.kabiro-runner" || exit\n${NATIVE_TOOL_SHELL}\nexec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install -e '${verificationSupervisor}'`,
    ],
    env: {
      ...(input.handle ? { KABIRO_RUNNER_HANDLE: input.handle } : {}),
      ...pubEnv,
      KABIRO_RUNNER_CONFIG: [
        "log:",
        "  level: info",
        "  job_level: info",
        "runner:",
        "  capacity: 1",
        "  timeout: 30m",
        "  shutdown_timeout: 1m",
        "  envs:",
        ...Object.entries(pubEnv).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`),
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
        ...(pub ? [`        - ${JSON.stringify(`kabiro-release-${pub.id}:host`)}`] : []),
        "",
      ].join("\n"),
    },
  };
}
