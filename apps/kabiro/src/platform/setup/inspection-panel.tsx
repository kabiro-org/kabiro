import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { z } from "zod";
import {
  type SetupInspectionView,
  type SetupTask,
  type SetupTaskView,
  setupFeedbackKey,
} from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Textarea } from "../../app/ui/input";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../server-functions/result";
import {
  confirmSetupInspection,
  getSetupInspection,
  getSetupReadiness,
  retrySetupTask,
  startSetupInspection,
  stopSetupInspection,
} from "../server-functions/setup";

const retainedCommand = z
  .object({
    operation: z.enum(["inspect", "confirm", "stop"]),
    body: z
      .object({
        id: z.uuid(),
        parentID: z.uuid().optional(),
        answers: z.record(z.string().max(40), z.string().max(2000)).optional(),
      })
      .strict(),
  })
  .strict();

type RetainedCommand = z.infer<typeof retainedCommand>;

function buildInspectionCommand(
  operation: RetainedCommand["operation"],
  current: SetupInspectionView | null | undefined,
  currentAnswers: Record<string, string>,
): RetainedCommand {
  if (operation !== "inspect" && current) {
    return { operation, body: { id: current.id } };
  }
  const hasProposalAnswers =
    current?.state === "proposal" &&
    Boolean(current.output?.questions.length || currentAnswers[setupFeedbackKey]);
  const parentPatch = hasProposalAnswers
    ? { parentID: current.id, answers: { ...currentAnswers } }
    : current?.state === "failed"
      ? { parentID: current.id }
      : {};
  return {
    operation,
    body: { id: crypto.randomUUID(), ...parentPatch },
  };
}

function invokeInspectionCommand(projectID: string, command: RetainedCommand) {
  if (command.operation === "inspect")
    return serverCall(startSetupInspection({ data: [projectID, command.body] }));
  if (command.operation === "confirm")
    return serverCall(confirmSetupInspection({ data: [projectID, command.body.id] }));
  return serverCall(stopSetupInspection({ data: [projectID, command.body.id] }));
}

function storeRetainedCommand(key: string, command: RetainedCommand) {
  try {
    sessionStorage.setItem(key, JSON.stringify(command));
  } catch {
    /* Retain in memory. */
  }
}

export function SetupInspection(props: {
  active?: boolean | undefined;
  projectID: string;
  storageKey: string;
}) {
  const [busy, setBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [answers, setAnswers] = createSignal<Record<string, string>>({});
  const [pending, setPending] = createSignal<z.infer<typeof retainedCommand>>();
  const [correcting, setCorrecting] = createSignal(false);
  const [filesOpen, setFilesOpen] = createSignal(false);
  let disposed = false;
  let questionID: string | undefined;
  const commandKey = () => `${props.storageKey}:command`;
  function clearPending() {
    setPending(undefined);
    try {
      sessionStorage.removeItem(commandKey());
    } catch {
      /* Optional recovery storage. */
    }
  }
  function syncDraft(next: SetupInspectionView | null) {
    if (questionID === next?.id) return;
    questionID = next?.id;
    setCorrecting(false);
    let retained: Record<string, string> = {};
    try {
      const saved = z
        .object({ id: z.uuid(), answers: z.record(z.string().max(40), z.string().max(2000)) })
        .parse(JSON.parse(sessionStorage.getItem(props.storageKey) ?? "null"));
      if (saved.id === next?.id) retained = saved.answers;
    } catch {
      /* Optional local draft. */
    }
    setAnswers(retained);
  }
  function answer(id: string, text: string) {
    if (busy() || pending()) return;
    const next = { ...answers(), [id]: text };
    setAnswers(next);
    try {
      sessionStorage.setItem(props.storageKey, JSON.stringify({ id: questionID, answers: next }));
    } catch {
      /* The current panel remains editable. */
    }
  }
  // SSE reactivity: instant updates whenever `project.setup_inspection` advances (replaces 1.5s timer!)
  const inspection = createLiveQuery<SetupInspectionView | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:inspection:${scope}`,
    fetch: (projectID, signal) =>
      serverCall(getSetupInspection({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
    onSuccess: (next) => {
      syncDraft(next);
      const command = pending();
      if (
        command &&
        next?.id === command.body.id &&
        (command.operation === "inspect" ||
          (command.operation === "confirm" && ["confirming", "confirmed"].includes(next.state)) ||
          (command.operation === "stop" && next.state === "superseded"))
      )
        clearPending();
      if (!pending()) setActionError("");
    },
    onError: () => setActionError(""),
  });
  const initialInspection = untrack(inspection.data);
  if (initialInspection) syncDraft(initialInspection);
  const value = inspection.data;
  const reading = inspection.loading;
  const readFailed = () => Boolean(inspection.error());
  const error = () => actionError() || inspection.error();
  const blocked = () => busy() || Boolean(pending()) || readFailed();
  createChangeEffect(commandKey, (key) => {
    try {
      const saved = retainedCommand.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
      if (saved.success) setPending(saved.data);
    } catch {
      /* Current work remains available without local recovery storage. */
    }
  });
  onCleanup(() => {
    disposed = true;
  });
  async function handleActionError(cause: unknown) {
    if (disposed) return;
    // A rejected command can be corrected after re-reading authoritative
    // state. Lost responses and 5xx outcomes retain the immutable command.
    if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500) {
      clearPending();
      await inspection.reload();
    }
    setActionError(
      cause instanceof Error
        ? plainErrorMessage(cause.message)
        : t("settingsCore.setupUnavailable"),
    );
  }

  async function act(operation: "inspect" | "confirm" | "stop" = "inspect") {
    if (busy() || (pending() && pending()?.operation !== operation)) return;
    const projectID = props.projectID;
    setBusy(true);
    setActionError("");
    inspection.reset();
    const command = pending() ?? buildInspectionCommand(operation, value(), answers());
    setPending(command);
    storeRetainedCommand(commandKey(), command);
    try {
      const next = await invokeInspectionCommand(projectID, command);
      if (disposed || props.projectID !== projectID) return;
      inspection.mutate(next);
      syncDraft(next);
      clearPending();
      if (next.state === "inspecting") void inspection.reload();
    } catch (cause) {
      await handleActionError(cause);
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  return (
    <section
      class="setup-inspection [&>.quiet-button]:mt-3"
      aria-label={t("settingsCore.setupProjectConfigAria")}
    >
      <Show when={value()?.state !== "complete" && value()?.state !== "confirmed"}>
        <Show when={value()?.state === "inspecting"}>
          <p role="status">{t("settingsCore.setupUnderstandingApp")}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={blocked()}
            onClick={() => void act("stop")}
          >
            {t("settingsCore.setupStopInspection")}
          </button>
        </Show>
        <Show when={value()?.state !== "superseded" && value()?.output}>
          {(output) => (
            <>
              <p class="m-0">{output().purpose}</p>
              <ul class="m-0 pl-5 text-sm">
                <For each={output().services}>
                  {(service) => (
                    <li>
                      <strong>{service.name}</strong> {service.description}
                      <Show when={service.port}>
                        {(port) => t("settingsCore.setupServicePortSuffix", { port: port() })}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <For each={output().uncertainty}>
                {(note) => (
                  <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
                    {note}
                  </p>
                )}
              </For>
              <Show when={output().questions.length}>
                <form
                  class="grid gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void act();
                  }}
                >
                  <For each={output().questions}>
                    {(question) => (
                      <label class="grid gap-3 [font:inherit] tracking-normal normal-case">
                        {question.question}
                        <Textarea
                          class="w-full p-3 border border-line-default rounded-sm text-ink bg-input"
                          required
                          maxlength={2000}
                          disabled={blocked()}
                          value={answers()[question.id] ?? ""}
                          onValueChange={(value) => answer(question.id, value)}
                        />
                      </label>
                    )}
                  </For>
                  <button type="submit" class="primary-button" disabled={blocked()}>
                    {busy()
                      ? t("settingsCore.setupUnderstanding")
                      : t("settingsCore.setupContinue")}
                  </button>
                </form>
              </Show>
              <Show when={output().files.length && !output().questions.length}>
                <p>{t("settingsCore.setupFilesExplanation")}</p>
                <div class="control-actions">
                  <button type="button" class="quiet-button" onClick={() => setFilesOpen(true)}>
                    {t("settingsCore.setupInspectFilesButton", { count: output().files.length })}
                  </button>
                </div>
                <SettingsDialog
                  open={filesOpen()}
                  title={t("settingsCore.setupConfigFilesTitle")}
                  subtitle={t("settingsCore.setupConfigFilesSubtitle")}
                  wide
                  onClose={() => setFilesOpen(false)}
                  footer={
                    <button
                      type="button"
                      class="primary-button"
                      onClick={() => setFilesOpen(false)}
                    >
                      {t("common.done")}
                    </button>
                  }
                >
                  <For each={output().files}>
                    {(file) => (
                      <section class="setup-file-preview">
                        <h4 class="m-0 mb-1.5 font-mono text-xs font-semibold text-ink">
                          {file.path}
                        </h4>
                        <pre class="max-h-80 overflow-auto text-xs">{file.content}</pre>
                      </section>
                    )}
                  </For>
                </SettingsDialog>
                <Show when={value()?.state === "proposal"}>
                  <button
                    type="button"
                    class="quiet-button"
                    aria-expanded={correcting() ? "true" : "false"}
                    onClick={() => setCorrecting((open) => !open)}
                  >
                    {t("settingsCore.setupRequestConfigChanges")}
                  </button>
                  <Show when={correcting()}>
                    <form
                      class="grid gap-4"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void act();
                      }}
                    >
                      <label class="grid gap-3 [font:inherit] tracking-normal normal-case">
                        {t("settingsCore.setupRequestedConfigChangesLabel")}
                        <Textarea
                          class="w-full p-3 border border-line-default rounded-sm text-ink bg-input"
                          required
                          maxlength={2000}
                          disabled={blocked()}
                          value={answers()[setupFeedbackKey] ?? ""}
                          onValueChange={(value) => answer(setupFeedbackKey, value)}
                        />
                      </label>
                      <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
                        {t("settingsCore.setupRequestedChangesHint")}
                      </p>
                      <button type="submit" class="quiet-button" disabled={blocked()}>
                        {busy() && pending()?.operation === "inspect"
                          ? t("settingsCore.setupRevisingProposal")
                          : t("settingsCore.setupRequestChangesButton")}
                      </button>
                    </form>
                  </Show>
                </Show>
                <button
                  type="button"
                  class="primary-button"
                  disabled={blocked()}
                  onClick={() => void act("confirm")}
                >
                  {busy() && pending()?.operation === "confirm"
                    ? t("settingsCore.setupApplyingConfig")
                    : value()?.state === "confirming"
                      ? t("settingsCore.setupCheckConfirmed")
                      : t("settingsCore.setupConfirmButton")}
                </button>
              </Show>
            </>
          )}
        </Show>
        <Show when={value()?.state === "proposal"}>
          <button
            type="button"
            class="quiet-button"
            disabled={blocked()}
            onClick={() => void act("stop")}
          >
            {t("settingsCore.setupDiscardProposal")}
          </button>
        </Show>
        <Show
          when={value() === null || value()?.state === "failed" || value()?.state === "superseded"}
        >
          <button
            type="button"
            class="primary-button"
            disabled={blocked()}
            onClick={() => void act()}
          >
            {busy()
              ? t("settingsCore.setupInspecting")
              : value()?.state === "failed"
                ? t("settingsCore.setupRetryInspection")
                : t("settingsCore.setupInspectProject")}
          </button>
        </Show>
        <Show when={value()?.failure && pending()?.operation !== "inspect"}>
          <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
            {plainErrorMessage(value()?.failure ?? "")}
          </p>
        </Show>
      </Show>
      <Show when={pending() && !busy()}>
        <div class="setup-submission-recovery flex flex-wrap gap-2 mt-3" role="status">
          <p class="basis-full m-0">{t("settingsCore.setupSubmissionUnconfirmed")}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={reading()}
            onClick={() => void inspection.reload()}
          >
            {t("settingsCore.setupCheckInspectionStatus")}
          </button>
          <button
            type="button"
            class="primary-button"
            onClick={() => {
              const command = pending();
              if (command) void act(command.operation);
            }}
          >
            {t("settingsCore.setupRetrySubmitted")}
          </button>
        </div>
      </Show>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={readFailed() && !pending()}>
        <button
          type="button"
          class="quiet-button"
          disabled={reading()}
          onClick={() => void inspection.reload()}
        >
          {reading()
            ? t("settingsCore.setupCheckingInspection")
            : t("settingsCore.setupRetryInspectionStatus")}
        </button>
      </Show>
    </section>
  );
}

const taskLabelKeys: Record<SetupTask, TranslationKey> = {
  configuration: "settingsCore.setupTaskConfiguration",
  "development-secrets": "settingsCore.setupTaskDevSecrets",
  "preview-secrets": "settingsCore.setupTaskPreviewSecrets",
  protection: "settingsCore.setupTaskProtection",
  hook: "settingsCore.setupTaskHook",
  wiki: "settingsCore.setupTaskWiki",
  "main-preview": "settingsCore.setupTaskMainPreview",
};

const taskStateKeys: Record<SetupTaskView["state"], TranslationKey> = {
  pending: "settingsCore.setupTaskStatePending",
  running: "settingsCore.setupTaskStateRunning",
  ready: "settingsCore.setupTaskStateReady",
  failed: "settingsCore.setupTaskStateFailed",
};

export function SetupReadiness(props: {
  active?: boolean | undefined;
  projectID: string;
  canRetry?: boolean;
}) {
  const [retryError, setRetryError] = createSignal("");
  const [retrying, setRetrying] = createSignal<SetupTask>();

  // Push reactivity: instant updates whenever `project.setup_readiness` advances (replaces 2.5s timer!)
  const readiness = createLiveQuery<SetupTaskView[]>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:readiness:${scope}`,
    fetch: (projectID, signal) =>
      serverCall(getSetupReadiness({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.setupReadinessUnavailable"),
    formatError: () => t("settingsCore.setupReadinessUnavailable"),
    onSuccess: () => setRetryError(""),
  });
  const rows = () => readiness.data() ?? [];
  const error = () => retryError() || readiness.error();
  const reading = readiness.loading;

  async function retry(task: SetupTask) {
    if (retrying()) return;
    const projectID = props.projectID;
    setRetrying(task);
    setRetryError("");
    try {
      const value = await serverCall(retrySetupTask({ data: [projectID, task] }));
      if (props.projectID === projectID) {
        readiness.mutate(value);
        void readiness.reload();
      }
    } catch {
      setRetryError(t("settingsCore.setupReadinessRetryFailed"));
    } finally {
      setRetrying(undefined);
    }
  }
  return (
    <section class="setup-readiness" aria-label={t("settingsCore.setupReadinessAria")}>
      <p>
        {rows().length > 0 && rows().every((row) => row.state === "ready")
          ? t("settingsCore.setupReadinessComplete")
          : t("settingsCore.setupReadinessInProgress")}
      </p>
      <Show when={props.canRetry === false && rows().some((row) => row.state === "failed")}>
        <p class="model-settings-note">{t("settingsCore.setupReadinessAskManager")}</p>
      </Show>
      <ul class="list-none m-0 p-0 grid gap-3">
        <For each={rows()} keyed={(row) => row.task}>
          {(row) => (
            <li class="group flex items-start gap-3 text-sm" data-state={row().state}>
              <span
                class="setup-task-indicator size-4 border border-line-default rounded-full flex-none grid place-items-center group-data-[state=running]:border-t-river-deep group-data-[state=running]:animate-spin motion-reduce:animate-none group-data-[state=ready]:text-river-deep group-data-[state=ready]:border-transparent"
                role="img"
                aria-label={t(taskStateKeys[row().state])}
              >
                {row().state === "ready" ? "✓" : row().state === "failed" ? "!" : ""}
              </span>
              <span class="flex-1">
                {t(taskLabelKeys[row().task])}
                <Show when={row().failure && row().state === "failed"}>
                  <small class="block text-ink-muted mt-1">
                    {plainErrorMessage(row().failure ?? "")}
                  </small>
                </Show>
              </span>
              <Show when={row().state === "failed" && props.canRetry !== false}>
                <button
                  class="quiet-button"
                  type="button"
                  disabled={Boolean(retrying())}
                  onClick={() => void retry(row().task)}
                >
                  {retrying() === row().task ? t("settingsCore.setupRetrying") : t("common.retry")}
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={error()}>
        <div class="control-actions">
          <p class="form-error" role="alert">
            {error()}
          </p>
          <button
            class="quiet-button"
            type="button"
            disabled={reading()}
            onClick={() => {
              setRetryError("");
              void readiness.reload();
            }}
          >
            {reading()
              ? t("settingsCore.setupReadinessChecking")
              : t("settingsCore.setupReadinessRetryStatus")}
          </button>
        </div>
      </Show>
    </section>
  );
}
