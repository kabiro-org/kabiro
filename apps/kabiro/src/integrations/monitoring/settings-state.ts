import { createMemo, createSignal, untrack } from "solid-js";
import type { z } from "zod";
import { monitoringSave, monitoringSourceAvailable, type monitoringView } from "#domain/monitoring";
import { type MCPLibraryView, resolveMCPChoice } from "#domain/skills-and-mcp";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  disableProjectMonitoring,
  getMCPLibrary,
  getProjectMonitoring,
  rotateProjectMonitoring,
  saveProjectMonitoring,
} from "../../platform/server-functions/integrations";
import { createSettingsAction } from "../../shared/settings-action";
import {
  createMonitoringDraft,
  type MonitoringDraft,
  type MonitoringHook,
  type MonitoringOperation,
  type MonitoringScreen,
  monitoringSaveNotice,
  resolveMonitoringSourceName,
} from "./settings-types";

type View = z.infer<typeof monitoringView>;

export function createMonitoringSettingsState(props: {
  active: boolean;
  project: { id: string; name: string } | undefined;
  sourceRequest?: { id: string; projectId: string; connectionId: string } | undefined;
}) {
  const scope = createMemo(() => (props.active ? props.project?.id : undefined));
  const inputs = createLiveQuery<View>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
    fetch: (id, signal) => getProjectMonitoring({ data: [id], ...(signal ? { signal } : {}) }),
    fallbackError: "Inputs could not load.",
    staleCacheKey: (id) => `monitoring:inputs:${id}`,
  });
  const mcpSources = createLiveQuery<MCPLibraryView>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "sources", resourceId: id }),
    fetch: (id, signal) => getMCPLibrary({ data: [id], ...(signal ? { signal } : {}) }),
    fallbackError: "Sources could not load.",
    staleCacheKey: (id) => `mcp:library:${id}`,
  });
  const [screen, setScreen] = createSignal<MonitoringScreen>({ kind: "list" });
  const action = createSettingsAction({
    fallbackError: "The Input command could not be confirmed.",
  });
  const refs: {
    setupHeading?: HTMLHeadingElement;
    rotationHeading?: HTMLHeadingElement;
    addButton?: HTMLButtonElement;
  } = {};
  let handledSource: string | undefined;

  const load = async (id = untrack(scope)) => {
    if (id) await Promise.all([inputs.reload(id), mcpSources.reload(id)]);
  };
  const editState = () => {
    const s = screen();
    return s.kind === "edit" ? s : undefined;
  };
  const draft = () => editState()?.draft;
  const sources = () => mcpSources.data()?.entries ?? [];
  const available = () =>
    sources().filter((entry) => monitoringSourceAvailable(entry, props.project?.id ?? ""));
  const inherited = () =>
    available().filter((entry) => {
      const choice = resolveMCPChoice(
        mcpSources.data()?.choices ?? [],
        entry.id,
        "planning",
        false,
      );
      return (
        choice && choice.state !== "disable" && choice.revisionId === entry.connection?.revisionId
      );
    });
  const selectedIds = () => draft()?.input.connectionIds ?? [];
  const draftHere = () => draft()?.projectId === props.project?.id;
  const editable = () => Boolean(inputs.data()?.canManage && !action.busy() && draftHere());
  const canSave = () =>
    editable() &&
    Boolean(draft()?.input.name.trim()) &&
    Boolean(draft()?.input.instructions.trim()) &&
    selectedIds().every((id) => available().some((s) => s.id === id));

  createChangeEffect(
    () => [props.project?.id, props.active] as const,
    ([projectId, active]) => {
      setScreen((cur) =>
        cur.kind === "edit" || (cur.kind === "secret" && cur.projectId === projectId && active)
          ? cur
          : { kind: "list" },
      );
      if (!action.busy()) action.reset();
    },
  );

  createChangeEffect(
    () => ({
      req: props.sourceRequest,
      active: props.active,
      projectId: props.project?.id,
      ready: available().some((e) => e.id === props.sourceRequest?.connectionId),
      canManage: inputs.data()?.canManage,
      busy: action.busy(),
    }),
    ({ req, active, projectId, ready, canManage, busy }) => {
      if (
        !req ||
        req.id === handledSource ||
        !active ||
        req.projectId !== projectId ||
        !ready ||
        !canManage ||
        busy
      ) {
        return;
      }
      handledSource = req.id;
      untrack(() => {
        if (!draftHere()) edit(undefined, req.connectionId);
        else {
          change({ connectionIds: [...new Set([...selectedIds(), req.connectionId])] });
          setSourcePickerOpen(false);
        }
      });
    },
  );

  function edit(hook?: MonitoringHook, connectionId?: string) {
    const project = props.project;
    if (!project || !inputs.data()?.canManage || action.busy()) return;
    action.reset();
    setScreen({
      kind: "edit",
      sourcePickerOpen: false,
      draft: createMonitoringDraft(project, hook, connectionId),
    });
  }

  function change(patch: Partial<MonitoringDraft["input"]>) {
    if (!editable()) return;
    setScreen((cur) =>
      cur.kind === "edit"
        ? {
            ...cur,
            draft: {
              ...cur.draft,
              input: { ...cur.draft.input, ...patch, commandId: crypto.randomUUID() },
            },
          }
        : cur,
    );
  }

  const setSourcePickerOpen = (open: boolean) =>
    setScreen((cur) => (cur.kind === "edit" ? { ...cur, sourcePickerOpen: open } : cur));

  async function execute(op: MonitoringOperation) {
    if (action.busy() || op.projectId !== props.project?.id) return;
    const isCurrent = () => op.projectId === props.project?.id;
    await action.run(
      async () => {
        let value: { url?: string | null | undefined };
        try {
          value =
            op.action === "save"
              ? await saveProjectMonitoring({ data: [op.projectId, op.input] })
              : op.action === "disable"
                ? await disableProjectMonitoring({ data: [op.projectId, op.id, op.input] })
                : await rotateProjectMonitoring({ data: [op.projectId, op.id, op.input] });
        } catch (cause) {
          if (isCurrent()) await load();
          throw cause;
        }
        if (!isCurrent()) return undefined;
        setScreen(
          value.url
            ? {
                kind: "secret",
                projectId: op.projectId,
                url: value.url,
                rotated: op.action === "rotate",
                revealed: false,
              }
            : { kind: "list" },
        );
        await load();
        if (value.url)
          requestAnimationFrame(() => refs.setupHeading?.focus({ preventScroll: true }));
        return op.notice;
      },
      { isCurrent, notice: (msg) => msg },
    );
  }

  return {
    view: inputs.data,
    loading: () => inputs.loading() || mcpSources.loading(),
    readError: () => inputs.error() || mcpSources.error(),
    load,
    screen,
    editState,
    running: action.busy,
    blocked: action.busy,
    error: action.error,
    notice: action.notice,
    available,
    inherited,
    selectedIds,
    draftHere,
    editable,
    canSave,
    sourceName: (id: string) => resolveMonitoringSourceName(sources(), id),
    edit,
    change,
    toggleSource: (id: string) =>
      change({
        connectionIds: selectedIds().includes(id)
          ? selectedIds().filter((v) => v !== id)
          : [...selectedIds(), id],
      }),
    setSourcePickerOpen,
    cancelEdit: () => {
      setScreen((cur) => (cur.kind === "edit" ? { kind: "list" } : cur));
      requestAnimationFrame(() => refs.addButton?.focus());
    },
    openRotation: (hook: MonitoringHook) => {
      setScreen({ kind: "list", rotatingHook: hook });
      requestAnimationFrame(() => refs.rotationHeading?.focus());
    },
    closeRotation: () => setScreen({ kind: "list" }),
    toggleSecretReveal: () =>
      setScreen((cur) => (cur.kind === "secret" ? { ...cur, revealed: !cur.revealed } : cur)),
    dismissSecret: () => {
      setScreen({ kind: "list" });
      requestAnimationFrame(() => refs.addButton?.focus({ preventScroll: true }));
    },
    execute,
    save(event: SubmitEvent) {
      event.preventDefault();
      const cur = draft();
      if (!cur || !canSave()) return;
      const existing = inputs.data()?.hooks.find((item) => item.id === cur.input.id);
      void execute({
        projectId: cur.projectId,
        projectName: cur.projectName,
        action: "save",
        input: monitoringSave.parse(cur.input),
        notice: monitoringSaveNotice(cur.input.expectedVersion, existing?.enabled ?? false),
      });
    },
    act(hook: MonitoringHook, kind: "disable" | "rotate") {
      const project = props.project;
      if (!project || !inputs.data()?.canDisable || action.busy()) return;
      void execute({
        projectId: project.id,
        projectName: project.name,
        action: kind,
        id: hook.id,
        input: { commandId: crypto.randomUUID(), expectedVersion: hook.version },
        notice:
          kind === "rotate"
            ? "Key rotated and Input disabled. Update the sender, then review and enable this Input."
            : "Input disabled. Pending automatic work is stopped; retained Tickets are unchanged.",
      });
    },
    refs,
  };
}

export type MonitoringSettingsState = ReturnType<typeof createMonitoringSettingsState>;
