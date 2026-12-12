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
