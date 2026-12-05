import { type Accessor, createEffect, createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project/release";
import { FreshAuthentication } from "../access/fresh-authentication";
import { type TranslationKey, t } from "../i18n/client";
import { ChoiceSelect } from "../ui/select";
import { SettingsDialog } from "../ui/settings-dialog";
import {
  CredentialCard,
  ReleaseReference,
  RevokeGrantConfirmation,
  RotateGrantConfirmation,
} from "./settings-dialogs";
import type { ReleaseSettingsState } from "./settings-state";
import { focusDecision, type ReleaseDialog, type ReleaseGrant } from "./settings-types";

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
            onClick={() => setCreateOpen(true)}
          >
            {t("settingsOps.releaseAddReadAccessBtn")}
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
                      <RotateGrantConfirmation
                        grantName={grant().name}
                        busy={props.state.busy}
                        onConfirm={() =>
                          props.state.confirmRotation(grant().id, pending().commandID)
                        }
                        onCancel={() => props.state.setDialog({ kind: "none" })}
                      />
                    )}
                  </Show>
                  <Show when={isRevoking(grant().id)}>
                    <RevokeGrantConfirmation
                      grantName={grant().name}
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

      <SettingsDialog
        open={props.active && createOpen()}
        title={t("settingsOps.releaseCreateAccessTitle")}
        subtitle={t("settingsOps.releaseCreateAccessSubtitle")}
        closeDisabled={props.state.busy()}
        onClose={() => setCreateOpen(false)}
      >
        <form
          class="grid gap-3! min-w-0"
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
              <label class="grid gap-3 min-w-0">
                {t("settingsOps.releaseAccessNameLabel")}
                <input
                  class="w-full placeholder:italic"
                  value={props.state.name()}
                  onInput={(event) => props.state.setName(event.currentTarget.value)}
                  maxlength={100}
                  required
                  placeholder={t("settingsOps.releaseAccessNamePlaceholder")}
                />
              </label>
              <div class="grid gap-3 min-w-0">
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
              class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
              disabled={props.state.busy()}
              onClick={() => setCreateOpen(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              class="primary-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
              disabled={
                props.state.busy() || !props.data().configured || !props.state.name().trim()
              }
            >
              {t("settingsOps.releaseCreateAccessTitle")}
            </button>
          </div>
        </form>
      </SettingsDialog>
    </section>
  );
}
