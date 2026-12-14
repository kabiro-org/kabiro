import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeConnectorTokens } from "#domain/runtime";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { envForgejoClient } from "./forge";
import { initGitRepo } from "./integration-helpers";
import { eventually } from "./kabiro-process";
import { nativeProjectTemplate } from "./native-project";
import {
  createControlledSubstrateRpc,
  substrateFixture,
  substrateInstallConfig,
} from "./substrate";

// Actual Kabiro owners/PostgreSQL with controlled official RPC responses.
// This creates no Substrate resource and is not native runtime acceptance.
export async function nativeRuntimeFixture(
  kind: "personal" | "ticket" = "personal",
  contract = true,
) {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-native-runtime-"));
  const repository = join(directory, "repository");
  const revision = await initGitRepo(repository, {
    README: "Owned native Runtime fixture\n",
    [nativeProjectTemplate.path]: nativeProjectTemplate.content,
    ...(contract
      ? {
          ".kabiro/system.json": JSON.stringify({
            version: 1,
            primaryApp: "web",
            apps: [
              {
                id: "web",
                label: "Website",
                command: ["node", "web.js"],
                port: 4321,
                healthPath: "/",
              },
              {
                id: "editor",
                label: "Editor",
                command: ["node", "editor.js"],
                port: 3002,
                healthPath: "/",
              },
              { id: "api", label: "API", command: ["node", "api.js"], port: 3001, healthPath: "/" },
            ],
          }),
        }
      : {}),
  });
  const f = await substrateFixture(revision, kind);
  const previousSecret = process.env["KABIRO_AUTH_SECRET"];
  const signingSecret = "owned-native-runtime-private-signing-secret-0123456789";
  process.env["KABIRO_AUTH_SECRET"] = signingSecret;
  const ca = join(directory, "ca.pem");
  await writeFile(
    ca,
    "-----BEGIN CERTIFICATE-----\nowned-controller-ca\n-----END CERTIFICATE-----\n",
  );
  await f.database
    .client`UPDATE kabiro.project SET repository_url=${`file://${repository}`} WHERE id=${f.projectID}`;
  const configuration = {
    ...substrateInstallConfig(f, ca, "owned-test"),
    provisioner: { ...f.config.connection, tokenFile: "/owned/native-owner" },
  };
  let lose: string | undefined;
  let before: ((method: string) => Promise<void>) | undefined;
  const { resources, calls, call } = createControlledSubstrateRpc(f.database, f.config.runtime, {
    allowOverwrite: true,
    beforeCall: async (method) => {
      await before?.(method);
    },
    shouldLose: (method) => {
      if (lose !== method) return undefined;
      lose = undefined;
      return "Owned lost native reply";
    },
  });
  return {
    ...f,
    configuration,
    revision,
    resources,
    calls,
    repository,
    connectorTokens: (attemptID: string, generation = 1) =>
      runtimeConnectorTokens(signingSecret, attemptID, generation),
    controller: (selected = configuration) =>
      createRuntimeController(f.database, f.hub, signingSecret, {
        configuration: selected,
        call,
        provisionerCall: call,
        forge: envForgejoClient(),
      }),
    loseNext(method: string) {
      lose = method;
    },
    beforeCall(callback: (method: string) => Promise<void>) {
      before = callback;
    },
    async dispose() {
      for (const row of await f.database.client<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`)
        f.hub.revoke(row.id);
      await f.dispose();
      await rm(directory, { recursive: true, force: true });
      if (previousSecret === undefined) delete process.env["KABIRO_AUTH_SECRET"];
      else process.env["KABIRO_AUTH_SECRET"] = previousSecret;
    },
  };
}

const ClientSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};

export async function runtimeAccessCookie(
  base: string,
  cookie: string,
  attemptID: string,
  channel: string,
) {
  const grant = await fetch(
    `${base}/api/runtime-access?${new URLSearchParams({ path: `/runtime/${attemptID}/${channel}/` })}`,
    { headers: { cookie }, redirect: "manual" },
  );
  expect(grant.status).toBe(302);
  const location = new URL(grant.headers.get("location") ?? "");
  if (channel !== "app" && channel !== "ide") throw new Error("Invalid runtime access channel");
  expect(location.origin).toBe(appRuntimeOrigin(base, attemptID, channel));
  expect(location.port).toBe(new URL(base).port);
  const redeemed = await fetch(`${base}${location.pathname}${location.search}`, {
    redirect: "manual",
    headers: { host: location.host },
  });
  expect(redeemed.status).toBe(302);
  return redeemed.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .filter((value) => value !== "kabiro_runtime_access=")
    .join("; ");
}

export async function ownedRuntimeTerminal(
  base: string,
  cookie: string,
  attemptID: string,
  terminalID = "owned-browser-proof",
) {
  const runtimeCookie = await runtimeAccessCookie(base, cookie, attemptID, "ide");
  const socket = new ClientSocket(ownedRuntimeTerminalURL(base, attemptID, terminalID), {
    headers: { cookie: runtimeCookie },
  });
  socket.binaryType = "arraybuffer";
  let output = "";
  socket.addEventListener("message", (event) => {
    output = (
      output + (typeof event.data === "string" ? event.data : Buffer.from(event.data).toString())
    ).slice(-100_000);
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("Owned terminal attach exceeded its bound"));
    }, 15_000);
    socket.addEventListener("message", (event) => {
      if (event.data !== '{"type":"terminal-ready"}') return;
      clearTimeout(timeout);
      resolve();
    });
    socket.addEventListener(
      "close",
      () => {
        clearTimeout(timeout);
        reject(new Error("Owned terminal closed before attachment"));
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timeout);
        socket.close();
        reject(new Error("Owned terminal attach failed"));
      },
      { once: true },
    );
  });
  return {
    runtimeCookie,
    close: () => socket.close(),
    async evaluate<T>(source: string): Promise<T> {
      const marker = `KABIRO_RESULT_${crypto.randomUUID().replaceAll("-", "")}_`;
      const script = `(async () => { try { const value = await (async () => { ${source} })(); console.log(${JSON.stringify(marker)} + Buffer.from(JSON.stringify({ value })).toString("base64")); } catch (cause) { console.log(${JSON.stringify(marker)} + Buffer.from(JSON.stringify({ error: String(cause.message).slice(0, 300) })).toString("base64")); } })()`;
      socket.send(
        Buffer.from(
          `node -e 'eval(Buffer.from("${Buffer.from(script).toString("base64")}", "base64").toString())'\n`,
        ),
      );
      const match = await eventually(
        async () => new RegExp(`${marker}([A-Za-z0-9+/=]+)`).exec(output),
        (value) => value !== null,
        "Owned terminal command did not finish",
      ).catch(() => {
        throw new Error(
          `Owned terminal command did not finish; socket=${socket.readyState}, receivedBytes=${output.length}`,
        );
      });
      const result = JSON.parse(Buffer.from(match?.[1] ?? "", "base64").toString()) as {
        value: T;
        error?: string;
      };
      if (result.error) throw new Error(`Owned terminal command failed: ${result.error}`);
      return result.value;
    },
  };
}

function ownedRuntimeTerminalURL(
  base: string,
  attemptID: string,
  terminalID = "owned-browser-proof",
) {
  appRuntimeOrigin(base, attemptID, "ide");
  const url = new URL(`/runtime/${attemptID}/ide/__kabiro/terminal/${terminalID}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
