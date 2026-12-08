import type { CodingReasoning } from "#domain/conversation/model-settings";
import { nativeToolShell } from "./native-tool";
import { openCodeModelConfiguration, openCodeModelMetadata } from "./opencode-model";

export interface RuntimeAgentConfiguration {
  readonly modelBaseURL: string;
  readonly modelToken: string;
  readonly modelID: string;
  readonly modelIDs: readonly string[];
  readonly provider?: "openai" | "anthropic" | "deepseek";
  readonly reasoningEffort?: CodingReasoning;
  readonly browserToolsImage: string;
  readonly browserURL: string;
  readonly browserToken: string;
}

// The pinned OpenCode process inside the native Work container.
export function runtimeAgentProcess(agent: RuntimeAgentConfiguration) {
  return {
    name: "agent",
    command: [
      "sh",
      "-c",
      `umask 077; git_dir=$(git rev-parse --absolute-git-dir) || exit; export OPENCODE_DB="$git_dir/kabiro-opencode.db"
${nativeToolShell("bun")}
export KABIRO_NATIVE_LIBC="$kabiro_libc"
exec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install /opt/kabiro-tools/opt/kabiro/opencode/server/server.mjs`,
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
            package: openCodeModelConfiguration(agent).package,
            canonical: agent.provider ?? "openai",
            env: ["KABIRO_OPENCODE_TOKEN"],
            name: "Kabiro",
            settings: {
              transport: "http",
              compaction: { type: "summary" },
              baseURL: agent.modelBaseURL,
              apiKey: agent.modelToken,
              ...openCodeModelConfiguration(agent).settings,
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
