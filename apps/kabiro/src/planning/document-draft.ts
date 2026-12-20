import { createSignal, onCleanup, untrack } from "solid-js";
import { createAutosaveTimer, removeLocalDraft } from "./local-draft";

export { removeLocalDraft };

type DocumentSavePhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";
type SaveStatus = { phase: DocumentSavePhase; error: string; wasEditing?: boolean };
type Submission<TValue, TBase> = { key: string; value: TValue; base: TBase };
type Settle<TValue, TBase> =
  | { base: TBase; value?: TValue; phase?: DocumentSavePhase; reschedule?: boolean }
  | { conflict: string }
  | { error: string; phase?: "dirty" | "failed" }
  | undefined;

export type VersionedDraftOptions<TValue, TBase, TSaved = unknown> = {
  initialPhase?: DocumentSavePhase;
  autosaveMs?: number;
  activeKey: () => string | undefined;
  initialValue: TValue;
  initialBase: TBase;
  isDirty?: (value: TValue, base: TBase) => boolean;
  canAutosave?: () => boolean;
  canSave?: (value: TValue, base: TBase) => boolean;
  validate?: (value: TValue, base: TBase) => string | undefined;
  persistLocal?: (key: string, value: TValue, base: TBase, dirty: boolean) => void;
  save?: (value: TValue, base: TBase, key: string) => Promise<TSaved>;
  onSaved?: (
    saved: TSaved,
    sub: Submission<TValue, TBase>,
    isActive: boolean,
  ) => Settle<TValue, TBase>;
  onError?: (
    cause: unknown,
    sub: Submission<TValue, TBase>,
    isActive: boolean,
    wasEditing: boolean,
  ) => Settle<TValue, TBase>;
  onDispose?: () => void;
};

export type VersionedDraft<TValue, TBase> = {
  value: () => TValue;
  base: () => TBase;
  phase: () => DocumentSavePhase;
  error: () => string;
  dirty: () => boolean;
  saving: () => boolean;
  conflict: () => boolean;
  saved: () => boolean;
  editing: () => boolean;
  setValue: (next: TValue, options?: { schedule?: boolean; markDirty?: boolean }) => void;
  setBase: (next: TBase) => void;
  replace: (nextValue: TValue, nextBase: TBase, phase?: DocumentSavePhase, error?: string) => void;
  rebase: (nextBase: TBase, phase?: DocumentSavePhase) => void;
  schedule: () => void;
  cancel: () => void;
  save: () => Promise<boolean>;
  inFlight: (key: string) => Submission<TValue, TBase> | undefined;
  markIdle: (err?: string) => void;
  markDirty: (err?: string) => void;
  markSaving: (wasEditing?: boolean) => void;
  setError: (err: string) => void;
  resetPhase: (nextPhase?: DocumentSavePhase, err?: string) => void;
};

/** Unified versioned document draft primitive: base tracking, dirty derivation, optional persistence, debounced autosave, explicit submit, and echo suppression. */
export function createVersionedDraft<TValue, TBase, TSaved = unknown>(
  options: VersionedDraftOptions<TValue, TBase, TSaved>,
): VersionedDraft<TValue, TBase> {
  const [value, setRawValue] = createSignal<TValue>(options.initialValue as never);
  const [base, setBase] = createSignal<TBase>(options.initialBase as never);
  const [status, setStatus] = createSignal<SaveStatus>({
    phase: options.initialPhase ?? "idle",
    error: "",
  });
  const inFlightMap = new Map<string, Submission<TValue, TBase>>();
  const timer =
    options.autosaveMs !== undefined
      ? createAutosaveTimer(options.autosaveMs, () => void save())
      : undefined;

  const phase = () => status().phase;
  const error = () => status().error;
  const saving = () => status().phase === "saving";
  const conflict = () => status().phase === "conflict";
  const saved = () => status().phase === "saved";
  const dirty = () =>
    options.isDirty ? options.isDirty(value(), base()) : status().phase === "dirty";
  const editing = () => {
    const s = status();
    return (
      s.phase === "dirty" ||
      s.phase === "conflict" ||
      s.phase === "failed" ||
      (s.phase === "saving" && Boolean(s.wasEditing))
    );
  };

  const persistCurrent = (nextVal = untrack(value), nextBase = untrack(base)) => {
    const key = untrack(options.activeKey);
    if (!key || !options.persistLocal) return;
    options.persistLocal(
      key,
      nextVal,
      nextBase,
      options.isDirty ? options.isDirty(nextVal, nextBase) : untrack(editing),
    );
  };

  const cancel = () => timer?.cancel();
  const markIdle = (err = "") => setStatus({ phase: "idle", error: err });
  const markDirty = (err = "") =>
    setStatus((prev) =>
      prev.phase === "conflict"
        ? prev
        : prev.phase === "saving"
          ? { phase: "saving", error: "", wasEditing: true }
          : { phase: "dirty", error: err },
    );
  const markSaving = (wasEditing = untrack(editing)) =>
    setStatus({ phase: "saving", error: "", wasEditing });
  const setError = (err: string) => setStatus((prev) => ({ ...prev, error: err }));
  const resetPhase = (nextPhase: DocumentSavePhase = "idle", err = "") => {
    cancel();
    setStatus({ phase: nextPhase, error: err });
  };

  function schedule() {
    if (!timer) return;
    timer.cancel();
    if (!untrack(options.activeKey)) return;
    persistCurrent();
    if (!options.canAutosave || options.canAutosave()) timer.schedule();
  }

  function setValue(next: TValue, opts?: { schedule?: boolean; markDirty?: boolean }) {
    setRawValue(() => next);
    if (opts?.markDirty !== false) markDirty();
    persistCurrent(next, untrack(base));
    if (opts?.schedule !== false && timer) schedule();
  }

  function replace(
    nextValue: TValue,
    nextBase: TBase,
    nextPhase: DocumentSavePhase = "idle",
    err = "",
  ) {
    cancel();
    setBase(() => nextBase);
    setRawValue(() => nextValue);
    setStatus({ phase: nextPhase, error: err });
    persistCurrent(nextValue, nextBase);
  }

  function rebase(nextBase: TBase, nextPhase: DocumentSavePhase = "dirty") {
    cancel();
    setBase(() => nextBase);
    setStatus({ phase: nextPhase, error: "" });
    persistCurrent(untrack(value), nextBase);
  }

  function applySettlement(outcome: Settle<TValue, TBase>, isActive: boolean, wasEditing: boolean) {
    if (!isActive) return { ok: true, reschedule: false };
    if (!outcome) {
      if (untrack(phase) === "saving") resetPhase(wasEditing ? "dirty" : "idle");
      return { ok: true, reschedule: false };
    }
    if ("conflict" in outcome) {
      setStatus({ phase: "conflict", error: outcome.conflict });
      persistCurrent();
      return { ok: false, reschedule: false };
    }
    if ("error" in outcome) {
      resetPhase(outcome.phase ?? "failed", outcome.error);
      persistCurrent();
      return { ok: false, reschedule: false };
    }
    setBase(() => outcome.base);
    if ("value" in outcome && outcome.value !== undefined)
      setRawValue(() => outcome.value as TValue);
    setStatus({ phase: outcome.phase ?? (outcome.reschedule ? "dirty" : "saved"), error: "" });
    persistCurrent();
    return { ok: true, reschedule: Boolean(outcome.reschedule) };
  }

  function prepareSubmission(): Submission<TValue, TBase> | undefined {
    const key = untrack(options.activeKey);
    if (!key || inFlightMap.has(key)) return undefined;
    cancel();
    const curValue = untrack(value);
    const curBase = untrack(base);
    if (options.canSave && !options.canSave(curValue, curBase)) return undefined;
    const validationError = options.validate?.(curValue, curBase);
    if (validationError) {
      resetPhase("dirty", validationError);
      return undefined;
    }
    return { key, value: curValue, base: curBase };
  }

  async function save(): Promise<boolean> {
    if (!options.save) return false;
    const sub = prepareSubmission();
    if (!sub) return false;
    const wasEditing = untrack(editing);
    inFlightMap.set(sub.key, sub);
    markSaving(wasEditing);
    let reschedule = false;
    try {
      const result = await options.save(sub.value, sub.base, sub.key);
      const isActive = untrack(options.activeKey) === sub.key;
      const settled = applySettlement(
        options.onSaved?.(result, sub, isActive),
        isActive,
        wasEditing,
      );
      reschedule = settled.reschedule;
      return settled.ok;
    } catch (cause) {
      const isActive = untrack(options.activeKey) === sub.key;
      if (options.onError) {
        applySettlement(options.onError(cause, sub, isActive, wasEditing), isActive, wasEditing);
        return false;
      }
      if (isActive) resetPhase(wasEditing ? "dirty" : "idle");
      throw cause;
    } finally {
      inFlightMap.delete(sub.key);
      if (reschedule && untrack(options.activeKey) === sub.key) schedule();
    }
  }

  onCleanup(() => {
    cancel();
    options.onDispose?.();
  });

  return {
    value,
    base,
    phase,
    error,
    dirty,
    saving,
    conflict,
    saved,
    editing,
    setValue,
    setBase,
    replace,
    rebase,
    schedule,
    cancel,
    save,
    inFlight: (key: string) => inFlightMap.get(key),
    markIdle,
    markDirty,
    markSaving,
    setError,
    resetPhase,
  };
}
