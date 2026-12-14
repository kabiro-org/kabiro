import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { ReleaseSettingsView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { CopyButton } from "../../app/ui/feedback";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import { focusDecision, type ReleaseDialog, type ReleaseSettingsState } from "./settings-state";

const BTN = {
  quiet: "quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11",
  primary: "primary-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11",
  danger: "danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11",
} as const;
export const RELEASE_NOTE = "release-note m-0 max-w-[72ch] text-ink-muted font-normal";
export const RELEASE_ERR =
  "release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]";
export const RELEASE_ACTIONS =
  "release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0";
export const RELEASE_PANEL =
  "grid gap-3 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 min-w-0";

export function Btn(props: {
  variant?: keyof typeof BTN;
  disabled?: boolean;
  ariaLabel?: string;
  expanded?: boolean;
  pressed?: boolean;
  onClick: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
  children: JSX.Element;
}) {
  return (
    <button
      type="button"
      class={BTN[props.variant ?? "quiet"]}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
      aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
      onClick={(e) => props.onClick(e)}
    >
      {props.children}
    </button>
  );
}

export function FormActions(props: {
  busy: boolean;
  submitDisabled?: boolean;
  submitLabel: string;
  describedBy?: string | undefined;
  onCancel: () => void;
}) {
  return (
    <div class="control-actions">
      <button
        type="button"
        class="quiet-button justify-self-start min-h-9 cursor-pointer"
        disabled={props.busy}
        onClick={() => props.onCancel()}
      >
        {t("common.cancel")}
      </button>
      <button
        type="submit"
        class="primary-button justify-self-start min-h-9 cursor-pointer"
        disabled={props.busy || props.submitDisabled}
        aria-describedby={props.describedBy}
      >
        {props.submitLabel}
      </button>
    </div>
  );
}

export function SectionHeader(props: {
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

export function FactList(props: {
  rows: Array<{ label: string; ddClass?: string; value: JSX.Element }>;
}) {
  return (
    <dl class="release-facts grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-y-2 gap-x-4 m-0 max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:gap-1 max-[760px]:[&>dd+dt]:mt-2">
      <For each={props.rows} keyed={(row) => row.label}>
        {(row) => (
          <>
            <dt class="text-ink-muted! font-sans! text-sm! font-normal! normal-case! tracking-normal!">
              {row().label}
            </dt>
            <dd class={`m-0 min-w-0 wrap-anywhere${row().ddClass ? ` ${row().ddClass}` : ""}`}>
              {row().value}
            </dd>
          </>
        )}
      </For>
    </dl>
  );
}

export function RefRow(props: { value: string; label: string }) {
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
        class={`${BTN.quiet} flex-none ms-auto pointer-coarse:min-w-11`}
      />
    </div>
  );
}

function ConfirmShell(props: {
  ariaLabel: string;
  title: string;
  focusKey?: string | boolean | undefined;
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

export function ConfirmBox(props: {
  ariaLabel: string;
  title: string;
  focusKey?: string | boolean;
  variant: "primary" | "danger";
  confirmLabel: string;
  cancelLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: JSX.Element;
}) {
  return (
    <ConfirmShell ariaLabel={props.ariaLabel} title={props.title} focusKey={props.focusKey}>
      {props.children}
      <div class={RELEASE_ACTIONS}>
        <Btn variant={props.variant} disabled={props.busy} onClick={() => props.onConfirm()}>
          {props.confirmLabel}
        </Btn>
        <Btn disabled={props.busy} onClick={() => props.onCancel()}>
          {props.cancelLabel}
        </Btn>
      </div>
    </ConfirmShell>
  );
}

function CredentialField(props: {
  label: string;
  value: string;
  type?: "text" | "password";
  copyAria: string;
  extra?: JSX.Element;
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
      <div class={RELEASE_ACTIONS}>
        {props.extra}
        <CopyButton
          value={props.value}
          label={t("common.copy")}
          accessibleLabel={props.copyAria}
          class={BTN.quiet}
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
    <ConfirmShell
      ariaLabel={t("settingsOps.releaseNewCredentialAria")}
      title={t("settingsOps.releaseSaveCredentialTitle")}
      focusKey={true}
    >
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseSaveCredentialDesc")}</p>
      <CredentialField
        label={t("settingsOps.releaseUsernameLabel")}
        value={props.credential.username}
        copyAria={t("settingsOps.releaseCopyUsernameAria")}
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
            copyAria={t("settingsOps.releaseCopyTokenAria")}
            extra={
              <Btn pressed={props.credential.revealed} onClick={() => props.onToggleReveal()}>
                {t(
                  props.credential.revealed
                    ? "settingsOps.releaseHideToken"
                    : "settingsOps.releaseShowToken",
                )}
              </Btn>
            }
          />
        )}
      </Show>
      <p class={RELEASE_NOTE}>{t("settingsOps.releaseCredentialOperatorNote")}</p>
      <Btn onClick={() => props.onDismiss()}>{t("settingsOps.releaseDismissCredentialBtn")}</Btn>
    </ConfirmShell>
  );
}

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
    const c = props.state.dialog();
    return c.kind === "show-credential" ? c : undefined;
  };
  const grantDialog = (grantID: string) => {
    const c = props.state.dialog();
    return (c.kind === "confirm-rotate" || c.kind === "confirm-revoke") && c.grantID === grantID
      ? c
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
      <SectionHeader
        id="release-access-heading"
        title={t("settingsOps.releaseExternalAccessTitle")}
        subtitle={<p class="m-0 max-w-[72ch]">{t("settingsOps.releaseExternalAccessDesc")}</p>}
        actions={
          <Btn
            disabled={props.state.busy() || !props.data.configured}
            expanded={createOpen()}
            onClick={() => setCreateOpen((o) => !o)}
          >
            {t(createOpen() ? "common.cancel" : "settingsOps.releaseAddReadAccessBtn")}
          </Btn>
        }
      />
      <FactList
        rows={[
          {
            label: t("settingsOps.releaseFactRepository"),
            value: (
              <RefRow value={props.data.repositoryURL} label={t("settingsOps.releaseRefRepoUrl")} />
            ),
          },
          {
            label: t("settingsOps.releaseFactRegistry"),
            value: (
              <RefRow
                value={`${props.data.registryURL}/${props.data.packageOwner}`}
                label={t("settingsOps.releaseRefRegistryUrl")}
              />
            ),
          },
        ]}
      />
      <FreshAuthentication active={props.active} />
      <Show when={!props.data.configured}>
        <p class={RELEASE_NOTE}>{t("settingsOps.releaseMachineAccessUnconfigured")}</p>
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
          fallback={<p class={RELEASE_NOTE}>{t("settingsOps.releaseNoExternalAccess")}</p>}
        >
          <ul class="release-list list-none p-0 m-0 grid">
            <For each={props.data.access} keyed={(grant) => grant.id}>
              {(grant) => (
                <li class="release-grant grid gap-3 py-4 border-b border-line-subtle min-w-0">
                  <div class="release-section-heading flex flex-wrap items-center justify-between gap-y-2 gap-x-4 min-w-0">
                    <div>
                      <strong>{grant().name}</strong>
                      <p class={RELEASE_NOTE}>
                        {t(
                          grant().scope === "git"
                            ? "settingsOps.releaseScopeGit"
                            : "settingsOps.releaseScopePackages",
                        )}{" "}
                        · {t("common.stateActive")}
                      </p>
                    </div>
                    <div class={RELEASE_ACTIONS}>
                      <Btn
                        ariaLabel={t("settingsOps.releaseRotateGrantAria", {
                          name: grant().name,
                        })}
                        disabled={props.state.busy()}
                        onClick={(e) => {
                          props.state.setDialog({
                            kind: "confirm-rotate",
                            grantID: grant().id,
                            commandID: crypto.randomUUID(),
                          });
                          focusDecision(e.currentTarget);
                        }}
                      >
                        {t("settingsOps.releaseRotateBtn")}
                      </Btn>
                      <Btn
                        variant="danger"
                        ariaLabel={t("settingsOps.releaseRevokeGrantAria", {
                          name: grant().name,
                        })}
                        disabled={props.state.busy()}
                        onClick={(e) => {
                          props.state.setDialog({ kind: "confirm-revoke", grantID: grant().id });
                          focusDecision(e.currentTarget);
                        }}
                      >
                        {t("settingsOps.releaseRevokeBtn")}
                      </Btn>
                    </div>
                  </div>
                  <Show when={grantDialog(grant().id)}>
                    {(pending) => {
                      const keys = () => GRANT_CONFIRM_KEYS[pending().kind];
                      return (
                        <ConfirmBox
                          ariaLabel={t(keys().aria)}
                          title={t(keys().title, { name: grant().name })}
                          variant="danger"
                          confirmLabel={t(keys().confirm)}
                          cancelLabel={t(keys().cancel)}
                          busy={props.state.busy()}
                          onConfirm={() => {
                            const cur = pending();
                            if (cur.kind === "confirm-rotate")
                              props.state.confirmRotation(grant().id, cur.commandID);
                            else props.state.confirmRevocation(grant().id);
                          }}
                          onCancel={() => props.state.setDialog({ kind: "none" })}
                        >
                          <p class="m-0 max-w-[72ch]">{t(keys().desc)}</p>
                        </ConfirmBox>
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
          class={`${RELEASE_PANEL} gap-3!`}
          onSubmit={(e) => {
            e.preventDefault();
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
                  onValueChange={(v) => props.state.setName(v)}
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
                  onChange={(v) => props.state.setScope(v as "git" | "packages")}
                />
              </div>
            </div>
            <p class={RELEASE_NOTE}>
              {t(
                props.state.scope() === "git"
                  ? "settingsOps.releaseScopeGitHelp"
                  : "settingsOps.releaseScopePackagesHelp",
              )}
            </p>
          </fieldset>
          <Show when={props.state.error()}>
            <p role="alert" class={RELEASE_ERR}>
              {props.state.error()}
            </p>
          </Show>
          <FormActions
            busy={props.state.busy()}
            submitDisabled={!props.data.configured || !props.state.name().trim()}
            submitLabel={t("settingsOps.releaseCreateAccessTitle")}
            onCancel={() => setCreateOpen(false)}
          />
        </form>
      </Show>
    </section>
  );
}
