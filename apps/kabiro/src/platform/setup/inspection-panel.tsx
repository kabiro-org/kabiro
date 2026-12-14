import { createSignal, For, Show, untrack } from "solid-js";
import {
  type SetupInspectionView,
  type SetupTask,
  type SetupTaskView,
  setupFeedbackKey,
} from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Textarea } from "../../app/ui/input";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  confirmSetupInspection,
  getSetupInspection,
  getSetupReadiness,
  retrySetupTask,
  startSetupInspection,
  stopSetupInspection,
} from "../server-functions/platform";

type InspectionOp = "inspect" | "confirm" | "stop";

const NOTE_CLASS = "setup-note text-ink-muted text-sm leading-[var(--leading-body)]";
const FIELD_LABEL_CLASS = "grid gap-3 [font:inherit] tracking-normal normal-case";
const TEXTAREA_CLASS = "w-full p-3 border border-line-default rounded-sm text-ink bg-input";

function dispatchInspectionOp(
  projectID: string,
  op: InspectionOp,
  current: SetupInspectionView | null | undefined,
  answers: Record<string, string>,
) {
  if (op === "confirm" && current) return confirmSetupInspection({ data: [projectID, current.id] });
  if (op === "stop" && current) return stopSetupInspection({ data: [projectID, current.id] });
  const hasAnswers =
    current?.state === "proposal" &&
    Boolean(current.output?.questions.length || answers[setupFeedbackKey]);
  return startSetupInspection({
    data: [
      projectID,
      {
        id: crypto.randomUUID(),
        ...(hasAnswers
          ? { parentID: current.id, answers: { ...answers } }
          : current?.state === "failed"
            ? { parentID: current.id }
            : {}),
      },
    ],
  });
}

export function SetupInspection(props: { active?: boolean | undefined; projectID: string }) {
  const [activeOp, setActiveOp] = createSignal<InspectionOp>();
  const mutation = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const [answers, setAnswers] = createSignal<Record<string, string>>({});
  const [correcting, setCorrecting] = createSignal(false);
  const [filesOpen, setFilesOpen] = createSignal(false);
  let questionID: string | undefined;

  function syncDraft(next: SetupInspectionView | null) {
    if (questionID === next?.id) return;
    questionID = next?.id;
    setCorrecting(false);
    setAnswers({});
  }
  const answer = (id: string, text: string) =>
    !activeOp() && setAnswers((cur) => ({ ...cur, [id]: text }));

  const inspection = createLiveQuery<SetupInspectionView | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:inspection:${scope}`,
    fetch: (projectID, signal) =>
      getSetupInspection({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
    onSuccess: (next) => {
      syncDraft(next);
      mutation.clearError();
    },
    onError: () => mutation.clearError(),
  });
  const initial = untrack(inspection.data);
  if (initial) syncDraft(initial);

  const value = inspection.data;
  const reading = inspection.loading;
  const busy = mutation.busy;
  const readFailed = () => Boolean(inspection.error());
  const error = () => mutation.error() || inspection.error();
  const blocked = () => busy() || readFailed();

  async function act(op: InspectionOp = "inspect") {
    if (busy()) return;
    const projectID = props.projectID;
    setActiveOp(op);
    await mutation.run(
      async () => {
        try {
          const next = await dispatchInspectionOp(projectID, op, value(), answers());
          if (mutation.disposed() || props.projectID !== projectID) return;
          inspection.mutate(next);
          syncDraft(next);
        } catch (cause) {
          if (
            !mutation.disposed() &&
            cause instanceof APIRequestError &&
            cause.status >= 400 &&
            cause.status < 500
          )
            await inspection.reload();
          throw cause;
        }
      },
      { onFinally: () => !mutation.disposed() && setActiveOp(undefined) },
    );
  }

  return (
    <section
      class="setup-inspection [&>.quiet-button]:mt-3"
      aria-label={t("settingsCore.setupTaskConfiguration")}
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
                  {(s) => (
                    <li>
                      <strong>{s.name}</strong> {s.description}
                      <Show when={s.port}>
                        {(p) => <>{t("settingsCore.setupServicePortSuffix", { port: p() })}</>}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <For each={output().uncertainty}>{(note) => <p class={NOTE_CLASS}>{note}</p>}</For>
              <Show when={output().questions.length}>
                <form
                  class="grid gap-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act();
                  }}
                >
                  <For each={output().questions}>
                    {(q) => (
                      <label class={FIELD_LABEL_CLASS}>
                        {q.question}
                        <Textarea
                          class={TEXTAREA_CLASS}
                          required
                          maxlength={2000}
                          disabled={blocked()}
                          value={answers()[q.id] ?? ""}
                          onValueChange={(text) => answer(q.id, text)}
                        />
                      </label>
                    )}
                  </For>
                  <button type="submit" class="primary-button" disabled={blocked()}>
                    {t(busy() ? "settingsCore.setupUnderstanding" : "settingsCore.setupContinue")}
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
                      onSubmit={(e) => {
                        e.preventDefault();
                        void act();
                      }}
                    >
                      <label class={FIELD_LABEL_CLASS}>
                        {t("settingsCore.setupRequestedConfigChangesLabel")}
                        <Textarea
                          class={TEXTAREA_CLASS}
                          required
                          maxlength={2000}
                          disabled={blocked()}
                          value={answers()[setupFeedbackKey] ?? ""}
                          onValueChange={(text) => answer(setupFeedbackKey, text)}
                        />
                      </label>
                      <p class={NOTE_CLASS}>{t("settingsCore.setupRequestedChangesHint")}</p>
                      <button type="submit" class="quiet-button" disabled={blocked()}>
                        {t(
                          activeOp() === "inspect"
                            ? "settingsCore.setupRevisingProposal"
                            : "settingsCore.setupRequestChangesButton",
                        )}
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
                  {t(
                    activeOp() === "confirm"
                      ? "settingsCore.setupApplyingConfig"
                      : value()?.state === "confirming"
                        ? "settingsCore.setupCheckConfirmed"
                        : "settingsCore.setupConfirmButton",
                  )}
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
            {t(
              busy()
                ? "settingsCore.setupInspecting"
                : value()?.state === "failed"
                  ? "settingsCore.setupRetryInspection"
                  : "settingsCore.setupInspectProject",
            )}
          </button>
        </Show>
        <Show when={value()?.failure && activeOp() !== "inspect"}>
          <p class={NOTE_CLASS}>{plainErrorMessage(value()?.failure ?? "")}</p>
        </Show>
      </Show>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={readFailed()}>
        <button
          type="button"
          class="quiet-button"
          disabled={reading()}
          onClick={() => void inspection.reload()}
        >
          {t(
            reading()
              ? "settingsCore.setupCheckingInspection"
              : "settingsCore.setupRetryInspectionStatus",
          )}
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
  pending: "common.statePending",
  running: "settingsCore.setupTaskStateRunning",
  ready: "settingsCore.setupTaskStateReady",
  failed: "common.stateFailed",
};

export function SetupReadiness(props: {
  active?: boolean | undefined;
  projectID: string;
  canRetry?: boolean;
}) {
  const [retryError, setRetryError] = createSignal("");
  const [retrying, setRetrying] = createSignal<SetupTask>();

  const readiness = createLiveQuery<SetupTaskView[]>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:readiness:${scope}`,
    fetch: (projectID, signal) =>
      getSetupReadiness({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupReadinessUnavailable"),
    formatError: () => t("settingsCore.setupReadinessUnavailable"),
    onSuccess: () => setRetryError(""),
  });
  const rows = () => readiness.data() ?? [];
  const error = () => retryError() || readiness.error();

  async function retry(task: SetupTask) {
    if (retrying()) return;
    const projectID = props.projectID;
    setRetrying(task);
    setRetryError("");
    try {
      const value = await retrySetupTask({ data: [projectID, task] });
      if (props.projectID === projectID) readiness.mutate(value);
    } catch {
      setRetryError(t("settingsCore.setupReadinessRetryFailed"));
    } finally {
      setRetrying(undefined);
    }
  }

  return (
    <section class="setup-readiness" aria-label={t("settingsCore.setupReadinessAria")}>
      <p>
        {t(
          rows().length > 0 && rows().every((r) => r.state === "ready")
            ? "settingsCore.setupReadinessComplete"
            : "settingsCore.setupReadinessInProgress",
        )}
      </p>
      <Show when={props.canRetry === false && rows().some((r) => r.state === "failed")}>
        <p class="model-settings-note">{t("settingsCore.setupReadinessAskManager")}</p>
      </Show>
      <ul class="list-none m-0 p-0 grid gap-3">
        <For each={rows()} keyed={(r) => r.task}>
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
                  {t(retrying() === row().task ? "settingsCore.setupRetrying" : "common.retry")}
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
            disabled={readiness.loading()}
            onClick={() => {
              setRetryError("");
              void readiness.reload();
            }}
          >
            {t(
              readiness.loading()
                ? "settingsCore.setupReadinessChecking"
                : "settingsCore.setupReadinessRetryStatus",
            )}
          </button>
        </div>
      </Show>
    </section>
  );
}
