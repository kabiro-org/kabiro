import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { CopyButton } from "../../app/ui/feedback";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import {
  focusDecision,
  type ReleaseDialog,
  type ReleaseGrant,
  type ReleaseSettingsState,
} from "./settings-state";

export const RELEASE_BTN_QUIET =
  "quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11";
export const RELEASE_BTN_PRIMARY =
  "primary-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11";
export const RELEASE_BTN_DANGER =
  "danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11";
export const RELEASE_NOTE_CLASS = "release-note m-0 max-w-[72ch] text-ink-muted font-normal";
export const RELEASE_ERROR_CLASS =
  "release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]";
export const RELEASE_FACTS_CLASS =
  "release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1 max-[760px]:[&>dd+dt]:mt-2";
export const RELEASE_ACTIONS_CLASS =
  "release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0";
export const RELEASE_PANEL_CLASS =
  "grid gap-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 min-w-0";

export function ReleaseSectionHeader(props: {
  id: string;
  title: string;
  subtitle?: JSX.Element;
  actions?: JSX.Element;
}) {
  return (
    <div class="settings-section-header">
      <div>
        <h3 id={props.id} class="m-0 text-md font-semibold tracking-[-0.01em]">
          {props.title}
        </h3>
        {props.subtitle}
      </div>
      <Show when={props.actions}>
        <div class="settings-section-actions">{props.actions}</div>
      </Show>
    </div>
  );
}

export function ReleaseFactRow(props: { label: string; ddClass?: string; children: JSX.Element }) {
  return (
    <>
      <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
        {props.label}
      </dt>
      <dd class={`m-0 min-w-0 wrap-anywhere${props.ddClass ? ` ${props.ddClass}` : ""}`}>
        {props.children}
      </dd>
    </>
  );
}

export function ReleaseReference(props: { value: string; label: string }) {
  return (
    <div class="release-reference-row flex items-center gap-3 min-w-0">
      <code class="release-reference min-w-0 wrap-anywhere select-all font-mono text-sm">
        {props.value}
      </code>
      <CopyButton
        value={props.value}
        label={t("common.copy")}
        accessibleLabel={t("settingsOps.releaseCopyLabelAria", { label: props.label })}
        iconOnly={true}
        class={`${RELEASE_BTN_QUIET} flex-none ms-auto pointer-coarse:min-w-11`}
      />
    </div>
  );
}

function ReleaseConfirmationShell(props: {
  ariaLabel: string;
  title: string;
  focusKey?: string | boolean;
  children: JSX.Element;
}) {
  let heading: HTMLHeadingElement | undefined;
  createChangeEffect(
    () => props.focusKey ?? false,
    (key) => {
      if (key) heading?.focus();
    },
  );
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={props.ariaLabel}
    >
      <h4
        ref={heading}
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {props.title}
      </h4>
      {props.children}
    </section>
  );
}

export function PublishConfirmation(props: {
  confirmation: Extract<ReleaseDialog, { kind: "confirm-publish" }>;
  busy: boolean;
  onConfirm: (pending: Extract<ReleaseDialog, { kind: "confirm-publish" }>) => void;
  onEdit: () => void;
}) {
  return (
    <ReleaseConfirmationShell
      ariaLabel={t("settingsOps.releaseConfirmPublishAria")}
      title={t("settingsOps.releaseConfirmPublishTitle", { version: props.confirmation.version })}
      focusKey={props.confirmation.commandID}
    >
      <dl class={RELEASE_FACTS_CLASS}>
        <ReleaseFactRow label={t("settingsOps.skillsImportExactCommit")}>
          <ReleaseReference
            value={props.confirmation.commitSHA}
            label={t("settingsOps.releaseRefCommit")}
          />
        </ReleaseFactRow>
        <ReleaseFactRow
          label={t("settingsOps.releaseNotesLabel")}
          ddClass="release-notes whitespace-pre-wrap"
        >
          {props.confirmation.notes || t("settingsOps.releaseNoNotes")}
        </ReleaseFactRow>
      </dl>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseConfirmPublishWarning")}</p>
      <div class={RELEASE_ACTIONS_CLASS}>
        <button
          type="button"
          class={RELEASE_BTN_PRIMARY}
          disabled={props.busy}
          onClick={() => props.onConfirm(props.confirmation)}
        >
          {props.busy
            ? t("settingsOps.releaseRequestingPublish")
            : t("settingsOps.releasePublishVersionBtn", { version: props.confirmation.version })}
        </button>
        <button
          type="button"
          class={RELEASE_BTN_QUIET}
          disabled={props.busy}
          onClick={() => props.onEdit()}
        >
          {t("settingsOps.releaseEditVersionBtn")}
        </button>
      </div>
    </ReleaseConfirmationShell>
  );
}

export function DangerConfirmation(props: {
  ariaLabel: string;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ReleaseConfirmationShell ariaLabel={props.ariaLabel} title={props.title}>
      <p class="m-0 max-w-[72ch]">{props.description}</p>
      <div class={RELEASE_ACTIONS_CLASS}>
        <button
          type="button"
          class={RELEASE_BTN_DANGER}
          disabled={props.busy}
          onClick={() => props.onConfirm()}
        >
          {props.confirmLabel}
        </button>
        <button
          type="button"
          class={RELEASE_BTN_QUIET}
          disabled={props.busy}
          onClick={() => props.onCancel()}
        >
          {props.cancelLabel}
        </button>
      </div>
    </ReleaseConfirmationShell>
  );
}

function CredentialField(props: {
  label: string;
  value: string;
  type?: "text" | "password";
  copyAriaLabel: string;
  extraAction?: JSX.Element;
}) {
  return (
    <div class="release-credential-field grid grid-cols-[minmax(0,1fr)_auto] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
      <label class="grid gap-3 min-w-0">
        {props.label}
        <Input
          class="w-full font-mono text-sm placeholder:italic"
          readonly
          type={props.type}
          value={props.value}
          autocomplete="off"
          spellcheck={false}
        />
      </label>
      <div class={RELEASE_ACTIONS_CLASS}>
        {props.extraAction}
        <CopyButton
          value={props.value}
          label={t("common.copy")}
          accessibleLabel={props.copyAriaLabel}
          class={RELEASE_BTN_QUIET}
        />
      </div>
    </div>
  );
}

function CredentialCard(props: {
  credential: Extract<ReleaseDialog, { kind: "show-credential" }>;
  onToggleReveal: () => void;
  onDismiss: () => void;
}) {
  return (
    <ReleaseConfirmationShell
      ariaLabel={t("settingsOps.releaseNewCredentialAria")}
      title={t("settingsOps.releaseSaveCredentialTitle")}
      focusKey={true}
    >
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseSaveCredentialDesc")}</p>
      <CredentialField
        label={t("settingsOps.releaseUsernameLabel")}
        value={props.credential.username}
        copyAriaLabel={t("settingsOps.releaseCopyUsernameAria")}
      />
      <Show
        when={props.credential.token}
        fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseTokenUnavailable")}</p>}
      >
        {(token) => (
          <CredentialField
            label={t("settingsOps.releaseAccessTokenLabel")}
            value={token()}
            type={props.credential.revealed ? "text" : "password"}
            copyAriaLabel={t("settingsOps.releaseCopyTokenAria")}
            extraAction={
              <button
                type="button"
                class={RELEASE_BTN_QUIET}
                aria-pressed={props.credential.revealed ? "true" : "false"}
                onClick={() => props.onToggleReveal()}
              >
                {t(
                  props.credential.revealed
                    ? "settingsOps.releaseHideToken"
                    : "settingsOps.releaseShowToken",
                )}
              </button>
            }
          />
        )}
      </Show>
      <p class={RELEASE_NOTE_CLASS}>{t("settingsOps.releaseCredentialOperatorNote")}</p>
      <button type="button" class={RELEASE_BTN_QUIET} onClick={() => props.onDismiss()}>
        {t("settingsOps.releaseDismissCredentialBtn")}
      </button>
    </ReleaseConfirmationShell>
  );
}

const grantStateKeys: Record<ReleaseGrant["state"], TranslationKey> = {
  pending: "common.statePending",
  active: "common.stateActive",
  revoking: "settingsOps.releaseGrantStateRevoking",
  revoked: "settingsOps.releaseGrantStateRevoked",
  uncertain: "settingsOps.releaseGrantStateUncertain",
};

const GRANT_CONFIRM_KEYS = {
  "confirm-rotate": {
    aria: "settingsOps.releaseRotateConfirmAria",
    title: "settingsOps.releaseRotateConfirmTitle",
    desc: "settingsOps.releaseRotateConfirmDesc",
    confirm: "settingsOps.releaseConfirmRotationBtn",
    cancel: "settingsOps.releaseKeepCredentialBtn",
  },
  "confirm-revoke": {
    aria: "settingsOps.releaseRevokeConfirmAria",
    title: "settingsOps.releaseRevokeConfirmTitle",
    desc: "settingsOps.releaseRevokeConfirmDesc",
    confirm: "settingsOps.releaseConfirmRevocationBtn",
    cancel: "common.keepAccess",
  },
} as const satisfies Record<
  "confirm-rotate" | "confirm-revoke",
  Record<"aria" | "title" | "desc" | "confirm" | "cancel", TranslationKey>
>;

export function ReleaseAccessPanel(props: {
  active: boolean;
  data: ReleaseSettingsView;
  state: ReleaseSettingsState;
}) {
  const [createOpen, setCreateOpen] = createSignal(false);
  const credential = () => {
    const current = props.state.dialog();
    return current.kind === "show-credential" ? current : undefined;
  };
  const grantDialog = (grantID: string) => {
    const current = props.state.dialog();
    return (current.kind === "confirm-rotate" || current.kind === "confirm-revoke") &&
      current.grantID === grantID
      ? current
      : undefined;
  };

  createChangeEffect(
    () => props.state.dialog().kind,
    (kind) => {
      if (kind === "show-credential") setCreateOpen(false);
    },
  );

  return (
    <section class="settings-section grid gap-4! min-w-0" aria-labelledby="release-access-heading">
      <ReleaseSectionHeader
        id="release-access-heading"
        title={t("settingsOps.releaseExternalAccessTitle")}
        subtitle={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseExternalAccessDesc")}</p>}
        actions={
          <button
            type="button"
            class={RELEASE_BTN_QUIET}
            disabled={props.state.busy() || !props.data.configured}
            aria-expanded={createOpen() ? "true" : "false"}
            onClick={() => setCreateOpen((open) => !open)}
          >
            {t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
          </button>
        }
      />
      <dl class={RELEASE_FACTS_CLASS}>
        <ReleaseFactRow label={t("settingsOps.releaseFactRepository")}>
          <ReleaseReference
            value={props.data.repositoryURL}
            label={t("settingsOps.releaseRefRepoUrl")}
          />
        </ReleaseFactRow>
        <ReleaseFactRow label={t("settingsOps.releaseFactRegistry")}>
          <ReleaseReference
            value={`${props.data.registryURL}/${props.data.packageOwner}`}
            label={t("settingsOps.releaseRefRegistryUrl")}
          />
        </ReleaseFactRow>
      </dl>
      <FreshAuthentication active={props.active} />
      <Show when={!props.data.configured}>
        <p class={RELEASE_NOTE_CLASS}>{t("settingsOps.releaseMachineAccessUnconfigured")}</p>
      </Show>
      <Show when={!createOpen() ? credential() : undefined}>
        {(value) => (
          <CredentialCard
            credential={value()}
            onToggleReveal={() => props.state.toggleCredentialReveal()}
            onDismiss={() => props.state.setDialog({ kind: "none" })}
          />
        )}
      </Show>

      <section class="grid gap-4 min-w-0" aria-labelledby="release-readers-heading">
        <h4
          id="release-readers-heading"
          class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
        >
          {t("settingsOps.releaseReadCredentialsTitle")}
        </h4>
        <Show
          when={props.data.access.length}
          fallback={<p class={RELEASE_NOTE_CLASS}>{t("settingsOps.releaseNoExternalAccess")}</p>}
        >
          <ul class="release-list list-none p-0 m-0 grid">
            <For each={props.data.access} keyed={(grant) => grant.id}>
              {(grant) => (
                <li class="release-grant grid gap-3 py-4 border-b border-line-subtle min-w-0">
                  <div class="release-section-heading flex flex-wrap items-center justify-between gap-y-2 gap-x-4 min-w-0">
                    <div>
                      <strong>{grant().name}</strong>
                      <p class={RELEASE_NOTE_CLASS}>
                        {t(
                          grant().scope === "git"
                            ? "settingsOps.releaseScopeGit"
                            : "settingsOps.releaseScopePackages",
                        )}{" "}
                        · {t(grantStateKeys[grant().state])}
                      </p>
                    </div>
                    <Show when={grant().state !== "revoked"}>
                      <div class={RELEASE_ACTIONS_CLASS}>
                        <button
                          type="button"
                          class={RELEASE_BTN_QUIET}
                          aria-label={t("settingsOps.releaseRotateGrantAria", {
                            name: grant().name,
                          })}
                          disabled={props.state.busy()}
                          onClick={(event) => {
                            props.state.setDialog({
                              kind: "confirm-rotate",
                              grantID: grant().id,
                              commandID: crypto.randomUUID(),
                            });
                            focusDecision(event.currentTarget);
                          }}
                        >
                          {t("settingsOps.releaseRotateBtn")}
                        </button>
                        <button
                          type="button"
                          class={RELEASE_BTN_DANGER}
                          aria-label={t("settingsOps.releaseRevokeGrantAria", {
                            name: grant().name,
                          })}
                          disabled={props.state.busy()}
                          onClick={(event) => {
                            props.state.setDialog({ kind: "confirm-revoke", grantID: grant().id });
                            focusDecision(event.currentTarget);
                          }}
                        >
                          {t("settingsOps.releaseRevokeBtn")}
                        </button>
                      </div>
                    </Show>
                  </div>
                  <Show when={grantDialog(grant().id)}>
                    {(pending) => {
                      const keys = () => GRANT_CONFIRM_KEYS[pending().kind];
                      return (
                        <DangerConfirmation
                          ariaLabel={t(keys().aria)}
                          title={t(keys().title, { name: grant().name })}
                          description={t(keys().desc)}
                          confirmLabel={t(keys().confirm)}
                          cancelLabel={t(keys().cancel)}
                          busy={props.state.busy()}
                          onConfirm={() => {
                            const current = pending();
                            if (current.kind === "confirm-rotate")
                              props.state.confirmRotation(grant().id, current.commandID);
                            else props.state.confirmRevocation(grant().id);
                          }}
                          onCancel={() => props.state.setDialog({ kind: "none" })}
                        />
                      );
                    }}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <Show when={props.active && createOpen()}>
        <form
          class={`${RELEASE_PANEL_CLASS} gap-3!`}
          onSubmit={(event) => {
            event.preventDefault();
            props.state.submitAccess();
          }}
        >
          <fieldset
            class="release-fields grid gap-3 min-w-0 p-0 m-0 border-0"
            disabled={props.state.busy() || !props.data.configured}
          >
            <div class="release-access-fields grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
              <label class="grid gap-2 min-w-0">
                {t("settingsOps.releaseAccessNameLabel")}
                <Input
                  class="w-full placeholder:italic"
                  value={props.state.name()}
                  onValueChange={(value) => props.state.setName(value)}
                  maxlength={100}
                  required
                  placeholder={t("settingsOps.releaseAccessNamePlaceholder")}
                />
              </label>
              <div class="grid gap-2 min-w-0">
                <span class="text-sm font-medium">{t("settingsOps.releaseReadScopeLabel")}</span>
                <ChoiceSelect
                  class="w-full"
                  aria-label={t("settingsOps.releaseReadScopeLabel")}
                  value={props.state.scope()}
                  options={[
                    { value: "git", label: t("settingsOps.releaseScopeOptionGit") },
                    { value: "packages", label: t("settingsOps.releaseScopeOptionPackages") },
                  ]}
                  onChange={(value) => props.state.setScope(value as "git" | "packages")}
                />
              </div>
            </div>
            <p class={RELEASE_NOTE_CLASS}>
              {t(
                props.state.scope() === "git"
                  ? "settingsOps.releaseScopeGitHelp"
                  : "settingsOps.releaseScopePackagesHelp",
              )}
            </p>
          </fieldset>
          <Show when={props.state.error()}>
            <p role="alert" class={RELEASE_ERROR_CLASS}>
              {props.state.error()}
            </p>
          </Show>
          <div class="control-actions">
            <button
              type="button"
              class="quiet-button justify-self-start min-h-9 cursor-pointer"
              disabled={props.state.busy()}
              onClick={() => setCreateOpen(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              class="primary-button justify-self-start min-h-9 cursor-pointer"
              disabled={props.state.busy() || !props.data.configured || !props.state.name().trim()}
            >
              {t("settingsOps.releaseCreateAccessTitle")}
            </button>
          </div>
        </form>
      </Show>
    </section>
  );
}
