// Presentation only. Every mutation is separately authorized by Factory.
export class FactoryWriteContext {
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
export const factoryWriteContext = new FactoryWriteContext();
