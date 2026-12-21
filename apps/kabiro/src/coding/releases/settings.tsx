import type { JSX } from "@solidjs/web";
import { type Accessor, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { type ReleaseSettingsView, releaseVersion } from "#domain/project";
import { formatDate, type TranslationKey, t, tRich } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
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
import { rpc } from "../../platform/rpc/client";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";

type Release = ReleaseSettingsView["releases"][number];
type ConfirmSpec = {
  title: string;
  body: string;
  cancel: string;
  confirm: string;
  onConfirm(): void;
};

const NOTE = "release-note m-0 max-w-[72ch] text-ink-muted font-normal";
const ERR =
  "release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]";
const DL =
  "release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1";
const DT = "text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!";
const LINK = "text-inherit decoration-1 underline-offset-[0.2em] hover:decoration-2";
const PANEL = "grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4 min-w-0";
const ACTIONS = "release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0";
const STATE_KEYS: Record<Release["state"], TranslationKey> = {
  running: "settingsOps.releaseStateRunning",
  published: "common.published",
  failed: "common.chatActivityFailed",
};
const BUMP_KEYS = {
  patch: "settingsOps.releaseBumpPatch",
  minor: "settingsOps.releaseBumpMinor",
  major: "settingsOps.releaseBumpMajor",
} as const;
const ARTIFACT_KEYS: Record<"chart" | "image" | "file", TranslationKey> = {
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
      class="quiet-button ms-auto min-h-9 flex-none cursor-pointer"
    />
  </div>
);

const factRow = (label: TranslationKey, content: JSX.Element) => (
  <>
    <dt class={DT}>{t(label)}</dt>
    <dd class="m-0 min-w-0 wrap-anywhere">{content}</dd>
  </>
);

const extLink = (url: string | null, label: TranslationKey) =>
  url ? (
    <a href={url} target="_blank" rel="noreferrer" class={LINK}>
      {t(label)}
    </a>
  ) : null;

export function ReleaseSettings(props: {
  projectID: string;
  active: boolean;
  refreshTick?: number | undefined;
}) {
  const onProject =
    <T,>(initial: T) =>
    () => {
      void props.projectID;
      return initial;
    };
  const onActive = () => {
    void props.projectID;
    void props.active;
    return undefined;
  };
  const [version, setVersion] = createSignal(onProject(""));
  const [notes, setNotes] = createSignal(onProject(""));
  const [name, setName] = createSignal(onProject(""));
  const [scope, setScope] = createSignal<"git" | "packages">(onProject<"git" | "packages">("git"));
  const [publishOpen, setPublishOpen] = createSignal(onProject(false));
  const [createOpen, setCreateOpen] = createSignal(onProject(false));
  const [expandedID, setExpandedID] = createSignal<string | undefined>(onProject(undefined));
  const [confirm, setConfirm] = createSignal<ConfirmSpec | undefined>(onActive);
  const [credential, setCredential] = createSignal<
    { username: string; token: string | null; revealed: boolean } | undefined
  >(onActive);
  const action = createSettingsAction({
    fallbackError: t("common.unexpectedError"),
    scope: () => `${props.projectID}:${props.active}`,
  });

  const queryScope = createMemo(() =>
    props.active && props.projectID
      ? { projectID: props.projectID, refreshTick: props.refreshTick ?? 0 }
      : undefined,
  );
  const releases = createAsyncRead({
    scope: queryScope,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "releases",
      resourceId: projectID,
    }),
    fetch: ({ projectID }, signal) => rpc.getProjectReleases(projectID, signal),
    fallbackError: t("settingsOps.releaseDetailsUnavailable"),
    formatError: () => t("settingsOps.releaseDetailsUnavailable"),
  });

  const run = (execute: () => Promise<string | undefined>) => {
    const startProject = props.projectID;
    const isCurrent = () => !action.disposed() && props.active && props.projectID === startProject;
    void action.run(
      async () => {
        try {
          const msg = await execute();
          if (isCurrent()) await releases.reload();
          return msg;
        } catch (cause) {
          throw cause instanceof APIRequestError ? cause : new Error(t("common.unexpectedError"));
        }
      },
      { isCurrent, notice: (msg) => msg },
    );
  };
  const ask = (
    title: string,
    body: string,
    cancel: string,
    confirmLabel: string,
    execute: () => Promise<string | undefined>,
  ) =>
    setConfirm({
      title,
      body,
      cancel,
      confirm: confirmLabel,
      onConfirm: () =>
        run(async () => {
          const msg = await execute();
          setConfirm(undefined);
          return msg;
        }),
    });

  const view = releases.data;
  const activePub = createMemo(() =>
    Boolean(view()?.releases.some((r) => !["published", "failed"].includes(r.state))),
  );
  const versionErr = createMemo(() =>
    version() && !releaseVersion.safeParse(version()).success
      ? t("settingsOps.releaseVersionInvalid")
      : view()?.releases.some((r) => r.version === version())
        ? t("settingsOps.releaseVersionReserved")
        : "",
  );
  const publishReady = createMemo(() => {
    const v = view();
    return Boolean(
      v?.canPublish &&
        v.candidateSHA &&
        !releases.error() &&
        !v.configurationError &&
        (!v.contract || v.configured) &&
        !activePub(),
    );
  });

  const submitPublish = (commitSHA: string | null) => {
    if (!commitSHA || !untrack(() => Boolean(publishReady() && version() && !versionErr()))) return;
    const [ver, relNotes, commandID] = [version(), notes(), crypto.randomUUID()];
    ask(
      t("settingsOps.releaseConfirmPublishTitle", { version: ver }),
      t("settingsOps.releaseConfirmPublishWarning"),
      t("settingsOps.releaseEditVersionBtn"),
      t("settingsOps.releasePublishVersionBtn", { version: ver }),
      async () => {
        await rpc.publishProjectRelease({
          id: props.projectID,
          input: { version: ver, commitSHA, notes: relNotes, commandID },
        });
        setVersion("");
        setNotes("");
        setPublishOpen(false);
        return t("settingsOps.releasePublicationRequested");
      },
    );
  };
  const endRelease = (id: string) =>
    ask(
      t("settingsOps.releaseEndAttemptTitle"),
      t("settingsOps.releaseEndAttemptWarning"),
      t("settingsOps.releaseKeepAttemptBtn"),
      t("settingsOps.releaseConfirmEndAttemptBtn"),
      async () => {
        await rpc.endProjectPublication({ projectId: props.projectID, id });
        return undefined;
      },
    );
  const rotateGrant = (id: string, grantName: string) => {
    const commandID = crypto.randomUUID();
    ask(
      t("settingsOps.releaseRotateConfirmTitle", { name: grantName }),
      t("settingsOps.releaseRotateConfirmDesc"),
      t("settingsOps.releaseKeepCredentialBtn"),
      t("settingsOps.releaseConfirmRotationBtn"),
      async () => {
        const res = await rpc.rotateReleaseAccess({
          projectId: props.projectID,
          id,
          input: commandID,
        });
        setCredential({ ...res, revealed: false });
        return undefined;
      },
    );
  };
  const revokeGrant = (id: string, grantName: string) =>
    ask(
      t("settingsOps.releaseRevokeConfirmTitle", { name: grantName }),
      t("settingsOps.releaseRevokeConfirmDesc"),
      t("common.keepAccess"),
      t("settingsOps.releaseConfirmRevocationBtn"),
      async () => {
        await rpc.revokeReleaseAccess({ projectId: props.projectID, id });
        return undefined;
      },
    );
  const retryAlert = (message: string) => (
    <div class="flex flex-wrap items-center gap-3" role="alert">
      <p class={ERR}>{message}</p>
      <Button variant="quiet" size="md" onClick={() => void releases.reload()}>
        {t("common.retry")}
      </Button>
    </div>
  );
  const formFooter = (
    onCancel: () => void,
    submitLabel: TranslationKey,
    submitDisabled: boolean,
  ) => (
    <div class="control-actions">
      <Button variant="quiet" size="md" disabled={action.busy()} onClick={onCancel}>
        {t("common.cancel")}
      </Button>
      <Button type="submit" variant="primary" size="md" disabled={submitDisabled}>
        {t(submitLabel)}
      </Button>
    </div>
  );

  const renderPublishCard = (data: Accessor<ReleaseSettingsView>) => (
    <SettingsCard
      title={t("settingsOps.releaseCurrentTitle")}
      actions={
        data().canPublish && (
          <Button
            variant={publishOpen() ? "quiet" : "primary"}
            size="md"
            disabled={action.busy()}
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
          version: <strong>{data().lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>,
        })}
      </p>
      <dl class={DL}>
        {factRow(
          "settingsOps.releaseFactFromStaging",
          <Show
            when={data().candidateSHA}
            fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
          >
            {(sha) => copyRow(sha(), t("settingsOps.releaseRefDeliveredCommit"))}
          </Show>,
        )}
        {factRow(
          "settingsOps.releaseFactPublishes",
          <Show
            when={data().contract}
            fallback={<span>{t("settingsOps.releasePublishesSourceOnly")}</span>}
          >
            {(c) => (
              <span>
                {t("settingsOps.releaseArtifactSource")}
                <For each={c().images}>
                  {(img) => (
                    <>
                      {" "}
                      · {t("settingsOps.releaseArtifactImage")} <code>{img}</code>
                    </>
                  )}
                </For>
                {c().chart && (
                  <>
                    {" "}
                    · {t("settingsOps.releaseArtifactChart")} <code>{c().chart}</code>
                  </>
                )}
                <For each={c().files} keyed={(f) => `${f.name}:${f.filename}`}>
                  {(f) => (
                    <>
                      {" "}
                      · {t("common.file")} <code>{f().filename}</code>
                    </>
                  )}
                </For>
              </span>
            )}
          </Show>,
        )}
      </dl>
      {data().configurationError && (
        <p role="alert" class={ERR}>
          {t("settingsOps.releaseConfigErrorSuffix", { error: data().configurationError })}
        </p>
      )}
      {data().contract && !data().configured && (
        <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseArtifactUnconfigured")}</p>
      )}
      {!data().canPublish && <p class={NOTE}>{t("settingsOps.releaseDeveloperRequired")}</p>}
      <Show when={props.active && data().canPublish && publishOpen()}>
        <form
          class={PANEL}
          onSubmit={(e) => {
            e.preventDefault();
            submitPublish(data().candidateSHA);
          }}
        >
          <fieldset class="m-0 grid min-w-0 gap-3 border-0 p-0" disabled={action.busy()}>
            <div class="grid grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
              <label class="grid min-w-0 gap-2">
                {t("common.version")}
                <Input
                  class="w-full placeholder:italic"
                  value={version()}
                  onValueChange={setVersion}
                  placeholder={data().suggestions.patch}
                  required
                  autocomplete="off"
                  spellcheck={false}
                  aria-invalid={versionErr() ? "true" : undefined}
                  pattern="(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})"
                />
              </label>
              <fieldset
                class="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
                aria-label={t("settingsOps.releaseSuggestedBumpsAria")}
              >
                <For each={["patch", "minor", "major"] as const}>
                  {(kind) => (
                    <Button
                      variant="quiet"
                      size="md"
                      class="min-h-9 cursor-pointer tabular-nums aria-[pressed=true]:border-line-accent aria-[pressed=true]:bg-accent-strong"
                      aria-pressed={version() === data().suggestions[kind] ? "true" : "false"}
                      onClick={() => setVersion(data().suggestions[kind])}
                    >
                      {t(BUMP_KEYS[kind], { version: data().suggestions[kind] })}
                    </Button>
                  )}
                </For>
              </fieldset>
            </div>
            {versionErr() && <p class={ERR}>{versionErr()}</p>}
            <label class="grid min-w-0 gap-2">
              <span>
                {t("settingsOps.releaseNotesLabel")}{" "}
                <span class="ms-1 font-normal text-ink-muted">{t("common.optional")}</span>
              </span>
              <Textarea
                class="w-full"
                value={notes()}
                maxlength={10_000}
                rows={3}
                onValueChange={setNotes}
              />
            </label>
            {activePub() && (
              <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseActivePublicationWarning")}</p>
            )}
          </fieldset>
          {!version() && publishReady() && (
            <p class={NOTE}>{t("settingsOps.releaseVersionHint")}</p>
          )}
          {formFooter(
            () => setPublishOpen(false),
            "settingsOps.releaseReviewPublishBtn",
            action.busy() || !publishReady() || !version() || Boolean(versionErr()),
          )}
        </form>
      </Show>
    </SettingsCard>
  );

  const renderReleaseRow = (data: Accessor<ReleaseSettingsView>, rel: Accessor<Release>) => {
    const open = () => expandedID() === rel().id;
    const ts = () => rel().publishedAt ?? rel().createdAt;
    const refBase = () => data().registryURL.replace(/^https?:\/\//, "");
    return (
      <li class="release-history-row grid min-w-0 gap-3 border-b border-line-subtle py-3">
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div class="flex min-w-0 flex-wrap items-baseline gap-3">
            <strong class="tabular-nums">{rel().version}</strong>
            <span
              class="release-state data-[state=failed]:text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))] data-[state=published]:text-[color-mix(in_srgb,var(--color-success)_70%,var(--color-ink))]"
              data-state={rel().state}
            >
              {t(STATE_KEYS[rel().state])}
            </span>
            <time class="font-normal tabular-nums text-ink-muted" datetime={ts()}>
              {formatDate(ts(), { day: "numeric", month: "short", year: "numeric" })}
            </time>
          </div>
          <Button
            variant="quiet"
            size="md"
            aria-expanded={open() ? "true" : "false"}
            aria-label={t("settingsOps.releaseRowDetailsAria", { version: rel().version })}
            onClick={() => setExpandedID(open() ? undefined : rel().id)}
          >
            {t("settingsOps.details")}
          </Button>
        </div>
        <Show when={open()}>
          <div class="grid min-w-0 gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5">
            {copyRow(
              rel().commitSHA,
              t("settingsOps.releaseRefVersionCommit", { version: rel().version }),
              rel().commitSHA.slice(0, 8),
            )}
            <p class="release-notes m-0 max-w-[72ch] whitespace-pre-wrap wrap-anywhere">
              {rel().notes || t("settingsOps.releaseNoNotes")}
            </p>
            {rel().failure && <p class={ERR}>{plainErrorMessage(rel().failure as string)}</p>}
            <For each={rel().artifacts} keyed={(a) => `${a.kind}:${a.name}:${a.digest}`}>
              {(a) => (
                <div class="grid min-w-0 gap-2">
                  <strong>
                    {t(ARTIFACT_KEYS[a().kind])} · {a().name}
                  </strong>
                  {copyRow(
                    a().kind === "file"
                      ? `${data().registryURL}/api/packages/${data().packageOwner}/generic/${a().name}/${rel().version}/${a().filename}`
                      : `${refBase()}/${data().packageOwner}/${a().name}@${a().digest}`,
                    t("settingsOps.releaseRefArtifactReference", { name: a().name }),
                  )}
                  {a().kind === "file" &&
                    copyRow(
                      a().digest,
                      t("settingsOps.releaseRefArtifactChecksum", { name: a().name }),
                    )}
                </div>
              )}
            </For>
            <div class={ACTIONS}>
              {extLink(rel().releaseURL, "settingsOps.releaseOpenInGit")}
              {extLink(rel().runURL, "settingsOps.releaseViewBuildLog")}
              <Show when={!["published", "failed"].includes(rel().state) && data().canPublish}>
                <Button
                  variant="quiet"
                  size="md"
                  disabled={action.busy()}
                  onClick={() =>
                    run(async () => {
                      await rpc.reconcileProjectRelease({
                        projectId: props.projectID,
                        id: rel().id,
                      });
                      return t("settingsOps.releaseOutcomeChecked");
                    })
                  }
                >
                  {t("settingsOps.releaseCheckOutcomeBtn")}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  disabled={action.busy()}
                  onClick={() => endRelease(rel().id)}
                >
                  {t("settingsOps.releaseEndAttemptBtn")}
                </Button>
              </Show>
            </div>
          </div>
        </Show>
      </li>
    );
  };

  const renderAccessCard = (data: Accessor<ReleaseSettingsView>) => (
    <SettingsCard
      title={t("settingsOps.releaseExternalAccessTitle")}
      description={t("settingsOps.releaseExternalAccessDesc")}
      actions={
        <Button
          variant="quiet"
          size="md"
          disabled={action.busy() || !data().configured}
          aria-expanded={createOpen() ? "true" : "false"}
          onClick={() => setCreateOpen((o) => !o)}
        >
          {t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
        </Button>
      }
    >
      <dl class={DL}>
        {factRow(
          "settingsOps.releaseFactRepository",
          copyRow(data().repositoryURL, t("settingsOps.releaseRefRepoUrl")),
        )}
        {factRow(
          "settingsOps.releaseFactRegistry",
          copyRow(
            `${data().registryURL}/${data().packageOwner}`,
            t("settingsOps.releaseRefRegistryUrl"),
          ),
        )}
      </dl>
      {!data().configured && (
        <p class={NOTE}>{t("settingsOps.releaseMachineAccessUnconfigured")}</p>
      )}
      <Show when={props.active && createOpen()}>
        <form
          class={PANEL}
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              const res = await rpc.createReleaseAccess({
                id: props.projectID,
                input: { commandID: crypto.randomUUID(), name: name(), scope: scope() },
              });
              setCredential({ ...res, revealed: false });
              setName("");
              setCreateOpen(false);
              return undefined;
            });
          }}
        >
          <fieldset
            class="m-0 grid min-w-0 gap-3 border-0 p-0"
            disabled={action.busy() || !data().configured}
          >
            <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
              <label class="grid min-w-0 gap-2">
                {t("settingsOps.releaseAccessNameLabel")}
                <Input
                  class="w-full placeholder:italic"
                  value={name()}
                  onValueChange={setName}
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
                  value={scope()}
                  options={[
                    { value: "git", label: t("settingsOps.releaseScopeOptionGit") },
                    { value: "packages", label: t("settingsOps.releaseScopeOptionPackages") },
                  ]}
                  onChange={(v) => setScope(v as "git" | "packages")}
                />
              </div>
            </div>
            <p class={NOTE}>
              {t(
                scope() === "git"
                  ? "settingsOps.releaseScopeGitHelp"
                  : "settingsOps.releaseScopePackagesHelp",
              )}
            </p>
          </fieldset>
          {formFooter(
            () => setCreateOpen(false),
            "settingsOps.releaseCreateAccessTitle",
            action.busy() || !data().configured || !name().trim(),
          )}
        </form>
      </Show>
      <Show
        when={data().access.length}
        fallback={<p class={NOTE}>{t("settingsOps.releaseNoExternalAccess")}</p>}
      >
        <ul class="release-list m-0 grid list-none p-0">
          <For each={data().access} keyed={(g) => g.id}>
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
                    disabled={action.busy()}
                    aria-label={t("settingsOps.releaseRotateGrantAria", { name: grant().name })}
                    onClick={() => rotateGrant(grant().id, grant().name)}
                  >
                    {t("settingsOps.releaseRotateBtn")}
                  </Button>
                  <Button
                    variant="danger"
                    size="md"
                    disabled={action.busy()}
                    aria-label={t("settingsOps.releaseRevokeGrantAria", { name: grant().name })}
                    onClick={() => revokeGrant(grant().id, grant().name)}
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

  return (
    <section
      class="release-settings grid min-w-0 gap-5 text-sm leading-[var(--leading-body)] max-[760px]:px-4"
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={action.busy() ? "true" : "false"}
    >
      <p class={[NOTE, "pt-1 text-xs"]}>{t("settingsOps.releaseIntro")}</p>
      <Show when={releases.error() && view()}>
        {retryAlert(t("settingsOps.releaseLoadErrorWithCached", { error: releases.error() }))}
      </Show>
      {action.error() && (
        <p role="alert" class={ERR}>
          {action.error()}
        </p>
      )}
      {action.notice() && <Feedback state="success" message={action.notice()} />}
      <Show
        when={view()}
        fallback={
          releases.error() ? (
            retryAlert(releases.error())
          ) : (
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsOps.releaseLoading")} />
          )
        }
      >
        {(data) => (
          <>
            {renderPublishCard(data)}
            <SettingsCard title={t("settingsOps.releaseHistoryTitle")}>
              <Show
                when={data().releases.length}
                fallback={<p class={NOTE}>{t("settingsOps.releaseHistoryEmpty")}</p>}
              >
                <ul class="release-list m-0 grid list-none p-0">
                  <For each={data().releases} keyed={(r) => r.id}>
                    {(rel) => renderReleaseRow(data, rel)}
                  </For>
                </ul>
              </Show>
            </SettingsCard>
            <Show when={data().canManageAccess}>{renderAccessCard(data)}</Show>
            <SettingsDialog
              open={props.active && Boolean(confirm())}
              title={confirm()?.title ?? ""}
              closeDisabled={action.busy()}
              onClose={() => setConfirm(undefined)}
              footer={
                <Show when={confirm()}>
                  {(spec) => (
                    <>
                      <Button
                        variant="quiet"
                        size="md"
                        disabled={action.busy()}
                        onClick={() => setConfirm(undefined)}
                      >
                        {spec().cancel}
                      </Button>
                      <Button
                        variant="danger"
                        size="md"
                        disabled={action.busy()}
                        onClick={() => spec().onConfirm()}
                      >
                        {spec().confirm}
                      </Button>
                    </>
                  )}
                </Show>
              }
            >
              <p class="m-0 max-w-[72ch]">{confirm()?.body ?? ""}</p>
            </SettingsDialog>
            <SettingsDialog
              open={props.active && Boolean(credential())}
              title={t("settingsOps.releaseSaveCredentialTitle")}
              onClose={() => setCredential(undefined)}
              footer={
                <Button variant="quiet" size="md" onClick={() => setCredential(undefined)}>
                  {t("settingsOps.releaseDismissCredentialBtn")}
                </Button>
              }
            >
              <Show when={credential()}>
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
                          onToggleReveal={() =>
                            setCredential((c) => (c ? { ...c, revealed: !c.revealed } : undefined))
                          }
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
