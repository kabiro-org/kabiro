import { createSignal, onCleanup } from "solid-js";
import { createAutosaveTimer, removeLocalDraft } from "./local-draft";

export { removeLocalDraft };

type DocumentSavePhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";

type DocumentSaveStatus = {
  phase: DocumentSavePhase;
  error: string;
  wasEditing?: boolean;
};

type DocumentAutosaveOptions<TPrepared, TSaved> = {
  initialPhase?: DocumentSavePhase;
  delayMs: number;
  activeKey: () => string | undefined;
  canSchedule: () => boolean;
  prepare: (key: string) => TPrepared | { validationError: string } | undefined;
  persist: (prepared: TPrepared, key: string) => Promise<TSaved>;
  onSaved: (
    saved: TSaved,
    prepared: TPrepared,
    context: { key: string; isActive: boolean },
  ) => boolean;
  onError?: (
    cause: unknown,
    prepared: TPrepared,
    context: { key: string; isActive: boolean; wasEditing: boolean },
  ) => void;
  onBeforeSchedule?: () => void;
  onDispose?: () => void;
};

export type DocumentAutosave<TPrepared> = {
  status: () => DocumentSaveStatus;
  phase: () => DocumentSavePhase;
  error: () => string;
  saving: () => boolean;
  conflict: () => boolean;
  saved: () => boolean;
  editing: () => boolean;
  schedule: () => void;
  cancel: () => void;
  save: () => Promise<void>;
  inFlight: (key: string) => TPrepared | undefined;
  markIdle: (err?: string) => void;
  markDirty: (err?: string) => void;
  markSaving: (wasEditing?: boolean) => void;
  markSaved: () => void;
  markFailed: (err: string) => void;
  markConflict: (err: string) => void;
  setError: (err: string) => void;
  reset: (nextPhase?: DocumentSavePhase, err?: string) => void;
};

/** Shared dirty / debounced autosave / in-flight / conflict controller for Wiki pages and Ticket documents. */
export function createDocumentAutosave<TPrepared, TSaved>(
  options: DocumentAutosaveOptions<TPrepared, TSaved>,
): DocumentAutosave<TPrepared> {
  const [status, setStatus] = createSignal<DocumentSaveStatus>({
    phase: options.initialPhase ?? "idle",
    error: "",
  });
  const inFlightMap = new Map<string, TPrepared>();
  const timer = createAutosaveTimer(options.delayMs, () => save());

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

  function markIdle(err = "") {
    setStatus({ phase: "idle", error: err });
  }
  function markDirty(err = "") {
    setStatus((prev) =>
      prev.phase === "conflict"
        ? prev
        : prev.phase === "saving"
          ? { phase: "saving", error: "", wasEditing: true }
          : { phase: "dirty", error: err },
    );
  }
  function markSaving(wasEditing = editing()) {
    setStatus({ phase: "saving", error: "", wasEditing });
  }
  function markSaved() {
    setStatus({ phase: "saved", error: "" });
  }
  function markFailed(err: string) {
    setStatus({ phase: "failed", error: err });
  }
  function markConflict(err: string) {
    setStatus({ phase: "conflict", error: err });
  }
  function setError(err: string) {
    setStatus((prev) => ({ ...prev, error: err }));
  }
  function reset(nextPhase: DocumentSavePhase = "idle", err = "") {
    timer.cancel();
    setStatus({ phase: nextPhase, error: err });
  }

  function schedule() {
    timer.cancel();
    if (!options.activeKey()) return;
    options.onBeforeSchedule?.();
    if (options.canSchedule()) timer.schedule();
  }

  function handleSaveError(cause: unknown, prepared: TPrepared, key: string, wasEditing: boolean) {
    const isActive = options.activeKey() === key;
    if (options.onError) {
      options.onError(cause, prepared, { key, isActive, wasEditing });
      return;
    }
    if (isActive) reset(wasEditing ? "dirty" : "idle");
    throw cause;
  }

  async function save() {
    const key = options.activeKey();
    if (!key || inFlightMap.has(key)) return;
    timer.cancel();
    const prepared = options.prepare(key);
    if (!prepared) return;
    if (typeof prepared === "object" && "validationError" in prepared) {
      reset("dirty", prepared.validationError);
      return;
    }
    const wasEditing = editing();
    inFlightMap.set(key, prepared);
    markSaving(wasEditing);
    let shouldReschedule = false;
    try {
      const result = await options.persist(prepared, key);
      shouldReschedule = options.onSaved(result, prepared, {
        key,
        isActive: options.activeKey() === key,
      });
    } catch (cause) {
      handleSaveError(cause, prepared, key, wasEditing);
    } finally {
      inFlightMap.delete(key);
      if (shouldReschedule && options.activeKey() === key) schedule();
    }
  }

  onCleanup(() => {
    timer.cancel();
    options.onDispose?.();
  });

  return {
    status,
    phase,
    error,
    saving,
    conflict,
    saved,
    editing,
    schedule,
    cancel: timer.cancel,
    save,
    inFlight: (key: string) => inFlightMap.get(key),
    markIdle,
    markDirty,
    markSaving,
    markSaved,
    markFailed,
    markConflict,
    setError,
    reset,
  };
}
