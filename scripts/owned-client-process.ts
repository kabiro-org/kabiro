import { spawn, spawnSync } from "node:child_process";

type Output = { stdout: string; stderr: string; code: number };
type OwnedChild = Pick<
  ReturnType<typeof Bun.spawn>,
  "exitCode" | "signalCode" | "kill" | "exited"
> & {
  running?: () => boolean;
};

function cancellation(children: OwnedChild[], signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const signalled = new Set<OwnedChild>();
  const live = (c: OwnedChild) => c.running?.() ?? (c.exitCode === null && c.signalCode === null);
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
    async reap(closed: Promise<void>) {
      stop();
      const deadline = Date.now() + 2000;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, fail) => {
        limit = setTimeout(() => fail(new Error("Owned client process cleanup unconfirmed")), 2000);
      });
      try {
        await Promise.race([Promise.allSettled(children.map((c) => c.exited)), expired]);
        while (children.some(live)) {
          if (Date.now() >= deadline) throw new Error("Owned client process cleanup unconfirmed");
          await Bun.sleep(20);
        }
        await Promise.race([closed, expired]);
      } finally {
        clearTimeout(limit);
      }
    },
    detach() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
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

export function ownClientProcesses(children: OwnedChild[], signal?: AbortSignal) {
  const cleanup = cancellation(children, signal);
  return async () => {
    try {
      await cleanup.reap(Promise.resolve());
    } finally {
      cleanup.detach();
    }
  };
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
): Promise<Output> {
  options.signal?.throwIfAborted();
  const [exe, ...args] = command;
  if (!exe) throw new Error("Owned client command is empty");
  const grouped = process.platform !== "win32";
  const child = spawn(exe, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    detached: grouped,
    stdio: ["ignore", options.output ?? "pipe", options.output ?? "pipe"],
  });
  let [stdout, stderr] = ["", ""];
  child.stdout?.on("data", (c) => {
    stdout += c;
  });
  child.stderr?.on("data", (c) => {
    stderr += c;
  });
  const closed = new Promise<void>((r) => child.once("close", () => r()));
  const exited = new Promise<number>((r, fail) => {
    child.once("error", fail);
    child.once("exit", (code) => r(code ?? 1));
  });
  const running = () => {
    if (!child.pid) return false;
    if (!grouped) return child.exitCode === null && child.signalCode === null;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM") {
        const ps = spawnSync("ps", ["-axo", "pgid="], { encoding: "utf8" });
        if (ps.status !== 0) throw e;
        return ps.stdout.split(/\s+/).some((g) => Number(g) === child.pid);
      }
      if (code !== "ESRCH") throw e;
      return false;
    }
  };
  const cleanup = cancellation(
    [
      {
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode;
        },
        exited,
        running,
        kill(sig) {
          try {
            if (grouped && child.pid) process.kill(-child.pid, sig ?? "SIGTERM");
            else child.kill(sig);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code === "EPERM" && !running()) return;
            if (code !== "ESRCH") throw e;
          }
        },
      },
    ],
    options.signal,
  );
  let code: number;
  try {
    code = await exited;
  } finally {
    try {
      await cleanup.reap(closed);
    } finally {
      cleanup.detach();
    }
  }
  options.signal?.throwIfAborted();
  if (code !== 0 && !options.allowFailure) {
    const tail = stderr.trim().split("\n").slice(-3).join(" | ");
    throw new Error(`${command.slice(0, 5).join(" ")} failed (${code}): ${tail}`);
  }
  return { stdout, stderr, code };
}
