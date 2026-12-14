import { createReconnectTimer } from "./kabiro-runtime-context";

export const workspaceScheme = "kabiro-workspace";
export const workspaceAuthorityPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const isTemporarySaveEntry = (name: string) => name.startsWith(".kabiro-save-");

export function validateWorkspaceResource(
  scheme: string,
  authority: string,
  rawPath: string,
  query = "",
  fragment = "",
): { readonly workspaceID: string; readonly path: string } | { readonly error: string } {
  if (
    scheme !== workspaceScheme ||
    !workspaceAuthorityPattern.test(authority) ||
    query ||
    fragment ||
    !rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.length > 4096
  ) {
    return { error: "Invalid Workspace source identity" };
  }
  const path = rawPath.slice(1);
  if (
    path.length > 0 &&
    path
      .split("/")
      .some(
        (part) =>
          !part || part === "." || part === ".." || part === ".git" || isTemporarySaveEntry(part),
      )
  ) {
    return { error: "Source path is not accessible" };
  }
  return { workspaceID: authority, path };
}

export type SourceOperation =
  | "stat"
  | "list"
  | "read"
  | "write"
  | "mkdir"
  | "rename"
  | "delete"
  | "search";

export interface SourceChange {
  readonly path: string;
  readonly kind: "added" | "updated" | "deleted" | "resync";
}

export interface SourceTransport {
  request(
    workspaceID: string,
    operation: SourceOperation,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  watch(
    workspaceID: string,
    change: (event: SourceChange) => void,
    disconnected: (retrying?: boolean) => void,
  ): () => void;
}

export class SourceResponseError extends Error {
  constructor(
    readonly status: number,
    message?: string,
  ) {
    super(
      message ??
        (status === 409
          ? "Source changed. Keep your edits and resolve the conflict."
          : "Workspace source is unavailable."),
    );
  }
}

export function sourceChange(value: unknown): SourceChange {
  if (
    typeof value !== "object" ||
    value === null ||
    !("path" in value) ||
    typeof value.path !== "string" ||
    !("kind" in value) ||
    (value.kind !== "added" &&
      value.kind !== "updated" &&
      value.kind !== "deleted" &&
      value.kind !== "resync")
  ) {
    throw new Error("Invalid source event");
  }
  return { path: value.path, kind: value.kind };
}

export class KabiroSourceClient implements SourceTransport {
  constructor(
    private readonly base: URL,
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = globalThis.fetch.bind(globalThis),
  ) {}

  private url(workspaceID: string, operation: string): URL {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(workspaceID))
      throw new Error("Invalid Workspace identity");
    return new URL(`__kabiro/workspaces/${workspaceID}/source/${operation}`, this.base);
  }

  async presentation(
    workspaceID: string,
    signal?: AbortSignal,
  ): Promise<{ workspaceID: string; label: string }> {
    const response = await this.fetcher(this.url(workspaceID, "context"), {
      credentials: "same-origin",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
        : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new SourceResponseError(response.status);
    const value: unknown = await response.json();
    if (
      !value ||
      typeof value !== "object" ||
      !("workspaceID" in value) ||
      value.workspaceID !== workspaceID ||
      !("label" in value) ||
      typeof value.label !== "string" ||
      !value.label.trim() ||
      value.label.length > 512
    )
      throw new Error("Workspace presentation is invalid");
    return { workspaceID, label: value.label };
  }

  async request(
    workspaceID: string,
    operation: SourceOperation,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.fetcher(this.url(workspaceID, operation), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      ...(signal ? { signal } : {}),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const result: unknown = await response.json().catch(() => null);
      throw new SourceResponseError(
        response.status,
        result &&
          typeof result === "object" &&
          "error" in result &&
          typeof result.error === "string"
          ? result.error
          : undefined,
      );
    }
    return response.json();
  }

  watch(
    workspaceID: string,
    change: (event: SourceChange) => void,
    disconnected: (retrying?: boolean) => void,
  ): () => void {
    const url = this.url(workspaceID, "events");
    const lifetime = new AbortController();
    let events: EventSource | undefined;
    const reconnect = createReconnectTimer({ baseMs: 1_000, maxMs: 5_000 });
    let probing = false;
    let received = 0;
    const closeEvents = () => {
      const current = events;
      events = undefined;
      if (current) {
        current.onmessage = null;
        current.onerror = null;
        current.close();
      }
    };
    const stop = () => {
      lifetime.abort();
      reconnect.cancel();
      closeEvents();
    };
    const connect = () => {
      if (lifetime.signal.aborted) return;
      const current = new EventSource(url);
      events = current;
      current.onmessage = (event) => {
        if (lifetime.signal.aborted || events !== current) return;
        try {
          const value: unknown = JSON.parse(event.data);
          const next = sourceChange(value);
          received++;
          reconnect.reset();
          change(next);
        } catch {
          disconnected(false);
          stop();
        }
      };
      current.onerror = () => {
        if (lifetime.signal.aborted || events !== current) return;
        disconnected(true);
        if (probing) return;
        probing = true;
        const observed = received;
        void (async () => {
          try {
            // Reconnection is observation, not current-file demand. A stat
            // wakes paused Actor-owned Source and would undo ordinary Pause.
            await this.presentation(workspaceID, lifetime.signal);
          } catch (error: unknown) {
            if (lifetime.signal.aborted || events !== current || received !== observed) return;
            if (error instanceof SourceResponseError && [401, 403, 404].includes(error.status)) {
              disconnected(false);
              stop();
              return;
            }
          } finally {
            probing = false;
          }
          if (
            lifetime.signal.aborted ||
            events !== current ||
            received !== observed ||
            reconnect.pending ||
            current.readyState !== EventSource.CLOSED
          )
            return;
          // A rejected HTTP stream can be permanently CLOSED even though
          // membership still allows observation. Native reconnect owns CONNECTING.
          // Retry only the watch, never current-file access or a runtime command.
          reconnect.schedule(() => {
            if (
              lifetime.signal.aborted ||
              events !== current ||
              current.readyState !== EventSource.CLOSED
            )
              return;
            closeEvents();
            connect();
          });
        })();
      };
    };
    connect();
    // The service emits resync on every connection, including reconnect. No
    // event backlog, heartbeat or source content is stored in product data.
    return stop;
  }
}
