import { createEffect, createSignal, For, Show } from "solid-js";
import type { UserSSHKeyView } from "#domain/workspace/ssh";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { addSSHKey, listSSHKeys, removeSSHKey } from "../server-functions/access";
import { serverCall } from "../server-functions/result";
import { Input, Textarea } from "../ui/input";
import { SettingsCard } from "../ui/settings-controls";

export function SSHKeysSettings() {
  const [keys, setKeys] = createSignal<UserSSHKeyView[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [adding, setAdding] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [title, setTitle] = createSignal("");
  const [publicKey, setPublicKey] = createSignal("");
  const [error, setError] = createSignal("");

  function load() {
    setError("");
    void serverCall(listSSHKeys({ data: [] }))
      .then((rows) => {
        setKeys(rows);
        setLoading(false);
      })
      .catch((cause) => {
        setLoading(false);
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.sshKeysLoadFailed"),
        );
      });
  }

  createEffect(
    () => undefined,
    () => {
      load();
    },
  );

  async function saveKey(event: SubmitEvent) {
    event.preventDefault();
    const rawKey = publicKey().trim();
    if (!rawKey) return;
    setBusy(true);
    setError("");
    try {
      const saved = await serverCall(
        addSSHKey({
          data: [{ title: title().trim() || undefined, publicKey: rawKey }],
        }),
      );
      setKeys((prev) => [saved, ...prev]);
      setTitle("");
      setPublicKey("");
      setAdding(false);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.sshKeysSaveFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function deleteKey(keyID: string) {
    setBusy(true);
    setError("");
    try {
      await serverCall(removeSSHKey({ data: [keyID] }));
      setKeys((prev) => prev.filter((item) => item.id !== keyID));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.sshKeysRemoveFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard
      title={t("settingsCore.sshKeysTitle")}
      description={t("settingsCore.sshKeysDescription")}
      actions={
        <Show when={!adding()}>
          <button
            type="button"
            class="quiet-button"
            disabled={busy()}
            onClick={() => {
              setError("");
              setAdding(true);
            }}
          >
            {t("settingsCore.sshKeysAddToggle")}
          </button>
        </Show>
      }
    >
      <div class="grid gap-3">
        <Show when={error()}>
          <p class="m-0 text-xs text-danger" role="alert">
            {error()}
          </p>
        </Show>

        <Show when={adding()}>
          <form
            class="grid gap-3 rounded-md border border-line-subtle bg-metadata/40 p-3.5"
            onSubmit={(event) => void saveKey(event)}
          >
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysTitleLabel")}</span>
              <Input
                type="text"
                maxlength={80}
                value={title()}
                placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
                disabled={busy()}
                onInput={(event) => setTitle(event.currentTarget.value)}
              />
            </label>
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysPublicKeyLabel")}</span>
              <Textarea
                rows={3}
                required
                value={publicKey()}
                placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
                disabled={busy()}
                class="font-mono text-xs"
                onInput={(event) => setPublicKey(event.currentTarget.value)}
              />
            </label>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() => {
                  setAdding(false);
                  setError("");
                }}
              >
                {t("settingsCore.sshKeysCancel")}
              </button>
              <button type="submit" class="primary-button" disabled={busy() || !publicKey().trim()}>
                {busy() ? t("settingsCore.sshKeysAdding") : t("settingsCore.sshKeysAddAction")}
              </button>
            </div>
          </form>
        </Show>

        <Show
          when={!loading() && keys().length > 0}
          fallback={
            <Show when={!loading()}>
              <p class="model-settings-note m-0">{t("settingsCore.sshKeysEmpty")}</p>
            </Show>
          }
        >
          <div class="grid divide-y divide-line-subtle rounded-md border border-line-subtle">
            <For each={keys()}>
              {(item) => (
                <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <div class="grid min-w-0 gap-0.5">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-sm font-medium text-ink">{item.title}</span>
                      <span class="rounded bg-metadata px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
                        {item.keyType}
                      </span>
                    </div>
                    <code class="truncate font-mono text-xs text-ink-muted">
                      {item.fingerprint}
                    </code>
                  </div>
                  <button
                    type="button"
                    class="quiet-button text-xs"
                    disabled={busy()}
                    onClick={() => void deleteKey(item.id)}
                  >
                    {t("settingsCore.sshKeysRemoveAction")}
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </SettingsCard>
  );
}
