import { runProcess as runRawProcess } from "./kubernetes/command";

type OwnedChild = Pick<ReturnType<typeof Bun.spawn>, "exitCode" | "signalCode" | "kill" | "exited">;
const live = (c: OwnedChild) => c.exitCode === null && c.signalCode === null;

export function ownClientProcesses(children: OwnedChild[], signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sent = new Set<OwnedChild>();
  const stop = () => {
    const sig = signal?.reason === "SIGINT" ? "SIGINT" : "SIGTERM";
    for (const c of children)
      if (!sent.has(c) && live(c)) {
        c.kill(sig);
        sent.add(c);
      }
    timer ??= setTimeout(() => {
      for (const c of children) if (live(c)) c.kill("SIGKILL");
    }, 1000);
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return async () => {
    stop();
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(children.map((c) => c.exited)),
        new Promise<never>((_, fail) => {
          limit = setTimeout(
            () => fail(new Error("Owned client process cleanup unconfirmed")),
            2000,
          );
        }),
      ]);
    } finally {
      clearTimeout(limit);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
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

export async function runProcess(
  command: string[],
  options: {
    allowFailure?: boolean;
    cwd?: string;
    signal?: AbortSignal | undefined;
    env?: Record<string, string | undefined>;
    output?: "inherit" | "pipe";
  } = {},
) {
  if (!command[0]) throw new Error("Owned client command is empty");
  const mode = options.output ?? "pipe";
  const {
    stdout,
    stderr,
    exitCode: code,
  } = await runRawProcess(command, {
    ...(options.cwd && { cwd: options.cwd }),
    ...(options.env && { env: options.env }),
    signal: options.signal,
    stdout: mode,
    stderr: mode,
  });
  if (code !== 0 && !options.allowFailure)
    throw new Error(
      `${command.slice(0, 5).join(" ")} failed (${code}): ${stderr.trim().split("\n").slice(-3).join(" | ")}`,
    );
  return { stdout, stderr, code };
}
