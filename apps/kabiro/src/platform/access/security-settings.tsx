import type { JSX } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
import { checkPasswordChange, passwordChangeMessage, passwordPolicy } from "#domain/identity";
import {
  isLocalePreference,
  localePreference,
  setLocalePreference,
  t,
} from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  notificationSoundEnabled,
  setNotificationSoundEnabled,
} from "../../app/ui/notification-sound";
import {
  disablePushNotifications,
  enablePushNotifications,
  pushBusy,
  pushPermission,
  pushSubscribedOnDevice,
  pushSupported,
  sendTestPushNotification,
  syncCurrentPushSubscription,
} from "../../app/ui/pwa";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";
import { FormBar, ListBody, ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

const FIELD_CLS = "gap-1 text-xs font-medium text-ink";

function CredentialCard<T extends { id: string }>(props: {
  userKey: string;
  text: {
    title: string;
    desc: string;
    add: string;
    empty: string;
    submit: string;
    busy: string;
    loadErr: string;
    saveErr: string;
    rmErr: string;
  };
  canSubmit: () => boolean;
  load: (signal?: AbortSignal) => Promise<T[]>;
  onCreate: () => Promise<T>;
  onRemove: (id: string) => Promise<unknown>;
  onReset: () => void;
  banner?: () => JSX.Element;
  fields: (busy: () => boolean) => JSX.Element;
  summary: (item: () => T) => JSX.Element;
}) {
  const [adding, setAdding] = createSignal(false);
  const action = createSettingsAction();
  const query = createAsyncRead<T[], string>({
    scope: () => props.userKey,
    fetch: (_s, signal) => props.load(signal),
    fallbackError: props.text.loadErr,
  });
  const items = () => query.data() ?? [];
  const error = () => action.error() || query.error();

  const cancel = () => {
    setAdding(false);
    props.onReset();
    action.reset();
  };

  return (
    <SettingsCard
      title={props.text.title}
      description={props.text.desc}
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
            {props.text.add}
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
        {props.banner?.()}
        <Show when={adding()}>
          <form
            class="grid gap-3 rounded-sm border border-line-subtle bg-subpane p-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!props.canSubmit()) return;
              void action.run(
                async () => {
                  query.mutate([await props.onCreate(), ...items()]);
                  props.onReset();
                  setAdding(false);
                },
                { fallbackError: props.text.saveErr },
              );
            }}
          >
            {props.fields(action.busy)}
            <FormBar
              busy={action.busy()}
              canSubmit={props.canSubmit()}
              label={action.busy() ? props.text.busy : props.text.submit}
              onCancel={cancel}
            />
          </form>
        </Show>
        <ListBody
          loading={query.loading()}
          count={items().length}
          rows={2}
          showEmpty={query.data() !== undefined}
          emptyText={props.text.empty}
        >
          <For each={items()} keyed={(item) => item.id}>
            {(item) => (
              <li class="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 transition-colors hover:bg-row-hover">
                {props.summary(item)}
                <Button
                  variant="quiet"
                  class="text-xs"
                  disabled={action.busy()}
                  onClick={() =>
                    void action.run(
                      async () => {
                        await props.onRemove(item().id);
                        query.mutate(items().filter((e) => e.id !== item().id));
                      },
                      { fallbackError: props.text.rmErr },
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

const PwInput = (p: {
  id: string;
  name: string;
  label: string;
  ac: string;
  bounded?: boolean;
  busy: boolean;
}) => (
  <SettingsField for={p.id} label={p.label}>
    <Input
      id={p.id}
      name={p.name}
      type="password"
      autocomplete={p.ac}
      required
      minlength={p.bounded ? passwordPolicy.minLength : undefined}
      maxlength={p.bounded ? passwordPolicy.maxLength : 1024}
      disabled={p.busy}
    />
  </SettingsField>
);

function PasswordChange() {
  const [open, setOpen] = createSignal(false);
  const save = createSettingsAction({ fallbackError: t("settingsCore.passwordChangeFailed") });
  const vars = { min: passwordPolicy.minLength, max: passwordPolicy.maxLength };
  const title = () => t("settingsCore.passwordChangeTitle");

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (save.busy()) return;
    const form = e.currentTarget as HTMLFormElement;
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
  };

  return (
    <SettingsCard
      ariaLabel={title()}
      title={title()}
      description={t("settingsCore.passwordChangeHint", vars)}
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
          onSubmit={submit}
        >
          <p class="m-0 text-xs text-ink-muted">
            {t("settingsCore.passwordChangeDialogSubtitle", vars)}
          </p>
          <PwInput
            id="password-current"
            name="currentPassword"
            label={t("settingsCore.passwordCurrentLabel")}
            ac="current-password"
            busy={save.busy()}
          />
          <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
            <PwInput
              id="password-newPassword"
              name="newPassword"
              label={t("settingsCore.passwordNewLabel")}
              ac="new-password"
              bounded
              busy={save.busy()}
            />
            <PwInput
              id="password-confirmPassword"
              name="confirmPassword"
              label={t("settingsCore.passwordConfirmLabel")}
              ac="new-password"
              bounded
              busy={save.busy()}
            />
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

function DesktopPushPreferenceRow(props: { readonly userKey: string }) {
  const [feedback, setFeedback] = createSignal<{ tone: "ok" | "error"; text: string } | null>(null);
  const [testing, setTesting] = createSignal(false);
  const config = createAsyncRead({
    scope: () => props.userKey,
    fetch: (_s, signal) => rpc.getPushNotificationConfig(undefined, signal),
    fallbackError: t("settingsCore.preferencesPushError"),
  });

  createChangeEffect(
    () => config.data()?.subscriptions.map((s) => s.endpoint),
    (endpoints) => {
      if (endpoints) void syncCurrentPushSubscription(endpoints);
    },
  );

  onSettled(() => {
    const endpoints = config.data()?.subscriptions.map((s) => s.endpoint);
    if (endpoints) void syncCurrentPushSubscription(endpoints);
  });

  const deviceCount = () => config.data()?.subscriptions.length ?? 0;

  const toggle = async () => {
    setFeedback(null);
    if (pushSubscribedOnDevice()) {
      try {
        await disablePushNotifications();
        setFeedback({ tone: "ok", text: t("settingsCore.preferencesPushDisabled") });
        void config.reload();
      } catch {
        setFeedback({ tone: "error", text: t("settingsCore.preferencesPushError") });
      }
      return;
    }
    const result = await enablePushNotifications();
    if (result === "enabled") {
      setFeedback({ tone: "ok", text: t("settingsCore.preferencesPushEnabled") });
      void config.reload();
    } else if (result === "denied") {
      setFeedback({ tone: "error", text: t("settingsCore.preferencesPushBlocked") });
    } else if (result === "unsupported") {
      setFeedback({ tone: "error", text: t("settingsCore.preferencesPushUnsupported") });
    } else {
      setFeedback({ tone: "error", text: t("settingsCore.preferencesPushError") });
    }
  };

  const sendTest = async () => {
    if (testing()) return;
    setTesting(true);
    setFeedback(null);
    try {
      await sendTestPushNotification();
      setFeedback({ tone: "ok", text: t("settingsCore.preferencesPushTestSent") });
    } catch {
      setFeedback({ tone: "error", text: t("settingsCore.preferencesPushTestFailed") });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div class="grid gap-2 border-t border-line-subtle pt-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="grid min-w-0 flex-1 gap-0.5">
          <span class="text-sm font-medium text-ink-soft">
            {t("settingsCore.preferencesPushLabel")}
          </span>
          <span class="text-xs text-ink-muted">{t("settingsCore.preferencesPushHint")}</span>
          <Show when={deviceCount() > 1}>
            <span class="text-2xs text-ink-faint">
              {t("settingsCore.preferencesPushDevicesCount", { count: deviceCount() })}
            </span>
          </Show>
        </div>
        <Show
          when={pushSupported()}
          fallback={
            <span class="text-xs text-ink-faint">
              {t("settingsCore.preferencesPushUnsupported")}
            </span>
          }
        >
          <Show
            when={pushPermission() !== "denied"}
            fallback={
              <span class="text-xs text-ink-faint">{t("settingsCore.preferencesPushBlocked")}</span>
            }
          >
            <div class="flex flex-wrap items-center gap-1.5">
              <Show when={pushSubscribedOnDevice()}>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  disabled={testing() || pushBusy()}
                  onClick={() => void sendTest()}
                >
                  {t("settingsCore.preferencesPushSendTest")}
                </Button>
              </Show>
              <Button
                type="button"
                variant={pushSubscribedOnDevice() ? "primary" : "quiet"}
                size="sm"
                aria-pressed={pushSubscribedOnDevice() ? "true" : "false"}
                disabled={pushBusy()}
                onClick={() => void toggle()}
              >
                <Icon name="inbox" />
                <span>
                  {t(
                    pushSubscribedOnDevice()
                      ? "settingsCore.preferencesPushDisable"
                      : "settingsCore.preferencesPushEnable",
                  )}
                </span>
              </Button>
            </div>
          </Show>
        </Show>
      </div>
      <Show when={feedback()}>
        {(msg) => (
          <p
            class={
              msg().tone === "error" ? "m-0 text-xs text-danger" : "m-0 text-xs text-ink-muted"
            }
            role={msg().tone === "error" ? "alert" : "status"}
          >
            {msg().text}
          </p>
        )}
      </Show>
    </div>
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

  return (
    <section
      class="model-settings-body grid gap-0"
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
          <div class="grid gap-4">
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
            <div class="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-3">
              <div class="grid gap-0.5">
                <span class="text-sm font-medium text-ink-soft">
                  {t("settingsCore.preferencesSoundLabel")}
                </span>
                <span class="text-xs text-ink-muted">{t("settingsCore.preferencesSoundHint")}</span>
              </div>
              <Button
                type="button"
                variant={notificationSoundEnabled() ? "primary" : "quiet"}
                size="sm"
                aria-pressed={notificationSoundEnabled() ? "true" : "false"}
                onClick={() => setNotificationSoundEnabled(!notificationSoundEnabled())}
              >
                <Icon name={notificationSoundEnabled() ? "sound-on" : "sound-off"} />
                <span>
                  {t(
                    notificationSoundEnabled()
                      ? "settingsCore.preferencesSoundOn"
                      : "settingsCore.preferencesSoundOff",
                  )}
                </span>
              </Button>
            </div>
            <DesktopPushPreferenceRow userKey={userKey()} />
          </div>
        </SettingsCard>
        <Show when={overview.data()?.canChangePassword}>
          <PasswordChange />
        </Show>
        <CredentialCard
          userKey={userKey()}
          text={{
            title: t("settingsCore.sshKeysTitle"),
            desc: t("settingsCore.sshKeysDescription"),
            add: t("settingsCore.sshKeysAddToggle"),
            empty: t("settingsCore.sshKeysEmpty"),
            submit: t("settingsCore.sshKeysAddAction"),
            busy: t("settingsCore.sshKeysAdding"),
            loadErr: t("settingsCore.sshKeysLoadFailed"),
            saveErr: t("settingsCore.sshKeysSaveFailed"),
            rmErr: t("settingsCore.sshKeysRemoveFailed"),
          }}
          canSubmit={() => Boolean(sshPublicKey().trim())}
          load={(signal) => rpc.listSSHKeys(undefined, signal)}
          onCreate={() =>
            rpc.addSSHKey({
              title: sshTitle().trim() || undefined,
              publicKey: sshPublicKey().trim(),
            })
          }
          onRemove={(id) => rpc.removeSSHKey(id)}
          onReset={() => {
            setSshTitle("");
            setSshPublicKey("");
          }}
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
          )}
          summary={(item) => (
            <div class="grid min-w-0 gap-0.5">
              <div class="flex items-center gap-2">
                <span class="truncate text-sm font-medium text-ink">{item().title}</span>
                <span class="rounded-xs bg-metadata px-1.5 py-0.5 font-mono text-2xs text-ink-muted">
                  {item().keyType}
                </span>
              </div>
              <code class="truncate font-mono text-xs text-ink-muted">{item().fingerprint}</code>
            </div>
          )}
        />
        <CredentialCard
          userKey={userKey()}
          text={{
            title: t("settingsCore.patTitle"),
            desc: t("settingsCore.patDescription"),
            add: t("settingsCore.patAddToggle"),
            empty: t("settingsCore.patEmpty"),
            submit: t("settingsCore.patCreateBtn"),
            busy: t("common.saving"),
            loadErr: t("settingsCore.patLoadFailed"),
            saveErr: t("settingsCore.patActionFailed"),
            rmErr: t("settingsCore.patActionFailed"),
          }}
          canSubmit={() => Boolean(patName().trim())}
          load={(signal) => rpc.listAccessTokens(undefined, signal)}
          onCreate={async () => {
            const { token, ...summary } = await rpc.createAccessToken({ name: patName().trim() });
            setCreatedToken(token);
            return summary;
          }}
          onRemove={(id) => rpc.revokeAccessToken(id)}
          onReset={() => setPatName("")}
          banner={() => (
            <Show when={createdToken()}>
              {(raw) => (
                <div class="grid gap-2 rounded-md border border-line-subtle bg-metadata/40 p-3 text-xs">
                  <p class="m-0 font-medium text-ink">{t("settingsCore.patCreatedOnce")}</p>
                  <code class="break-all rounded-xs bg-code px-2 py-1 font-mono text-2xs text-ink">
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
          )}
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
              <code class="font-mono text-2xs text-ink-muted">{item().prefix}…</code>
            </div>
          )}
        />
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
