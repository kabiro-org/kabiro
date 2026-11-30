import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

// Isolated upstream process fixture. Only explicit live tests supply a native provider.
const directory = process.env.KABIRO_PROCESS_DIRECTORY ?? "/workspace/project";
const modelID = process.env.KABIRO_PROCESS_MODEL_ID ?? "owned-process-model";
const nativeProvider = process.env.KABIRO_PROCESS_NATIVE_PROVIDER
  ? JSON.parse(process.env.KABIRO_PROCESS_NATIVE_PROVIDER)
  : undefined;
if (process.env.KABIRO_PROCESS_SKILL_MANIFEST) {
  const installed = spawnSync(
    "/opt/kabiro/opencode/musl/bun",
    ["/opt/kabiro/opencode/server/install-skills.mjs"],
    { input: await readFile(process.env.KABIRO_PROCESS_SKILL_MANIFEST, "utf8"), encoding: "utf8" },
  );
  if (installed.status !== 0)
    throw new Error(`Owned skill installation failed: ${installed.stderr}`);
}
await mkdir("/root/.config/opencode", { recursive: true });
await mkdir(join(directory, ".git"), { recursive: true });
await writeFile(
  "/root/.config/opencode/opencode.json",
  JSON.stringify({
    model: `factory/${modelID}`,
    skills: ["/opt/kabiro/admitted-skills"],
    providers: {
      factory: {
        package: nativeProvider?.package ?? "@opencode/ai/providers/openai/chat",
        canonical: "openai",
        env: ["KABIRO_OPENCODE_TOKEN"],
        name: "Factory process fixture",
        settings: {
          transport: "http",
          compaction: { type: "summary" },
          baseURL: process.env.KABIRO_PROCESS_PROVIDER_URL ?? "http://127.0.0.1:4097/v1",
          apiKey: "owned-not-a-secret",
          ...(process.env.KABIRO_PROCESS_PROVIDER_URL && modelID === "gpt-5.6-terra"
            ? { reasoningEffort: "none" }
            : {}),
          ...nativeProvider?.settings,
        },
        models: {
          [modelID]: {
            name: "Controlled response",
            capabilities: {
              tools: true,
              input: ["text", "image"],
              output: ["text"],
            },
            limit: { context: 200000, output: 32000 },
            ...nativeProvider?.model,
          },
        },
      },
    },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  }),
);

const factoryConfig = await readFile("/root/.config/opencode/opencode.json", "utf8");
let processHandle;
let generation = 0;
let providerRequests = 0;
let browserTools = [];
let imageRequests = 0;
let browserContextRequests = 0;
let factoryPolicyRequests = 0;
let requiredSkillRequests = 0;
let summaryRequests = 0;
let hold = true;
let reportUsage = false;
let failure;
let spawnChild = false;
let runTool = false;
let shellEffect = false;
let nativeBrowser = false;
let nativeBrowserPending = false;
let nativeAttachmentID;
const held = new Map();
function complete(response, coding = true, summary = false) {
  if (response.destroyed) return;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const step = providerRequests;
  const call =
    nativeAttachmentID && coding && nativeBrowserPending
      ? {
          name: browserTools.find((name) => name.endsWith("attachment_read")),
          arguments: JSON.stringify({ id: nativeAttachmentID, page: 0, offset: 0 }),
        }
      : nativeBrowser && coding && nativeBrowserPending
        ? {
            name: browserTools.find((name) => name.endsWith("browser_screenshot")),
            arguments: "{}",
          }
        : runTool && coding
          ? {
              name: "shell",
              arguments: JSON.stringify({
                command: shellEffect
                  ? "printf 'once\\n' >> restart-side-effect.txt; printf 'owned completed tool result'"
                  : "true",
                description: "Owned budget boundary",
              }),
            }
          : spawnChild
            ? {
                name: "subagent",
                arguments: JSON.stringify({
                  agent: "general",
                  description: "Owned child usage",
                  prompt: "Return one short answer. No tools.",
                }),
              }
            : undefined;
  if ((nativeBrowser || nativeAttachmentID) && coding && nativeBrowserPending)
    nativeBrowserPending = false;
  if (spawnChild) spawnChild = false;
  if (coding) {
    runTool = false;
    shellEffect = false;
  }
  const deltas = call
    ? [
        {
          tool_calls: [
            { index: 0, id: `call_owned_browser_${step}`, type: "function", function: call },
          ],
        },
      ]
    : [
        {
          content: summary
            ? [
                "## Objective",
                "- Finish the owned native compaction proof.",
                "## Requirements",
                "- Preserve the admitted model and Factory runtime coding policy.",
                "## Decisions",
                "- Use native summary compaction.",
                "## Work State",
                "### Completed",
                "- Earlier history is retained.",
                "### Active",
                "- Answer the current input.",
                "### Blocked",
                "- (none)",
                "## Next Move",
                "1. Answer the current input without tools.",
                "## Relevant Files",
                "- (none)",
                "## Important Context",
                "- Owned fixture only.",
              ].join("\n")
            : "Owned process response",
        },
        {},
      ];
  for (const delta of deltas) {
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl_owned",
        object: "chat.completion.chunk",
        created: 1,
        model: modelID,
        choices: [
          { index: 0, delta, finish_reason: call ? "tool_calls" : delta.content ? null : "stop" },
        ],
      })}\n\n`,
    );
  }
  if (reportUsage)
    response.write(
      `data: ${JSON.stringify({ id: "chatcmpl_owned", object: "chat.completion.chunk", created: 1, model: modelID, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } } })}\n\n`,
    );
  response.end("data: [DONE]\n\n");
}

function start() {
  if (processHandle && processHandle.exitCode === null && processHandle.signalCode === null)
    throw new Error("Owned OpenCode process is already running");
  generation += 1;
  processHandle = spawn(
    process.env.KABIRO_PROCESS_PACKAGED_SERVER
      ? "/opt/kabiro/opencode/musl/bun"
      : "/opt/kabiro/opencode",
    process.env.KABIRO_PROCESS_PACKAGED_SERVER
      ? ["/opt/kabiro/opencode/server/server.mjs"]
      : process.env.KABIRO_PROCESS_NATIVE_SERVER
        ? ["/owned-server/server.mjs"]
        : ["serve", "--hostname", "0.0.0.0", "--port", "4096"],
    {
      cwd: directory,
      env: {
        ...process.env,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DB: join(directory, ".git", "factory-opencode.db"),
        OPENCODE_PASSWORD: "owned-opencode-server-password",
        KABIRO_OPENCODE_TOKEN: nativeProvider?.settings?.apiKey ?? "owned-not-a-secret",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        KABIRO_OPENCODE_HOST: "0.0.0.0",
        KABIRO_OPENCODE_CONFIG: factoryConfig,
      },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  processHandle.on("error", (error) => console.error(error.message));
}

const control = createServer(async (request, response) => {
  try {
    const attachment = /^\/control\/attachment-mcp\/([a-f0-9-]{36})$/.exec(request.url ?? "");
    if (attachment && request.method === "POST") {
      nativeAttachmentID = attachment[1];
      nativeBrowserPending = true;
    }
    if (request.url === "/control/browser-mcp" && request.method === "POST") {
      nativeBrowser = true;
      nativeBrowserPending = true;
    }
    if (request.url === "/control/usage" && request.method === "POST") reportUsage = true;
    if (request.url === "/control/deny" && request.method === "POST")
      failure =
        "Factory Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.";
    if (request.url === "/control/fail" && request.method === "POST")
      failure = "Unrelated provider access failure";
    if (request.url === "/control/child" && request.method === "POST") spawnChild = true;
    if (request.url === "/control/tool" && request.method === "POST") runTool = true;
    if (request.url === "/control/tool-effect" && request.method === "POST") {
      runTool = true;
      shellEffect = true;
    }
    if (request.url === "/v1/chat/completions" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (
        input.messages?.some(
          (message) =>
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === "image_url"),
        )
      )
        imageRequests += 1;
      const messages = JSON.stringify(input.messages);
      if (messages.includes("headCommit") && messages.includes("runtimeAttemptId"))
        browserContextRequests += 1;
      browserTools = (input.tools ?? [])
        .map((tool) => tool.function?.name)
        .filter((name) => typeof name === "string" && name.includes("browser"));
      providerRequests += 1;
      const summary =
        messages.includes("Do not continue the task or call tools.") &&
        messages.includes("<template>");
      const coding = !summary && Boolean(input.tools?.length);
      if (summary) summaryRequests += 1;
      if (
        coding &&
        input.messages?.some(
          (message) =>
            ["system", "developer"].includes(message.role) &&
            JSON.stringify(message.content).includes("Factory runtime coding policy"),
        )
      )
        factoryPolicyRequests += 1;
      if (coding && messages.includes("Owned required Skill must be present before inference."))
        requiredSkillRequests += 1;
      if (failure) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: failure, type: "access_denied" } }));
        return;
      }
      if (hold) {
        held.set(response, { coding, summary });
        response.on("close", () => held.delete(response));
      } else complete(response, coding, summary);
      return;
    }
    if (request.url === "/control/kill" && request.method === "POST") {
      const child = processHandle;
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          child.once("exit", resolve);
          child.kill("SIGKILL");
        });
      }
    } else if (request.url === "/control/restart" && request.method === "POST") start();
    else if (request.url === "/control/release" && request.method === "POST") {
      hold = false;
      for (const [item, { coding, summary }] of held) complete(item, coding, summary);
      held.clear();
    } else if (request.url === "/control/release-aux" && request.method === "POST") {
      for (const [item, { coding, summary }] of held) {
        if (coding) continue;
        complete(item, false, summary);
        held.delete(item);
      }
    } else if (request.url === "/control/hold" && request.method === "POST") hold = true;
    else if (request.url === "/control/clear" && request.method === "POST") failure = undefined;
    else if (
      !attachment &&
      ![
        "/control",
        "/control/usage",
        "/control/deny",
        "/control/fail",
        "/control/child",
        "/control/tool",
        "/control/tool-effect",
        "/control/browser-mcp",
      ].includes(request.url)
    ) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        generation,
        pid: processHandle?.pid,
        running: processHandle?.exitCode === null && processHandle?.signalCode === null,
        providerRequests,
        heldRequests: held.size,
        heldCodingRequests: [...held.values()].filter((item) => item.coding).length,
        browserTools,
        imageRequests,
        browserContextRequests,
        factoryPolicyRequests,
        requiredSkillRequests,
        summaryRequests,
      }),
    );
  } catch (error) {
    response.writeHead(500);
    response.end(error.message);
  }
});
control.listen(4097, "0.0.0.0", start);
