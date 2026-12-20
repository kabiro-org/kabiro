export type ProcessOptions = {
  input?: string | Uint8Array;
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMS?: number;
  outputBytes?: number;
  stdin?: "ignore" | "inherit";
  stdout?: "pipe" | "inherit" | "ignore";
  stderr?: "pipe" | "inherit" | "ignore";
};

export async function runProcess(argv: readonly string[], opts: ProcessOptions = {}) {
  const [stdoutMode, stderrMode] = [opts.stdout ?? "pipe", opts.stderr ?? "pipe"];
  const child = Bun.spawn([...argv], {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: opts.env ?? process.env,
    stdin: opts.input === undefined ? (opts.stdin ?? "ignore") : "pipe",
    stdout: stdoutMode,
    stderr: stderrMode,
  });
  const [out, err] = [
    stdoutMode === "pipe" && child.stdout ? child.stdout.getReader() : null,
    stderrMode === "pipe" && child.stderr ? child.stderr.getReader() : null,
  ];
  let bytes = 0;
  const read = async (r: ReadableStreamDefaultReader<Uint8Array> | null) => {
    if (!r) return "";
    const dec = new TextDecoder();
    let text = "";
    for (let c = await r.read(); !c.done; c = await r.read()) {
      bytes += c.value.byteLength;
      if (opts.outputBytes !== undefined && bytes > opts.outputBytes)
        throw new Error("Infrastructure command output exceeded its bound");
      text += dec.decode(c.value, { stream: true });
    }
    return text + dec.decode();
  };
  const deadline = opts.timeoutMS !== undefined ? Promise.withResolvers<never>() : null;
  const timer = deadline
    ? setTimeout(
        () =>
          deadline.reject(new Error("Infrastructure command timed out; outcome is unconfirmed")),
        opts.timeoutMS,
      )
    : undefined;
  try {
    const { stdin } = child;
    const writing =
      opts.input !== undefined && stdin
        ? Promise.resolve(stdin.write(opts.input))
            .then(() => stdin.flush())
            .then(() => stdin.end())
        : Promise.resolve();
    const work = Promise.all([read(out), read(err), child.exited, writing]);
    const [stdout, stderr, exitCode] = deadline
      ? await Promise.race([work, deadline.promise])
      : await work;
    return { stdout, stderr, exitCode };
  } finally {
    if (timer) clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all([out?.cancel().catch(() => {}), err?.cancel().catch(() => {})]);
    await child.exited;
  }
}

export const runCommand = (
  argv: readonly string[],
  input?: string,
  limits: { timeoutMS: number; outputBytes: number; cwd?: string } = {
    timeoutMS: 15_000,
    outputBytes: 4 << 20,
  },
) => runProcess(argv, { ...limits, ...(input !== undefined && { input }) });
