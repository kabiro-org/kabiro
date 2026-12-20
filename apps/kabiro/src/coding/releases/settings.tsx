import { createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { type TranslationKey, t, tRich } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { CopyButton, Feedback } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SecretRevealField,
  SettingsCard,
  SettingsCardSkeleton,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { plainErrorMessage } from "../../shared/command-error";
import {
  createReleaseSettingsState,
  type ReleaseSettingsState,
  releaseDateLabel,
  releaseStatus,
} from "./settings-state";

const BTN = "justify-self-start min-h-9 cursor-pointer";
const NOTE = "release-note m-0 max-w-[72ch] text-ink-muted font-normal";
const ERR =
  "release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]";
const ACTIONS = "release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0";
const PANEL = "grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4 min-w-0";
const DL =
  "release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1";
const DT = "text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!";
const DD = "m-0 min-w-0 wrap-anywhere";
const LINK = "text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2";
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

const copyRow = (value: string, label: string, display = value) => (
  <div class="release-reference-row flex min-w-0 items-center gap-3">
    <code
      class="release-reference min-w-0 flex-1 truncate select-all font-mono text-sm tabular-nums"
      title={value}
    >
      {display}
    </code>
    <CopyButton
      value={value}
      label={t("common.copy")}
      accessibleLabel={t("settingsOps.releaseCopyLabelAria", { label })}
      iconOnly
      class={`quiet-button ${BTN} ms-auto flex-none`}
    />
  </div>
);

function ReleaseAccessSection(props: {
  active: boolean;
  data: ReleaseSettingsView;
  state: ReleaseSettingsState;
}) {
  const [createOpen, setCreateOpen] = createSignal(false);
  return (
    <SettingsCard
      title={t("settingsOps.releaseExternalAccessTitle")}
      description={t("settingsOps.releaseExternalAccessDesc")}
      actions={
        <Button
          variant="quiet"
          size="md"
          class={BTN}
          disabled={props.state.busy() || !props.data.configured}
          aria-expanded={createOpen() ? "true" : "false"}
          onClick={() => setCreateOpen((o) => !o)}
        >
          {t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
        </Button>
      }
    >
      <dl class={DL}>
        <dt class={DT}>{t("settingsOps.releaseFactRepository")}</dt>
        <dd class={DD}>{copyRow(props.data.repositoryURL, t("settingsOps.releaseRefRepoUrl"))}</dd>
        <dt class={DT}>{t("settingsOps.releaseFactRegistry")}</dt>
        <dd class={DD}>
          {copyRow(
            `${props.data.registryURL}/${props.data.packageOwner}`,
            t("settingsOps.releaseRefRegistryUrl"),
          )}
        </dd>
      </dl>
      {!props.data.configured && (
        <p class={NOTE}>{t("settingsOps.releaseMachineAccessUnconfigured")}</p>
      )}
      <Show when={props.active && createOpen()}>
        <form
          class={PANEL}
          onSubmit={(e) => {
            e.preventDefault();
            props.state.submitAccess(() => setCreateOpen(false));
          }}
        >
          <fieldset
            class="m-0 grid min-w-0 gap-3 border-0 p-0"
            disabled={props.state.busy() || !props.data.configured}
          >
            <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
              <label class="grid min-w-0 gap-2">
                {t("settingsOps.releaseAccessNameLabel")}
                <Input
                  class="w-full placeholder:italic"
                  value={props.state.name()}
                  onValueChange={props.state.setName}
                  maxlength={100}
                  required
                  placeholder={t("settingsOps.releaseAccessNamePlaceholder")}
                />
              </label>
              <div class="grid min-w-0 gap-2">
                <span class="text-sm font-medium">{t("settingsOps.releaseReadScopeLabel")}</span>
                <ChoiceSelect
                  class="w-full"
                  aria-label={t("settingsOps.releaseReadScopeLabel")}
                  value={props.state.scope()}
                  options={[
                    { value: "git", label: t("settingsOps.releaseScopeOptionGit") },
                    { value: "packages", label: t("settingsOps.releaseScopeOptionPackages") },
                  ]}
                  onChange={(v) => props.state.setScope(v as "git" | "packages")}
                />
              </div>
            </div>
            <p class={NOTE}>
              {t(
                props.state.scope() === "git"
                  ? "settingsOps.releaseScopeGitHelp"
                  : "settingsOps.releaseScopePackagesHelp",
              )}
            </p>
          </fieldset>
          <div class="control-actions">
            <Button
              variant="quiet"
              size="md"
              class={BTN}
              disabled={props.state.busy()}
              onClick={() => setCreateOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="md"
              class={BTN}
              disabled={props.state.busy() || !props.data.configured || !props.state.name().trim()}
            >
              {t("settingsOps.releaseCreateAccessTitle")}
            </Button>
          </div>
        </form>
      </Show>
      <Show
        when={props.data.access.length}
        fallback={<p class={NOTE}>{t("settingsOps.releaseNoExternalAccess")}</p>}
      >
        <ul class="release-list m-0 grid list-none p-0">
          <For each={props.data.access} keyed={(g) => g.id}>
            {(grant) => (
              <li class="release-grant flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3">
                <div>
                  <strong>{grant().name}</strong>
                  <p class={NOTE}>
                    {t(
                      grant().scope === "git"
                        ? "settingsOps.releaseScopeGit"
                        : "settingsOps.releaseScopePackages",
                    )}{" "}
                    · {t("common.stateActive")}
                  </p>
                </div>
                <div class={ACTIONS}>
                  <Button
                    variant="quiet"
                    size="md"
                    class={BTN}
                    aria-label={t("settingsOps.releaseRotateGrantAria", { name: grant().name })}
                    disabled={props.state.busy()}
                    onClick={() => props.state.requestRotation(grant().id, grant().name)}
                  >
                    {t("settingsOps.releaseRotateBtn")}
                  </Button>
                  <Button
                    variant="danger"
                    size="md"
                    class={BTN}
                    aria-label={t("settingsOps.releaseRevokeGrantAria", { name: grant().name })}
                    disabled={props.state.busy()}
                    onClick={() => props.state.requestRevocation(grant().id, grant().name)}
                  >
                    {t("settingsOps.releaseRevokeBtn")}
                  </Button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </SettingsCard>
  );
}

function ReleasePublishSection(props: {
  active: boolean;
  data: ReleaseSettingsView;
  state: ReleaseSettingsState;
}) {
  const [publishOpen, setPublishOpen] = createSignal(false);
  const [expandedID, setExpandedID] = createSignal<string | undefined>();
  const refBase = () => props.data.registryURL.replace(/^https?:\/\//, "");

  return (
    <>
      <SettingsCard
        title={t("settingsOps.releaseCurrentTitle")}
        actions={
          props.data.canPublish && (
            <Button
              variant={publishOpen() ? "quiet" : "primary"}
              size="md"
              class={BTN}
              disabled={props.state.busy()}
              aria-expanded={publishOpen() ? "true" : "false"}
              onClick={() => setPublishOpen((o) => !o)}
            >
              {t(publishOpen() ? "common.cancel" : "settingsOps.releasePublishBtn")}
            </Button>
          )
        }
      >
        <p class={NOTE}>
          {tRich("settingsOps.releaseLastPublishedRich", {
            version: (
              <strong>{props.data.lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>
            ),
          })}
        </p>
        <dl class={DL}>
          <dt class={DT}>{t("settingsOps.releaseFactFromStaging")}</dt>
          <dd class={DD}>
            <Show
              when={props.data.candidateSHA}
              fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
            >
              {(sha) => copyRow(sha(), t("settingsOps.releaseRefDeliveredCommit"))}
            </Show>
          </dd>
          <dt class={DT}>{t("settingsOps.releaseFactPublishes")}</dt>
          <dd class={DD}>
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
                  {contract().chart && (
                    <>
                      {" · "}
                      {t("settingsOps.releaseArtifactChart")} <code>{contract().chart}</code>
                    </>
                  )}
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
          </dd>
        </dl>
        {props.data.configurationError && (
          <p role="alert" class={ERR}>
            {t("settingsOps.releaseConfigErrorSuffix", { error: props.data.configurationError })}
          </p>
        )}
        {props.data.contract && !props.data.configured && (
          <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseArtifactUnconfigured")}</p>
        )}
        {!props.data.canPublish && <p class={NOTE}>{t("settingsOps.releaseDeveloperRequired")}</p>}

        <Show when={props.active && props.data.canPublish && publishOpen()}>
          <form
            class={PANEL}
            onSubmit={(e) => {
              e.preventDefault();
              if (props.data.candidateSHA)
                props.state.requestPublish(props.data.candidateSHA, () => setPublishOpen(false));
            }}
          >
            <fieldset class="m-0 grid min-w-0 gap-3 border-0 p-0" disabled={props.state.busy()}>
              <div class="grid grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
                <label class="grid min-w-0 gap-2">
                  {t("common.version")}
                  <Input
                    class="w-full placeholder:italic"
                    value={props.state.version()}
                    onValueChange={props.state.setVersion}
                    placeholder={props.data.suggestions.patch}
                    required
                    autocomplete="off"
                    spellcheck={false}
                    aria-invalid={props.state.versionError() ? "true" : undefined}
                    pattern="(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})"
                  />
                </label>
                <fieldset
                  class="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
                  aria-label={t("settingsOps.releaseSuggestedBumpsAria")}
                >
                  <For each={["patch", "minor", "major"] as const}>
                    {(kind) => (
                      <button
                        type="button"
                        class="quiet-button min-h-9 cursor-pointer tabular-nums aria-[pressed=true]:border-line-accent aria-[pressed=true]:bg-accent-strong"
                        aria-pressed={
                          props.state.version() === props.data.suggestions[kind] ? "true" : "false"
                        }
                        onClick={() => props.state.setVersion(props.data.suggestions[kind])}
                      >
                        {t(BUMP_KEYS[kind], { version: props.data.suggestions[kind] })}
                      </button>
                    )}
                  </For>
                </fieldset>
              </div>
              {props.state.versionError() && <p class={ERR}>{props.state.versionError()}</p>}
              <label class="grid min-w-0 gap-2">
                <span>
                  {t("settingsOps.releaseNotesLabel")}{" "}
                  <span class="ms-1 font-normal text-ink-muted">{t("common.optional")}</span>
                </span>
                <Textarea
                  class="w-full"
                  value={props.state.notes()}
                  maxlength={10_000}
                  rows={3}
                  onValueChange={props.state.setNotes}
                />
              </label>
              {props.state.activePublication() && (
                <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseActivePublicationWarning")}</p>
              )}
            </fieldset>
            {props.state.versionHint() && <p class={NOTE}>{t("settingsOps.releaseVersionHint")}</p>}
            <div class="control-actions">
              <Button
                variant="quiet"
                size="md"
                class={BTN}
                disabled={props.state.busy()}
                onClick={() => setPublishOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                class={BTN}
                disabled={props.state.busy() || !props.state.canReview()}
              >
                {t("settingsOps.releaseReviewPublishBtn")}
              </Button>
            </div>
          </form>
        </Show>
      </SettingsCard>

      <SettingsCard title={t("settingsOps.releaseHistoryTitle")}>
        <Show
          when={props.data.releases.length}
          fallback={<p class={NOTE}>{t("settingsOps.releaseHistoryEmpty")}</p>}
        >
          <ul class="release-list m-0 grid list-none p-0">
            <For each={props.data.releases} keyed={(r) => r.id}>
              {(release) => {
                const isExpanded = () => expandedID() === release().id;
                return (
                  <li class="release-history-row grid min-w-0 gap-3 border-b border-line-subtle py-3">
                    <div class="flex min-w-0 flex-wrap items-center justify-between gap-3">
                      <div class="flex min-w-0 flex-wrap items-baseline gap-3">
                        <strong class="tabular-nums">{release().version}</strong>
                        <span
                          class="release-state data-[state=failed]:text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))] data-[state=published]:text-[color-mix(in_srgb,var(--color-success)_70%,var(--color-ink))]"
                          data-state={release().state}
                        >
                          {releaseStatus(release())}
                        </span>
                        <time
                          class="font-normal tabular-nums text-ink-muted"
                          datetime={release().publishedAt ?? release().createdAt}
                        >
                          {releaseDateLabel(release().publishedAt ?? release().createdAt)}
                        </time>
                      </div>
                      <Button
                        variant="quiet"
                        size="md"
                        class={BTN}
                        aria-expanded={isExpanded() ? "true" : "false"}
                        aria-label={t("settingsOps.releaseRowDetailsAria", {
                          version: release().version,
                        })}
                        onClick={() => setExpandedID(isExpanded() ? undefined : release().id)}
                      >
                        {t("settingsOps.details")}
                      </Button>
                    </div>
                    <Show when={isExpanded()}>
                      <div class="grid min-w-0 gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5">
                        {copyRow(
                          release().commitSHA,
                          t("settingsOps.releaseRefVersionCommit", { version: release().version }),
                          release().commitSHA.slice(0, 8),
                        )}
                        <p class="release-notes m-0 max-w-[72ch] whitespace-pre-wrap wrap-anywhere">
                          {release().notes || t("settingsOps.releaseNoNotes")}
                        </p>
                        {release().failure && (
                          <p class={ERR}>{plainErrorMessage(release().failure as string)}</p>
                        )}
                        <For
                          each={release().artifacts}
                          keyed={(a) => `${a.kind}:${a.name}:${a.digest}`}
                        >
                          {(artifact) => (
                            <div class="grid min-w-0 gap-2">
                              <strong>
                                {t(ARTIFACT_LABELS[artifact().kind])} · {artifact().name}
                              </strong>
                              {copyRow(
                                artifact().kind === "file"
                                  ? `${props.data.registryURL}/api/packages/${props.data.packageOwner}/generic/${artifact().name}/${release().version}/${artifact().filename}`
                                  : `${refBase()}/${props.data.packageOwner}/${artifact().name}@${artifact().digest}`,
                                t("settingsOps.releaseRefArtifactReference", {
                                  name: artifact().name,
                                }),
                              )}
                              {artifact().kind === "file" &&
                                copyRow(
                                  artifact().digest,
                                  t("settingsOps.releaseRefArtifactChecksum", {
                                    name: artifact().name,
                                  }),
                                )}
                            </div>
                          )}
                        </For>
                        <div class={ACTIONS}>
                          <Show when={release().releaseURL}>
                            {(url) => (
                              <a href={url()} target="_blank" rel="noreferrer" class={LINK}>
                                {t("settingsOps.releaseOpenInGit")}
                              </a>
                            )}
                          </Show>
                          <Show when={release().runURL}>
                            {(url) => (
                              <a href={url()} target="_blank" rel="noreferrer" class={LINK}>
                                {t("settingsOps.releaseViewBuildLog")}
                              </a>
                            )}
                          </Show>
                          <Show
                            when={
                              !["published", "failed"].includes(release().state) &&
                              props.data.canPublish
                            }
                          >
                            <Button
                              variant="quiet"
                              size="md"
                              class={BTN}
                              disabled={props.state.busy()}
                              onClick={() => props.state.reconcileRelease(release().id)}
                            >
                              {t("settingsOps.releaseCheckOutcomeBtn")}
                            </Button>
                            <Button
                              variant="danger"
                              size="md"
                              class={BTN}
                              disabled={props.state.busy()}
                              onClick={() => props.state.requestEndAttempt(release().id)}
                            >
                              {t("settingsOps.releaseEndAttemptBtn")}
                            </Button>
                          </Show>
                        </div>
                      </div>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </SettingsCard>
    </>
  );
}

export function ReleaseSettings(props: {
  projectID: string;
  active: boolean;
  refreshTick?: number | undefined;
}) {
  const state = createReleaseSettingsState(props);
  return (
    <section
      class="release-settings grid min-w-0 gap-5 text-sm leading-[var(--leading-body)] max-[760px]:px-4"
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={state.busy() ? "true" : "false"}
    >
      <p class={[NOTE, "pt-1 text-xs"]}>{t("settingsOps.releaseIntro")}</p>
      <Show when={state.loadError() && state.view()}>
        <div class="flex flex-wrap items-center gap-3" role="alert">
          <p class={ERR}>
            {t("settingsOps.releaseLoadErrorWithCached", { error: state.loadError() })}
          </p>
          <Button variant="quiet" size="md" class={BTN} onClick={() => state.reload()}>
            {t("common.retry")}
          </Button>
        </div>
      </Show>
      {state.error() && (
        <p role="alert" class={ERR}>
          {state.error()}
        </p>
      )}
      {state.notice() && <Feedback state="success" message={state.notice()} />}
      <Show
        when={state.view()}
        fallback={
          state.loadError() ? (
            <div class="flex flex-wrap items-center gap-3" role="alert">
              <p class={ERR}>{state.loadError()}</p>
              <Button variant="quiet" size="md" class={BTN} onClick={() => state.reload()}>
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsOps.releaseLoading")} />
          )
        }
      >
        {(data) => (
          <>
            <ReleasePublishSection active={props.active} data={data()} state={state} />
            <Show when={data().canManageAccess}>
              <ReleaseAccessSection active={props.active} data={data()} state={state} />
            </Show>
            <SettingsDialog
              open={props.active && Boolean(state.confirm())}
              title={state.confirm()?.title ?? ""}
              closeDisabled={state.busy()}
              onClose={() => state.setConfirm(undefined)}
              footer={
                <Show when={state.confirm()}>
                  {(spec) => (
                    <>
                      <Button
                        variant="quiet"
                        size="md"
                        disabled={state.busy()}
                        onClick={() => state.setConfirm(undefined)}
                      >
                        {spec().cancel}
                      </Button>
                      <Button
                        variant="danger"
                        size="md"
                        disabled={state.busy()}
                        onClick={() => spec().onConfirm()}
                      >
                        {spec().confirm}
                      </Button>
                    </>
                  )}
                </Show>
              }
            >
              <p class="m-0 max-w-[72ch]">{state.confirm()?.body ?? ""}</p>
            </SettingsDialog>
            <SettingsDialog
              open={props.active && Boolean(state.credential())}
              title={t("settingsOps.releaseSaveCredentialTitle")}
              onClose={state.closeCredential}
              footer={
                <Button variant="quiet" size="md" onClick={state.closeCredential}>
                  {t("settingsOps.releaseDismissCredentialBtn")}
                </Button>
              }
            >
              <Show when={state.credential()}>
                {(cred) => (
                  <>
                    <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseSaveCredentialDesc")}</p>
                    <SecretRevealField
                      label={t("settingsOps.releaseUsernameLabel")}
                      value={cred().username}
                      copyLabel={t("common.copy")}
                      copyAria={t("settingsOps.releaseCopyUsernameAria")}
                      inputClass="w-full font-mono text-sm"
                    />
                    <Show
                      when={cred().token}
                      fallback={
                        <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseTokenUnavailable")}</p>
                      }
                    >
                      {(token) => (
                        <SecretRevealField
                          label={t("settingsOps.releaseAccessTokenLabel")}
                          value={token()}
                          revealed={cred().revealed}
                          onToggleReveal={state.toggleCredentialReveal}
                          revealLabel={t("settingsOps.releaseShowToken")}
                          hideLabel={t("settingsOps.releaseHideToken")}
                          copyLabel={t("common.copy")}
                          copyAria={t("settingsOps.releaseCopyTokenAria")}
                          inputClass="w-full font-mono text-sm"
                        />
                      )}
                    </Show>
                    <p class={NOTE}>{t("settingsOps.releaseCredentialOperatorNote")}</p>
                  </>
                )}
              </Show>
            </SettingsDialog>
          </>
        )}
      </Show>
    </section>
  );
}
