type Output = { stdout: string; stderr: string; code: number };
type OwnedChild = Pick<ReturnType<typeof Bun.spawn>, "exitCode" | "signalCode" | "kill" | "exited">;

const live = (c: OwnedChild) => c.exitCode === null && c.signalCode === null;

function cancellation(children: OwnedChild[], signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const signalled = new Set<OwnedChild>();
  const stop = () => {
    const fwd = signal?.reason === "SIGINT" ? "SIGINT" : "SIGTERM";
    for (const c of children)
      if (!signalled.has(c) && live(c)) {
        c.kill(fwd);
        signalled.add(c);
      }
    timer ??= setTimeout(() => {
      for (const c of children) if (live(c)) c.kill("SIGKILL");
    }, 1000);
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return {
    async reap() {
      stop();
      let limit: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, fail) => {
        limit = setTimeout(() => fail(new Error("Owned client process cleanup unconfirmed")), 2000);
      });
      try {
        await Promise.race([Promise.allSettled(children.map((c) => c.exited)), expired]);
      } finally {
        clearTimeout(limit);
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      }
    },
  };
}

export async function withSignalCancellation(
  run: (signal: AbortSignal) => Promise<void>,
  onAbortedError?: (cause: unknown) => void,
) {
  const ctrl = new AbortController();
  let interrupted: number | undefined;
  const on = (sig: "SIGINT" | "SIGTERM") => () => {
    interrupted ??= sig === "SIGINT" ? 130 : 143;
    process.exitCode = interrupted;
    if (!ctrl.signal.aborted) ctrl.abort(sig);
  };
  const [onInt, onTerm] = [on("SIGINT"), on("SIGTERM")];
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    await run(ctrl.signal);
  } catch (cause) {
    if (!ctrl.signal.aborted) throw cause;
    if (cause !== ctrl.signal.reason) {
      if (onAbortedError) onAbortedError(cause);
      else throw cause;
    }
  } finally {
    if (interrupted !== undefined) process.exitCode = interrupted;
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

export const ownClientProcesses = (children: OwnedChild[], signal?: AbortSignal) => {
  const cleanup = cancellation(children, signal);
  return () => cleanup.reap();
};

export async function runProcess(
  command: string[],
  options: {
    allowFailure?: boolean;
    cwd?: string;
    signal?: AbortSignal | undefined;
    env?: Record<string, string | undefined>;
    output?: "inherit" | "pipe";
  } = {},
): Promise<Output> {
  options.signal?.throwIfAborted();
  if (!command[0]) throw new Error("Owned client command is empty");
  const mode = options.output ?? "pipe";
  const child = Bun.spawn(command, {
    ...(options.cwd && { cwd: options.cwd }),
    ...(options.env && { env: options.env }),
    stdin: "ignore",
    stdout: mode,
    stderr: mode,
  });
  const cleanup = cancellation([child], options.signal);
  let [stdout, stderr, code] = ["", "", 1];
  try {
    [stdout, stderr, code] = await Promise.all([
      mode === "pipe" && child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
      mode === "pipe" && child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
      child.exited,
    ]);
  } finally {
    await cleanup.reap();
  }
  options.signal?.throwIfAborted();
  if (code !== 0 && !options.allowFailure) {
    const tail = stderr.trim().split("\n").slice(-3).join(" | ");
    throw new Error(`${command.slice(0, 5).join(" ")} failed (${code}): ${tail}`);
  }
  return { stdout, stderr, code };
}
