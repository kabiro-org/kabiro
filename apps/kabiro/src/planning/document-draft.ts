import { createSignal, onCleanup, untrack } from "solid-js";
import { createAutosaveTimer, removeLocalDraft } from "./local-draft";

export { removeLocalDraft };
export type DocumentSavePhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";

export function createAutosave<T = unknown>(
  delayMs: number,
  onSave: () => Promise<unknown>,
  initialPhase: DocumentSavePhase = "idle",
) {
  const [status, setStatus] = createSignal<{
    phase: DocumentSavePhase;
    error: string;
    wasEditing?: boolean;
  }>({ phase: initialPhase, error: "" });
  const inFlight = new Map<string, T>();
  const timer = createAutosaveTimer(delayMs, () => void onSave());
  const cancel = () => timer.cancel();
  const phase = () => status().phase;
  const editing = () => {
    const s = status();
    return (
      s.phase === "dirty" ||
      s.phase === "conflict" ||
      s.phase === "failed" ||
      (s.phase === "saving" && Boolean(s.wasEditing))
    );
  };
  onCleanup(cancel);

  return {
    phase,
    error: () => status().error,
    saving: () => status().phase === "saving",
    conflict: () => status().phase === "conflict",
    saved: () => status().phase === "saved",
    editing,
    inFlight: (key: string) => inFlight.get(key),
    schedule: () => timer.schedule(),
    cancel,
    setPhase(next: DocumentSavePhase, error = "") {
      cancel();
      setStatus({ phase: next, error });
    },
    setError: (error: string) => setStatus((prev) => ({ ...prev, error })),
    markDirty(error = "") {
      setStatus((prev) =>
        prev.phase === "conflict"
          ? prev
          : prev.phase === "saving"
            ? { phase: "saving", error: "", wasEditing: true }
            : { phase: "dirty", error },
      );
    },
    markSaving(wasEditing = untrack(editing)) {
      setStatus({ phase: "saving", error: "", wasEditing });
    },
    async run(key: string, payload: T, task: (wasEditing: boolean) => Promise<void>) {
      if (inFlight.has(key)) return;
      cancel();
      const wasEditing = untrack(editing);
      inFlight.set(key, payload);
      setStatus({ phase: "saving", error: "", wasEditing });
      try {
        await task(wasEditing);
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
