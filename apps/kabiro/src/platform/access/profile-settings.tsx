import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Input } from "../../app/ui/input";
import {
  createSettingsDraftStore,
  SettingsCard,
  SettingsCardSkeleton,
} from "../../app/ui/settings-controls";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";

export interface UserProfileSnapshot {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null | undefined;
}

export const Btn = (p: {
  label: string;
  cls?: string;
  submit?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
}) => (
  <button
    type={p.submit ? "submit" : "button"}
    class={p.cls ?? "quiet-button"}
    disabled={p.disabled}
    aria-label={p.ariaLabel}
    onClick={() => p.onClick?.()}
  >
    {p.label}
  </button>
);

export const FormBar = (p: {
  busy: boolean;
  canSubmit?: boolean;
  label: string;
  onCancel: () => void;
}) => (
  <div class="flex flex-wrap items-center justify-end gap-2">
    <Btn label={t("common.cancel")} disabled={p.busy} onClick={() => p.onCancel()} />
    <Btn label={p.label} cls="primary-button" submit disabled={p.busy || p.canSubmit === false} />
  </div>
);

export const ListBody = (p: {
  loading: boolean;
  count: number;
  rows?: number;
  showEmpty: boolean;
  emptyText: string;
  children: JSX.Element;
}) => (
  <Show
    when={!p.loading || p.count > 0}
    fallback={<SettingsCardSkeleton rows={p.rows ?? 3} label={t("common.loading")} />}
  >
    <Show
      when={p.count > 0}
      fallback={
        <Show when={p.showEmpty}>
          <p class="model-settings-note m-0">{p.emptyText}</p>
        </Show>
      }
    >
      <ul class="m-0 grid list-none divide-y divide-line-subtle border-y border-line-subtle p-0">
        {p.children}
      </ul>
    </Show>
  </Show>
);

async function encodeAvatarDataURL(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type))
    throw new Error(t("settingsCore.profileInvalidImageType"));
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = Object.assign(new Image(), {
        onload: () => resolve(el),
        onerror: () => reject(new Error(t("settingsCore.profileUnreadableImage"))),
        src: url,
      });
    });
    const canvas = Object.assign(document.createElement("canvas"), { width: 96, height: 96 });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("settingsCore.profileImageProcessingUnavailable"));
    const [w, h] = [img.naturalWidth || img.width, img.naturalHeight || img.height];
    if (!w || !h) throw new Error(t("settingsCore.profileUnreadableImage"));
    const side = Math.min(w, h);
    ctx.drawImage(
      img,
      Math.floor((w - side) / 2),
      Math.floor((h - side) / 2),
      side,
      side,
      0,
      0,
      96,
      96,
    );
    const webp = canvas.toDataURL("image/webp", 0.78);
    if (webp.startsWith("data:image/webp;base64,") && webp.length <= 24_000) return webp;
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 96, 96);
    return canvas.toDataURL("image/jpeg", 0.78);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ProfileSettings(props: {
  profile: UserProfileSnapshot;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const form = createSettingsDraftStore({
    source: () => props.profile,
    toDraft: (p) => ({ name: p?.name ?? "", image: p?.image ?? null }),
    isDirty: (d, b) =>
      Boolean(b && (d.name.trim() !== b.name || (d.image ?? null) !== (b.image ?? null))),
  });
  const save = createSettingsAction({ fallbackError: t("settingsCore.profileSaveFailed") });
  let fileInput: HTMLInputElement | undefined;
  const initials = () => {
    const p = (form.draft.name || props.profile.name).trim().split(/\s+/).filter(Boolean);
    return (
      p.length <= 1 ? (p[0] ?? "?").slice(0, 2) : `${p[0]?.[0] ?? ""}${p.at(-1)?.[0] ?? ""}`
    ).toUpperCase();
  };

  return (
    <form
      class="access-profile-section grid gap-3 min-w-0"
      aria-label={t("settingsCore.profileSectionAria")}
      onSubmit={(e) => {
        e.preventDefault();
        const name = form.draft.name.trim();
        if (!name) return save.setError(t("settingsCore.profileNameRequired"));
        void save.run(
          async () => {
            const updated = await rpc.updateOwnProfile({ name, image: form.draft.image });
            if (!save.disposed()) {
              form.sync(updated);
              props.onProfileSaved?.(updated);
            }
          },
          { notice: t("settingsCore.profileSaved") },
        );
      }}
    >
      <SettingsCard
        title={t("settingsCore.profileTitle")}
        description={t("settingsCore.profileDescription")}
        footerHint={
          <Show when={save.notice()} fallback={<span>{t("settingsCore.profilePhotoHint")}</span>}>
            {(msg) => (
              <span class="text-sm text-success" role="status">
                {msg()}
              </span>
            )}
          </Show>
        }
        footer={
          <Btn
            label={t(save.busy() ? "common.saving" : "settingsCore.profileSaveButton")}
            cls="primary-button"
            submit
            disabled={save.busy() || !form.dirty() || !form.draft.name.trim()}
          />
        }
      >
        <div class="flex flex-wrap items-center gap-3">
          <span
            class="inline-grid place-items-center flex-none size-[52px] overflow-hidden border border-line-subtle rounded-full bg-river-deep text-ink-inverse text-md font-semibold"
            aria-hidden="true"
          >
            <Show when={form.draft.image} fallback={<span>{initials()}</span>}>
              {(src) => <img src={src()} alt="" class="size-full object-cover block" />}
            </Show>
          </span>
          <div class="flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              class="sr-only"
              aria-label={t("settingsCore.profileUploadPhotoAria")}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (!file) return;
                save.reset();
                void encodeAvatarDataURL(file).then(
                  (image) => !save.disposed() && form.patch({ image }),
                  (err) =>
                    save.setError(
                      err instanceof Error
                        ? err.message
                        : t("settingsCore.profileProcessPhotoFailed"),
                    ),
                );
              }}
            />
            <Btn
              label={t(
                form.draft.image
                  ? "settingsCore.profileChangePhoto"
                  : "settingsCore.profileUploadPhoto",
              )}
              disabled={save.busy()}
              onClick={() => fileInput?.click()}
            />
            <Show when={form.draft.image}>
              <Btn
                label={t("settingsCore.profileRemovePhoto")}
                disabled={save.busy()}
                onClick={() => {
                  form.patch({ image: null });
                  save.reset();
                }}
              />
            </Show>
          </div>
        </div>
        <label class="grid gap-1 max-w-[24rem]">
          <span class="text-sm font-medium text-ink-soft">
            {t("settingsCore.profileDisplayNameLabel")}
          </span>
          <Input
            type="text"
            name="displayName"
            maxlength={120}
            required
            value={form.draft.name}
            disabled={save.busy()}
            onValueChange={(name) => {
              form.patch({ name });
              save.reset();
            }}
          />
        </label>
        <Show when={save.error()}>
          {(msg) => (
            <p class="inline-error" role="alert">
              {msg()}
            </p>
          )}
        </Show>
      </SettingsCard>
    </form>
  );
}
