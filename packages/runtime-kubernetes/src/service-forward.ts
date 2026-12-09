import { resolve } from "node:path";
import { z } from "zod";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "./config";

// Match kubectl's normal Pod-running/forwarding startup window. This covers
// process bootstrap as well as establishing the approved Kubernetes connection.
const serviceForwardTimeoutMS = 60_000;

export function startServiceForward(
  namespace: string,
  podName: string,
  timeoutMS = serviceForwardTimeoutMS,
) {
  const label = "Developer IDE";
  const ready = Promise.withResolvers<string>();
  const cancel = new AbortController();
  // A caller can still be validating its exact resource before awaiting the
  // endpoint. Keep rejection observable there without an unhandled rejection.
  void ready.promise.catch(() => {});
  const child = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "service-forward.ts"), namespace, podName],
    {
      env: kubernetesConnectionEnvironment(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc(message: unknown) {
        const result = z.object({ port: z.number().int().min(1).max(65535) }).safeParse(message);
        if (!result.success) return;
        clearTimeout(timer);
        ready.resolve(`http://127.0.0.1:${result.data.port}`);
      },
    },
  );
  const timer = setTimeout(() => {
    child.kill();
    ready.reject(new Error(`${label} connection exceeded its deadline`));
  }, timeoutMS);
  void child.exited.then(() => {
    clearTimeout(timer);
    cancel.abort();
    ready.reject(new Error(`${label} connection closed`));
  });
  return { child, endpoint: ready.promise, cancel };
}

// Both file access and the editor must own an opening before resource validation
// yields. A closed opening can finish validation, but can never create a process.
export interface OwnedServiceForward {
  endpoint: Promise<string>;
  cancel: AbortController;
  child: { exited: Promise<number>; kill(): void };
}

type ForwardState =
  | { phase: "opening"; forward: OwnedServiceForward | null }
  | { phase: "connected"; forward: OwnedServiceForward }
  | { phase: "closed" };

type Connection = { origin: string; cancel: AbortController };

export function createOwnedServiceForwards<Owner>(label: "Source" | "Developer IDE") {
  const connections = new Map<
    string,
    {
      owner: Owner;
      state: ForwardState;
      ready: ReturnType<typeof Promise.withResolvers<Connection>>;
    }
  >();

  function close(
    key: string,
    connection: NonNullable<ReturnType<typeof connections.get>>,
    cause: unknown = new Error(`${label} connection closed`),
    kill = true,
    join = false,
  ) {
    if (connection.state.phase === "closed") return;
    const forward = connection.state.forward;
    connection.state = { phase: "closed" };
    // A delayed exit or validation failure owns this entry, never its replacement.
    if (connections.get(key) === connection) connections.delete(key);
    if (forward) {
      forward.cancel.abort();
      if (kill) forward.child.kill();
      if (join)
        return forward.child.exited.then(
          () => {
            connection.ready.reject(cause);
          },
          (exitCause: unknown) => {
            connection.ready.reject(
              new AggregateError([cause, exitCause], `${label} cleanup failed`),
            );
          },
        );
    }
    connection.ready.reject(cause);
  }

  return {
    open(
      key: string,
      owner: Owner,
      validate: () => Promise<void>,
      start: () => OwnedServiceForward,
    ) {
      const retained = connections.get(key);
      if (retained) return retained.ready.promise;
      const connection = {
        owner,
        state: { phase: "opening", forward: null } as ForwardState,
        ready: Promise.withResolvers<Connection>(),
      };
      connections.set(key, connection);
      void connection.ready.promise.catch(() => {});
      void (async () => {
        try {
          await validate();
          if (connections.get(key) !== connection) return;
          const forward = start();
          connection.state = { phase: "opening", forward };
          void forward.child.exited.then(() => {
            close(key, connection, new Error(`${label} connection closed`), false);
          });
          const origin = await forward.endpoint;
          if (connections.get(key) !== connection) return;
          // kubectl resolves names while opening. Recheck the original native
          // identity after readiness before publishing a usable connection.
          await validate();
          if (connections.get(key) !== connection) return;
          connection.state = { phase: "connected", forward };
          connection.ready.resolve({ origin, cancel: forward.cancel });
        } catch (cause) {
          await close(key, connection, cause, true, true);
        }
      })();
      return connection.ready.promise;
    },
    disconnect(matches: (owner: Owner) => boolean) {
      for (const [key, connection] of connections) {
        if (matches(connection.owner)) close(key, connection);
      }
    },
    close() {
      for (const [key, connection] of connections) close(key, connection);
    },
  };
}

// Fixed trusted service connections only. IPC disconnection owns cleanup after Kabiro death.
async function runServiceForward(args: readonly string[]) {
  const [namespace, podName] = args;
  const namespacePattern = /^kabiro-editor-[a-f0-9]{32}$/;
  const podPattern = /^editor-[1-9][0-9]*$/;
  if (
    !process.send ||
    !process.connected ||
    !namespace ||
    !podName ||
    !namespacePattern.test(namespace) ||
    !podPattern.test(podName)
  )
    process.exit(1);
  const forward = Bun.spawn(
    kubernetesCommand([
      "port-forward",
      "--address",
      "127.0.0.1",
      "-n",
      namespace,
      `pod/${podName}`,
      "0:4400",
    ]),
    {
      env: kubernetesConnectionEnvironment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    forward.kill("SIGKILL");
    void forward.exited.finally(() => process.exit(0));
  };
  process.once("disconnect", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const deadline = setTimeout(stop, serviceForwardTimeoutMS);
  let output = "";
  const reader = forward.stdout.getReader();
  if (!process.connected) stop();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    output = (output + new TextDecoder().decode(chunk.value)).slice(-4096);
    const match = output.match(/Forwarding from 127\.0\.0\.1:(\d+)/);
    if (match && !stopping && process.connected) {
      clearTimeout(deadline);
      process.send?.({ port: Number(match[1]) }, (error: Error | null) => {
        if (error) stop();
      });
      output = "";
    }
  }
  await forward.exited;
  process.exit(stopping ? 0 : 1);
}

if (import.meta.main) {
  await runServiceForward(process.argv.slice(2));
}
