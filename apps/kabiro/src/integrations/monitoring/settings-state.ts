import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import type { z } from "zod";
import {
  type monitoringChange,
  monitoringSave,
  monitoringSourceAvailable,
} from "#domain/monitoring";
import { type MCPLibraryView, resolveMCPChoice } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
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
  type MonitoringScreen,
  type MonitoringView,
  monitoringSaveNotice,
} from "./settings-types";

export {
  formatMonitoringTime,
  incidentStateLabel,
  type MonitoringDraft,
  type MonitoringHook,
  type MonitoringScreen,
  type MonitoringView,
  payloadExample,
} from "./settings-types";

export function createMonitoringSettingsState(props: {
  active: boolean;
  project: { id: string; name: string } | undefined;
  sourceRequest?: { id: string; projectId: string; connectionId: string } | undefined;
}) {
  const scope = createMemo(() => (props.active ? props.project?.id : undefined));
  const inputs = createLiveQuery<MonitoringView>({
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
      return choice && choice.state !== "disable";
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
      if (!untrack(action.busy)) action.reset();
    },
  );

  createEffect(
    () => {
      const req = props.sourceRequest;
      return req &&
        props.active &&
        req.projectId === props.project?.id &&
        inputs.data()?.canManage &&
        !action.busy() &&
        available().some((e) => e.id === req.connectionId)
        ? req
        : undefined;
    },
    (req) => {
      if (!req || req.id === handledSource) return;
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

  async function runOp(
    projectId: string,
    notice: string,
    rotated: boolean,
    fn: () => Promise<{ url?: string | null | undefined }>,
  ) {
    if (action.busy() || projectId !== props.project?.id) return;
    const isCurrent = () => projectId === props.project?.id;
    await action.run(
      async () => {
        let value: { url?: string | null | undefined };
        try {
          value = await fn();
        } catch (cause) {
          if (isCurrent()) await load();
          throw cause;
        }
        if (!isCurrent()) return undefined;
        setScreen(
          value.url
            ? { kind: "secret", projectId, url: value.url, rotated, revealed: false }
            : { kind: "list" },
        );
        await load();
        return notice;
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
    sourceName: (id: string) =>
      sources().find((entry) => entry.id === id)?.current.content.name ??
      t("settingsOps.monitoringUnavailableSource"),
    edit,
    change,
    toggleSource: (id: string) =>
      change({
        connectionIds: selectedIds().includes(id)
          ? selectedIds().filter((v) => v !== id)
          : [...selectedIds(), id],
      }),
    setSourcePickerOpen,
    cancelEdit: () => setScreen((cur) => (cur.kind === "edit" ? { kind: "list" } : cur)),
    openRotation: (hook: MonitoringHook) => setScreen({ kind: "list", rotatingHook: hook }),
    closeRotation: () => setScreen({ kind: "list" }),
    toggleSecretReveal: () =>
      setScreen((cur) => (cur.kind === "secret" ? { ...cur, revealed: !cur.revealed } : cur)),
    dismissSecret: () => setScreen({ kind: "list" }),
    save(event: SubmitEvent) {
      event.preventDefault();
      const cur = draft();
      if (!cur || !canSave()) return;
      const existing = inputs.data()?.hooks.find((item) => item.id === cur.input.id);
      const parsed = monitoringSave.parse(cur.input);
      void runOp(
        cur.projectId,
        monitoringSaveNotice(cur.input.expectedVersion, existing?.enabled ?? false),
        false,
        () => saveProjectMonitoring({ data: [cur.projectId, parsed] }),
      );
    },
    act(hook: MonitoringHook, kind: "disable" | "rotate") {
      const project = props.project;
      if (!project || !inputs.data()?.canDisable || action.busy()) return;
      const payload: z.output<typeof monitoringChange> = {
        commandId: crypto.randomUUID(),
        expectedVersion: hook.version,
      };
      void runOp(
        project.id,
        kind === "rotate"
          ? "Key rotated and Input disabled. Update the sender, then review and enable this Input."
          : "Input disabled. Pending automatic work is stopped; retained Tickets are unchanged.",
        kind === "rotate",
        () =>
          kind === "disable"
            ? disableProjectMonitoring({ data: [project.id, hook.id, payload] })
            : rotateProjectMonitoring({ data: [project.id, hook.id, payload] }),
      );
    },
  };
}

export type MonitoringSettingsState = ReturnType<typeof createMonitoringSettingsState>;
