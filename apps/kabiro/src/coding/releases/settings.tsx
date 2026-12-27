import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { type ReleaseSettingsView, releaseVersion } from "#domain/project";
import { formatDate, type TranslationKey, t, tRich } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { CopyButton, Feedback } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";

type Release = ReleaseSettingsView["releases"][number];
type Confirm = { title: string; label: string; run(): void };
type Cred = { username: string; token: string | null };

const NOTE = "m-0 max-w-[72ch] text-ink-muted";
const ERR = "m-0 max-w-[72ch] text-danger";
const PANEL = "grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4 min-w-0";
const STATE_KEYS: Record<Release["state"], TranslationKey> = {
  running: "settingsOps.releaseStateRunning",
  published: "common.published",
  failed: "common.chatActivityFailed",
};
const BUMPS = [
  ["patch", "settingsOps.releaseBumpPatch"],
  ["minor", "settingsOps.releaseBumpMinor"],
  ["major", "settingsOps.releaseBumpMajor"],
] as const;

const Btn = (p: {
  label: string;
  onClick?: () => void;
  v?: "quiet" | "primary" | "danger";
  off?: boolean;
  submit?: boolean;
  pressed?: boolean;
}) => (
  <Button
    variant={p.v ?? "quiet"}
    size="md"
    type={p.submit ? "submit" : "button"}
    disabled={Boolean(p.off)}
    {...(p.pressed !== undefined ? { "aria-pressed": p.pressed ? "true" : "false" } : {})}
    {...(p.onClick ? { onClick: p.onClick } : {})}
  >
    {p.label}
  </Button>
);

const CopyRow = (p: { value: string; display?: string }) => (
  <div class="flex min-w-0 items-center gap-2">
    <code class="min-w-0 flex-1 truncate select-all font-mono text-sm tabular-nums" title={p.value}>
      {p.display ?? p.value}
    </code>
    <CopyButton
      value={p.value}
      label={t("common.copy")}
      iconOnly
      class="quiet-button ms-auto min-h-9 flex-none"
    />
  </div>
);

export function ReleaseSettings(props: { projectID: string; active: boolean }) {
  const scope = () => `${props.projectID}:${props.active}`;
  const [version, setVersion] = createSignal("");
  const [notes, setNotes] = createSignal("");
  const [publishOpen, setPublishOpen] = createSignal(false);
  const [accessOpen, setAccessOpen] = createSignal(false);
  const [grantName, setGrantName] = createSignal("");
  const [grantScope, setGrantScope] = createSignal<"git" | "packages">("git");
  const [expandedID, setExpandedID] = createSignal<string | undefined>();
  const [confirm, setConfirm] = createSignal<Confirm | undefined>();
  const [cred, setCred] = createSignal<Cred | undefined>();

  createChangeEffect(
    scope,
    () => {
      setConfirm(undefined);
      setCred(undefined);
      setVersion("");
      setNotes("");
      setPublishOpen(false);
      setAccessOpen(false);
      setExpandedID(undefined);
    },
    { defer: true },
  );

  const action = createSettingsAction({ fallbackError: t("common.unexpectedError"), scope });
  const releases = createAsyncRead({
    scope: () => (props.active && props.projectID ? props.projectID : undefined),
    readSource: (projectID) => ({ projectId: projectID, scope: "releases", resourceId: projectID }),
    fetch: (projectID, signal) => rpc.getProjectReleases(projectID, signal),
    fallbackError: t("settingsOps.releaseDetailsUnavailable"),
    formatError: () => t("settingsOps.releaseDetailsUnavailable"),
  });

  const run = (fn: () => Promise<string | undefined>) =>
    void action.run(fn, { isCurrent: () => props.active, notice: (m) => m });
  const ask = (title: string, label: string, fn: () => Promise<string | undefined>) =>
    setConfirm({
      title,
      label,
      run: () =>
        run(async () => {
          const msg = await fn();
          setConfirm(undefined);
          return msg;
        }),
    });

  const view = releases.data;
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
        !v.releases.some((r) => r.state === "running"),
    );
  });

  const submitPublish = (commitSHA: string | null) => {
    if (!commitSHA || !untrack(() => Boolean(publishReady() && version() && !versionErr()))) return;
    const [ver, relNotes] = [version(), notes()];
    ask(
      t("settingsOps.releaseConfirmPublishTitle", { version: ver }),
      t("settingsOps.releasePublishVersionBtn", { version: ver }),
      async () => {
        await rpc.publishProjectRelease({
          id: props.projectID,
          input: { version: ver, commitSHA, notes: relNotes },
        });
        setVersion("");
        setNotes("");
        setPublishOpen(false);
        return t("settingsOps.releasePublicationRequested");
      },
    );
  };

  return (
    <section
      class="grid min-w-0 gap-5 text-sm leading-[var(--leading-body)] max-[760px]:px-4"
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={action.busy() ? "true" : "false"}
    >
      <p class={[NOTE, "pt-1 text-xs"]}>{t("settingsOps.releaseIntro")}</p>
      {(action.error() || releases.error()) && (
        <div class="flex items-center gap-3" role="alert">
          <p class={ERR}>{action.error() || releases.error()}</p>
          {releases.error() && (
            <Btn label={t("common.retry")} onClick={() => void releases.reload()} />
          )}
        </div>
      )}
      {action.notice() && <Feedback state="success" message={action.notice()} />}
      <Show when={confirm()}>
        {(spec) => (
          <section class={`${PANEL} border-line-accent`} aria-label={spec().title}>
            <strong>{spec().title}</strong>
            <div class="control-actions">
              <Btn
                off={action.busy()}
                label={t("common.cancel")}
                onClick={() => setConfirm(undefined)}
              />
              <Btn
                v="danger"
                off={action.busy()}
                label={spec().label}
                onClick={() => spec().run()}
              />
            </div>
          </section>
        )}
      </Show>
      <Show when={cred()}>
        {(c) => (
          <section
            class={`${PANEL} border-line-accent`}
            aria-label={t("settingsOps.releaseSaveCredentialTitle")}
          >
            <div class="flex items-center justify-between gap-3">
              <strong>{t("settingsOps.releaseSaveCredentialTitle")}</strong>
              <Btn
                label={t("settingsOps.releaseDismissCredentialBtn")}
                onClick={() => setCred(undefined)}
              />
            </div>
            <CopyRow value={c().username} />
            {c().token ? (
              <CopyRow value={c().token as string} />
            ) : (
              <p class={NOTE}>{t("settingsOps.releaseTokenUnavailable")}</p>
            )}
          </section>
        )}
      </Show>
      <Show
        when={view()}
        fallback={
          !releases.error() && (
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsOps.releaseLoading")} />
          )
        }
      >
        {(data) => {
          const host = () => data().registryURL.replace(/^https?:\/\//, "");
          const contract = () => {
            const c = data().contract;
            return c
              ? [
                  t("settingsOps.releaseArtifactSource"),
                  ...c.images,
                  ...(c.chart ? [c.chart] : []),
                  ...c.files.map((f) => f.filename),
                ].join(" · ")
              : t("settingsOps.releasePublishesSourceOnly");
          };
          return (
            <>
              <SettingsCard
                title={t("settingsOps.releaseCurrentTitle")}
                actions={
                  data().canPublish && (
                    <Btn
                      v={publishOpen() ? "quiet" : "primary"}
                      off={action.busy()}
                      label={t(publishOpen() ? "common.cancel" : "settingsOps.releasePublishBtn")}
                      onClick={() => setPublishOpen((o) => !o)}
                    />
                  )
                }
              >
                <p class={NOTE}>
                  {tRich("settingsOps.releaseLastPublishedRich", {
                    version: (
                      <strong>{data().lastVersion ?? t("settingsOps.releaseNoReleasesYet")}</strong>
                    ),
                  })}
                </p>
                {data().candidateSHA ? (
                  <CopyRow value={data().candidateSHA as string} />
                ) : (
                  <p class={NOTE}>{t("settingsOps.releaseNoCandidate")}</p>
                )}
                <p class={NOTE}>{contract()}</p>
                {data().configurationError && (
                  <p role="alert" class={ERR}>
                    {data().configurationError}
                  </p>
                )}
                {data().contract && !data().configured && (
                  <p class={NOTE}>{t("settingsOps.releaseArtifactUnconfigured")}</p>
                )}
                {!data().canPublish && (
                  <p class={NOTE}>{t("settingsOps.releaseDeveloperRequired")}</p>
                )}
                {props.active && data().canPublish && publishOpen() && (
                  <form
                    class={PANEL}
                    onSubmit={(e) => {
                      e.preventDefault();
                      submitPublish(data().candidateSHA);
                    }}
                  >
                    <div class="flex flex-wrap items-end gap-3">
                      <label class="grid min-w-36 gap-1">
                        {t("common.version")}
                        <Input
                          value={version()}
                          onValueChange={setVersion}
                          placeholder={data().suggestions.patch}
                          required
                          autocomplete="off"
                          spellcheck={false}
                          disabled={action.busy()}
                        />
                      </label>
                      <For each={BUMPS}>
                        {(entry) => (
                          <Btn
                            pressed={version() === data().suggestions[entry[0]]}
                            label={t(entry[1], { version: data().suggestions[entry[0]] })}
                            onClick={() => setVersion(data().suggestions[entry[0]])}
                          />
                        )}
                      </For>
                    </div>
                    {versionErr() && <p class={ERR}>{versionErr()}</p>}
                    <label class="grid gap-1">
                      {t("settingsOps.releaseNotesLabel")}
                      <Textarea
                        class="w-full"
                        value={notes()}
                        maxlength={10_000}
                        rows={3}
                        disabled={action.busy()}
                        onValueChange={setNotes}
                      />
                    </label>
                    <Btn
                      submit
                      v="primary"
                      off={action.busy() || !publishReady() || !version() || Boolean(versionErr())}
                      label={t("settingsOps.releaseReviewPublishBtn")}
                    />
                  </form>
                )}
              </SettingsCard>
              <SettingsCard title={t("settingsOps.releaseHistoryTitle")}>
                <Show
                  when={data().releases.length}
                  fallback={<p class={NOTE}>{t("settingsOps.releaseHistoryEmpty")}</p>}
                >
                  <ul class="m-0 grid list-none p-0">
                    <For each={data().releases} keyed={(r) => r.id}>
                      {(rel) => {
                        const open = () => expandedID() === rel().id;
                        const ts = () => rel().publishedAt ?? rel().createdAt;
                        return (
                          <li class="grid min-w-0 gap-2 border-b border-line-subtle py-3">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <span class="flex flex-wrap items-baseline gap-3">
                                <strong class="tabular-nums">{rel().version}</strong>
                                <span
                                  class="data-[state=failed]:text-danger data-[state=published]:text-success"
                                  data-state={rel().state}
                                >
                                  {t(STATE_KEYS[rel().state])}
                                </span>
                                <time class="tabular-nums text-ink-muted" datetime={ts()}>
                                  {formatDate(ts(), {
                                    day: "numeric",
                                    month: "short",
                                    year: "numeric",
                                  })}
                                </time>
                              </span>
                              <Btn
                                label={t("settingsOps.details")}
                                onClick={() => setExpandedID(open() ? undefined : rel().id)}
                              />
                            </div>
                            {open() && (
                              <div class={PANEL}>
                                <CopyRow
                                  value={rel().commitSHA}
                                  display={rel().commitSHA.slice(0, 8)}
                                />
                                <p class="m-0 whitespace-pre-wrap">
                                  {rel().notes || t("settingsOps.releaseNoNotes")}
                                </p>
                                {rel().failure && (
                                  <p class={ERR}>{plainErrorMessage(rel().failure as string)}</p>
                                )}
                                <For
                                  each={rel().artifacts}
                                  keyed={(a) => `${a.kind}:${a.name}:${a.digest}`}
                                >
                                  {(a) => (
                                    <CopyRow
                                      value={
                                        a().kind === "file"
                                          ? `${data().registryURL}/api/packages/${data().packageOwner}/generic/${a().name}/${rel().version}/${a().filename}`
                                          : `${host()}/${data().packageOwner}/${a().name}@${a().digest}`
                                      }
                                      display={`${a().name} · ${a().digest.slice(0, 18)}`}
                                    />
                                  )}
                                </For>
                                <div class="flex flex-wrap items-center gap-3">
                                  {rel().releaseURL && (
                                    <a
                                      href={rel().releaseURL as string}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      {t("settingsOps.releaseOpenInGit")}
                                    </a>
                                  )}
                                  {rel().runURL && (
                                    <a
                                      href={rel().runURL as string}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      {t("settingsOps.releaseViewBuildLog")}
                                    </a>
                                  )}
                                  {rel().state === "running" && data().canPublish && (
                                    <Btn
                                      v="danger"
                                      off={action.busy()}
                                      label={t("settingsOps.releaseEndAttemptBtn")}
                                      onClick={() =>
                                        ask(
                                          t("settingsOps.releaseEndAttemptTitle"),
                                          t("settingsOps.releaseConfirmEndAttemptBtn"),
                                          () =>
                                            rpc
                                              .endProjectPublication({
                                                projectId: props.projectID,
                                                id: rel().id,
                                              })
                                              .then(() => undefined),
                                        )
                                      }
                                    />
                                  )}
                                </div>
                              </div>
                            )}
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
              </SettingsCard>
              {data().canManageAccess && (
                <SettingsCard
                  title={t("settingsOps.releaseExternalAccessTitle")}
                  description={t("settingsOps.releaseExternalAccessDesc")}
                  actions={
                    <Btn
                      off={action.busy() || !data().configured}
                      label={t(
                        accessOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn",
                      )}
                      onClick={() => setAccessOpen((o) => !o)}
                    />
                  }
                >
                  <CopyRow value={data().repositoryURL} />
                  <CopyRow value={`${data().registryURL}/${data().packageOwner}`} />
                  {!data().configured && (
                    <p class={NOTE}>{t("settingsOps.releaseMachineAccessUnconfigured")}</p>
                  )}
                  {props.active && accessOpen() && (
                    <form
                      class="flex flex-wrap items-end gap-2 rounded-sm border border-line-subtle bg-subpane p-3"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const input = { name: grantName(), scope: grantScope() };
                        run(async () => {
                          setCred(await rpc.createReleaseAccess({ id: props.projectID, input }));
                          setGrantName("");
                          setAccessOpen(false);
                          return undefined;
                        });
                      }}
                    >
                      <Input
                        class="min-w-40 flex-1"
                        value={grantName()}
                        onValueChange={setGrantName}
                        maxlength={100}
                        required
                        disabled={action.busy()}
                        placeholder={t("settingsOps.releaseAccessNamePlaceholder")}
                      />
                      <ChoiceSelect
                        aria-label={t("settingsOps.releaseReadScopeLabel")}
                        value={grantScope()}
                        options={[
                          { value: "git", label: t("settingsOps.releaseScopeOptionGit") },
                          { value: "packages", label: t("settingsOps.releaseScopeOptionPackages") },
                        ]}
                        onChange={(v) => setGrantScope(v as "git" | "packages")}
                      />
                      <Btn
                        submit
                        v="primary"
                        off={action.busy() || !data().configured || !grantName().trim()}
                        label={t("settingsOps.releaseCreateAccessTitle")}
                      />
                    </form>
                  )}
                  <Show
                    when={data().access.length}
                    fallback={<p class={NOTE}>{t("settingsOps.releaseNoExternalAccess")}</p>}
                  >
                    <ul class="m-0 grid list-none p-0">
                      <For each={data().access} keyed={(g) => g.id}>
                        {(g) => (
                          <li class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle py-2.5">
                            <span>
                              <strong>{g().name}</strong> ·{" "}
                              <span class="text-ink-muted">
                                {t(
                                  g().scope === "git"
                                    ? "settingsOps.releaseScopeGit"
                                    : "settingsOps.releaseScopePackages",
                                )}
                              </span>
                            </span>
                            <div class="flex gap-2">
                              <Btn
                                off={action.busy()}
                                label={t("settingsOps.releaseRotateBtn")}
                                onClick={() =>
                                  ask(
                                    t("settingsOps.releaseRotateConfirmTitle", { name: g().name }),
                                    t("settingsOps.releaseConfirmRotationBtn"),
                                    async () => {
                                      setCred(
                                        await rpc.rotateReleaseAccess({
                                          projectId: props.projectID,
                                          id: g().id,
                                        }),
                                      );
                                      return undefined;
                                    },
                                  )
                                }
                              />
                              <Btn
                                v="danger"
                                off={action.busy()}
                                label={t("settingsOps.releaseRevokeBtn")}
                                onClick={() =>
                                  ask(
                                    t("settingsOps.releaseRevokeConfirmTitle", { name: g().name }),
                                    t("settingsOps.releaseConfirmRevocationBtn"),
                                    () =>
                                      rpc
                                        .revokeReleaseAccess({
                                          projectId: props.projectID,
                                          id: g().id,
                                        })
                                        .then(() => undefined),
                                  )
                                }
                              />
                            </div>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </SettingsCard>
              )}
            </>
          );
        }}
      </Show>
    </section>
  );
}
