import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { start } from "@opencode/server/process";
import { Effect } from "effect";

// The published server has no compile-time libc marker. Select its native watcher explicitly.
if (process.platform === "linux") {
  const envLibc = process.env.KABIRO_NATIVE_LIBC;
  let libc = envLibc === "glibc" || envLibc === "musl" ? envLibc : null;
  if (!libc) {
    const result = spawnSync("ldd", ["--version"], { encoding: "utf8" });
    const version = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    libc = version.includes("musl")
      ? "musl"
      : /GLIBC|GNU libc|GNU C Library/.test(version)
        ? "glibc"
        : null;
  }
  if (!libc) throw new Error("OpenCode requires a recognized Linux libc");
  process.env.OPENCODE_PARCEL_WATCHER_PATH = `@parcel/watcher-linux-${process.arch}-${libc}`;
}

const configDir =
  process.env.KABIRO_OPENCODE_CONFIG_DIR ||
  (existsSync(new URL("./config/opencode.json", import.meta.url))
    ? fileURLToPath(new URL("./config/", import.meta.url))
    : fileURLToPath(new URL("../config/", import.meta.url)));

// The upstream CLI does not expose events.persist. Use the unchanged published server.
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* start({
        app: { name: "kabiro", version: "2.5.1", channel: "stable" },
        hostname: "127.0.0.1",
        port: 4096,
        password: process.env.OPENCODE_PASSWORD,
        database: { path: process.env.OPENCODE_DB },
        events: { persist: true },
        models: { fetch: false },
        config: {
          directory: configDir,
          project: false,
          content: process.env.KABIRO_OPENCODE_CONFIG,
        },
      });
      yield* server.shutdown;
    }),
  ),
);
