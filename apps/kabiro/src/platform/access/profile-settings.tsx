import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Input } from "../../app/ui/input";
import { createSettingsDraftStore, SettingsCard } from "../../app/ui/settings-controls";
import { createSettingsAction } from "../../shared/settings-action";
import { updateOwnProfile } from "../server-functions/platform";

export interface UserProfileSnapshot {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null | undefined;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
}

async function encodeAvatarDataURL(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type))
    throw new Error(t("settingsCore.profileInvalidImageType"));
  const objectURL = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const candidate = Object.assign(new Image(), {
        onload: () => resolve(candidate),
        onerror: () => reject(new Error(t("settingsCore.profileUnreadableImage"))),
        src: objectURL,
      });
    });
    const canvas = Object.assign(document.createElement("canvas"), { width: 96, height: 96 });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("settingsCore.profileImageProcessingUnavailable"));
    const [w, h] = [img.naturalWidth || img.width, img.naturalHeight || img.height];
    if (!w || !h) throw new Error(t("settingsCore.profileUnreadableImage"));
    const side = Math.min(w, h);
    const [sx, sy] = [
      Math.max(0, Math.floor((w - side) / 2)),
      Math.max(0, Math.floor((h - side) / 2)),
    ];
    ctx.drawImage(img, sx, sy, side, side, 0, 0, 96, 96);
    const webp = canvas.toDataURL("image/webp", 0.78);
    if (webp.startsWith("data:image/webp;base64,") && webp.length <= 24_000) return webp;
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 96, 96);
    return canvas.toDataURL("image/jpeg", 0.78);
  } finally {
    URL.revokeObjectURL(objectURL);
  }
}

export function ProfileSettings(props: {
  profile: UserProfileSnapshot;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const form = createSettingsDraftStore({
    source: () => props.profile,
    toDraft: (profile) => ({ name: profile?.name ?? "", image: profile?.image ?? null }),
    isDirty: (draft, baseline) =>
      Boolean(
        baseline &&
          (draft.name.trim() !== baseline.name ||
            (draft.image ?? null) !== (baseline.image ?? null)),
      ),
  });
  const saveAction = createSettingsAction({ fallbackError: t("settingsCore.profileSaveFailed") });
  let fileInput: HTMLInputElement | undefined;

  async function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    saveAction.reset();
    try {
      const encoded = await encodeAvatarDataURL(file);
      if (!saveAction.disposed()) form.patch({ image: encoded });
    } catch (cause) {
      saveAction.setError(
        cause instanceof Error ? cause.message : t("settingsCore.profileProcessPhotoFailed"),
      );
    }
  }

  return (
    <form
      class="access-profile-section grid gap-3 min-w-0"
      aria-label={t("settingsCore.profileSectionAria")}
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = form.draft.name.trim();
        if (!trimmed) return saveAction.setError(t("settingsCore.profileNameRequired"));
        void saveAction.run(
          async () => {
            const updated = await updateOwnProfile({
              data: { name: trimmed, image: form.draft.image },
            });
            if (!saveAction.disposed()) {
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
          <Show
            when={saveAction.notice()}
            fallback={<span>{t("settingsCore.profilePhotoHint")}</span>}
          >
            {(message) => (
              <span class="access-profile-saved text-sm text-success" role="status">
                {message()}
              </span>
            )}
          </Show>
        }
        footer={
          <button
            type="submit"
            class="primary-button"
            disabled={saveAction.busy() || !form.dirty() || !form.draft.name.trim()}
          >
            {t(saveAction.busy() ? "common.saving" : "settingsCore.profileSaveButton")}
          </button>
        }
      >
        <div class="access-profile-avatar-row flex flex-wrap items-center gap-3">
          <span
            class="access-profile-avatar inline-grid place-items-center flex-none size-[52px] overflow-hidden border border-line-subtle rounded-full bg-river-deep text-ink-inverse text-md font-semibold"
            aria-hidden="true"
          >
            <Show
              when={form.draft.image}
              fallback={<span>{initialsFor(form.draft.name || props.profile.name)}</span>}
            >
              {(src) => <img src={src()} alt="" class="size-full object-cover block" />}
            </Show>
          </span>
          <div class="access-profile-avatar-actions flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              class="sr-only"
              aria-label={t("settingsCore.profileUploadPhotoAria")}
              onChange={(event) => void handleFileChange(event)}
            />
            <button
              type="button"
              class="quiet-button"
              disabled={saveAction.busy()}
              onClick={() => fileInput?.click()}
            >
              {t(
                form.draft.image
                  ? "settingsCore.profileChangePhoto"
                  : "settingsCore.profileUploadPhoto",
              )}
            </button>
            <Show when={form.draft.image}>
              <button
                type="button"
                class="quiet-button"
                disabled={saveAction.busy()}
                onClick={() => {
                  form.patch({ image: null });
                  saveAction.reset();
                }}
              >
                {t("settingsCore.profileRemovePhoto")}
              </button>
            </Show>
          </div>
        </div>
        <label class="access-profile-field grid gap-1 max-w-[24rem]">
          <span class="text-sm font-medium text-ink-soft">
            {t("settingsCore.profileDisplayNameLabel")}
          </span>
          <Input
            type="text"
            name="displayName"
            maxlength={120}
            required
            value={form.draft.name}
            disabled={saveAction.busy()}
            onValueChange={(next) => {
              form.patch({ name: next });
              saveAction.reset();
            }}
          />
        </label>
        <Show when={saveAction.error()}>
          {(message) => (
            <p class="inline-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
      </SettingsCard>
    </form>
  );
}
