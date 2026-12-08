import { type Accessor, createEffect, createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project/release";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import { type TranslationKey, t } from "../../app/i18n/client";
import { CopyButton } from "../../app/ui/feedback";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  focusDecision,
  type ReleaseDialog,
  type ReleaseGrant,
  type ReleaseSettingsState,
} from "./settings-state";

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
        class="quiet-button flex-none ms-auto justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11 pointer-coarse:min-w-11"
      />
    </div>
  );
}

export function PublishConfirmation(props: {
  confirmation: Accessor<Extract<ReleaseDialog, { kind: "confirm-publish" }>>;
  busy: Accessor<boolean>;
  onConfirm: (pending: Extract<ReleaseDialog, { kind: "confirm-publish" }>) => void;
  onEdit: () => void;
}) {
  let heading: HTMLHeadingElement | undefined;
  createEffect(
    () => props.confirmation().commandID,
    () => {
      heading?.focus();
    },
  );
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={t("settingsOps.releaseConfirmPublishAria")}
    >
      <h4
        ref={heading}
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {t("settingsOps.releaseConfirmPublishTitle", { version: props.confirmation().version })}
      </h4>
      <dl class="release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1 max-[760px]:[&>dd+dt]:mt-2">
        <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
          {t("settingsOps.skillsImportExactCommit")}
        </dt>
        <dd class="m-0 min-w-0 wrap-anywhere">
          <ReleaseReference
            value={props.confirmation().commitSHA}
            label={t("settingsOps.releaseRefCommit")}
          />
        </dd>
        <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
          {t("settingsOps.releaseNotesLabel")}
        </dt>
        <dd class="release-notes m-0 min-w-0 whitespace-pre-wrap wrap-anywhere">
          {props.confirmation().notes || t("settingsOps.releaseNoNotes")}
        </dd>
      </dl>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseConfirmPublishWarning")}</p>
      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
        <button
          type="button"
          class="primary-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onConfirm(props.confirmation())}
        >
          {props.busy()
            ? t("settingsOps.releaseRequestingPublish")
            : t("settingsOps.releasePublishVersionBtn", {
                version: props.confirmation().version,
              })}
        </button>
        <button
          type="button"
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onEdit()}
        >
          {t("settingsOps.releaseEditVersionBtn")}
        </button>
      </div>
    </section>
  );
}

export function DangerConfirmation(props: {
  ariaLabel: string;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  busy: Accessor<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={props.ariaLabel}
    >
      <h4
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {props.title}
      </h4>
      <p class="m-0 max-w-[72ch]">{props.description}</p>
      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
        <button
          type="button"
          class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onConfirm()}
        >
          {props.confirmLabel}
        </button>
        <button
          type="button"
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onCancel()}
        >
          {props.cancelLabel}
        </button>
      </div>
    </section>
  );
}

function CredentialCard(props: {
  credential: Accessor<Extract<ReleaseDialog, { kind: "show-credential" }>>;
  onToggleReveal: () => void;
  onDismiss: () => void;
}) {
  let heading: HTMLHeadingElement | undefined;
  createEffect(
    () => true,
    () => {
      heading?.focus();
    },
  );
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={t("settingsOps.releaseNewCredentialAria")}
    >
      <h4
        ref={heading}
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {t("settingsOps.releaseSaveCredentialTitle")}
      </h4>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseSaveCredentialDesc")}</p>
      <div class="release-credential-field grid grid-cols-[minmax(0,1fr)_auto] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
        <label class="grid gap-3 min-w-0">
          {t("settingsOps.releaseUsernameLabel")}
          <Input
            class="w-full font-mono text-sm placeholder:italic"
            readonly
            value={props.credential().username}
            autocomplete="off"
            spellcheck={false}
          />
        </label>
        <CopyButton
          value={props.credential().username}
          label={t("common.copy")}
          accessibleLabel={t("settingsOps.releaseCopyUsernameAria")}
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
        />
      </div>
      <Show
        when={props.credential().token}
        fallback={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseTokenUnavailable")}</p>}
      >
        {(token) => (
          <div class="release-credential-field grid grid-cols-[minmax(0,1fr)_auto] items-end gap-y-3 gap-x-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
            <label class="grid gap-3 min-w-0">
              {t("settingsOps.releaseAccessTokenLabel")}
              <Input
                class="w-full font-mono text-sm placeholder:italic"
                readonly
                type={props.credential().revealed ? "text" : "password"}
                value={token()}
                autocomplete="off"
                spellcheck={false}
              />
            </label>
            <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
              <button
                type="button"
                class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                aria-pressed={props.credential().revealed ? "true" : "false"}
                onClick={() => props.onToggleReveal()}
              >
                {props.credential().revealed
                  ? t("settingsOps.releaseHideToken")
                  : t("settingsOps.releaseShowToken")}
              </button>
              <CopyButton
                value={token()}
                label={t("common.copy")}
                accessibleLabel={t("settingsOps.releaseCopyTokenAria")}
                class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
              />
            </div>
          </div>
        )}
      </Show>
      <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
        {t("settingsOps.releaseCredentialOperatorNote")}
      </p>
      <button
        type="button"
        class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
        onClick={() => props.onDismiss()}
      >
        {t("settingsOps.releaseDismissCredentialBtn")}
      </button>
    </section>
  );
}

const grantStateKeys: Record<ReleaseGrant["state"], TranslationKey> = {
  pending: "settingsOps.releaseGrantStatePending",
  active: "settingsOps.releaseGrantStateActive",
  revoking: "settingsOps.releaseGrantStateRevoking",
  revoked: "settingsOps.releaseGrantStateRevoked",
  uncertain: "settingsOps.releaseGrantStateUncertain",
};

export function ReleaseAccessPanel(props: {
  active: boolean;
  data: Accessor<ReleaseSettingsView>;
  state: ReleaseSettingsState;
}) {
  const [createOpen, setCreateOpen] = createSignal(false);
  const credential = (): Extract<ReleaseDialog, { kind: "show-credential" }> | undefined => {
    const current = props.state.dialog();
    return current.kind === "show-credential" ? current : undefined;
  };
  const rotationFor = (grantID: string) => {
    const current = props.state.dialog();
    return current.kind === "confirm-rotate" && current.grantID === grantID ? current : undefined;
  };
  const isRevoking = (grantID: string) => {
    const current = props.state.dialog();
    return current.kind === "confirm-revoke" && current.grantID === grantID;
  };

  createEffect(
    () => props.state.dialog().kind,
    (kind) => {
      if (kind === "show-credential") setCreateOpen(false);
    },
  );

  return (
    <section class="settings-section grid gap-4! min-w-0" aria-labelledby="release-access-heading">
      <div class="settings-section-header">
        <div>
          <h3 id="release-access-heading" class="m-0 text-md font-semibold tracking-[-0.01em]">
            {t("settingsOps.releaseExternalAccessTitle")}
          </h3>
          <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseExternalAccessDesc")}</p>
        </div>
        <div class="settings-section-actions">
          <button
            type="button"
            class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
            disabled={props.state.busy() || !props.data().configured}
            aria-expanded={createOpen() ? "true" : "false"}
            onClick={() => setCreateOpen((open) => !open)}
          >
            {createOpen() ? t("common.cancel") : t("settingsOps.releaseAddReadAccessBtn")}
          </button>
        </div>
      </div>
      <dl class="release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1 max-[760px]:[&>dd+dt]:mt-2">
        <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
          {t("settingsOps.releaseFactRepository")}
        </dt>
        <dd class="m-0 min-w-0 wrap-anywhere">
          <ReleaseReference
            value={props.data().repositoryURL}
            label={t("settingsOps.releaseRefRepoUrl")}
          />
        </dd>
        <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
          {t("settingsOps.releaseFactRegistry")}
        </dt>
        <dd class="m-0 min-w-0 wrap-anywhere">
          <ReleaseReference
            value={`${props.data().registryURL}/${props.data().packageOwner}`}
            label={t("settingsOps.releaseRefRegistryUrl")}
          />
        </dd>
      </dl>
      <FreshAuthentication active={props.active} />
      <Show when={!props.data().configured}>
        <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
          {t("settingsOps.releaseMachineAccessUnconfigured")}
        </p>
      </Show>
      <Show when={!createOpen() ? credential() : undefined}>
        {(value) => (
          <CredentialCard
            credential={value}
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
          when={props.data().access.length}
          fallback={
            <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
              {t("settingsOps.releaseNoExternalAccess")}
            </p>
          }
        >
          <ul class="release-list list-none p-0 m-0 grid">
            <For each={props.data().access} keyed={(grant) => grant.id}>
              {(grant) => (
                <li class="release-grant grid gap-3 py-4 border-b border-line-subtle min-w-0">
                  <div class="release-section-heading flex flex-wrap items-center justify-between gap-y-2 gap-x-4 min-w-0">
                    <div>
                      <strong>{grant().name}</strong>
                      <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
                        {grant().scope === "git"
                          ? t("settingsOps.releaseScopeGit")
                          : t("settingsOps.releaseScopePackages")}{" "}
                        · {t(grantStateKeys[grant().state])}
                      </p>
                    </div>
                    <Show when={grant().state !== "revoked"}>
                      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
                        <button
                          type="button"
                          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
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
                          class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
                          aria-label={t("settingsOps.releaseRevokeGrantAria", {
                            name: grant().name,
                          })}
                          disabled={props.state.busy()}
                          onClick={(event) => {
                            props.state.setDialog({
                              kind: "confirm-revoke",
                              grantID: grant().id,
                            });
                            focusDecision(event.currentTarget);
                          }}
                        >
                          {t("settingsOps.releaseRevokeBtn")}
                        </button>
                      </div>
                    </Show>
                  </div>
                  <Show when={rotationFor(grant().id)}>
                    {(pending) => (
                      <DangerConfirmation
                        ariaLabel={t("settingsOps.releaseRotateConfirmAria")}
                        title={t("settingsOps.releaseRotateConfirmTitle", {
                          name: grant().name,
                        })}
                        description={t("settingsOps.releaseRotateConfirmDesc")}
                        confirmLabel={t("settingsOps.releaseConfirmRotationBtn")}
                        cancelLabel={t("settingsOps.releaseKeepCredentialBtn")}
                        busy={props.state.busy}
                        onConfirm={() =>
                          props.state.confirmRotation(grant().id, pending().commandID)
                        }
                        onCancel={() => props.state.setDialog({ kind: "none" })}
                      />
                    )}
                  </Show>
                  <Show when={isRevoking(grant().id)}>
                    <DangerConfirmation
                      ariaLabel={t("settingsOps.releaseRevokeConfirmAria")}
                      title={t("settingsOps.releaseRevokeConfirmTitle", {
                        name: grant().name,
                      })}
                      description={t("settingsOps.releaseRevokeConfirmDesc")}
                      confirmLabel={t("settingsOps.releaseConfirmRevocationBtn")}
                      cancelLabel={t("settingsOps.releaseKeepAccessBtn")}
                      busy={props.state.busy}
                      onConfirm={() => props.state.confirmRevocation(grant().id)}
                      onCancel={() => props.state.setDialog({ kind: "none" })}
                    />
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <Show when={props.active && createOpen()}>
        <form
          class="grid gap-3! rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 min-w-0"
          onSubmit={(event) => {
            event.preventDefault();
            props.state.submitAccess();
          }}
        >
          <fieldset
            class="release-fields grid gap-3 min-w-0 p-0 m-0 border-0"
            disabled={props.state.busy() || !props.data().configured}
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
            <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
              {props.state.scope() === "git"
                ? t("settingsOps.releaseScopeGitHelp")
                : t("settingsOps.releaseScopePackagesHelp")}
            </p>
          </fieldset>
          <Show when={props.state.error()}>
            <p
              role="alert"
              class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
            >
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
              disabled={
                props.state.busy() || !props.data().configured || !props.state.name().trim()
              }
            >
              {t("settingsOps.releaseCreateAccessTitle")}
            </button>
          </div>
        </form>
      </Show>
    </section>
  );
}
