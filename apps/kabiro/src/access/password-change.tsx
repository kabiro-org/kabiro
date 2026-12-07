import { createSignal, Show } from "solid-js";
import {
  checkPasswordChange,
  passwordChangeMessage,
  passwordPolicy,
} from "#domain/identity/password-policy";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { changeOwnPassword } from "../server-functions/access";
import { serverCall } from "../server-functions/result";
import { Input } from "../ui/input";

export function PasswordChange(props: { fresh: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [done, setDone] = createSignal(false);
  const reasonID = "password-change-reason";
  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const input = {
      currentPassword: String(data.get("currentPassword") ?? ""),
      newPassword: String(data.get("newPassword") ?? ""),
      confirmPassword: String(data.get("confirmPassword") ?? ""),
    };
    setError("");
    setDone(false);
    const refusal = checkPasswordChange(input);
    if (refusal) {
      setError(passwordChangeMessage(refusal));
      return;
    }
    setBusy(true);
    try {
      await serverCall(changeOwnPassword({ data: [input] }));
      form.reset();
      setDone(true);
      setOpen(false);
    } catch (cause) {
      form.querySelector<HTMLInputElement>('input[name="currentPassword"]')?.select();
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.passwordChangeFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section class="settings-section" aria-label={t("settingsCore.passwordChangeTitle")}>
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
              {t("settingsCore.passwordChangeTitle")}
            </h3>
            <small>
              {t("settingsCore.passwordChangeHint", {
                min: passwordPolicy.minLength,
                max: passwordPolicy.maxLength,
              })}
            </small>
            <Show when={!props.fresh}>
              <small id={reasonID}>{t("settingsCore.passwordChangeReauthRequired")}</small>
            </Show>
          </div>
          <div class="settings-row-control">
            <Show when={!open()}>
              <button
                type="button"
                class="quiet-button"
                disabled={busy() || !props.fresh}
                aria-describedby={props.fresh ? undefined : reasonID}
                onClick={() => {
                  setError("");
                  setDone(false);
                  setOpen(true);
                }}
              >
                {t("settingsCore.passwordChangeTitle")}
              </button>
            </Show>
          </div>
        </div>
        <Show when={open()}>
          <form
            class="access-password-form grid gap-3! min-w-0 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-4"
            aria-label={t("settingsCore.passwordChangeTitle")}
            novalidate
            onSubmit={(event) => {
              event.preventDefault();
              if (props.fresh && !busy()) void submit(event.currentTarget);
            }}
          >
            <p class="m-0 text-xs text-ink-muted">
              {t("settingsCore.passwordChangeDialogSubtitle", {
                min: passwordPolicy.minLength,
                max: passwordPolicy.maxLength,
              })}
            </p>
            <label class="control-field">
              {t("settingsCore.passwordCurrentLabel")}
              <Input
                name="currentPassword"
                type="password"
                autocomplete="current-password"
                required
                maxlength={1024}
                disabled={busy()}
              />
            </label>
            <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
              <label class="control-field">
                {t("settingsCore.passwordNewLabel")}
                <Input
                  name="newPassword"
                  type="password"
                  autocomplete="new-password"
                  required
                  minlength={passwordPolicy.minLength}
                  maxlength={passwordPolicy.maxLength}
                  disabled={busy()}
                />
              </label>
              <label class="control-field">
                {t("settingsCore.passwordConfirmLabel")}
                <Input
                  name="confirmPassword"
                  type="password"
                  autocomplete="new-password"
                  required
                  minlength={passwordPolicy.minLength}
                  maxlength={passwordPolicy.maxLength}
                  disabled={busy()}
                />
              </label>
            </div>
            <Show when={error()}>
              <p role="alert" class="access-error mt-1 mb-0 mx-0 text-danger text-sm">
                {error()}
              </p>
            </Show>
            <div class="control-actions justify-end">
              <button
                type="button"
                class="quiet-button justify-self-start"
                disabled={busy()}
                onClick={() => setOpen(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                class="primary-button justify-self-start"
                disabled={busy() || !props.fresh}
              >
                {busy()
                  ? t("settingsCore.passwordChangingButton")
                  : t("settingsCore.passwordChangeTitle")}
              </button>
            </div>
          </form>
        </Show>
      </div>
      <Show when={done()}>
        <p role="status" class="model-settings-note">
          {t("settingsCore.passwordChangeDone")}
        </p>
      </Show>
    </section>
  );
}
