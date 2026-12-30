import type { CodingReasoning, ModelProvider } from "#domain/models";
import type { SystemContract } from "#domain/system-contract";

const TOOLS = "/opt/kabiro-tools/opt/kabiro/opencode";
const NATIVE_TOOL_SHELL = `unset BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH
for v in $(env | awk -F= '/^(BUN_INSPECT|BUN_CONFIG|LD_)[A-Za-z0-9_]*=/ {print $1}' 2>/dev/null); do unset "$v"; done
unset v; kabiro_runtime=; kabiro_libc=
for p in /lib/ld-musl-*.so.1; do [ -e "$p" ] && [ -x ${TOOLS}/musl/bun ] && { kabiro_libc=musl; kabiro_runtime=${TOOLS}/musl/bun; break; }; done
[ -n "$kabiro_runtime" ] || for p in /lib/*/libc.so.6 /lib64/ld-linux-*.so.* /lib/ld-linux-*.so.*; do [ -e "$p" ] && [ -x ${TOOLS}/glibc/bun ] && { kabiro_libc=glibc; kabiro_runtime=${TOOLS}/glibc/bun; break; }; done
[ -n "$kabiro_runtime" ] || for c in glibc musl; do "${TOOLS}/$c/bun" --version >/dev/null 2>&1 && { kabiro_libc=$c; kabiro_runtime=${TOOLS}/$c/bun; break; }; done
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
  readonly companionRepos?: SystemContract["companionRepos"];
  readonly companionRoot?: string;
  readonly languageServers?: SystemContract["languageServers"];
  readonly modelBaseURL: string;
  readonly modelToken: string;
  readonly modelID: string;
  readonly subagentModelID?: string;
  readonly modelIDs: readonly string[];
  readonly provider?: ModelProvider;
  readonly models?: readonly { id: string; provider: ModelProvider }[];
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
[ -f "$OPENCODE_DB" ] || cp ${TOOLS}/server/template.db "$OPENCODE_DB" 2>/dev/null || true
${NATIVE_TOOL_SHELL}
cfg_dir="/tmp/kabiro-opencode-config"; mkdir -p "$cfg_dir" || exit
if [ -d ${TOOLS}/server/config ]; then cp -f ${TOOLS}/server/config/opencode.json ${TOOLS}/server/config/AGENTS.md "$cfg_dir/" && chmod 600 "$cfg_dir/opencode.json" && chmod 400 "$cfg_dir/AGENTS.md" || exit; fi
export KABIRO_NATIVE_LIBC="$kabiro_libc" KABIRO_OPENCODE_CONFIG_DIR="$cfg_dir"
aot="${TOOLS}/server/opencode-server-$kabiro_libc.aot"; [ -f "$aot" ] && exec "$kabiro_runtime" --aot-program-file "$aot"
entry=${TOOLS}/server/dist/server.js; [ -f "$entry" ] || entry=${TOOLS}/server/server.mjs
exec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install "$entry"`,
    ],
    env: {
      ...(agent.companionRepos?.length
        ? {
            KABIRO_COMPANION_REPOS: JSON.stringify(
              agent.companionRepos.map(({ alias, projectSlug }) => ({
                alias,
                path: `${agent.companionRoot ?? "/workspace"}/repos/${alias}`,
                projectSlug,
              })),
            ),
          }
        : {}),
      KABIRO_BUILD_BROWSER_URL: agent.browserURL,
      KABIRO_BUILD_BROWSER_TOKEN: agent.browserToken,
      OPENCODE_PASSWORD: agent.modelToken,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      KABIRO_OPENCODE_TOKEN: agent.modelToken,
      KABIRO_OPENCODE_CONFIG: JSON.stringify({
        skills: ["/run/kabiro-skills/admitted"],
        ...(agent.languageServers ? { lsp: agent.languageServers } : {}),
        model: `kabiro/${agent.modelID}`,
        ...(agent.subagentModelID && agent.subagentModelID !== agent.modelID
          ? {
              agents: {
                explore: { model: `kabiro/${agent.subagentModelID}` },
                general: { model: `kabiro/${agent.subagentModelID}` },
              },
            }
          : {}),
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
              (
                agent.models ??
                agent.modelIDs.map((id) => ({ id, provider: agent.provider ?? "openai" }))
              ).map(({ id, provider }) => [
                id,
                {
                  ...openCodeModelMetadata(provider, id),
                  ...openCodeModelConfiguration({
                    provider,
                    modelID: id,
                    ...(provider === agent.provider && agent.reasoningEffort
                      ? { reasoningEffort: agent.reasoningEffort }
                      : {}),
                  }),
                },
              ]),
            ),
          },
        },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    },
  };
}

const verificationRunner = [
  'const { spawnSync } = require("node:child_process"), { openSync, writeFileSync } = require("node:fs"), dir = require("node:os").homedir() + "/.kabiro-runner/", cwd = process.cwd();',
  'process.env.KABIRO_CHECKOUT_ROOT = cwd; const rel = process.env.KABIRO_RUNNER_CONFIG.includes("    KABIRO_RELEASE_ID: "); if (rel) process.env.KABIRO_RELEASE_SOURCE = cwd;',
  'writeFileSync(dir + "config.yml", process.env.KABIRO_RUNNER_CONFIG.replace("  envs:\\n", e => e + "    KABIRO_CHECKOUT_ROOT: " + JSON.stringify(cwd) + "\\n" + (rel ? "    KABIRO_RELEASE_SOURCE: " + JSON.stringify(cwd) + "\\n" : "")), { mode: 0o600 });',
  "const env = { ...process.env }; delete env.KABIRO_RUNNER_CONFIG; delete process.env.KABIRO_RUNNER_CONFIG;",
  'const log = openSync(dir + "runner.log", "a", 0o600), res = spawnSync("/opt/kabiro-tools/usr/local/bin/forgejo-runner", ["one-job", "--wait", ...(process.env.KABIRO_RUNNER_HANDLE ? ["--handle", process.env.KABIRO_RUNNER_HANDLE] : []), "--config", dir + "config.yml"], { env, stdio: ["ignore", log, log] });',
  'if (res.error || res.status !== 0) { console.error("Verification runner failed; inspect its runtime log"); process.exit(1); }',
].join("\n");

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
      `umask 077; mkdir -p "$HOME/.kabiro-runner" || exit\n${NATIVE_TOOL_SHELL}\nexec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install -e '${verificationRunner}'`,
    ],
    env: {
      ...(input.handle ? { KABIRO_RUNNER_HANDLE: input.handle } : {}),
      ...pubEnv,
      KABIRO_RUNNER_CONFIG: [
        "log:\n  level: info\n  job_level: info\nrunner:\n  capacity: 1\n  timeout: 30m\n  shutdown_timeout: 1m\n  envs:",
        ...Object.entries(pubEnv).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`),
        "cache:\n  enabled: false\nhost:\n  workdir_parent: /tmp/kabiro-actions\nserver:\n  connections:\n    kabiro:",
        `      url: ${JSON.stringify(input.forgeURL)}`,
        `      uuid: ${JSON.stringify(input.runnerUUID)}`,
        `      token: ${JSON.stringify(input.runnerToken)}`,
        "      fetch_interval: 250ms\n      labels:",
        `        - ${JSON.stringify(`${input.runnerLabel}:host`)}`,
        ...(pub ? [`        - ${JSON.stringify(`kabiro-release-${pub.id}:host`)}`] : []),
        "",
      ].join("\n"),
    },
  };
}
