import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { type TranslationKey, t, tRich } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { CopyButton, Feedback } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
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

const ActionBtn = (props: {
  variant?: "quiet" | "primary" | "danger";
  type?: "button" | "submit";
  disabled?: boolean;
  expanded?: boolean;
  pressed?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
  children: JSX.Element;
}) => (
  <Button
    variant={props.variant ?? "quiet"}
    size="md"
    class={BTN}
    type={props.type ?? "button"}
    disabled={Boolean(props.disabled)}
    aria-label={props.ariaLabel}
    aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
    aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
    onClick={() => props.onClick?.()}
  >
    {props.children}
  </Button>
);

const ExtLink = (props: { url: string | null | undefined; label: TranslationKey }) => (
  <Show when={props.url}>
    {(url) => (
      <a
        href={url()}
        target="_blank"
        rel="noreferrer"
        class="text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2"
      >
        {t(props.label)}
      </a>
    )}
  </Show>
);

const RefRow = (props: { value: string; display?: string | undefined; label: string }) => (
  <div class="release-reference-row flex min-w-0 items-center gap-3">
    <code
      class="release-reference min-w-0 flex-1 truncate select-all font-mono text-sm tabular-nums"
      title={props.value}
    >
      {props.display ?? props.value}
    </code>
    <CopyButton
      value={props.value}
      label={t("common.copy")}
      accessibleLabel={t("settingsOps.releaseCopyLabelAria", { label: props.label })}
      iconOnly
      class={`quiet-button ${BTN} ms-auto flex-none`}
    />
  </div>
);

const CredentialField = (props: {
  label: string;
  value: string;
  type?: "text" | "password";
  copyAria: string;
  extra?: JSX.Element;
}) => (
  <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
    <label class="grid min-w-0 gap-2">
      {props.label}
      <Input
        class="w-full font-mono text-sm"
        readonly
        type={props.type}
        value={props.value}
        autocomplete="off"
        spellcheck={false}
      />
    </label>
    <div class={ACTIONS}>
      {props.extra}
      <CopyButton
        value={props.value}
        label={t("common.copy")}
        accessibleLabel={props.copyAria}
        class={`quiet-button ${BTN}`}
      />
    </div>
  </div>
);

const SettingsSection = (props: {
  id: string;
  title: string;
  subtitle?: JSX.Element;
  action?: JSX.Element;
  children: JSX.Element;
}) => (
  <section class="settings-section grid min-w-0 gap-4!" aria-labelledby={props.id}>
    <Show
      when={props.subtitle || props.action}
      fallback={
        <h3 id={props.id} class="m-0 text-md font-semibold tracking-[-0.01em]">
          {props.title}
        </h3>
      }
    >
      <div class="settings-section-header">
        <div>
          <h3 id={props.id} class="m-0 text-md font-semibold tracking-[-0.01em]">
            {props.title}
          </h3>
          {props.subtitle}
        </div>
        {props.action && <div class="settings-section-actions">{props.action}</div>}
      </div>
    </Show>
    {props.children}
  </section>
);

function ReleaseAccessSection(props: {
  active: boolean;
  data: ReleaseSettingsView;
  state: ReleaseSettingsState;
}) {
  const [createOpen, setCreateOpen] = createSignal(false);
  return (
    <SettingsSection
      id="release-access-heading"
      title={t("settingsOps.releaseExternalAccessTitle")}
      subtitle={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseExternalAccessDesc")}</p>}
      action={
        <ActionBtn
          disabled={props.state.busy() || !props.data.configured}
          expanded={createOpen()}
          onClick={() => setCreateOpen((o) => !o)}
        >
          {t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
        </ActionBtn>
      }
    >
      <dl class={DL}>
        <dt class={DT}>{t("settingsOps.releaseFactRepository")}</dt>
        <dd class={DD}>
          <RefRow value={props.data.repositoryURL} label={t("settingsOps.releaseRefRepoUrl")} />
        </dd>
        <dt class={DT}>{t("settingsOps.releaseFactRegistry")}</dt>
        <dd class={DD}>
          <RefRow
            value={`${props.data.registryURL}/${props.data.packageOwner}`}
            label={t("settingsOps.releaseRefRegistryUrl")}
          />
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
            <ActionBtn disabled={props.state.busy()} onClick={() => setCreateOpen(false)}>
              {t("common.cancel")}
            </ActionBtn>
            <ActionBtn
              type="submit"
              variant="primary"
              disabled={props.state.busy() || !props.data.configured || !props.state.name().trim()}
            >
              {t("settingsOps.releaseCreateAccessTitle")}
            </ActionBtn>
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
                  <ActionBtn
                    ariaLabel={t("settingsOps.releaseRotateGrantAria", { name: grant().name })}
                    disabled={props.state.busy()}
                    onClick={() => props.state.requestRotation(grant().id, grant().name)}
                  >
                    {t("settingsOps.releaseRotateBtn")}
                  </ActionBtn>
                  <ActionBtn
                    variant="danger"
                    ariaLabel={t("settingsOps.releaseRevokeGrantAria", { name: grant().name })}
                    disabled={props.state.busy()}
                    onClick={() => props.state.requestRevocation(grant().id, grant().name)}
                  >
                    {t("settingsOps.releaseRevokeBtn")}
                  </ActionBtn>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </SettingsSection>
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
      <SettingsSection
        id="release-current-heading"
        title={t("settingsOps.releaseCurrentTitle")}
        subtitle={
          <p class={NOTE}>
            {tRich("settingsOps.releaseLastPublishedRich", {
              version: (
                <strong>{props.data.lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>
              ),
            })}
          </p>
        }
        action={
          props.data.canPublish && (
            <ActionBtn
              variant={publishOpen() ? "quiet" : "primary"}
              disabled={props.state.busy()}
              expanded={publishOpen()}
              onClick={() => setPublishOpen((o) => !o)}
            >
              {t(publishOpen() ? "common.cancel" : "settingsOps.releasePublishBtn")}
            </ActionBtn>
          )
        }
      >
        <dl class={DL}>
          <dt class={DT}>{t("settingsOps.releaseFactFromStaging")}</dt>
          <dd class={DD}>
            <Show
              when={props.data.candidateSHA}
              fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
            >
              {(sha) => <RefRow value={sha()} label={t("settingsOps.releaseRefDeliveredCommit")} />}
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
              <ActionBtn disabled={props.state.busy()} onClick={() => setPublishOpen(false)}>
                {t("common.cancel")}
              </ActionBtn>
              <ActionBtn
                type="submit"
                variant="primary"
                disabled={props.state.busy() || !props.state.canReview()}
              >
                {t("settingsOps.releaseReviewPublishBtn")}
              </ActionBtn>
            </div>
          </form>
        </Show>
      </SettingsSection>

      <SettingsSection id="release-history-heading" title={t("settingsOps.releaseHistoryTitle")}>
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
                      <ActionBtn
                        expanded={isExpanded()}
                        ariaLabel={t("settingsOps.releaseRowDetailsAria", {
                          version: release().version,
                        })}
                        onClick={() => setExpandedID(isExpanded() ? undefined : release().id)}
                      >
                        {t("settingsOps.details")}
                      </ActionBtn>
                    </div>
                    <Show when={isExpanded()}>
                      <div class="grid min-w-0 gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5">
                        <RefRow
                          value={release().commitSHA}
                          display={release().commitSHA.slice(0, 8)}
                          label={t("settingsOps.releaseRefVersionCommit", {
                            version: release().version,
                          })}
                        />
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
                              <RefRow
                                value={
                                  artifact().kind === "file"
                                    ? `${props.data.registryURL}/api/packages/${props.data.packageOwner}/generic/${artifact().name}/${release().version}/${artifact().filename}`
                                    : `${refBase()}/${props.data.packageOwner}/${artifact().name}@${artifact().digest}`
                                }
                                label={t("settingsOps.releaseRefArtifactReference", {
                                  name: artifact().name,
                                })}
                              />
                              {artifact().kind === "file" && (
                                <RefRow
                                  value={artifact().digest}
                                  label={t("settingsOps.releaseRefArtifactChecksum", {
                                    name: artifact().name,
                                  })}
                                />
                              )}
                            </div>
                          )}
                        </For>
                        <div class={ACTIONS}>
                          <ExtLink
                            url={release().releaseURL}
                            label="settingsOps.releaseOpenInGit"
                          />
                          <ExtLink url={release().runURL} label="settingsOps.releaseViewBuildLog" />
                          <Show
                            when={
                              release().state !== "published" &&
                              !release().endedAt &&
                              props.data.canPublish
                            }
                          >
                            <ActionBtn
                              disabled={props.state.busy()}
                              onClick={() => props.state.reconcileRelease(release().id)}
                            >
                              {t("settingsOps.releaseCheckOutcomeBtn")}
                            </ActionBtn>
                            <ActionBtn
                              variant="danger"
                              disabled={props.state.busy()}
                              onClick={() => props.state.requestEndAttempt(release().id)}
                            >
                              {t("settingsOps.releaseEndAttemptBtn")}
                            </ActionBtn>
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
      </SettingsSection>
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
          <ActionBtn onClick={() => state.reload()}>{t("common.retry")}</ActionBtn>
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
              <ActionBtn onClick={() => state.reload()}>{t("common.retry")}</ActionBtn>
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
                    <CredentialField
                      label={t("settingsOps.releaseUsernameLabel")}
                      value={cred().username}
                      copyAria={t("settingsOps.releaseCopyUsernameAria")}
                    />
                    <Show
                      when={cred().token}
                      fallback={
                        <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseTokenUnavailable")}</p>
                      }
                    >
                      {(token) => (
                        <CredentialField
                          label={t("settingsOps.releaseAccessTokenLabel")}
                          value={token()}
                          type={cred().revealed ? "text" : "password"}
                          copyAria={t("settingsOps.releaseCopyTokenAria")}
                          extra={
                            <ActionBtn
                              pressed={cred().revealed}
                              onClick={state.toggleCredentialReveal}
                            >
                              {t(
                                cred().revealed
                                  ? "settingsOps.releaseHideToken"
                                  : "settingsOps.releaseShowToken",
                              )}
                            </ActionBtn>
                          }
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
