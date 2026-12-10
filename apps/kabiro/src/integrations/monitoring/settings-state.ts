import { type Accessor, createEffect, createMemo, createSignal, untrack } from "solid-js";
import type { z } from "zod";
import { monitoringSave, monitoringSourceAvailable, type monitoringView } from "#domain/monitoring";
import { type MCPLibraryView, resolveMCPChoice } from "#domain/skills-and-mcp";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { getMCPLibrary } from "../../platform/server-functions/mcp";
import {
  disableProjectMonitoring,
  getProjectMonitoring,
  rotateProjectMonitoring,
  saveProjectMonitoring,
} from "../../platform/server-functions/monitoring";
import { serverCall } from "../../platform/server-functions/result";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import {
  createMonitoringDraft,
  type MonitoringCommandState,
  type MonitoringDraft,
  type MonitoringHook,
  type MonitoringOperation,
  type MonitoringScreen,
  monitoringSaveNotice,
  resolveMonitoringSourceName,
} from "./settings-types";

type View = z.infer<typeof monitoringView>;

// Activity and source configuration invalidate independently. Neither observer
// admits a command, repeats a failed command or discards an editable Input draft.
function createInputReads(projectID: Accessor<string | undefined>, active: Accessor<boolean>) {
  const scope = createMemo(() => (active() ? projectID() : undefined));
  const inputs = createLiveQuery<View>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
    fetch: (id, signal) =>
      serverCall(getProjectMonitoring({ data: [id], ...(signal ? { signal } : {}) })),
    fallbackError: "Inputs could not load.",
    staleCacheKey: (id) => `monitoring:inputs:${id}`,
  });
  const sources = createLiveQuery<MCPLibraryView>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "sources", resourceId: id }),
    fetch: (id, signal) => serverCall(getMCPLibrary({ data: [id], ...(signal ? { signal } : {}) })),
    fallbackError: "Sources could not load.",
    staleCacheKey: (id) => `mcp:library:${id}`,
  });

  async function reload(id = untrack(scope)) {
    if (id) await Promise.all([inputs.reload(id), sources.reload(id)]);
  }

  return {
    view: inputs.data,
    sources: sources.data,
    loading: () => inputs.loading() || sources.loading(),
    error: () => inputs.error() || sources.error(),
    reload,
  };
}

function nextMonitoringScreen(
  current: MonitoringScreen,
  projectId: string | undefined,
  active: boolean,
): MonitoringScreen {
  if (current.kind === "edit") return current;
  if (current.kind === "secret" && current.projectId === projectId && active) return current;
  return { kind: "list" };
}

function callMonitoringOperation(operation: MonitoringOperation) {
  if (operation.action === "save")
    return serverCall(saveProjectMonitoring({ data: [operation.projectId, operation.input] }));
  if (operation.action === "disable")
    return serverCall(
      disableProjectMonitoring({ data: [operation.projectId, operation.id, operation.input] }),
    );
  return serverCall(
    rotateProjectMonitoring({ data: [operation.projectId, operation.id, operation.input] }),
  );
}

async function runOperationWithBackoff(
  operation: MonitoringOperation,
  isCurrentProject: () => boolean,
): Promise<
  | { status: "abandoned" }
  | { status: "ok"; url?: string | null | undefined }
  | { status: "failed"; cause: unknown }
> {
  const backoff = [500, 1_500, 3_000];
  let lastCause: unknown;
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    if (!isCurrentProject()) return { status: "abandoned" };
    try {
      const value = await callMonitoringOperation(operation);
      return isCurrentProject() ? { status: "ok", url: value.url } : { status: "abandoned" };
    } catch (cause) {
      lastCause = cause;
      const isRetryable = !(cause instanceof APIRequestError && cause.status < 500);
      const delay = backoff[attempt];
      if (!isRetryable || delay === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return { status: "failed", cause: lastCause };
}

export function createMonitoringSettingsState(props: {
  active: boolean;
  project: { id: string; name: string } | undefined;
  sourceRequest?: { id: string; projectId: string; connectionId: string } | undefined;
}) {
  const isActive = createMemo(() => props.active);
  const reads = createInputReads(() => props.project?.id, isActive);
  const [screen, setScreen] = createSignal<MonitoringScreen>({ kind: "list" });
  const [command, setCommand] = createSignal<MonitoringCommandState>({ kind: "idle" });

  const refs: {
    editorHeading?: HTMLHeadingElement;
    setupHeading?: HTMLHeadingElement;
    rotationHeading?: HTMLHeadingElement;
    addButton?: HTMLButtonElement;
  } = {};
  let handledSource: string | undefined;

  const view = reads.view;
  const loading = reads.loading;
  const readError = reads.error;
  const load = () => reads.reload();

  const running = () => command().kind === "running";
  const retryable = () => {
    const current = command();
    return current.kind === "failed" ? current.retryable : undefined;
  };
  const blocked = () => running() || Boolean(retryable());
  const error = () => {
    const current = command();
    return current.kind === "failed" ? current.message : "";
  };
  const notice = () => {
    const current = command();
    return current.kind === "idle" ? (current.notice ?? "") : "";
  };

  const editState = () => {
    const current = screen();
    return current.kind === "edit" ? current : undefined;
  };
  const draft = () => editState()?.draft;

  const sources = () => reads.sources()?.entries ?? [];
  const available = () =>
    sources().filter((entry) => monitoringSourceAvailable(entry, props.project?.id ?? ""));
  const inherited = () =>
    available().filter((entry) => {
      const choice = resolveMCPChoice(reads.sources()?.choices ?? [], entry.id, "planning", false);
      return (
        choice && choice.state !== "disable" && choice.revisionId === entry.connection?.revisionId
      );
    });
  const selectedIds = () => draft()?.input.connectionIds ?? [];
  const selected = () =>
    selectedIds().length
      ? available().filter((source) => selectedIds().includes(source.id))
      : inherited();
  const automatic = () => draft()?.input.delegation === "application-fix-and-delivery";
  const basis = () =>
    JSON.stringify({
      project: draft()?.projectId,
      input: draft()?.input,
      sources: selected().map((source) => [source.id, source.connection?.version]),
    });
  const draftHere = () => draft()?.projectId === props.project?.id;
  const editable = () => Boolean(view()?.canManage && !blocked() && draftHere());
  const canSave = () =>
    editable() &&
    Boolean(draft()?.input.name.trim()) &&
    Boolean(draft()?.input.instructions.trim()) &&
    selectedIds().every((id) => available().some((source) => source.id === id)) &&
    (!automatic() ||
      Boolean(view()?.canDelegate && selected().length && editState()?.confirmedBasis === basis()));
  const sourceName = (id: string) => resolveMonitoringSourceName(sources(), id);

  createEffect(
    () => `${props.project?.id ?? ""}:${isActive() ? "1" : "0"}`,
    () => {
      setScreen((current) => nextMonitoringScreen(current, props.project?.id, isActive()));
      setCommand((current) =>
        current.kind === "running"
          ? current
          : current.kind === "failed" && current.retryable
            ? { kind: "failed", message: "", retryable: current.retryable }
            : { kind: "idle" },
      );
    },
  );

  createChangeEffect(
    () => ({
      request: props.sourceRequest,
      active: props.active,
      projectId: props.project?.id,
      ready: available().some((entry) => entry.id === props.sourceRequest?.connectionId),
      canManage: view()?.canManage,
      blocked: blocked(),
    }),
    ({ request, active, projectId, ready, canManage, blocked: isBlocked }) => {
      if (
        !request ||
        request.id === handledSource ||
        !active ||
        request.projectId !== projectId ||
        !ready ||
        !canManage ||
        isBlocked
      )
        return;
      handledSource = request.id;
      // This explicit return from MCP applies once to the current editable draft.
      untrack(() => {
        if (!draftHere()) {
          edit(undefined, request.connectionId);
        } else {
          change({ connectionIds: [...new Set([...selectedIds(), request.connectionId])] });
          setSourcePickerOpen(false);
        }
      });
      requestAnimationFrame(() => refs.editorHeading?.focus({ preventScroll: true }));
    },
  );

  function edit(hook?: MonitoringHook, connectionId?: string) {
    const project = props.project;
    if (!project || !view()?.canManage || blocked()) return;
    setCommand({ kind: "idle" });
    setScreen({
      kind: "edit",
      confirmedBasis: "",
      sourcePickerOpen: false,
      draft: createMonitoringDraft(project, hook, connectionId),
    });
    requestAnimationFrame(() => refs.editorHeading?.focus({ preventScroll: true }));
  }

  function change(patch: Partial<MonitoringDraft["input"]>) {
    if (!editable()) return;
    setScreen((current) =>
      current.kind === "edit"
        ? {
            ...current,
            confirmedBasis: "",
            draft: {
              ...current.draft,
              input: { ...current.draft.input, ...patch, commandId: crypto.randomUUID() },
            },
          }
        : current,
    );
  }

  function toggleSource(id: string) {
    change({
      connectionIds: selectedIds().includes(id)
        ? selectedIds().filter((value) => value !== id)
        : [...selectedIds(), id],
    });
  }

  function setSourcePickerOpen(open: boolean) {
    setScreen((current) =>
      current.kind === "edit" ? { ...current, sourcePickerOpen: open } : current,
    );
  }

  function setConfirmedBasis(value: string) {
    setScreen((current) =>
      current.kind === "edit" ? { ...current, confirmedBasis: value } : current,
    );
  }

  function cancelEdit() {
    setScreen((current) => (current.kind === "edit" ? { kind: "list" } : current));
    requestAnimationFrame(() => refs.addButton?.focus());
  }

  function openRotation(hook: MonitoringHook) {
    setScreen({ kind: "list", rotatingHook: hook });
    requestAnimationFrame(() => refs.rotationHeading?.focus());
  }

  function closeRotation() {
    setScreen({ kind: "list" });
  }

  function toggleSecretReveal() {
    setScreen((current) =>
      current.kind === "secret" ? { ...current, revealed: !current.revealed } : current,
    );
  }

  function dismissSecret() {
    setScreen({ kind: "list" });
    void load();
    requestAnimationFrame(() => refs.addButton?.focus({ preventScroll: true }));
  }

  async function execute(operation: MonitoringOperation) {
    if (running() || operation.projectId !== props.project?.id) return;
    setCommand({ kind: "running", operation });
    const outcome = await runOperationWithBackoff(
      operation,
      () => operation.projectId === props.project?.id,
    );
    if (outcome.status === "abandoned") {
      setCommand({ kind: "idle" });
      return;
    }
    if (outcome.status === "ok") {
      setScreen(
        outcome.url
          ? {
              kind: "secret",
              projectId: operation.projectId,
              url: outcome.url,
              rotated: operation.action === "rotate",
              revealed: false,
            }
          : { kind: "list" },
      );
      await load();
      setCommand(
        operation.projectId === props.project?.id
          ? { kind: "idle", notice: operation.notice }
          : { kind: "idle" },
      );
      if (outcome.url)
        requestAnimationFrame(() => refs.setupHeading?.focus({ preventScroll: true }));
      return;
    }
    const message =
      outcome.cause instanceof Error
        ? plainErrorMessage(outcome.cause.message)
        : "The Input command could not be confirmed.";
    if (operation.projectId === props.project?.id) {
      await load();
      if (operation.projectId === props.project?.id) {
        setCommand({ kind: "failed", message });
        return;
      }
    }
    setCommand({ kind: "idle" });
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    if (!current || !canSave()) return;
    const existing = view()?.hooks.find((item) => item.id === current.input.id);
    void execute({
      projectId: current.projectId,
      projectName: current.projectName,
      action: "save",
      input: monitoringSave.parse(current.input),
      notice: monitoringSaveNotice(current.input.expectedVersion, existing?.enabled ?? false),
    });
  }

  function act(hook: MonitoringHook, action: "disable" | "rotate") {
    const project = props.project;
    if (!project || !view()?.canDisable || blocked()) return;
    void execute({
      projectId: project.id,
      projectName: project.name,
      action,
      id: hook.id,
      input: { commandId: crypto.randomUUID(), expectedVersion: hook.version },
      notice:
        action === "rotate"
          ? "Key rotated and Input disabled. Update the sender, then review and enable this Input."
          : "Input disabled. Pending automatic work is stopped; retained Tickets are unchanged.",
    });
  }

  return {
    view,
    loading,
    readError,
    load,
    screen,
    editState,
    running,
    retryable,
    blocked,
    error,
    notice,
    available,
    inherited,
    selectedIds,
    selected,
    automatic,
    basis,
    draftHere,
    editable,
    canSave,
    sourceName,
    edit,
    change,
    toggleSource,
    setSourcePickerOpen,
    setConfirmedBasis,
    cancelEdit,
    openRotation,
    closeRotation,
    toggleSecretReveal,
    dismissSecret,
    execute,
    save,
    act,
    refs,
  };
}

export type MonitoringSettingsState = ReturnType<typeof createMonitoringSettingsState>;
