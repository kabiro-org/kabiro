import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import type { UserSSHKeyView } from "#domain/workspace";
import {
  isLocalePreference,
  localePreference,
  setLocalePreference,
  type TranslationKey,
  t,
} from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";
import { FormBar, ListBody, ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

const FIELD_CLS = "gap-1 text-xs font-medium text-ink";
const PW_FIELDS = [
  [
    "password-current",
    "currentPassword",
    "settingsCore.passwordCurrentLabel",
    "current-password",
    false,
  ],
  ["password-newPassword", "newPassword", "settingsCore.passwordNewLabel", "new-password", true],
  [
    "password-confirmPassword",
    "confirmPassword",
    "settingsCore.passwordConfirmLabel",
    "new-password",
    true,
  ],
] as const;

type CredSpec<T extends { id: string }> = {
  copy: readonly [TranslationKey, TranslationKey, TranslationKey, TranslationKey];
  submitKey: readonly [idle: TranslationKey, busy: TranslationKey];
  errors: readonly [TranslationKey, TranslationKey, TranslationKey];
  canSubmit: () => boolean;
  load: (signal?: AbortSignal) => Promise<T[]>;
  create: () => Promise<T>;
  remove: (id: string) => Promise<unknown>;
  reset: () => void;
  banner?: () => JSX.Element;
  fields: (busy: () => boolean) => JSX.Element;
  summary: (item: () => T) => JSX.Element;
};

function CredentialCard<T extends { id: string }>(props: { userKey: string; spec: CredSpec<T> }) {
  const [adding, setAdding] = createSignal(false);
  const action = createSettingsAction();
  const query = createAsyncRead<T[], string>({
    scope: () => props.userKey,
    fetch: (_s, signal) => props.spec.load(signal),
    fallbackError: t(props.spec.errors[0]),
  });
  const items = () => query.data() ?? [];
  const error = () => action.error() || query.error();

  return (
    <SettingsCard
      title={t(props.spec.copy[0])}
      description={t(props.spec.copy[1])}
      actions={
        <Show when={!adding()}>
          <Button
            variant="quiet"
            size="md"
            disabled={action.busy()}
            onClick={() => {
              action.reset();
              setAdding(true);
            }}
          >
            {t(props.spec.copy[2])}
          </Button>
        </Show>
      }
    >
      <div class="grid gap-3">
        <Show when={error()}>
          <div class="flex flex-wrap items-center gap-3" role="alert">
            <p class="m-0 text-xs text-danger">{error()}</p>
            <Show when={query.error()}>
              <Button variant="quiet" class="text-xs" onClick={() => void query.reload()}>
                {t("common.retry")}
              </Button>
            </Show>
          </div>
        </Show>
        {props.spec.banner?.()}
        <Show when={adding()}>
          <form
            class="grid gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!props.spec.canSubmit()) return;
              void action.run(
                async () => {
                  query.mutate([await props.spec.create(), ...items()]);
                  props.spec.reset();
                  setAdding(false);
                },
                { fallbackError: t(props.spec.errors[1]) },
              );
            }}
          >
            {props.spec.fields(action.busy)}
            <FormBar
              busy={action.busy()}
              canSubmit={props.spec.canSubmit()}
              label={t(action.busy() ? props.spec.submitKey[1] : props.spec.submitKey[0])}
              onCancel={() => {
                setAdding(false);
                props.spec.reset();
                action.reset();
              }}
            />
          </form>
        </Show>
        <ListBody
          loading={query.loading()}
          count={items().length}
          rows={2}
          showEmpty={query.data() !== undefined}
          emptyText={t(props.spec.copy[3])}
        >
          <For each={items()} keyed={(item) => item.id}>
            {(item) => (
              <li class="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 transition-colors hover:bg-row-hover">
                {props.spec.summary(item)}
                <Button
                  variant="quiet"
                  class="text-xs"
                  disabled={action.busy()}
                  onClick={() =>
                    void action.run(
                      async () => {
                        await props.spec.remove(item().id);
                        query.mutate(items().filter((entry) => entry.id !== item().id));
                      },
                      { fallbackError: t(props.spec.errors[2]) },
                    )
                  }
                >
                  {t("common.remove")}
                </Button>
              </li>
            )}
          </For>
        </ListBody>
      </div>
    </SettingsCard>
  );
}

function PasswordChange() {
  const [open, setOpen] = createSignal(false);
  const save = createSettingsAction({ fallbackError: t("settingsCore.passwordChangeFailed") });
  const policyVars = { min: passwordPolicy.minLength, max: passwordPolicy.maxLength };
  const title = () => t("settingsCore.passwordChangeTitle");
  const pw = ([id, name, labelKey, ac, bounded]: (typeof PW_FIELDS)[number]) => (
    <SettingsField for={id} label={t(labelKey)}>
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
          <Button
            variant="quiet"
            size="md"
            disabled={save.busy()}
            onClick={() => {
              save.reset();
              setOpen(true);
            }}
          >
            {title()}
          </Button>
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
                await rpc.changeOwnPassword(input);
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
          {pw(PW_FIELDS[0])}
          <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
            {PW_FIELDS.slice(1).map(pw)}
          </div>
          <Show when={save.error()}>
            <p role="alert" class="mt-1 mb-0 mx-0 text-danger text-sm">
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
  identity: { companySignIn: boolean; sessionDays: number };
  profile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const userKey = () => props.profile?.id ?? "current";
  const overview = createAsyncRead({
    scope: () => (props.company ? undefined : userKey()),
    fetch: async (_s, signal) => ({
      canChangePassword: (await rpc.getPasswordChangeState(undefined, signal)).available,
    }),
    fallbackError: t("settingsCore.securityLoadFailed"),
  });
  const [sshTitle, setSshTitle] = createSignal("");
  const [sshPublicKey, setSshPublicKey] = createSignal("");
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

  const sshSpec: CredSpec<UserSSHKeyView> = {
    copy: [
      "settingsCore.sshKeysTitle",
      "settingsCore.sshKeysDescription",
      "settingsCore.sshKeysAddToggle",
      "settingsCore.sshKeysEmpty",
    ],
    submitKey: ["settingsCore.sshKeysAddAction", "settingsCore.sshKeysAdding"],
    errors: [
      "settingsCore.sshKeysLoadFailed",
      "settingsCore.sshKeysSaveFailed",
      "settingsCore.sshKeysRemoveFailed",
    ],
    canSubmit: () => Boolean(sshPublicKey().trim()),
    load: (signal) => rpc.listSSHKeys(undefined, signal),
    create: () =>
      rpc.addSSHKey({ title: sshTitle().trim() || undefined, publicKey: sshPublicKey().trim() }),
    remove: (id) => rpc.removeSSHKey(id),
    reset: () => {
      setSshTitle("");
      setSshPublicKey("");
    },
    fields: (busy) => (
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
            value={sshTitle()}
            placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
            disabled={busy()}
            onValueChange={setSshTitle}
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
            value={sshPublicKey()}
            placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
            disabled={busy()}
            class="font-mono text-xs"
            onValueChange={setSshPublicKey}
          />
        </SettingsField>
      </>
    ),
    summary: (item) => (
      <div class="grid min-w-0 gap-0.5">
        <div class="flex items-center gap-2">
          <span class="truncate text-sm font-medium text-ink">{item().title}</span>
          <span class="rounded bg-metadata px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
            {item().keyType}
          </span>
        </div>
        <code class="truncate font-mono text-xs text-ink-muted">{item().fingerprint}</code>
      </div>
    ),
  };

  const patSpec: CredSpec<Awaited<ReturnType<typeof rpc.listAccessTokens>>[number]> = {
    copy: [
      "settingsCore.patTitle",
      "settingsCore.patDescription",
      "settingsCore.patAddToggle",
      "settingsCore.patEmpty",
    ],
    submitKey: ["settingsCore.patCreateBtn", "common.saving"],
    errors: [
      "settingsCore.patLoadFailed",
      "settingsCore.patActionFailed",
      "settingsCore.patActionFailed",
    ],
    canSubmit: () => Boolean(patName().trim()),
    load: (signal) => rpc.listAccessTokens(undefined, signal),
    create: async () => {
      const { token, ...summary } = await rpc.createAccessToken({ name: patName().trim() });
      setCreatedToken(token);
      return summary;
    },
    remove: (id) => rpc.revokeAccessToken(id),
    reset: () => setPatName(""),
    banner: () => (
      <Show when={createdToken()}>
        {(raw) => (
          <div class="grid gap-2 rounded-md border border-line-subtle bg-metadata/40 p-3 text-xs">
            <p class="m-0 font-medium text-ink">{t("settingsCore.patCreatedOnce")}</p>
            <code class="break-all rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
              {raw()}
            </code>
            <div class="flex justify-end">
              <Button variant="quiet" size="md" onClick={() => setCreatedToken(null)}>
                {t("common.done")}
              </Button>
            </div>
          </div>
        )}
      </Show>
    ),
    fields: (busy) => (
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
    ),
    summary: (item) => (
      <div class="grid gap-0.5 text-xs">
        <span class="font-medium text-ink">{item().name}</span>
        <code class="font-mono text-[11px] text-ink-muted">{item().prefix}…</code>
      </div>
    ),
  };

  return (
    <section
      class="model-settings-body grid gap-5"
      aria-label={t(
        props.company ? "settingsCore.navCompanySignIn" : "settingsCore.navProfileSecurity",
      )}
    >
      <SettingsCard
        title={t("settingsCore.securitySignInTitle")}
        description={t("settingsCore.securitySignInDescription")}
      >
        <p class="model-settings-note">
          {t("settingsCore.securityPolicySummary", {
            method: t(
              props.identity.companySignIn
                ? "settingsCore.securityCompanySso"
                : "settingsCore.identityMethodLocal",
            ),
            days: props.identity.sessionDays,
          })}
        </p>
      </SettingsCard>
      <Show when={!props.company}>
        <Show when={props.profile}>
          {(p) => <ProfileSettings profile={p()} onProfileSaved={props.onProfileSaved} />}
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
        <CredentialCard userKey={userKey()} spec={sshSpec} />
        <CredentialCard userKey={userKey()} spec={patSpec} />
        <SettingsCard
          title={t("settingsCore.securitySessionsTitle")}
          description={t("settingsCore.securitySessionsDescription")}
          footerHint={t("settingsCore.securitySessionsFooterHint")}
          footer={
            <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
              <Button
                variant="quiet"
                size="md"
                disabled={sessionAction.busy()}
                onClick={runSession(
                  () =>
                    protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" }),
                  t("settingsCore.securitySignOutFailed"),
                )}
              >
                {t("settingsCore.securitySignOutHere")}
              </Button>
              <Show
                when={confirm()}
                fallback={
                  <Button
                    variant="quiet"
                    size="md"
                    disabled={sessionAction.busy()}
                    onClick={() => setConfirm(true)}
                  >
                    {t("settingsCore.securityEndAllSessions")}
                  </Button>
                }
              >
                <SettingsConfirmInline
                  cancelLabel={t("settingsCore.securityKeepSessions")}
                  confirmLabel={t("settingsCore.securityConfirmSignOutEverywhere")}
                  disabled={sessionAction.busy()}
                  onCancel={() => setConfirm(false)}
                  onConfirm={runSession(
                    () => rpc.endOwnSessions(),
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
