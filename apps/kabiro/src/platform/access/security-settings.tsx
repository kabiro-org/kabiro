import type { JSX } from "@solidjs/web";
import { createSignal, createStore, For, Show } from "solid-js";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import type { UserSSHKeyView } from "#domain/workspace";
import {
  isLocalePreference,
  localePreference,
  setLocalePreference,
  t,
} from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsCardSkeleton,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { createSettingsAction } from "../../shared/settings-action";
import {
  addSSHKey,
  changeOwnPassword,
  createAccessToken,
  endOwnSessions,
  getPasswordChangeState,
  getSecurityPolicy,
  listAccessTokens,
  listSSHKeys,
  removeSSHKey,
  revokeAccessToken,
} from "../server-functions/platform";
import { ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

const FIELD_CLS = "gap-1 text-xs font-medium text-ink";

const FormBar = (p: {
  busy: boolean;
  canSubmit?: boolean;
  label: string;
  onCancel: () => void;
}) => (
  <div class="flex flex-wrap items-center justify-end gap-2">
    <button type="button" class="quiet-button" disabled={p.busy} onClick={p.onCancel}>
      {t("common.cancel")}
    </button>
    <button type="submit" class="primary-button" disabled={p.busy || p.canSubmit === false}>
      {p.label}
    </button>
  </div>
);

function CredentialCard<T extends { id: string }>(props: {
  userKey: string;
  copy: readonly [title: string, desc: string, add: string, empty: string];
  submitLabel: (busy: boolean) => string;
  errors: readonly [load: string, save: string, remove: string];
  canSubmit: boolean;
  load: (opts: { signal?: AbortSignal }) => Promise<T[]>;
  create: () => Promise<T>;
  remove: (id: string) => Promise<unknown>;
  reset: () => void;
  banner?: JSX.Element;
  fields: (busy: () => boolean) => JSX.Element;
  summary: (item: () => T) => JSX.Element;
}) {
  const [adding, setAdding] = createSignal(false);
  const action = createSettingsAction();
  const query = createAsyncRead<T[], string>({
    scope: () => props.userKey,
    fetch: (_s, signal) => props.load(signal ? { signal } : {}),
    fallbackError: props.errors[0],
  });
  const items = () => query.data() ?? [];
  const error = () => action.error() || query.error();

  return (
    <SettingsCard
      title={props.copy[0]}
      description={props.copy[1]}
      actions={
        <Show when={!adding()}>
          <button
            type="button"
            class="quiet-button"
            disabled={action.busy()}
            onClick={() => {
              action.reset();
              setAdding(true);
            }}
          >
            {props.copy[2]}
          </button>
        </Show>
      }
    >
      <div class="grid gap-3">
        <Show when={error()}>
          <div class="flex flex-wrap items-center gap-3" role="alert">
            <p class="m-0 text-xs text-danger">{error()}</p>
            <Show when={query.error()}>
              <button
                type="button"
                class="quiet-button text-xs"
                onClick={() => void query.reload()}
              >
                {t("common.retry")}
              </button>
            </Show>
          </div>
        </Show>
        {props.banner}
        <Show when={adding()}>
          <form
            class="grid gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!props.canSubmit) return;
              void action.run(
                async () => {
                  query.mutate([await props.create(), ...items()]);
                  props.reset();
                  setAdding(false);
                },
                { fallbackError: props.errors[1] },
              );
            }}
          >
            {props.fields(action.busy)}
            <FormBar
              busy={action.busy()}
              canSubmit={props.canSubmit}
              label={props.submitLabel(action.busy())}
              onCancel={() => {
                setAdding(false);
                props.reset();
                action.reset();
              }}
            />
          </form>
        </Show>
        <Show
          when={!query.loading() || items().length > 0}
          fallback={<SettingsCardSkeleton rows={2} label={t("common.loading")} />}
        >
          <Show
            when={items().length > 0}
            fallback={
              <Show when={query.data() !== undefined}>
                <p class="model-settings-note m-0">{props.copy[3]}</p>
              </Show>
            }
          >
            <ul class="m-0 grid list-none divide-y divide-line-subtle border-y border-line-subtle p-0">
              <For each={items()} keyed={(item) => item.id}>
                {(item) => (
                  <li class="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 transition-colors hover:bg-row-hover">
                    {props.summary(item)}
                    <button
                      type="button"
                      class="quiet-button text-xs"
                      disabled={action.busy()}
                      onClick={() =>
                        void action.run(
                          async () => {
                            await props.remove(item().id);
                            query.mutate(items().filter((entry) => entry.id !== item().id));
                          },
                          { fallbackError: props.errors[2] },
                        )
                      }
                    >
                      {t("common.remove")}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </div>
    </SettingsCard>
  );
}

function PasswordChange() {
  const [open, setOpen] = createSignal(false);
  const save = createSettingsAction({ fallbackError: t("settingsCore.passwordChangeFailed") });
  const policyVars = { min: passwordPolicy.minLength, max: passwordPolicy.maxLength };
  const title = () => t("settingsCore.passwordChangeTitle");
  const pw = (
    id: string,
    name: string,
    label: string,
    ac: "current-password" | "new-password",
    bounded = false,
  ) => (
    <SettingsField for={id} label={label}>
      <Input
        id={id}
        name={name}
        type="password"
        autocomplete={ac}
        required
        minlength={bounded ? passwordPolicy.minLength : undefined}
        maxlength={bounded ? passwordPolicy.maxLength : 1024}
        disabled={save.busy()}
      />
    </SettingsField>
  );

  return (
    <SettingsCard
      ariaLabel={title()}
      title={title()}
      description={t("settingsCore.passwordChangeHint", policyVars)}
      actions={
        <Show when={!open()}>
          <button
            type="button"
            class="quiet-button"
            disabled={save.busy()}
            onClick={() => {
              save.reset();
              setOpen(true);
            }}
          >
            {title()}
          </button>
        </Show>
      }
    >
      <Show when={open()}>
        <form
          class="access-password-form grid gap-3! min-w-0 rounded-sm border border-line-subtle bg-subpane p-4"
          aria-label={title()}
          novalidate
          onSubmit={(e) => {
            e.preventDefault();
            if (save.busy()) return;
            const form = e.currentTarget;
            const fd = new FormData(form);
            const input = {
              currentPassword: String(fd.get("currentPassword") ?? ""),
              newPassword: String(fd.get("newPassword") ?? ""),
              confirmPassword: String(fd.get("confirmPassword") ?? ""),
            };
            const refusal = checkPasswordChange(input);
            if (refusal) return save.setError(passwordChangeMessage(refusal));
            void save.run(
              async () => {
                await changeOwnPassword({ data: input });
                if (save.disposed()) return;
                form.reset();
                setOpen(false);
              },
              {
                notice: t("settingsCore.passwordChangeDone"),
                onError: () =>
                  form.querySelector<HTMLInputElement>('input[name="currentPassword"]')?.select(),
              },
            );
          }}
        >
          <p class="m-0 text-xs text-ink-muted">
            {t("settingsCore.passwordChangeDialogSubtitle", policyVars)}
          </p>
          {pw(
            "password-current",
            "currentPassword",
            t("settingsCore.passwordCurrentLabel"),
            "current-password",
          )}
          <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
            {pw(
              "password-newPassword",
              "newPassword",
              t("settingsCore.passwordNewLabel"),
              "new-password",
              true,
            )}
            {pw(
              "password-confirmPassword",
              "confirmPassword",
              t("settingsCore.passwordConfirmLabel"),
              "new-password",
              true,
            )}
          </div>
          <Show when={save.error()}>
            <p role="alert" class="access-error mt-1 mb-0 mx-0 text-danger text-sm">
              {save.error()}
            </p>
          </Show>
          <FormBar
            busy={save.busy()}
            label={save.busy() ? t("settingsCore.passwordChangingButton") : title()}
            onCancel={() => {
              save.clearError();
              setOpen(false);
            }}
          />
        </form>
      </Show>
      <Show when={save.notice()}>
        <p role="status" class="model-settings-note">
          {save.notice()}
        </p>
      </Show>
    </SettingsCard>
  );
}

export function SecuritySettings(props: {
  company: boolean;
  profile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const userKey = () => props.profile?.id ?? "current";
  const overview = createAsyncRead({
    scope: userKey,
    fetch: async (_s, signal) => {
      const opts = signal ? { signal } : {};
      const [policy, pw] = await Promise.all([
        getSecurityPolicy(opts),
        getPasswordChangeState(opts),
      ]);
      return { policy, canChangePassword: pw.available };
    },
    fallbackError: t("settingsCore.securityLoadFailed"),
  });
  const [sshDraft, setSshDraft] = createStore({ title: "", publicKey: "" });
  const [patName, setPatName] = createSignal("");
  const [createdToken, setCreatedToken] = createSignal<string | null>(null);
  const [confirm, setConfirm] = createSignal(false);
  const sessionAction = createSettingsAction();
  const runSession = (fn: () => Promise<unknown>, fallbackError: string) => () =>
    void sessionAction.run(
      async () => {
        await fn();
        location.reload();
      },
      { fallbackError },
    );

  return (
    <section
      class="access-settings model-settings-body access-settings-body grid gap-5"
      aria-label={t(
        props.company ? "settingsCore.navCompanySignIn" : "settingsCore.navProfileSecurity",
      )}
    >
      <Show
        when={overview.data()?.policy}
        fallback={
          <Show when={overview.loading() && !overview.error()}>
            <SettingsCardSkeleton rows={1} />
          </Show>
        }
      >
        {(value) => (
          <SettingsCard
            title={t("settingsCore.securitySignInTitle")}
            description={t("settingsCore.securitySignInDescription")}
          >
            <p class="model-settings-note">
              {t("settingsCore.securityPolicySummary", {
                method: t(
                  value().companySignIn
                    ? "settingsCore.securityCompanySso"
                    : "settingsCore.identityMethodLocal",
                ),
                days: value().sessionDays,
              })}
            </p>
          </SettingsCard>
        )}
      </Show>
      <Show when={!props.company}>
        <Show when={props.profile}>
          {(profile) => (
            <ProfileSettings profile={profile()} onProfileSaved={props.onProfileSaved} />
          )}
        </Show>
        <SettingsCard
          title={t("common.languageLabel")}
          description={t("settingsCore.preferencesLanguageDescription")}
        >
          <div class="control-field max-w-[18rem]">
            <span id="settings-language-label" class="text-sm font-medium text-ink-soft">
              {t("common.languageLabel")}
            </span>
            <ChoiceSelect
              id="settings-language-select"
              aria-labelledby="settings-language-label"
              value={localePreference()}
              options={[
                { value: "system", label: t("common.system") },
                { value: "en", label: t("common.languageEn") },
                { value: "de", label: t("common.languageDe") },
              ]}
              onChange={(v) => isLocalePreference(v) && void setLocalePreference(v)}
            />
          </div>
        </SettingsCard>
        <Show when={overview.data()?.canChangePassword}>
          <PasswordChange />
        </Show>
        <CredentialCard<UserSSHKeyView>
          userKey={userKey()}
          copy={[
            t("settingsCore.sshKeysTitle"),
            t("settingsCore.sshKeysDescription"),
            t("settingsCore.sshKeysAddToggle"),
            t("settingsCore.sshKeysEmpty"),
          ]}
          submitLabel={(b) => t(b ? "settingsCore.sshKeysAdding" : "settingsCore.sshKeysAddAction")}
          errors={[
            t("settingsCore.sshKeysLoadFailed"),
            t("settingsCore.sshKeysSaveFailed"),
            t("settingsCore.sshKeysRemoveFailed"),
          ]}
          canSubmit={Boolean(sshDraft.publicKey.trim())}
          load={(opts) => listSSHKeys({ ...opts })}
          create={() =>
            addSSHKey({
              data: {
                title: sshDraft.title.trim() || undefined,
                publicKey: sshDraft.publicKey.trim(),
              },
            })
          }
          remove={(id) => removeSSHKey({ data: id })}
          reset={() => setSshDraft((s) => void Object.assign(s, { title: "", publicKey: "" }))}
          fields={(busy) => (
            <>
              <SettingsField
                for="ssh-key-title"
                label={t("settingsCore.sshKeysTitleLabel")}
                class={FIELD_CLS}
              >
                <Input
                  id="ssh-key-title"
                  type="text"
                  maxlength={80}
                  value={sshDraft.title}
                  placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
                  disabled={busy()}
                  onValueChange={(title) =>
                    setSshDraft((s) => {
                      s.title = title;
                    })
                  }
                />
              </SettingsField>
              <SettingsField
                for="ssh-key-public"
                label={t("settingsCore.sshKeysPublicKeyLabel")}
                class={FIELD_CLS}
              >
                <Textarea
                  id="ssh-key-public"
                  rows={3}
                  required
                  value={sshDraft.publicKey}
                  placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
                  disabled={busy()}
                  class="font-mono text-xs"
                  onValueChange={(publicKey) =>
                    setSshDraft((s) => {
                      s.publicKey = publicKey;
                    })
                  }
                />
              </SettingsField>
            </>
          )}
          summary={(item) => (
            <div class="grid min-w-0 gap-0.5">
              <div class="flex items-center gap-2">
                <span class="truncate text-sm font-medium text-ink">{item().title}</span>
                <span class="rounded bg-metadata px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
                  {item().keyType}
                </span>
              </div>
              <code class="truncate font-mono text-xs text-ink-muted">{item().fingerprint}</code>
            </div>
          )}
        />
        <CredentialCard
          userKey={userKey()}
          copy={[
            t("settingsCore.patTitle"),
            t("settingsCore.patDescription"),
            t("settingsCore.patAddToggle"),
            t("settingsCore.patEmpty"),
          ]}
          submitLabel={(b) => t(b ? "common.saving" : "settingsCore.patCreateBtn")}
          errors={[
            t("settingsCore.patLoadFailed"),
            t("settingsCore.patActionFailed"),
            t("settingsCore.patActionFailed"),
          ]}
          canSubmit={Boolean(patName().trim())}
          load={(opts) => listAccessTokens({ ...opts })}
          create={async () => {
            const { token, ...summary } = await createAccessToken({
              data: { name: patName().trim() },
            });
            setCreatedToken(token);
            return summary;
          }}
          remove={(id) => revokeAccessToken({ data: id })}
          reset={() => setPatName("")}
          banner={
            <Show when={createdToken()}>
              {(raw) => (
                <div class="grid gap-2 rounded-md border border-line-subtle bg-metadata/40 p-3 text-xs">
                  <p class="m-0 font-medium text-ink">{t("settingsCore.patCreatedOnce")}</p>
                  <code class="break-all rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                    {raw()}
                  </code>
                  <div class="flex justify-end">
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => setCreatedToken(null)}
                    >
                      {t("common.done")}
                    </button>
                  </div>
                </div>
              )}
            </Show>
          }
          fields={(busy) => (
            <SettingsField for="pat-name" label={t("settingsCore.patNameLabel")} class={FIELD_CLS}>
              <Input
                id="pat-name"
                type="text"
                maxlength={120}
                required
                value={patName()}
                placeholder={t("settingsCore.patNamePlaceholder")}
                disabled={busy()}
                onValueChange={setPatName}
              />
            </SettingsField>
          )}
          summary={(item) => (
            <div class="grid gap-0.5 text-xs">
              <span class="font-medium text-ink">{item().name}</span>
              <code class="font-mono text-[11px] text-ink-muted">{item().prefix}…</code>
            </div>
          )}
        />
        <SettingsCard
          title={t("settingsCore.securitySessionsTitle")}
          description={t("settingsCore.securitySessionsDescription")}
          footerHint={t("settingsCore.securitySessionsFooterHint")}
          footer={
            <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
              <button
                type="button"
                class="quiet-button"
                disabled={sessionAction.busy()}
                onClick={runSession(
                  () =>
                    protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" }),
                  t("settingsCore.securitySignOutFailed"),
                )}
              >
                {t("settingsCore.securitySignOutHere")}
              </button>
              <Show
                when={confirm()}
                fallback={
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={sessionAction.busy()}
                    onClick={() => setConfirm(true)}
                  >
                    {t("settingsCore.securityEndAllSessions")}
                  </button>
                }
              >
                <SettingsConfirmInline
                  cancelLabel={t("settingsCore.securityKeepSessions")}
                  confirmLabel={t("settingsCore.securityConfirmSignOutEverywhere")}
                  disabled={sessionAction.busy()}
                  onCancel={() => setConfirm(false)}
                  onConfirm={runSession(
                    () => endOwnSessions(),
                    t("settingsCore.securityEndSessionsFailed"),
                  )}
                />
              </Show>
            </div>
          }
        >
          <p class="model-settings-note">{t("settingsCore.securitySessionsBody")}</p>
        </SettingsCard>
        <Show when={sessionAction.error()}>
          <p role="alert" class="error">
            {sessionAction.error()}
          </p>
        </Show>
      </Show>
      <SettingsErrorBanner
        error={overview.error()}
        retryLabel={t("settingsCore.securityReloadButton")}
        onRetry={() => void overview.reload()}
      />
    </section>
  );
}
