import { createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { SettingsCard } from "../../app/ui/settings-controls";
import { plainErrorMessage } from "../../shared/command-error";
import { updateOwnProfile } from "../server-functions/platform";
import { serverCall } from "../server-functions/result";

export interface UserProfileSnapshot {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null | undefined;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
}

async function encodeAvatarDataURL(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type)) {
    throw new Error(t("settingsCore.profileInvalidImageType"));
  }
  const objectURL = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const candidate = new Image();
      candidate.onload = () => resolve(candidate);
      candidate.onerror = () => reject(new Error(t("settingsCore.profileUnreadableImage")));
      candidate.src = objectURL;
    });
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("settingsCore.profileImageProcessingUnavailable"));
    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    const webp = canvas.toDataURL("image/webp", 0.86);
    if (webp.startsWith("data:image/webp;base64,") && webp.length <= 160_000) return webp;
    const png = canvas.toDataURL("image/png");
    if (png.length <= 160_000) return png;
    return canvas.toDataURL("image/jpeg", 0.82);
  } finally {
    URL.revokeObjectURL(objectURL);
  }
}

export function ProfileSettings(props: {
  profile: UserProfileSnapshot;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const [name, setName] = createSignal(props.profile.name);
  const [image, setImage] = createSignal<string | null>(props.profile.image ?? null);
  const [saving, setSaving] = createSignal(false);
  const [savedMessage, setSavedMessage] = createSignal("");
  const [error, setError] = createSignal("");
  let fileInput: HTMLInputElement | undefined;

  createChangeEffect(
    () => [props.profile.name, props.profile.image ?? null] as const,
    ([nextName, nextImage]) => {
      setName(nextName);
      setImage(nextImage);
    },
    { defer: true },
  );

  const dirty = () =>
    name().trim() !== props.profile.name || (image() ?? null) !== (props.profile.image ?? null);

  async function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setError("");
    setSavedMessage("");
    try {
      const encoded = await encodeAvatarDataURL(file);
      setImage(encoded);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("settingsCore.profileProcessPhotoFailed"),
      );
    }
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed) {
      setError(t("settingsCore.profileNameRequired"));
      return;
    }
    setSaving(true);
    setError("");
    setSavedMessage("");
    try {
      const updated = await serverCall(
        updateOwnProfile({
          data: [{ name: trimmed, image: image() }],
        }),
      );
      props.onProfileSaved?.(updated);
      setSavedMessage(t("settingsCore.profileSaved"));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.profileSaveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      class="access-profile-section grid gap-3 min-w-0"
      aria-label={t("settingsCore.profileSectionAria")}
      onSubmit={(e) => void handleSubmit(e)}
    >
      <SettingsCard
        title={t("settingsCore.profileTitle")}
        description={t("settingsCore.profileDescription")}
        footerHint={
          <Show when={savedMessage()} fallback={<span>{t("settingsCore.profilePhotoHint")}</span>}>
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
            disabled={saving() || !dirty() || !name().trim()}
          >
            {saving() ? t("common.saving") : t("settingsCore.profileSaveButton")}
          </button>
        }
      >
        <div class="access-profile-avatar-row flex flex-wrap items-center gap-3">
          <span
            class="access-profile-avatar inline-grid place-items-center flex-none size-[52px] overflow-hidden border border-line-subtle rounded-full bg-river-deep text-ink-inverse text-md font-semibold"
            aria-hidden="true"
          >
            <Show
              when={image()}
              fallback={<span>{initialsFor(name() || props.profile.name)}</span>}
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
              disabled={saving()}
              onClick={() => fileInput?.click()}
            >
              {image()
                ? t("settingsCore.profileChangePhoto")
                : t("settingsCore.profileUploadPhoto")}
            </button>
            <Show when={image()}>
              <button
                type="button"
                class="quiet-button"
                disabled={saving()}
                onClick={() => {
                  setImage(null);
                  setSavedMessage("");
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
            value={name()}
            disabled={saving()}
            onValueChange={(next) => {
              setName(next);
              setSavedMessage("");
            }}
          />
        </label>

        <Show when={error()}>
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
