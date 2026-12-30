import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

let localBuild: Promise<string> | undefined;

async function converterBinary() {
  if (process.env["KABIRO_DOC_CONVERT_BIN"]) return process.env["KABIRO_DOC_CONVERT_BIN"];
  if (existsSync("/usr/local/bin/kabiro-doc-convert")) return "/usr/local/bin/kabiro-doc-convert";
  localBuild ??= (async () => {
    const source = resolve("services/doc-convert");
    const bin = resolve(".kabiro/bin/kabiro-doc-convert");
    const modified = await Promise.all(
      (await readdir(source))
        .filter((name) => name.endsWith(".go") || name === "go.mod" || name === "go.sum")
        .map(async (name) => (await stat(resolve(source, name))).mtimeMs),
    );
    const built = await stat(bin).catch(() => null);
    if (!built || built.mtimeMs < Math.max(...modified)) {
      await mkdir(resolve(".kabiro/bin"), { recursive: true });
      const build = Bun.spawn(["mise", "exec", "--", "go", "build", "-trimpath", "-o", bin, "."], {
        cwd: source,
        env: { ...process.env, CGO_ENABLED: "0" },
        stdout: "ignore",
        stderr: "pipe",
      });
      const timer = setTimeout(() => build.kill("SIGKILL"), 60_000);
      timer.unref();
      try {
        await boundedRead(build.stderr, 64 * 1024);
        if (await build.exited) throw new Error("File processing converter could not be built.");
      } finally {
        clearTimeout(timer);
        build.kill("SIGKILL");
      }
    }
    return bin;
  })().catch((cause) => {
    localBuild = undefined;
    throw cause;
  });
  return localBuild;
}

async function boundedRead(stream: ReadableStream<Uint8Array>, cap: number) {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) throw new Error("File processing output exceeds its size limit.");
      parts.push(value);
    }
    return Buffer.concat(parts, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function runDocConvert(
  command: "image" | "pdf" | "still-thumb" | "docx",
  data: Uint8Array,
  args: string[] = [],
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const bin = await converterBinary();
  signal?.throwIfAborted();
  const aot = resolve("kabiro.aot");
  const argv =
    command === "docx"
      ? [
          process.execPath,
          ...(existsSync(aot)
            ? ["--aot-program-file", aot, "--convert-docx"]
            : [resolve("apps/kabiro/src/planning/attachments/conversion.ts"), "--convert-docx"]),
        ]
      : [bin, command, ...args];
  const proc = Bun.spawn(argv, {
    env: command === "docx" ? { KABIRO_DOC_CONVERT_BIN: bin } : { GOMEMLIMIT: "768MiB" },
    // The DOCX process can spawn image converters; cancellation kills the whole group.
    detached: command === "docx",
    stdin: data,
    stdout: "pipe",
    stderr: "pipe",
  });
  let stopReason: unknown;
  const kill = () => {
    if (command === "docx") {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
    proc.kill("SIGKILL");
  };
  const stop = (reason: unknown) => {
    stopReason ??= reason;
    kill();
  };
  const onAbort = () => stop(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => stop(new Error("File processing timed out. Attach a smaller document.")),
    60_000,
  );
  timer.unref();
  try {
    const [stdout, stderr, code] = await Promise.all([
      boundedRead(
        proc.stdout,
        command === "pdf" || command === "docx" ? 142 * 1024 * 1024 : 16 * 1024 * 1024,
      ),
      boundedRead(proc.stderr, 64 * 1024),
      proc.exited,
    ]);
    if (stopReason) throw stopReason;
    if (code) {
      const message = stderr.toString().trim();
      throw new Error(
        /^(?:This (?:image|PDF|DOCX)|Extracted text|Rendered pages|Image processing|File processing)/.test(
          message,
        )
          ? message.slice(0, 500)
          : "File processing failed. Check the document and try again.",
      );
    }
    return stdout;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    kill();
  }
}
