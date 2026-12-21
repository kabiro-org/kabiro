import { createMemo, createSignal, For, Show, untrack } from "solid-js";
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
  onConfirm: () => void;
};
type CredentialModal = { username: string; token: string | null; revealed: boolean };

const BTN = "justify-self-start min-h-9 cursor-pointer";
const NOTE = "release-note m-0 max-w-[72ch] text-ink-muted font-normal";
const ERR =
  "release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]";
const DL =
  "release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1";
const DT = "text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!";
const DD = "m-0 min-w-0 wrap-anywhere";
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
      class={`quiet-button ${BTN} ms-auto flex-none`}
    />
  </div>
);

const RelBtn = (p: {
  variant?: "primary" | "quiet" | "danger";
  type?: "button" | "submit";
  disabled?: boolean;
  expanded?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
  label: string;
}) => (
  <Button
    variant={p.variant ?? "quiet"}
    size="md"
    type={p.type ?? "button"}
    class={BTN}
    {...(p.disabled !== undefined ? { disabled: p.disabled } : {})}
    {...(p.expanded !== undefined ? { "aria-expanded": p.expanded ? "true" : "false" } : {})}
    {...(p.ariaLabel !== undefined ? { "aria-label": p.ariaLabel } : {})}
    {...(p.onClick ? { onClick: p.onClick } : {})}
  >
    {p.label}
  </Button>
);

function renderArtifacts(data: ReleaseSettingsView, rel: Release) {
  const refBase = data.registryURL.replace(/^https?:\/\//, "");
  return (
    <For each={rel.artifacts} keyed={(a) => `${a.kind}:${a.name}:${a.digest}`}>
      {(a) => (
        <div class="grid min-w-0 gap-2">
          <strong>
            {t(ARTIFACT_KEYS[a().kind])} · {a().name}
          </strong>
          {copyRow(
            a().kind === "file"
              ? `${data.registryURL}/api/packages/${data.packageOwner}/generic/${a().name}/${rel.version}/${a().filename}`
              : `${refBase}/${data.packageOwner}/${a().name}@${a().digest}`,
            t("settingsOps.releaseRefArtifactReference", { name: a().name }),
          )}
          {a().kind === "file" &&
            copyRow(a().digest, t("settingsOps.releaseRefArtifactChecksum", { name: a().name }))}
        </div>
      )}
    </For>
  );
}

export function ReleaseSettings(props: {
  projectID: string;
  active: boolean;
  refreshTick?: number | undefined;
}) {
  const resetText = () => {
    void props.projectID;
    return "";
  };
  const resetModal = () => {
    void props.projectID;
    void props.active;
    return undefined;
  };
  const [version, setVersion] = createSignal(resetText);
  const [notes, setNotes] = createSignal(resetText);
  const [name, setName] = createSignal(resetText);
  const [scope, setScope] = createSignal<"git" | "packages">("git");
  const [publishOpen, setPublishOpen] = createSignal(false);
  const [createOpen, setCreateOpen] = createSignal(false);
  const [expandedID, setExpandedID] = createSignal<string | undefined>();
  const [confirm, setConfirm] = createSignal<ConfirmSpec | undefined>(resetModal);
  const [credential, setCredential] = createSignal<CredentialModal | undefined>(resetModal);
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
    const startScope = untrack(queryScope);
    const isCurrent = () => !action.disposed() && untrack(queryScope) === startScope;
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
  const ask = (spec: Omit<ConfirmSpec, "onConfirm">, execute: () => Promise<string | undefined>) =>
    setConfirm({
      ...spec,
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

  const requestPublish = (commitSHA: string) => {
    if (!untrack(() => Boolean(publishReady() && version() && !versionErr()))) return;
    const [ver, relNotes, commandID] = [version(), notes(), crypto.randomUUID()];
    ask(
      {
        title: t("settingsOps.releaseConfirmPublishTitle", { version: ver }),
        body: t("settingsOps.releaseConfirmPublishWarning"),
        cancel: t("settingsOps.releaseEditVersionBtn"),
        confirm: t("settingsOps.releasePublishVersionBtn", { version: ver }),
      },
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

  const retryAlert = (message: string) => (
    <div class="flex flex-wrap items-center gap-3" role="alert">
      <p class={ERR}>{message}</p>
      <RelBtn onClick={() => void releases.reload()} label={t("common.retry")} />
    </div>
  );

  const renderPublishCard = (data: () => ReleaseSettingsView) => (
    <SettingsCard
      title={t("settingsOps.releaseCurrentTitle")}
      actions={
        data().canPublish && (
          <RelBtn
            variant={publishOpen() ? "quiet" : "primary"}
            disabled={action.busy()}
            expanded={publishOpen()}
            onClick={() => setPublishOpen((o) => !o)}
            label={t(publishOpen() ? "common.cancel" : "settingsOps.releasePublishBtn")}
          />
        )
      }
    >
      <p class={NOTE}>
        {tRich("settingsOps.releaseLastPublishedRich", {
          version: <strong>{data().lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>,
        })}
      </p>
      <dl class={DL}>
        <dt class={DT}>{t("settingsOps.releaseFactFromStaging")}</dt>
        <dd class={DD}>
          <Show
            when={data().candidateSHA}
            fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseNoCandidate")}</p>}
          >
            {(sha) => copyRow(sha(), t("settingsOps.releaseRefDeliveredCommit"))}
          </Show>
        </dd>
        <dt class={DT}>{t("settingsOps.releaseFactPublishes")}</dt>
        <dd class={DD}>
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
          </Show>
        </dd>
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
            if (data().candidateSHA) requestPublish(data().candidateSHA as string);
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
                    <button
                      type="button"
                      class="quiet-button min-h-9 cursor-pointer tabular-nums aria-[pressed=true]:border-line-accent aria-[pressed=true]:bg-accent-strong"
                      aria-pressed={version() === data().suggestions[kind] ? "true" : "false"}
                      onClick={() => setVersion(data().suggestions[kind])}
                    >
                      {t(BUMP_KEYS[kind], { version: data().suggestions[kind] })}
                    </button>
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
          <div class="control-actions">
            <RelBtn
              disabled={action.busy()}
              onClick={() => setPublishOpen(false)}
              label={t("common.cancel")}
            />
            <RelBtn
              type="submit"
              variant="primary"
              disabled={action.busy() || !publishReady() || !version() || Boolean(versionErr())}
              label={t("settingsOps.releaseReviewPublishBtn")}
            />
          </div>
        </form>
      </Show>
    </SettingsCard>
  );

  const renderReleaseRow = (data: ReleaseSettingsView, rel: () => Release) => {
    const open = () => expandedID() === rel().id;
    const ts = () => rel().publishedAt ?? rel().createdAt;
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
          <RelBtn
            expanded={open()}
            ariaLabel={t("settingsOps.releaseRowDetailsAria", { version: rel().version })}
            onClick={() => setExpandedID(open() ? undefined : rel().id)}
            label={t("settingsOps.details")}
          />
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
            {renderArtifacts(data, rel())}
            <div class={ACTIONS}>
              <Show when={rel().releaseURL}>
                {(url) => (
                  <a href={url()} target="_blank" rel="noreferrer" class={LINK}>
                    {t("settingsOps.releaseOpenInGit")}
                  </a>
                )}
              </Show>
              <Show when={rel().runURL}>
                {(url) => (
                  <a href={url()} target="_blank" rel="noreferrer" class={LINK}>
                    {t("settingsOps.releaseViewBuildLog")}
                  </a>
                )}
              </Show>
              <Show when={!["published", "failed"].includes(rel().state) && data.canPublish}>
                <RelBtn
                  disabled={action.busy()}
                  label={t("settingsOps.releaseCheckOutcomeBtn")}
                  onClick={() =>
                    run(async () => {
                      await rpc.reconcileProjectRelease({
                        projectId: props.projectID,
                        id: rel().id,
                      });
                      return t("settingsOps.releaseOutcomeChecked");
                    })
                  }
                />
                <RelBtn
                  variant="danger"
                  disabled={action.busy()}
                  label={t("settingsOps.releaseEndAttemptBtn")}
                  onClick={() =>
                    ask(
                      {
                        title: t("settingsOps.releaseEndAttemptTitle"),
                        body: t("settingsOps.releaseEndAttemptWarning"),
                        cancel: t("settingsOps.releaseKeepAttemptBtn"),
                        confirm: t("settingsOps.releaseConfirmEndAttemptBtn"),
                      },
                      async () => {
                        await rpc.endProjectPublication({
                          projectId: props.projectID,
                          id: rel().id,
                        });
                        return undefined;
                      },
                    )
                  }
                />
              </Show>
            </div>
          </div>
        </Show>
      </li>
    );
  };

  const renderAccessCard = (data: () => ReleaseSettingsView) => (
    <SettingsCard
      title={t("settingsOps.releaseExternalAccessTitle")}
      description={t("settingsOps.releaseExternalAccessDesc")}
      actions={
        <RelBtn
          disabled={action.busy() || !data().configured}
          expanded={createOpen()}
          onClick={() => setCreateOpen((o) => !o)}
          label={t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
        />
      }
    >
      <dl class={DL}>
        <dt class={DT}>{t("settingsOps.releaseFactRepository")}</dt>
        <dd class={DD}>{copyRow(data().repositoryURL, t("settingsOps.releaseRefRepoUrl"))}</dd>
        <dt class={DT}>{t("settingsOps.releaseFactRegistry")}</dt>
        <dd class={DD}>
          {copyRow(
            `${data().registryURL}/${data().packageOwner}`,
            t("settingsOps.releaseRefRegistryUrl"),
          )}
        </dd>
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
          <div class="control-actions">
            <RelBtn
              disabled={action.busy()}
              onClick={() => setCreateOpen(false)}
              label={t("common.cancel")}
            />
            <RelBtn
              type="submit"
              variant="primary"
              disabled={action.busy() || !data().configured || !name().trim()}
              label={t("settingsOps.releaseCreateAccessTitle")}
            />
          </div>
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
                  <RelBtn
                    disabled={action.busy()}
                    ariaLabel={t("settingsOps.releaseRotateGrantAria", { name: grant().name })}
                    label={t("settingsOps.releaseRotateBtn")}
                    onClick={() => {
                      const [id, grantName, commandID] = [
                        grant().id,
                        grant().name,
                        crypto.randomUUID(),
                      ];
                      ask(
                        {
                          title: t("settingsOps.releaseRotateConfirmTitle", { name: grantName }),
                          body: t("settingsOps.releaseRotateConfirmDesc"),
                          cancel: t("settingsOps.releaseKeepCredentialBtn"),
                          confirm: t("settingsOps.releaseConfirmRotationBtn"),
                        },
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
                    }}
                  />
                  <RelBtn
                    variant="danger"
                    disabled={action.busy()}
                    ariaLabel={t("settingsOps.releaseRevokeGrantAria", { name: grant().name })}
                    label={t("settingsOps.releaseRevokeBtn")}
                    onClick={() => {
                      const [id, grantName] = [grant().id, grant().name];
                      ask(
                        {
                          title: t("settingsOps.releaseRevokeConfirmTitle", { name: grantName }),
                          body: t("settingsOps.releaseRevokeConfirmDesc"),
                          cancel: t("common.keepAccess"),
                          confirm: t("settingsOps.releaseConfirmRevocationBtn"),
                        },
                        async () => {
                          await rpc.revokeReleaseAccess({ projectId: props.projectID, id });
                          return undefined;
                        },
                      );
                    }}
                  />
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
                    {(rel) => renderReleaseRow(data(), rel)}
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
