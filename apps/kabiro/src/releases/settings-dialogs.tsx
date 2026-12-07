import { type Accessor, createEffect, Show } from "solid-js";
import { t } from "../i18n/client";
import { CopyButton } from "../ui/feedback";
import { Input } from "../ui/input";
import type { ReleaseDialog } from "./settings-types";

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

export function EndAttemptConfirmation(props: {
  busy: Accessor<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={t("settingsOps.releaseEndAttemptAria")}
    >
      <h4
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {t("settingsOps.releaseEndAttemptTitle")}
      </h4>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseEndAttemptWarning")}</p>
      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
        <button
          type="button"
          class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onConfirm()}
        >
          {t("settingsOps.releaseConfirmEndAttemptBtn")}
        </button>
        <button
          type="button"
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onCancel()}
        >
          {t("settingsOps.releaseKeepAttemptBtn")}
        </button>
      </div>
    </section>
  );
}

export function CredentialCard(props: {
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

export function RotateGrantConfirmation(props: {
  grantName: string;
  busy: Accessor<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={t("settingsOps.releaseRotateConfirmAria")}
    >
      <h4
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {t("settingsOps.releaseRotateConfirmTitle", { name: props.grantName })}
      </h4>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseRotateConfirmDesc")}</p>
      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
        <button
          type="button"
          class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onConfirm()}
        >
          {t("settingsOps.releaseConfirmRotationBtn")}
        </button>
        <button
          type="button"
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onCancel()}
        >
          {t("settingsOps.releaseKeepCredentialBtn")}
        </button>
      </div>
    </section>
  );
}

export function RevokeGrantConfirmation(props: {
  grantName: string;
  busy: Accessor<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      class="release-confirmation grid gap-4 min-w-0 p-4 bg-input rounded-sm scroll-my-4"
      aria-label={t("settingsOps.releaseRevokeConfirmAria")}
    >
      <h4
        tabindex="-1"
        class="m-0 text-md focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
      >
        {t("settingsOps.releaseRevokeConfirmTitle", { name: props.grantName })}
      </h4>
      <p class="m-0 max-w-[72ch]">{t("settingsOps.releaseRevokeConfirmDesc")}</p>
      <div class="release-actions flex flex-wrap items-center gap-y-2 gap-x-3 min-w-0">
        <button
          type="button"
          class="danger-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onConfirm()}
        >
          {t("settingsOps.releaseConfirmRevocationBtn")}
        </button>
        <button
          type="button"
          class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
          disabled={props.busy()}
          onClick={() => props.onCancel()}
        >
          {t("settingsOps.releaseKeepAccessBtn")}
        </button>
      </div>
    </section>
  );
}
