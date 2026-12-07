import { createEffect, createSignal, For, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import { emptyResponseSchema, protocolRequest } from "../api-client";
import { desktopBackgrounds } from "../artworks";
import { plainErrorMessage } from "../command-error";
import { isLocalePreference, localePreference, setLocalePreference, t } from "../i18n/client";
import { Icon } from "../icon";
import { getSignOutDestination } from "../server-functions/access";
import { serverCall } from "../server-functions/result";
import { setThemePreference, type ThemePreference, themePreference } from "../theme";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ChoiceSelect } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/tabs";
import type { KabiroDesktopProps } from "./contracts";
import type { TopDockModel } from "./kabiro-view-models";

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; label: () => string }> = [
  { id: "system", label: () => t("common.system") },
  { id: "light", label: () => t("common.light") },
  { id: "dark", label: () => t("common.dark") },
];

function userInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`.toUpperCase();
}

function userAvatarUrl(user: KabiroDesktopProps["session"]["user"]): string | undefined {
  const candidate = user as { image?: unknown; avatarUrl?: unknown };
  const raw =
    typeof candidate.image === "string"
      ? candidate.image
      : typeof candidate.avatarUrl === "string"
        ? candidate.avatarUrl
        : undefined;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function prefetchSettingsChunk() {
  void import("./settings-workspace").catch(() => {});
}

function DockWallpaperSection(props: { model: TopDockModel }) {
  const [hoveredBackground, setHoveredBackground] = createSignal<DesktopBackgroundKey>();
  const activeBackground = () => {
    const key =
      hoveredBackground() ?? props.model.desktopBackgroundKey?.() ?? desktopBackgrounds[0]?.key;
    return desktopBackgrounds.find((item) => item.key === key) ?? desktopBackgrounds[0];
  };
  const savingBackground = () =>
    Boolean(props.model.backgroundSaves?.()[props.model.selectedProjectID() ?? ""]);

  return (
    <Show when={props.model.selectedProject()}>
      <fieldset
        class="dock-wallpaper-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 py-2.5"
        aria-label={t("desktop.projectBackground")}
        aria-busy={savingBackground() ? "true" : "false"}
        onPointerLeave={() => setHoveredBackground(undefined)}
      >
        <div class="dock-wallpaper-header flex items-center justify-between gap-2">
          <legend class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.wallpaper")}
          </legend>
          <Show
            when={savingBackground()}
            fallback={
              <Show when={props.model.canManageProject && !props.model.canManageProject()}>
                <small class="dock-wallpaper-lock text-[11px] text-ink-muted">
                  {t("desktop.managersOnly")}
                </small>
              </Show>
            }
          >
            <small class="dock-wallpaper-lock text-[11px] text-ink-muted" role="status">
              {t("common.saving")}
            </small>
          </Show>
        </div>
        <div class="dock-wallpaper-grid grid grid-cols-3 gap-1.5">
          <For each={desktopBackgrounds}>
            {(background) => {
              const selected = () => props.model.desktopBackgroundKey?.() === background.key;
              const canManage = () => props.model.canManageProject?.() ?? false;
              return (
                <button
                  type="button"
                  class="dock-wallpaper-swatch relative block aspect-[16/10] min-h-0 w-full cursor-pointer overflow-hidden rounded-xs border-[1.5px] border-line-subtle bg-code p-0 shadow-none transition-[transform,border-color,box-shadow] duration-150 ease-standard hover:not-disabled:-translate-y-px hover:not-disabled:border-line-strong hover:not-disabled:shadow-control data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-river-deep)_24%,transparent)]"
                  aria-label={t("desktop.wallpaperByArtist", {
                    title: background.title,
                    artist: background.artist,
                  })}
                  aria-pressed={selected() ? "true" : "false"}
                  data-selected={selected() ? "true" : "false"}
                  title={t("desktop.wallpaperTitleWithDate", {
                    title: background.title,
                    artist: background.artist,
                    date: background.date,
                  })}
                  disabled={!canManage()}
                  aria-disabled={savingBackground() ? "true" : undefined}
                  onPointerEnter={() => setHoveredBackground(background.key)}
                  onFocus={() => setHoveredBackground(background.key)}
                  onBlur={() => setHoveredBackground(undefined)}
                  onClick={() => void props.model.chooseDesktopBackground?.(background.key)}
                >
                  <img
                    src={background.image}
                    alt=""
                    loading="lazy"
                    class="pointer-events-none block size-full object-cover"
                  />
                  <Show when={selected()}>
                    <span
                      class="dock-wallpaper-check absolute right-1 bottom-1 grid size-4 place-items-center rounded-full bg-river-deep text-[10px] font-semibold leading-none text-ink-inverse shadow-[0_1px_3px_rgb(0_0_0/0.25)]"
                      aria-hidden="true"
                    >
                      ✓
                    </span>
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
        <Show when={activeBackground()}>
          {(bg) => (
            <p class="dock-wallpaper-caption m-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-ink-muted">
              <strong class="font-medium text-ink">{bg().title}</strong> · {bg().artist}
            </p>
          )}
        </Show>
      </fieldset>
    </Show>
  );
}

export function DockProfileMenu(props: {
  model: TopDockModel;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const [signingOut, setSigningOut] = createSignal(false);
  const [avatarFailed, setAvatarFailed] = createSignal(false);
  const currentUser = () => props.model.userProfile?.() ?? props.model.bootstrap.session.user;
  const rawAvatarSrc = () => userAvatarUrl(currentUser());
  createEffect(rawAvatarSrc, () => {
    setAvatarFailed(false);
  });
  const avatarSrc = () => (avatarFailed() ? undefined : rawAvatarSrc());

  async function signOut() {
    if (signingOut()) return;
    setSigningOut(true);
    try {
      const destination = await serverCall(getSignOutDestination({ data: [] }));
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
      else location.reload();
    } catch (cause) {
      props.model.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.signOutFailed"),
      );
      setSigningOut(false);
    }
  }

  return (
    <div class="dock-profile-control relative inline-flex items-center">
      <Popover
        open={props.model.activeMenu() === "profile-menu"}
        onOpenChange={(next) => {
          if (next) {
            if (props.model.activeMenu() !== "profile-menu") props.model.toggleMenu("profile-menu");
          } else if (props.model.activeMenu() === "profile-menu") {
            props.model.closeMenus();
          }
        }}
      >
        <PopoverTrigger
          class="dock-avatar-trigger relative inline-flex size-9 min-h-0 min-w-0 flex-none items-center justify-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-sm font-medium text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)]"
          aria-label={
            props.model.settingsAlertCount() > 0
              ? t("desktop.accountMenuForWithAlerts", {
                  name: currentUser().name,
                  count: props.model.settingsAlertCount(),
                })
              : t("desktop.accountMenuFor", { name: currentUser().name })
          }
          data-active={
            props.model.activeMenu() === "profile-menu" || props.model.space() === "settings"
              ? "true"
              : "false"
          }
          data-tip={currentUser().name}
        >
          <span
            class="dock-avatar-circle inline-grid size-[26px] place-items-center overflow-hidden rounded-full bg-accent-strong font-mono text-[10px] font-semibold leading-none text-river-deep max-[640px]:size-6"
            aria-hidden="true"
          >
            <Show when={avatarSrc()} fallback={userInitials(currentUser().name)}>
              {(src) => (
                <img
                  class="dock-avatar-image block size-full object-cover"
                  src={src()}
                  alt=""
                  referrerpolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                />
              )}
            </Show>
          </span>
          <Show when={props.model.settingsAlertCount() > 0}>
            <span
              class="dock-alert-dot absolute top-1 right-1 size-[7px] rounded-full bg-warning shadow-[0_0_0_2px_var(--color-warning-soft)]"
              aria-hidden="true"
            />
          </Show>
        </PopoverTrigger>

        <PopoverContent
          class="floating-menu dock-account-menu grid max-h-[calc(100dvh-72px)] w-[min(17.5rem,calc(100vw-24px))] gap-2.5"
          id="profile-popover"
          align="end"
          sideOffset={8}
          aria-label={t("common.account")}
        >
          <div class="settings-identity grid gap-1 border-b border-line-subtle px-1.5 pt-0.5 pb-2.5">
            <small class="font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
              {t("desktop.signedInAs")}
            </small>
            <strong class="font-medium [overflow-wrap:anywhere]">{currentUser().name}</strong>
            <span class="text-xs leading-[1.35] text-ink-muted [overflow-wrap:anywhere]">
              {currentUser().email}
            </span>
          </div>
          <div class="dock-account-links grid gap-0.5 border-t border-line-subtle pt-1.5">
            <button
              type="button"
              class="dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted"
              onPointerEnter={prefetchSettingsChunk}
              onFocus={prefetchSettingsChunk}
              onClick={() => {
                props.model.closeMenus();
                props.model.openSettings(
                  props.model.settingsAlertCount() > 0
                    ? { scope: "project", category: "monitoring" }
                    : undefined,
                );
              }}
            >
              <Icon name="settings" />
              <span class="dock-account-label flex-1">{t("common.settings")}</span>
              <Show
                when={props.model.settingsAlertCount() > 0}
                fallback={
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    ⌘,
                  </kbd>
                }
              >
                <span class="dock-attention-badge inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill bg-river-deep px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
                  {props.model.settingsAlertCount()}
                </span>
              </Show>
            </button>
            <Show when={props.onOpenShortcuts}>
              {(openShortcuts) => (
                <button
                  type="button"
                  class="dock-account-item flex min-h-[34px] w-full items-center gap-2 rounded-popover-item border-0 bg-transparent px-2 text-left text-sm font-medium text-ink shadow-none transition-[color,background-color] duration-150 ease-standard hover:bg-accent hover:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted"
                  onClick={() => {
                    props.model.closeMenus();
                    openShortcuts()();
                  }}
                >
                  <Icon name="search" />
                  <span class="dock-account-label flex-1">{t("desktop.keyboardShortcuts")}</span>
                  <kbd class="dock-account-kbd rounded-xs border border-line-subtle px-1 py-0.5 font-mono text-[10px] font-medium leading-[1.2] text-ink-muted">
                    ?
                  </kbd>
                </button>
              )}
            </Show>
          </div>
          <div class="dock-appearance-section m-0 grid min-w-0 gap-1.5 border-0 border-t border-line-subtle px-0 pt-2 pb-0">
            <span class="p-0 text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase">
              {t("common.appearance")}
            </span>
            <ToggleGroup
              class="dock-appearance-segmented grid grid-cols-3 gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
              aria-label={t("common.appearance")}
              value={[themePreference()]}
              onValueChange={(values) => {
                const next = values[0] as ThemePreference | undefined;
                if (next && next !== themePreference()) setThemePreference(next);
              }}
            >
              <For each={THEME_OPTIONS}>
                {(option) => (
                  <Toggle
                    value={option.id}
                    class="dock-appearance-option inline-flex min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-150 ease-standard hover:not-aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-aria-pressed:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active"
                  >
                    {option.label()}
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>
          <div class="dock-language-section flex items-center justify-between gap-2 border-t border-line-subtle pt-2">
            <span
              id="dock-language-label"
              class="text-xs font-semibold tracking-[0.04em] text-ink-faint uppercase"
            >
              {t("common.languageLabel")}
            </span>
            <ChoiceSelect
              id="dock-language-select"
              aria-label={t("common.languageLabel")}
              class="dock-language-select h-7! min-h-7! rounded-sm border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] py-0! pl-2! pr-2! text-xs font-medium text-ink shadow-none"
              value={localePreference()}
              options={[
                { value: "system", label: t("common.languageSystem") },
                { value: "en", label: t("common.languageEn") },
                { value: "de", label: t("common.languageDe") },
              ]}
              onChange={(value) => {
                if (isLocalePreference(value)) void setLocalePreference(value);
              }}
            />
          </div>
          <DockWallpaperSection model={props.model} />
          <button
            type="button"
            class="dock-signout-button min-h-[34px] w-full rounded-popover-item border border-line-danger bg-danger-surface px-3 py-1.5 text-sm font-medium text-danger shadow-none transition-[background-color,border-color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-danger)_14%,transparent)]"
            disabled={signingOut()}
            onClick={() => void signOut()}
          >
            {signingOut() ? t("desktop.signingOut") : t("common.signOut")}
          </button>
        </PopoverContent>
      </Popover>
    </div>
  );
}
