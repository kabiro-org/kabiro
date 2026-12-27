import { createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { createChangeEffect } from "../shared/change-effect";

export type DocumentSyncPhase = "idle" | "dirty" | "saving" | "saved" | "conflict" | "failed";
export type DocumentSnapshot<TValue, TBase> = { value: TValue; base: TBase };
export type DocumentSaveResult<TBase> =
  { ok: true; base: TBase } | { ok: false; conflict?: boolean; error?: string };

export type DocumentSyncOptions<TValue, TBase> = {
  delayMs: number;
  key: () => string;
  source: () => DocumentSnapshot<TValue, TBase> | undefined;
  isEqual: (a: TValue, b: TValue) => boolean;
  isNewerBase: (next: TBase, cur: TBase) => boolean;
  sameBase: (a: TBase, b: TBase) => boolean;
  canAutoSave?: () => boolean;
  validate?: (value: TValue) => string | undefined;
  loadRetained?: (key: string) => DocumentSnapshot<TValue, TBase> | undefined;
  saveRetained?: (key: string, snap: DocumentSnapshot<TValue, TBase> | undefined) => void;
  matchesInFlight?: (
    incoming: DocumentSnapshot<TValue, TBase>,
    sent: DocumentSnapshot<TValue, TBase>,
  ) => boolean;
  save: (key: string, value: TValue, base: TBase) => Promise<DocumentSaveResult<TBase>>;
};

export function createDocumentSync<TValue, TBase>(opts: DocumentSyncOptions<TValue, TBase>) {
  let activeKey = untrack(opts.key);
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ack: DocumentSnapshot<TValue, TBase> | undefined;
  const inFlight = new Map<string, DocumentSnapshot<TValue, TBase>>();

  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const autoSaveOn = () => opts.canAutoSave?.() ?? true;

  function hydrate(key: string, src: DocumentSnapshot<TValue, TBase> | undefined) {
    const retained = opts.loadRetained?.(key);
    if (!retained) return { draft: undefined, phase: "idle" as DocumentSyncPhase };
    if (
      src &&
      opts.isEqual(retained.value, src.value) &&
      !opts.isNewerBase(retained.base, src.base)
    ) {
      opts.saveRetained?.(key, undefined);
      return { draft: undefined, phase: "idle" as DocumentSyncPhase };
    }
    const isConflict = Boolean(src && opts.isNewerBase(src.base, retained.base));
    return { draft: retained, phase: (isConflict ? "conflict" : "dirty") as DocumentSyncPhase };
  }

  const initial = hydrate(activeKey, untrack(opts.source));
  const [local, setLocal] = createSignal<DocumentSnapshot<TValue, TBase> | undefined>(
    initial.draft,
  );
  const [status, setStatus] = createSignal<{ phase: DocumentSyncPhase; error: string }>({
    phase: initial.phase,
    error: "",
  });

  const setDraft = (
    key: string,
    snap: DocumentSnapshot<TValue, TBase> | undefined,
    nextPhase?: DocumentSyncPhase,
    error = "",
  ) => {
    setLocal(() => snap);
    opts.saveRetained?.(key, snap);
    if (nextPhase) setStatus({ phase: nextPhase, error });
  };

  const effectiveSource = () => {
    const src = opts.source();
    return ack && (!src || opts.isNewerBase(ack.base, src.base)) ? ack : src;
  };
  const value = () => local()?.value ?? effectiveSource()?.value;
  const base = () => local()?.base ?? effectiveSource()?.base;
  const phase = () => status().phase;
  const conflict = () => {
    if (phase() === "conflict") return true;
    const [cur, src] = [local(), opts.source()];
    return Boolean(
      cur &&
        phase() !== "saving" &&
        src &&
        opts.isNewerBase(src.base, cur.base) &&
        !opts.isEqual(cur.value, src.value),
    );
  };
  const dirty = () => {
    const cur = local();
    if (!cur) return false;
    const src = effectiveSource();
    return !src || !opts.isEqual(cur.value, src.value);
  };

  const schedule = () => {
    cancel();
    if (disposed || untrack(opts.key) !== activeKey || !autoSaveOn() || untrack(conflict)) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, opts.delayMs);
  };

  if (initial.draft && initial.phase === "dirty" && untrack(autoSaveOn)) onSettled(schedule);
  onCleanup(() => {
    disposed = true;
    cancel();
    opts.saveRetained?.(activeKey, untrack(local));
  });

  function reconcileIncoming(key: string, incoming: DocumentSnapshot<TValue, TBase>) {
    if (ack && !opts.isNewerBase(ack.base, incoming.base)) ack = undefined;
    const cur = untrack(local);
    if (!cur) return;
    const sent = inFlight.get(key);
    if (sent && opts.matchesInFlight?.(incoming, sent)) {
      ack = incoming;
      if (opts.isEqual(cur.value, incoming.value)) return setDraft(key, undefined, "saved");
      setDraft(key, { value: cur.value, base: incoming.base });
      if (untrack(phase) !== "failed") schedule();
      return;
    }
    if (!sent && opts.isNewerBase(incoming.base, cur.base)) {
      cancel();
      if (opts.isEqual(cur.value, incoming.value)) setDraft(key, undefined, "idle");
      else setStatus({ phase: "conflict", error: "" });
    }
  }

  createChangeEffect(
    () => [opts.key(), opts.source()] as const,
    ([key, incoming]) => {
      if (key === activeKey) return void (incoming && reconcileIncoming(key, incoming));
      cancel();
      opts.saveRetained?.(activeKey, untrack(local));
      activeKey = key;
      ack = undefined;
      const next = hydrate(key, incoming);
      setLocal(() => next.draft);
      setStatus({ phase: inFlight.has(key) ? "saving" : next.phase, error: "" });
      if (next.draft && next.phase === "dirty" && autoSaveOn()) schedule();
    },
  );

  function handleSaveOutcome(
    key: string,
    val: TValue,
    sentBase: TBase,
    res: DocumentSaveResult<TBase>,
  ): { ok: boolean; reschedule: boolean } {
    if (disposed || activeKey !== key) {
      const prev = res.ok ? opts.loadRetained?.(key) : undefined;
      if (res.ok && prev && opts.sameBase(prev.base, sentBase))
        opts.saveRetained?.(key, { value: prev.value, base: res.base });
      return { ok: res.ok, reschedule: false };
    }
    if (!res.ok) {
      setDraft(key, untrack(local), res.conflict ? "conflict" : "failed", res.error ?? "");
      return { ok: false, reschedule: false };
    }
    ack = { value: val, base: res.base };
    const latest = untrack(local);
    if (latest && !opts.isEqual(latest.value, val)) {
      setDraft(key, { value: latest.value, base: res.base }, "dirty");
      return { ok: true, reschedule: true };
    }
    setDraft(key, undefined, "saved");
    return { ok: true, reschedule: false };
  }

  async function flush(
    customSave?: (key: string, value: TValue, base: TBase) => Promise<DocumentSaveResult<TBase>>,
  ): Promise<boolean> {
    const key = activeKey;
    if (disposed || untrack(opts.key) !== key || inFlight.has(key)) return false;
    const [cur, src] = [untrack(local), untrack(effectiveSource)];
    const [val, b] = [cur?.value ?? src?.value, cur?.base ?? src?.base];
    if (!val || !b || (!customSave && (!cur || (src && opts.isEqual(val, src.value)))))
      return false;
    const problem = opts.validate?.(val);
    if (problem) {
      setStatus({ phase: "dirty", error: problem });
      return false;
    }
    cancel();
    inFlight.set(key, { value: val, base: b });
    setStatus({ phase: "saving", error: "" });
    let reschedule = false;
    try {
      const res = await (customSave ? customSave(key, val, b) : opts.save(key, val, b));
      const outcome = handleSaveOutcome(key, val, b, res);
      reschedule = outcome.reschedule;
      return outcome.ok;
    } catch (cause) {
      if (!disposed && activeKey === key) setStatus({ phase: "dirty", error: "" });
      throw cause;
    } finally {
      inFlight.delete(key);
      if (reschedule && !disposed && activeKey === key && autoSaveOn()) schedule();
    }
  }

  const reset = (nextPhase: "idle" | "saved" = "idle") => {
    cancel();
    ack = undefined;
    setDraft(activeKey, undefined, nextPhase);
  };

  return {
    owns: () => !disposed && opts.key() === activeKey,
    value,
    base,
    dirty,
    phase,
    error: () => (phase() === "saving" ? "" : status().error),
    saving: () => phase() === "saving",
    conflict,
    saved: () => phase() === "saved",
    editing: () => Boolean(local()) || conflict() || phase() === "dirty" || phase() === "failed",
    edit(nextValue: TValue, scheduleSave = true) {
      const b = untrack(base);
      if (disposed || untrack(opts.key) !== activeKey || !b) return;
      const p = untrack(phase);
      setDraft(
        activeKey,
        { value: nextValue, base: b },
        p === "conflict" || p === "saving" ? undefined : "dirty",
      );
      if (scheduleSave && p !== "conflict") schedule();
    },
    schedule,
    cancel,
    flush,
    reset,
    setError: (error: string) => setStatus((prev) => ({ ...prev, error })),
    markDirty: () =>
      setStatus((prev) =>
        prev.phase === "conflict" || prev.phase === "saving" ? prev : { phase: "dirty", error: "" },
      ),
    retain: () => opts.saveRetained?.(activeKey, untrack(local)),
    keepMine() {
      const [src, cur] = [untrack(opts.source), untrack(local)];
      if (!src || !cur) return;
      setDraft(activeKey, { value: cur.value, base: src.base }, "dirty");
      queueMicrotask(() => void flush());
    },
    useServer: () => reset("idle"),
  };
}
