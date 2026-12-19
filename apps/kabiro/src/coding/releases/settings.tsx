import { createSignal, For, onSettled, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { type TranslationKey, t, tRich } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Feedback } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { plainErrorMessage } from "../../shared/command-error";
import {
  ConfirmBox,
  FactList,
  FormActions,
  RELEASE_ACTIONS,
  RELEASE_BTN_CLASS,
  RELEASE_ERR,
  RELEASE_NOTE,
  RELEASE_PANEL,
  RefRow,
  ReleaseAccessPanel,
  SectionHeader,
} from "./settings-access";
import {
  createReleaseSettingsState,
  focusDecision,
  type ReleaseDialog,
  type ReleaseSettingsState,
  releaseDateLabel,
  releaseStatus,
} from "./settings-state";

const BUMP_KEYS = {
  patch: "settingsOps.releaseBumpPatch",
  minor: "settingsOps.releaseBumpMinor",
  major: "settingsOps.releaseBumpMajor",
} as const;
const ARTIFACT_LABELS: Record<"chart" | "image" | "file", TranslationKey> = {
  chart: "settingsOps.releaseArtifactChart",
  image: "settingsOps.releaseArtifactImage",
  file: "common.file",
};
const LINK_CLASS = "text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2";

function ReleasePublishPanel(props: {
  active: boolean;
  data: ReleaseSettingsView;
  state: ReleaseSettingsState;
}) {
  let versionInput: HTMLInputElement | undefined;
  const [publishOpen, setPublishOpen] = createSignal(false);
  const [selectedID, setSelectedID] = createSignal<string | undefined>();

  const confirmPublish = (): Extract<ReleaseDialog, { kind: "confirm-publish" }> | undefined => {
    const c = props.state.dialog();
    return c.kind === "confirm-publish" ? c : undefined;
  };
  const isEnding = (id: string) => {
    const c = props.state.dialog();
    return c.kind === "confirm-end" && c.releaseID === id;
  };
  const selected = () =>
    selectedID() ? props.data.releases.find((r) => r.id === selectedID()) : undefined;

  return (
    <>
      <section
        class="settings-section grid gap-4! min-w-0"
        aria-labelledby="release-current-heading"
      >
        <SectionHeader
          id="release-current-heading"
          title={t("settingsOps.releaseCurrentTitle")}
          subtitle={
            <p class={RELEASE_NOTE}>
              {tRich("settingsOps.releaseLastPublishedRich", {
                version: (
                  <strong>{props.data.lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>
                ),
              })}
            </p>
          }
          actions={
            <Show when={props.data.canPublish}>
              <Button
                variant={publishOpen() ? "quiet" : "primary"}
                size="md"
                class={RELEASE_BTN_CLASS}
                disabled={props.state.busy()}
                aria-expanded={publishOpen() ? "true" : "false"}
                onClick={() => {
                  if (publishOpen()) props.state.setDialog({ kind: "none" });
                  setPublishOpen((open) => !open);
                }}
              >
                {t(publishOpen() ? "common.cancel" : "settingsOps.releasePublishBtn")}
              </Button>
            </Show>
          }
        />
        <FactList
          rows={[
            {
              label: t("settingsOps.releaseFactFromStaging"),
              value: (
                <Show
                  when={props.data.candidateSHA}
                  fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
                >
                  {(sha) => (
                    <RefRow value={sha()} label={t("settingsOps.releaseRefDeliveredCommit")} />
                  )}
                </Show>
              ),
            },
            {
              label: t("settingsOps.releaseFactPublishes"),
              value: (
                <Show
                  when={props.data.contract}
                  fallback={<span>{t("settingsOps.releasePublishesSourceOnly")}</span>}
                >
                  {(contract) => (
                    <span>
                      {t("settingsOps.releaseArtifactSource")}
                      <For each={contract().images}>
                        {(img) => (
                          <>
                            {" · "}
                            {t("settingsOps.releaseArtifactImage")} <code>{img}</code>
                          </>
                        )}
                      </For>
                      <Show when={contract().chart}>
                        {" · "}
                        {t("settingsOps.releaseArtifactChart")} <code>{contract().chart}</code>
                      </Show>
                      <For each={contract().files} keyed={(f) => `${f.name}:${f.filename}`}>
                        {(file) => (
                          <>
                            {" · "}
                            {t("common.file")} <code>{file().filename}</code>
                          </>
                        )}
                      </For>
                    </span>
                  )}
                </Show>
              ),
            },
          ]}
        />
        <Show when={props.data.configurationError}>
          <p role="alert" class={RELEASE_ERR}>
            {t("settingsOps.releaseConfigErrorSuffix", {
              error: props.data.configurationError ?? "",
            })}
          </p>
        </Show>
        <Show when={props.data.contract && !props.data.configured}>
          <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseArtifactUnconfigured")}</p>
        </Show>
        <Show when={!props.data.canPublish}>
          <p class={RELEASE_NOTE}>{t("settingsOps.releaseDeveloperRequired")}</p>
        </Show>

        <Show when={props.active && props.data.canPublish && publishOpen()}>
          <div class={RELEASE_PANEL}>
            <Show when={!confirmPublish()}>
              <form
                class="grid gap-3! min-w-0"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (props.data.candidateSHA)
                    props.state.reviewPublication(props.data.candidateSHA);
                }}
              >
                <fieldset
                  class="release-fields grid gap-3 min-w-0 p-0 m-0 border-0"
                  disabled={props.state.busy()}
                >
                  <div class="release-version-choice grid grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
                    <label class="grid gap-2 min-w-0">
                      {t("common.version")}
                      <Input
                        ref={versionInput}
                        class="w-full placeholder:italic"
                        value={props.state.version()}
                        onValueChange={(v) => props.state.setVersion(v)}
                        placeholder={props.data.suggestions.patch}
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
                              props.state.version() === props.data.suggestions[kind]
                                ? "true"
                                : "false"
                            }
                            onClick={() => props.state.setVersion(props.data.suggestions[kind])}
                          >
                            {t(BUMP_KEYS[kind], { version: props.data.suggestions[kind] })}
                          </button>
                        )}
                      </For>
                    </fieldset>
                  </div>
                  <Show when={props.state.versionError()}>
                    <p id="release-version-error" class={RELEASE_ERR}>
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
                      onValueChange={(v) => props.state.setNotes(v)}
                    />
                  </label>
                  <Show when={props.state.activePublication()}>
                    <p class="m-0 max-w-[72ch]">
                      {t("settingsOps.releaseActivePublicationWarning")}
                    </p>
                  </Show>
                </fieldset>
                <Show when={props.state.versionHint()}>
                  <p id="release-version-hint" class={RELEASE_NOTE}>
                    {t("settingsOps.releaseVersionHint")}
                  </p>
                </Show>
                <FormActions
                  busy={props.state.busy()}
                  submitDisabled={!props.state.canReview()}
                  submitLabel={t("settingsOps.releaseReviewPublishBtn")}
                  describedBy={props.state.versionHint() ? "release-version-hint" : undefined}
                  onCancel={() => setPublishOpen(false)}
                />
              </form>
            </Show>
            <Show when={confirmPublish()}>
              {(confirmed) => (
                <ConfirmBox
                  ariaLabel={t("settingsOps.releaseConfirmPublishAria")}
                  title={t("settingsOps.releaseConfirmPublishTitle", {
                    version: confirmed().version,
                  })}
                  autoFocus={true}
                  variant="primary"
                  confirmLabel={
                    props.state.busy()
                      ? t("settingsOps.releaseRequestingPublish")
                      : t("settingsOps.releasePublishVersionBtn", { version: confirmed().version })
                  }
                  cancelLabel={t("settingsOps.releaseEditVersionBtn")}
                  busy={props.state.busy()}
                  onConfirm={() =>
                    props.state.confirmPublish(confirmed(), () => setPublishOpen(false))
                  }
                  onCancel={() => {
                    props.state.setDialog({ kind: "none" });
                    queueMicrotask(() => versionInput?.focus());
                  }}
                >
                  <FactList
                    rows={[
                      {
                        label: t("settingsOps.skillsImportExactCommit"),
                        value: (
                          <RefRow
                            value={confirmed().commitSHA}
                            label={t("settingsOps.releaseRefCommit")}
                          />
                        ),
                      },
                      {
                        label: t("settingsOps.releaseNotesLabel"),
                        ddClass: "release-notes whitespace-pre-wrap",
                        value: confirmed().notes || t("settingsOps.releaseNoNotes"),
                      },
                    ]}
                  />
                  <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseConfirmPublishWarning")}</p>
                </ConfirmBox>
              )}
            </Show>
          </div>
        </Show>
      </section>

      <section
        class="settings-section grid gap-4! min-w-0"
        aria-labelledby="release-history-heading"
      >
        <SectionHeader id="release-history-heading" title={t("settingsOps.releaseHistoryTitle")} />
        <Show
          when={props.data.releases.length}
          fallback={<p class={RELEASE_NOTE}>{t("settingsOps.releaseHistoryEmpty")}</p>}
        >
          <ul class="release-list list-none p-0 m-0 grid">
            <For each={props.data.releases} keyed={(r) => r.id}>
              {(release) => (
                <li class="release-history-row flex flex-wrap items-center justify-between gap-y-2 gap-x-4 py-3 border-b border-line-subtle min-w-0">
                  <div class="release-history-meta flex flex-wrap items-baseline gap-y-2 gap-x-3 min-w-0">
                    <strong class="tabular-nums">{release().version}</strong>
                    <span
                      class="release-state data-[state=published]:text-[color-mix(in_srgb,var(--color-success)_70%,var(--color-ink))] data-[state=failed]:text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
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
                  <div class={RELEASE_ACTIONS}>
                    <Button
                      variant="quiet"
                      size="md"
                      class={RELEASE_BTN_CLASS}
                      aria-label={t("settingsOps.releaseRowDetailsAria", {
                        version: release().version,
                      })}
                      onClick={() => setSelectedID(release().id)}
                    >
                      {t("settingsOps.details")}
                    </Button>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <SettingsDialog
        open={props.active && Boolean(selected())}
        title={
          selected()
            ? t("settingsOps.releaseDetailDialogTitle", { version: selected()?.version ?? "" })
            : t("settingsOps.releaseDetailDialogFallback")
        }
        subtitle={(() => {
          const item = selected();
          return item
            ? `${releaseStatus(item)} · ${releaseDateLabel(item.publishedAt ?? item.createdAt)}`
            : undefined;
        })()}
        wide
        onClose={() => {
          const item = selected();
          if (item && isEnding(item.id)) props.state.setDialog({ kind: "none" });
          setSelectedID(undefined);
        }}
      >
        <Show when={selected()}>
          {(release) => (
            <div class="release-history-detail grid gap-3 min-w-0 pb-4">
              <RefRow
                value={release().commitSHA}
                label={t("settingsOps.releaseRefVersionCommit", { version: release().version })}
              />
              <p class="release-notes m-0 max-w-[72ch] whitespace-pre-wrap wrap-anywhere">
                {release().notes || t("settingsOps.releaseNoNotes")}
              </p>
              <Show when={release().failure}>
                <p class={RELEASE_ERR}>{plainErrorMessage(release().failure ?? "")}</p>
              </Show>
              <For each={release().artifacts} keyed={(a) => `${a.kind}:${a.name}:${a.digest}`}>
                {(artifact) => (
                  <div class="release-artifact grid gap-3 min-w-0">
                    <strong>
                      {t(ARTIFACT_LABELS[artifact().kind])} · {artifact().name}
                    </strong>
                    <RefRow
                      value={
                        artifact().kind === "file"
                          ? `${props.data.registryURL}/api/packages/${props.data.packageOwner}/generic/${artifact().name}/${release().version}/${artifact().filename}`
                          : `${props.data.registryURL.replace(/^https?:\/\//, "")}/${props.data.packageOwner}/${artifact().name}@${artifact().digest}`
                      }
                      label={t("settingsOps.releaseRefArtifactReference", {
                        name: artifact().name,
                      })}
                    />
                    <Show when={artifact().kind === "file"}>
                      <RefRow
                        value={artifact().digest}
                        label={t("settingsOps.releaseRefArtifactChecksum", {
                          name: artifact().name,
                        })}
                      />
                    </Show>
                  </div>
                )}
              </For>
              <div class={RELEASE_ACTIONS}>
                <Show when={release().releaseURL}>
                  {(url) => (
                    <a href={url()} target="_blank" rel="noreferrer" class={LINK_CLASS}>
                      {t("settingsOps.releaseOpenInGit")}
                    </a>
                  )}
                </Show>
                <Show when={release().runURL}>
                  {(url) => (
                    <a href={url()} target="_blank" rel="noreferrer" class={LINK_CLASS}>
                      {t("settingsOps.releaseViewBuildLog")}
                    </a>
                  )}
                </Show>
                <Show
                  when={
                    release().state !== "published" && !release().endedAt && props.data.canPublish
                  }
                >
                  <Button
                    variant="quiet"
                    size="md"
                    class={RELEASE_BTN_CLASS}
                    disabled={props.state.busy()}
                    onClick={() => props.state.reconcileRelease(release().id)}
                  >
                    {t("settingsOps.releaseCheckOutcomeBtn")}
                  </Button>
                  <Button
                    variant="danger"
                    size="md"
                    class={RELEASE_BTN_CLASS}
                    disabled={props.state.busy()}
                    onClick={(e) => {
                      props.state.setDialog({ kind: "confirm-end", releaseID: release().id });
                      focusDecision(e.currentTarget);
                    }}
                  >
                    {t("settingsOps.releaseEndAttemptBtn")}
                  </Button>
                </Show>
              </div>
              <Show when={isEnding(release().id)}>
                <ConfirmBox
                  ariaLabel={t("settingsOps.releaseEndAttemptAria")}
                  title={t("settingsOps.releaseEndAttemptTitle")}
                  variant="danger"
                  confirmLabel={t("settingsOps.releaseConfirmEndAttemptBtn")}
                  cancelLabel={t("settingsOps.releaseKeepAttemptBtn")}
                  busy={props.state.busy()}
                  onConfirm={() => props.state.confirmEndAttempt(release().id)}
                  onCancel={() => props.state.setDialog({ kind: "none" })}
                >
                  <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseEndAttemptWarning")}</p>
                </ConfirmBox>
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
  reloadRef?: ((reload: (() => Promise<void>) | undefined) => void) | undefined;
}) {
  const state = createReleaseSettingsState(props);
  onSettled(() => {
    props.reloadRef?.(state.reload);
    return () => {
      props.reloadRef?.(undefined);
    };
  });

  return (
    <section
      class="release-settings grid gap-5 min-w-0 text-sm leading-[var(--leading-body)] max-[760px]:px-4 [&_.settings-card]:max-w-none [&_.settings-card]:rounded-none [&_.settings-card]:border-0 [&_.settings-card]:border-t [&_.settings-card]:border-line-subtle [&_.settings-card]:bg-transparent [&_.settings-card]:shadow-none [&_.settings-card-header]:px-0 [&_.settings-card-footer]:px-0 [&_.settings-card-footer]:bg-transparent"
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={state.busy() ? "true" : "false"}
    >
      <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
        <p class={[RELEASE_NOTE, "text-xs"]}>{t("settingsOps.releaseIntro")}</p>
      </div>
      <Show when={state.loadError()}>
        <p role="alert" class={RELEASE_ERR}>
          {state.view()
            ? t("settingsOps.releaseLoadErrorWithCached", { error: state.loadError() })
            : state.loadError()}
        </p>
      </Show>
      <Show when={state.error()}>
        <p role="alert" class={RELEASE_ERR}>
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
            <ReleasePublishPanel active={props.active} data={data()} state={state} />
            <Show when={data().canManageAccess}>
              <ReleaseAccessPanel active={props.active} data={data()} state={state} />
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
