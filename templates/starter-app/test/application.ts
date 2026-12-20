import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout } from "node:timers/promises";
import { createDatabase } from "../src/db/client.ts";

export async function startApplication() {
  const srv = createServer().listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Missing test listener");
  await new Promise<void>((res, rej) => srv.close((e) => (e ? rej(e) : res())));
  const base = `http://127.0.0.1:${addr.port}`;
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(addr.port),
      BETTER_AUTH_URL: "http://localhost:4300",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (c) => (output += c));
  const exited = once(child, "exit");
  const database = createDatabase();
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      child.kill("SIGTERM");
      const t = globalThis.setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await exited;
      } finally {
        clearTimeout(t);
        await database.sql.end({ timeout: 5 });
      }
    })();
    return closing;
  };
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`Starter exited: ${output}`);
      if ((await fetch(`${base}/health`).catch(() => undefined))?.ok)
        return { base, database, close };
      await setTimeout(50);
    }
    throw new Error(`Starter did not become healthy: ${output}`);
  } catch (e) {
    await close();
    throw e;
  }
}
