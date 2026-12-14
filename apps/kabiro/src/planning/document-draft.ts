import { createSignal } from "solid-js";
import { createAutosaveTimer, removeLocalDraft } from "./local-draft";

export { removeLocalDraft };

export type DocumentSavePhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";

export type DocumentSaveStatus = {
  phase: DocumentSavePhase;
  error: string;
  wasEditing?: boolean;
};

/** Shared dirty / autosave / conflict state controller for Wiki pages and Ticket documents. */
export function createDocumentSaveStatus(options: {
  initialPhase?: DocumentSavePhase;
  delayMs: number;
  onAutosave: () => void | Promise<void>;
}) {
  const [status, setStatus] = createSignal<DocumentSaveStatus>({
    phase: options.initialPhase ?? "idle",
    error: "",
  });
  const timer = createAutosaveTimer(options.delayMs, options.onAutosave);

  const phase = () => status().phase;
  const error = () => status().error;
  const saving = () => status().phase === "saving";
  const conflict = () => status().phase === "conflict";
  const saved = () => status().phase === "saved";
  const editing = () => {
    const s = status();
    return (
      s.phase === "dirty" ||
      s.phase === "conflict" ||
      s.phase === "failed" ||
      (s.phase === "saving" && Boolean(s.wasEditing))
    );
  };

  return {
    status,
    phase,
    error,
    saving,
    conflict,
    saved,
    editing,
    timer,
    markIdle(err = "") {
      setStatus({ phase: "idle", error: err });
    },
    markDirty(err = "") {
      setStatus((prev) =>
        prev.phase === "conflict"
          ? prev
          : prev.phase === "saving"
            ? { phase: "saving", error: "", wasEditing: true }
            : { phase: "dirty", error: err },
      );
    },
    markSaving(wasEditing = editing()) {
      setStatus({ phase: "saving", error: "", wasEditing });
    },
    markSaved() {
      setStatus({ phase: "saved", error: "" });
    },
    markFailed(err: string) {
      setStatus({ phase: "failed", error: err });
    },
    markConflict(err: string) {
      setStatus({ phase: "conflict", error: err });
    },
    setError(err: string) {
      setStatus((prev) => ({ ...prev, error: err }));
    },
    reset(nextPhase: DocumentSavePhase = "idle", err = "") {
      timer.cancel();
      setStatus({ phase: nextPhase, error: err });
    },
  };
}
