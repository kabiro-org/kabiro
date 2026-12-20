import { createSignal, onCleanup, untrack } from "solid-js";
import { createAutosaveTimer, removeLocalDraft } from "./local-draft";

export { removeLocalDraft };

export type DocumentSavePhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";
type SaveStatus = { phase: DocumentSavePhase; error: string; wasEditing?: boolean };
type Submission<V, B> = { key: string; value: V; base: B };
type Settle<V, B> =
  | { base: B; value?: V; phase?: DocumentSavePhase; reschedule?: boolean }
  | { conflict: string }
  | { error: string; phase?: "dirty" | "failed" }
  | undefined;

export type VersionedDraftOptions<V, B, S = unknown> = {
  initialPhase?: DocumentSavePhase;
  autosaveMs?: number;
  activeKey: () => string | undefined;
  initialValue: V;
  initialBase: B;
  isDirty?: (value: V, base: B) => boolean;
  canAutosave?: () => boolean;
  canSave?: (value: V, base: B) => boolean;
  validate?: (value: V, base: B) => string | undefined;
  persistLocal?: (key: string, value: V, base: B, dirty: boolean) => void;
  save?: (value: V, base: B, key: string) => Promise<S>;
  onSaved?: (saved: S, sub: Submission<V, B>, isActive: boolean) => Settle<V, B>;
  onError?: (
    cause: unknown,
    sub: Submission<V, B>,
    isActive: boolean,
    wasEditing: boolean,
  ) => Settle<V, B>;
  onDispose?: () => void;
};

export function createVersionedDraft<V, B, S = unknown>(options: VersionedDraftOptions<V, B, S>) {
  const [value, setRawValue] = createSignal<V>(options.initialValue as never);
  const [base, setBase] = createSignal<B>(options.initialBase as never);
  const [status, setStatus] = createSignal<SaveStatus>({
    phase: options.initialPhase ?? "idle",
    error: "",
  });
  const inFlightMap = new Map<string, Submission<V, B>>();
  const timer =
    options.autosaveMs !== undefined
      ? createAutosaveTimer(options.autosaveMs, () => void save())
      : undefined;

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
  const persist = (v = untrack(value), b = untrack(base)) => {
    const key = untrack(options.activeKey);
    if (key && options.persistLocal)
      options.persistLocal(key, v, b, options.isDirty ? options.isDirty(v, b) : untrack(editing));
  };
  const cancel = () => timer?.cancel();
  const resetPhase = (nextPhase: DocumentSavePhase = "idle", err = "") => {
    cancel();
    setStatus({ phase: nextPhase, error: err });
  };
  const markDirty = (err = "") =>
    setStatus((prev) =>
      prev.phase === "conflict"
        ? prev
        : prev.phase === "saving"
          ? { phase: "saving", error: "", wasEditing: true }
          : { phase: "dirty", error: err },
    );

  function schedule() {
    if (!timer) return;
    timer.cancel();
    if (!untrack(options.activeKey)) return;
    persist();
    if (!options.canAutosave || options.canAutosave()) timer.schedule();
  }

  function settle(outcome: Settle<V, B>, isActive: boolean, wasEditing: boolean) {
    if (!isActive) return { ok: true, reschedule: false };
    if (!outcome) {
      if (untrack(phase) === "saving") resetPhase(wasEditing ? "dirty" : "idle");
      return { ok: true, reschedule: false };
    }
    if ("conflict" in outcome) {
      setStatus({ phase: "conflict", error: outcome.conflict });
      persist();
      return { ok: false, reschedule: false };
    }
    if ("error" in outcome) {
      resetPhase(outcome.phase ?? "failed", outcome.error);
      persist();
      return { ok: false, reschedule: false };
    }
    setBase(() => outcome.base);
    if ("value" in outcome && outcome.value !== undefined) setRawValue(() => outcome.value as V);
    setStatus({ phase: outcome.phase ?? (outcome.reschedule ? "dirty" : "saved"), error: "" });
    persist();
    return { ok: true, reschedule: Boolean(outcome.reschedule) };
  }

  async function save(): Promise<boolean> {
    const key = untrack(options.activeKey);
    if (!options.save || !key || inFlightMap.has(key)) return false;
    cancel();
    const [curValue, curBase] = [untrack(value), untrack(base)];
    if (options.canSave && !options.canSave(curValue, curBase)) return false;
    const validationError = options.validate?.(curValue, curBase);
    if (validationError) {
      resetPhase("dirty", validationError);
      return false;
    }
    const sub: Submission<V, B> = { key, value: curValue, base: curBase };
    const wasEditing = untrack(editing);
    inFlightMap.set(key, sub);
    setStatus({ phase: "saving", error: "", wasEditing });
    let reschedule = false;
    try {
      const result = await options.save(curValue, curBase, key);
      const isActive = untrack(options.activeKey) === key;
      const out = settle(options.onSaved?.(result, sub, isActive), isActive, wasEditing);
      reschedule = out.reschedule;
      return out.ok;
    } catch (cause) {
      const isActive = untrack(options.activeKey) === key;
      if (options.onError) {
        settle(options.onError(cause, sub, isActive, wasEditing), isActive, wasEditing);
        return false;
      }
      if (isActive) resetPhase(wasEditing ? "dirty" : "idle");
      throw cause;
    } finally {
      inFlightMap.delete(key);
      if (reschedule && untrack(options.activeKey) === key) schedule();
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
    error: () => status().error,
    dirty: () => (options.isDirty ? options.isDirty(value(), base()) : status().phase === "dirty"),
    saving: () => status().phase === "saving",
    conflict: () => status().phase === "conflict",
    saved: () => status().phase === "saved",
    editing,
    setValue(next: V, opts?: { schedule?: boolean; markDirty?: boolean }) {
      setRawValue(() => next);
      if (opts?.markDirty !== false) markDirty();
      persist(next, untrack(base));
      if (opts?.schedule !== false && timer) schedule();
    },
    setBase,
    replace(nextValue: V, nextBase: B, nextPhase: DocumentSavePhase = "idle", err = "") {
      cancel();
      setBase(() => nextBase);
      setRawValue(() => nextValue);
      setStatus({ phase: nextPhase, error: err });
      persist(nextValue, nextBase);
    },
    rebase(nextBase: B, nextPhase: DocumentSavePhase = "dirty") {
      cancel();
      setBase(() => nextBase);
      setStatus({ phase: nextPhase, error: "" });
      persist(untrack(value), nextBase);
    },
    schedule,
    cancel,
    save,
    inFlight: (key: string) => inFlightMap.get(key),
    markIdle: (err = "") => setStatus({ phase: "idle", error: err }),
    markDirty,
    markSaving: (wasEditing = untrack(editing)) =>
      setStatus({ phase: "saving", error: "", wasEditing }),
    setError: (err: string) => setStatus((prev) => ({ ...prev, error: err })),
    resetPhase,
  };
}

export type VersionedDraft<V, B> = ReturnType<typeof createVersionedDraft<V, B, unknown>>;
