import { type Accessor, createEffect, createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { t, tRich } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Feedback } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { plainErrorMessage } from "../../shared/command-error";
import {
  DangerConfirmation,
  PublishConfirmation,
  ReleaseAccessPanel,
  ReleaseReference,
} from "./settings-access";
import {
  createReleaseSettingsState,
  focusDecision,
  type ReleaseDialog,
  type ReleaseSettingsState,
  releaseDateLabel,
  releaseStatus,
} from "./settings-state";

function ReleasePublishPanel(props: {
  active: boolean;
  data: Accessor<ReleaseSettingsView>;
  state: ReleaseSettingsState;
}) {
  let versionInput: HTMLInputElement | undefined;
  const [publishOpen, setPublishOpen] = createSignal(false);
  const [selectedReleaseID, setSelectedReleaseID] = createSignal<string | undefined>();

  const confirmPublish = (): Extract<ReleaseDialog, { kind: "confirm-publish" }> | undefined => {
    const current = props.state.dialog();
    return current.kind === "confirm-publish" ? current : undefined;
  };
  const isEnding = (releaseID: string) => {
    const current = props.state.dialog();
    return current.kind === "confirm-end" && current.releaseID === releaseID;
  };
  const selectedRelease = () =>
    selectedReleaseID()
      ? props.data().releases.find((item) => item.id === selectedReleaseID())
      : undefined;

  createEffect(
    () => props.state.notice(),
    (notice) => {
      if (notice.startsWith("Publication requested.")) setPublishOpen(false);
    },
  );

  return (
    <>
      <section
        class="settings-section grid gap-4! min-w-0"
        aria-labelledby="release-current-heading"
      >
        <div class="settings-section-header">
          <div>
            <h3 id="release-current-heading" class="m-0 text-md font-semibold tracking-[-0.01em]">
              {t("settingsOps.releaseCurrentTitle")}
            </h3>
            <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
              {tRich("settingsOps.releaseLastPublishedRich", {
                version: (
                  <strong>
                    {props.data().lastVersion ?? t("settingsOps.releaseNoReleasesYet")}
                  </strong>
                ),
              })}
            </p>
          </div>
          <Show when={props.data().canPublish}>
            <div class="settings-section-actions">
              <button
                type="button"
                class={
                  publishOpen()
                    ? "quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                    : "primary-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                }
                disabled={props.state.busy()}
                aria-expanded={publishOpen() ? "true" : "false"}
                onClick={() => {
                  if (publishOpen()) {
                    props.state.setDialog({ kind: "none" });
                    setPublishOpen(false);
                  } else {
                    setPublishOpen(true);
                  }
                }}
              >
                {publishOpen() ? t("common.cancel") : t("settingsOps.releasePublishBtn")}
              </button>
            </div>
          </Show>
        </div>
        <dl class="release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1 max-[760px]:[&>dd+dt]:mt-2">
          <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
            {t("settingsOps.releaseFactFromStaging")}
          </dt>
          <dd class="m-0 min-w-0 wrap-anywhere">
            <Show
              when={props.data().candidateSHA}
              fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
            >
              {(sha) => (
                <ReleaseReference
                  value={sha()}
                  label={t("settingsOps.releaseRefDeliveredCommit")}
                />
              )}
            </Show>
          </dd>
          <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
            {t("settingsOps.releaseFactPublishes")}
          </dt>
          <dd class="m-0 min-w-0 wrap-anywhere">
            <Show
              when={props.data().contract}
              fallback={<span>{t("settingsOps.releasePublishesSourceOnly")}</span>}
            >
              {(contract) => (
                <span>
                  {t("settingsOps.releaseArtifactSource")}
                  <For each={contract().images}>
                    {(image) => (
                      <>
                        {" "}
                        · {t("settingsOps.releaseArtifactImage")} <code>{image}</code>
                      </>
                    )}
                  </For>
                  <Show when={contract().chart}>
                    {" "}
                    · {t("settingsOps.releaseArtifactChart")} <code>{contract().chart}</code>
                  </Show>
                  <For each={contract().files}>
                    {(file) => (
                      <>
                        {" "}
                        · {t("settingsOps.releaseArtifactFile")} <code>{file.filename}</code>
                      </>
                    )}
                  </For>
                </span>
              )}
            </Show>
          </dd>
        </dl>
        <Show when={props.data().configurationError}>
          <p
            role="alert"
            class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
          >
            {t("settingsOps.releaseConfigErrorSuffix", {
              error: props.data().configurationError ?? "",
            })}
          </p>
        </Show>
        <Show when={props.data().contract && !props.data().configured}>
          <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseArtifactUnconfigured")}</p>
        </Show>
        <Show when={!props.data().canPublish}>
          <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
            {t("settingsOps.releaseDeveloperRequired")}
          </p>
        </Show>

        <Show when={props.active && props.data().canPublish && publishOpen()}>
          <div class="grid gap-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 min-w-0">
            <Show when={!confirmPublish()}>
              <form
                class="grid gap-3! min-w-0"
                onSubmit={(event) => {
                  event.preventDefault();
                  const commitSHA = props.data().candidateSHA;
                  if (commitSHA) props.state.reviewPublication(commitSHA);
                }}
              >
                <fieldset
                  class="release-fields grid gap-3 min-w-0 p-0 m-0 border-0"
                  disabled={props.state.busy()}
                >
                  <div class="release-version-choice grid grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
                    <label class="grid gap-2 min-w-0">
                      {t("settingsOps.releaseVersionLabel")}
                      <Input
                        ref={versionInput}
                        class="w-full placeholder:italic"
                        value={props.state.version()}
                        onValueChange={(value) => props.state.setVersion(value)}
                        placeholder={props.data().suggestions.patch}
                        required
                        autocomplete="off"
                        spellcheck={false}
                        aria-invalid={props.state.versionError() ? "true" : undefined}
                        aria-describedby={
                          props.state.versionError() ? "release-version-error" : undefined
                        }
                        pattern={"(0|[1-9][0-9]{0,7})\\.(0|[1-9][0-9]{0,7})\\.(0|[1-9][0-9]{0,7})"}
                      />
                    </label>
                    <fieldset
                      class="release-bumps flex flex-wrap items-center gap-y-2 gap-x-2 min-w-0 p-0 m-0 border-0"
                      aria-label={t("settingsOps.releaseSuggestedBumpsAria")}
                    >
                      <For each={["patch", "minor", "major"] as const}>
                        {(kind) => (
                          <button
                            type="button"
                            class="quiet-button justify-self-start min-h-9 cursor-pointer tabular-nums aria-[pressed=true]:bg-accent-strong aria-[pressed=true]:bg-none aria-[pressed=true]:border-line-accent"
                            aria-pressed={
                              props.state.version() === props.data().suggestions[kind]
                                ? "true"
                                : "false"
                            }
                            onClick={() => props.state.setVersion(props.data().suggestions[kind])}
                          >
                            {kind === "patch"
                              ? t("settingsOps.releaseBumpPatch", {
                                  version: props.data().suggestions.patch,
                                })
                              : kind === "minor"
                                ? t("settingsOps.releaseBumpMinor", {
                                    version: props.data().suggestions.minor,
                                  })
                                : t("settingsOps.releaseBumpMajor", {
                                    version: props.data().suggestions.major,
                                  })}
                          </button>
                        )}
                      </For>
                    </fieldset>
                  </div>
                  <Show when={props.state.versionError()}>
                    <p
                      id="release-version-error"
                      class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
                    >
                      {props.state.versionError()}
                    </p>
                  </Show>
                  <label class="grid gap-2 min-w-0">
                    <span>
                      {t("settingsOps.releaseNotesLabel")}{" "}
                      <span class="release-note text-ink-muted font-normal ms-1">
                        {t("common.optional")}
                      </span>
                    </span>
                    <Textarea
                      class="w-full"
                      value={props.state.notes()}
                      maxlength={10_000}
                      rows={3}
                      onValueChange={(value) => props.state.setNotes(value)}
                    />
                  </label>
                  <Show when={props.state.activePublication()}>
                    <p class="m-0 max-w-[72ch]">
                      {t("settingsOps.releaseActivePublicationWarning")}
                    </p>
                  </Show>
                </fieldset>
                <Show when={props.state.versionHint()}>
                  <p
                    id="release-version-hint"
                    class="release-note m-0 max-w-[72ch] text-ink-muted font-normal"
                  >
                    {t("settingsOps.releaseVersionHint")}
                  </p>
                </Show>
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button justify-self-start min-h-9 cursor-pointer"
                    disabled={props.state.busy()}
                    onClick={() => setPublishOpen(false)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    class="primary-button justify-self-start min-h-9 cursor-pointer"
                    disabled={props.state.busy() || !props.state.canReview()}
                    aria-describedby={
                      props.state.versionHint() ? "release-version-hint" : undefined
                    }
                  >
                    {t("settingsOps.releaseReviewPublishBtn")}
                  </button>
                </div>
              </form>
            </Show>
            <Show when={confirmPublish()}>
              {(confirmed) => (
                <PublishConfirmation
                  confirmation={confirmed}
                  busy={props.state.busy}
                  onConfirm={(pending) => props.state.confirmPublish(pending)}
                  onEdit={() => {
                    props.state.setDialog({ kind: "none" });
                    queueMicrotask(() => versionInput?.focus());
                  }}
                />
              )}
            </Show>
          </div>
        </Show>
      </section>

      <section
        class="settings-section grid gap-4! min-w-0"
        aria-labelledby="release-history-heading"
      >
        <div class="settings-section-header">
          <div>
            <h3 id="release-history-heading" class="m-0 text-md font-semibold tracking-[-0.01em]">
              {t("settingsOps.releaseHistoryTitle")}
            </h3>
          </div>
        </div>
        <Show
          when={props.data().releases.length}
          fallback={
            <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
              {t("settingsOps.releaseHistoryEmpty")}
            </p>
          }
        >
          <ul class="release-list list-none p-0 m-0 grid">
            <For each={props.data().releases} keyed={(release) => release.id}>
              {(release) => (
                <li class="release-history-row flex flex-wrap items-center justify-between gap-y-2 gap-x-4 py-3 border-b border-line-subtle min-w-0">
                  <div class="release-history-meta flex flex-wrap items-baseline gap-y-2 gap-x-3 min-w-0">
                    <strong class="tabular-nums">{release().version}</strong>
                    <span
                      class="release-state data-[state=published]:text-[color-mix(in_srgb,var(--color-success)_70%,var(--color-ink))] data-[state=uncertain]:text-ink data-[state=uncertain]:font-medium data-[state=failed]:text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
                      data-state={release().state}
                    >
                      {releaseStatus(release())}
                    </span>
                    <time
                      class="text-ink-muted font-normal float-right ms-3 max-[760px]:float-none max-[760px]:block max-[760px]:my-0 max-[760px]:mx-4"
                      datetime={release().publishedAt ?? release().createdAt}
                    >
                      {releaseDateLabel(release().publishedAt ?? release().createdAt)}
                    </time>
                  </div>
                  <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
                    <button
                      type="button"
                      class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                      aria-label={t("settingsOps.releaseRowDetailsAria", {
                        version: release().version,
                      })}
                      onClick={() => setSelectedReleaseID(release().id)}
                    >
                      {t("settingsOps.details")}
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <SettingsDialog
        open={props.active && Boolean(selectedRelease())}
        title={(() => {
          const item = selectedRelease();
          return item
            ? t("settingsOps.releaseDetailDialogTitle", { version: item.version })
            : t("settingsOps.releaseDetailDialogFallback");
        })()}
        subtitle={(() => {
          const item = selectedRelease();
          return item
            ? `${releaseStatus(item)} · ${releaseDateLabel(item.publishedAt ?? item.createdAt)}`
            : undefined;
        })()}
        wide
        onClose={() => {
          const item = selectedRelease();
          if (item && isEnding(item.id)) props.state.setDialog({ kind: "none" });
          setSelectedReleaseID(undefined);
        }}
      >
        <Show when={selectedRelease()}>
          {(release) => (
            <div class="release-history-detail grid gap-3 min-w-0 pb-4">
              <ReleaseReference
                value={release().commitSHA}
                label={t("settingsOps.releaseRefVersionCommit", { version: release().version })}
              />
              <p class="release-notes m-0 max-w-[72ch] whitespace-pre-wrap wrap-anywhere">
                {release().notes || t("settingsOps.releaseNoNotes")}
              </p>
              <Show when={release().failure}>
                <p class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]">
                  {plainErrorMessage(release().failure ?? "")}
                </p>
              </Show>
              <For each={release().artifacts}>
                {(artifact) => (
                  <div class="release-artifact grid gap-3 min-w-0">
                    <strong>
                      {artifact.kind === "chart"
                        ? t("settingsOps.releaseArtifactChart")
                        : artifact.kind === "image"
                          ? t("settingsOps.releaseArtifactImage")
                          : t("settingsOps.releaseArtifactFile")}{" "}
                      · {artifact.name}
                    </strong>
                    <ReleaseReference
                      value={
                        artifact.kind === "file"
                          ? `${props.data().registryURL}/api/packages/${props.data().packageOwner}/generic/${artifact.name}/${release().version}/${artifact.filename}`
                          : `${props.data().registryURL.replace(/^https?:\/\//, "")}/${props.data().packageOwner}/${artifact.name}@${artifact.digest}`
                      }
                      label={t("settingsOps.releaseRefArtifactReference", { name: artifact.name })}
                    />
                    <Show when={artifact.kind === "file"}>
                      <ReleaseReference
                        value={artifact.digest}
                        label={t("settingsOps.releaseRefArtifactChecksum", { name: artifact.name })}
                      />
                    </Show>
                  </div>
                )}
              </For>
              <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
                <Show when={release().releaseURL}>
                  {(url) => (
                    <a
                      href={url()}
                      target="_blank"
                      rel="noreferrer"
                      class="text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2"
                    >
                      {t("settingsOps.releaseOpenInGit")}
                    </a>
                  )}
                </Show>
                <Show when={release().runURL}>
                  {(url) => (
                    <a
                      href={url()}
                      target="_blank"
                      rel="noreferrer"
                      class="text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2"
                    >
                      {t("settingsOps.releaseViewBuildLog")}
                    </a>
                  )}
                </Show>
                <Show
                  when={
                    release().state !== "published" && !release().endedAt && props.data().canPublish
                  }
                >
                  <button
                    type="button"
                    class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                    disabled={props.state.busy()}
                    onClick={() => props.state.reconcileRelease(release().id)}
                  >
                    {t("settingsOps.releaseCheckOutcomeBtn")}
                  </button>
                  <button
                    type="button"
                    class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                    disabled={props.state.busy()}
                    onClick={(event) => {
                      props.state.setDialog({
                        kind: "confirm-end",
                        releaseID: release().id,
                      });
                      focusDecision(event.currentTarget);
                    }}
                  >
                    {t("settingsOps.releaseEndAttemptBtn")}
                  </button>
                </Show>
              </div>
              <Show when={isEnding(release().id)}>
                <DangerConfirmation
                  ariaLabel={t("settingsOps.releaseEndAttemptAria")}
                  title={t("settingsOps.releaseEndAttemptTitle")}
                  description={t("settingsOps.releaseEndAttemptWarning")}
                  confirmLabel={t("settingsOps.releaseConfirmEndAttemptBtn")}
                  cancelLabel={t("settingsOps.releaseKeepAttemptBtn")}
                  busy={props.state.busy}
                  onConfirm={() => props.state.confirmEndAttempt(release().id)}
                  onCancel={() => props.state.setDialog({ kind: "none" })}
                />
              </Show>
            </div>
          )}
        </Show>
      </SettingsDialog>
    </>
  );
}

export function ReleaseSettings(props: {
  projectID: string;
  active: boolean;
  embedded?: boolean | undefined;
  refreshTick?: number | undefined;
}) {
  const state = createReleaseSettingsState(props);

  createChangeEffect(
    () => props.refreshTick,
    (tick) => {
      if (tick && tick > 0) state.refresh();
    },
  );

  return (
    <section
      class={`release-settings grid gap-5 min-w-0 text-sm leading-[var(--leading-body)] max-[760px]:px-4${
        props.embedded
          ? " [&_.settings-card]:max-w-none [&_.settings-card]:rounded-none [&_.settings-card]:border-0 [&_.settings-card]:border-t [&_.settings-card]:border-line-subtle [&_.settings-card]:bg-transparent [&_.settings-card]:shadow-none [&_.settings-card-header]:px-0 [&_.settings-card-footer]:px-0 [&_.settings-card-footer]:bg-transparent"
          : ""
      }`}
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={state.busy() ? "true" : "false"}
    >
      <div
        class={
          props.embedded
            ? "flex flex-wrap items-center justify-between gap-3 pt-1"
            : "settings-scope-bar"
        }
      >
        <p class="release-note m-0 max-w-[72ch] text-xs font-normal text-ink-muted">
          {t("settingsOps.releaseIntro")}
        </p>
        <Show when={!props.embedded}>
          <div class="settings-section-actions">
            <button
              type="button"
              class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
              disabled={state.busy()}
              onClick={() => state.refresh()}
            >
              {t("settingsOps.releaseRefreshBtn")}
            </button>
          </div>
        </Show>
      </div>
      <Show when={state.loadError()}>
        <p
          role="alert"
          class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
        >
          {state.view()
            ? t("settingsOps.releaseLoadErrorWithCached", { error: state.loadError() })
            : state.loadError()}
        </p>
      </Show>
      <Show when={state.error()}>
        <p
          role="alert"
          class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
        >
          {state.error()}
        </p>
      </Show>
      <Show when={state.notice()}>
        <Feedback state="success" message={state.notice()} />
      </Show>
      <Show
        when={state.view()}
        fallback={
          <Show
            when={!state.loadError()}
            fallback={
              <p role="status" class="m-0 max-w-[72ch] text-sm text-ink-muted">
                {t("settingsOps.releaseDetailsUnavailable")}
              </p>
            }
          >
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsOps.releaseLoading")} />
          </Show>
        }
      >
        {(data) => (
          <>
            <ReleasePublishPanel active={props.active} data={data} state={state} />
            <Show when={data().canManageAccess}>
              <ReleaseAccessPanel active={props.active} data={data} state={state} />
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
