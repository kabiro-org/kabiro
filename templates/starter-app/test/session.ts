import { readdir } from "node:fs/promises";
import { decodeResponse } from "@solidjs/web/server-functions/client";

export async function sessionFunctionPath() {
  const dir = new URL("../.output/server/_ssr/", import.meta.url);
  const mod = (await readdir(dir)).find((n) => /^session-[\w-]+\.mjs$/.test(n));
  if (!mod) throw new Error("Session function missing from server build");
  for (const val of Object.values(await import(new URL(mod, dir).href))) {
    if (typeof val !== "function") continue;
    const ref = val as { url?: string; serverFnMeta?: { name?: string } };
    if (ref.serverFnMeta?.name === "getSession" && ref.url)
      return ref.url.replace(/\/([^/]+)$/, "/data/$1");
  }
  throw new Error("Session function missing its native reference metadata");
}

export async function readSession(base: string, cookie = "", origin = "http://localhost:4300") {
  const url = new URL(await sessionFunctionPath(), base);
  url.searchParams.set("args", JSON.stringify([{ method: "POST", context: {} }]));
  return fetch(url, { method: "POST", headers: { origin, cookie }, redirect: "manual" });
}

export async function sessionValue(response: Response) {
  const payload = await decodeResponse<{ result: { name: string } | null }>(response);
  if (!payload || !("result" in payload)) throw new Error("Session response missing its result");
  return payload.result;
}
