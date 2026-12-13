// Presentation only. Every mutation is separately authorized by Kabiro.
export class KabiroWriteContext {
  readonly #listeners = new Set<() => void>();
  #workspaceID: string | undefined;
  #allowed = false;
  #agentActive = false;
  select(workspaceID: string | undefined) {
    this.#workspaceID = workspaceID;
    this.#allowed = false;
    this.#agentActive = false;
    this.#notify();
  }
  confirm(workspaceID: string, allowed: boolean, agentActive = false) {
    if (
      workspaceID !== this.#workspaceID ||
      (allowed === this.#allowed && agentActive === this.#agentActive)
    )
      return;
    this.#allowed = allowed;
    this.#agentActive = agentActive;
    this.#notify();
  }
  allows(workspaceID: string) {
    return workspaceID === this.#workspaceID && this.#allowed;
  }
  agentActiveFor(workspaceID: string) {
    return workspaceID === this.#workspaceID && this.#agentActive;
  }
  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return {
      dispose: () => {
        this.#listeners.delete(listener);
      },
    };
  }
  #notify() {
    for (const listener of this.#listeners) listener();
  }
}
export const kabiroWriteContext = new KabiroWriteContext();

export type KabiroWriterState = "human" | "agent" | "unavailable";

export interface KabiroWriterStatus {
  readonly state: KabiroWriterState;
  readonly canWrite: boolean;
}

/** Display label for workspace editing status. Never grants authority or replaces canWrite. */
export function kabiroWriterLabel(value: KabiroWriterStatus): string {
  if (value.state === "unavailable") return "Workspace unavailable";
  if (value.state === "agent") return "Agent working · Observation mode";
  if (value.canWrite) return "You are editing";
  return "Read-only · Observation mode";
}
