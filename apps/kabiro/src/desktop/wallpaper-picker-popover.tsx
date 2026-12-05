import type { Accessor, SourceAccessor } from "solid-js";
import { For, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import type { DesktopBackground } from "../artworks";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Dialog, DialogBackdrop, DialogContent } from "../ui/dialog";
import type { DesktopProject } from "./contracts";

export interface WallpaperPickerProps {
  open: boolean;
  onClose: () => void;
  selectedProject: Accessor<DesktopProject | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  canManageProject: () => boolean;
  backgroundSaves: SourceAccessor<Record<string, boolean>>;
  backgroundChoices: SourceAccessor<DesktopBackground[]>;
  backgroundPickerExpanded: Accessor<boolean>;
  desktopBackgroundKey: () => DesktopBackgroundKey;
  chooseDesktopBackground: (key: DesktopBackgroundKey) => Promise<void>;
  setBackgroundPickerExpanded: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  id?: string;
}

export function WallpaperPickerPopover(props: WallpaperPickerProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogBackdrop />
      <DialogContent
        class="floating-menu settings-menu wallpaper-menu grid max-h-[calc(100dvh-6rem)] w-[min(var(--menu-settings-width),calc(100vw-2rem))] gap-2 overflow-y-auto p-3"
        id={props.id ?? "wallpaper-popover"}
        aria-label={t("desktop.projectBackground")}
      >
        <Show when={props.open}>
          <Show
            when={props.selectedProject()}
            fallback={
              <p class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted">
                {t("desktop.selectProjectForBackground")}
              </p>
            }
          >
            {(project) => (
              <fieldset
                class="background-picker m-0 grid min-w-0 gap-2 border-0 p-0"
                aria-busy={
                  props.backgroundSaves()[props.selectedProjectID() ?? ""] ? "true" : "false"
                }
              >
                <legend class="mb-1 px-1 font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
                  {t("desktop.projectBackground")}
                </legend>
                <p class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted">
                  {t("desktop.backgroundSharedWith", { project: project().name })}
                  <Show when={!props.canManageProject()}>
                    {" "}
                    {t("desktop.backgroundManagersOnly")}
                  </Show>
                </p>
                <div class="background-options grid gap-1.5" id="background-options">
                  <For each={props.backgroundChoices()}>
                    {(background, index) => (
                      <button
                        type="button"
                        class={`background-option background-${background.key} group grid min-h-[3.25rem] w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-popover-item border border-transparent p-1.5 text-left transition-[translate,scale,color,border-color,background-color,box-shadow] duration-150 ease-standard hover:not-disabled:not-aria-disabled:border-line-accent hover:not-disabled:not-aria-disabled:bg-accent aria-pressed:border-line-accent aria-pressed:bg-accent [&[hidden]]:hidden`}
                        hidden={!props.backgroundPickerExpanded() && index() >= 2}
                        aria-pressed={
                          props.desktopBackgroundKey() === background.key ? "true" : "false"
                        }
                        disabled={!props.canManageProject()}
                        aria-disabled={
                          props.backgroundSaves()[props.selectedProjectID() ?? ""]
                            ? "true"
                            : undefined
                        }
                        onClick={() => void props.chooseDesktopBackground(background.key)}
                      >
                        <span
                          class="background-preview h-[2.8rem] w-[4.5rem] rounded-sm border border-[var(--line-inverse)] bg-cover bg-center shadow-card"
                          style={{ "background-image": `url("/art/${background.key}-thumb.jpg")` }}
                          aria-hidden="true"
                        />
                        <span class="background-copy grid min-w-0 gap-1">
                          <strong class="overflow-hidden leading-[1.05] font-medium whitespace-normal">
                            {background.title}
                          </strong>
                          <small class="leading-[1.35] whitespace-normal">
                            {background.artist}, {background.date}
                          </small>
                        </span>
                        <span
                          class="background-selection size-2 rounded-full border border-line-strong group-aria-pressed:border-river-deep group-aria-pressed:bg-river-deep group-aria-pressed:shadow-[var(--shadow-accent-ring)]"
                          aria-hidden="true"
                        />
                      </button>
                    )}
                  </For>
                </div>
                <button
                  type="button"
                  class="background-expand group w-full rounded-popover-item bg-transparent p-0 text-left hover:bg-transparent aria-expanded:[&_svg]:rotate-180"
                  aria-expanded={props.backgroundPickerExpanded() ? "true" : "false"}
                  aria-controls="background-options"
                  onClick={() => props.setBackgroundPickerExpanded((expanded) => !expanded)}
                >
                  <Show when={!props.backgroundPickerExpanded()}>
                    <span
                      class="background-peek block h-8 overflow-hidden [mask-image:linear-gradient(#000,transparent)]"
                      aria-hidden="true"
                    >
                      <span
                        class={`background-option background-${props.backgroundChoices()[2]?.key} grid min-h-[3.25rem] w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-popover-item border border-transparent p-1.5 text-left`}
                      >
                        <span
                          class="background-preview h-[2.8rem] w-[4.5rem] rounded-sm border border-[var(--line-inverse)] bg-cover bg-center shadow-card"
                          style={{
                            "background-image": props.backgroundChoices()[2]?.key
                              ? `url("/art/${props.backgroundChoices()[2]?.key}-thumb.jpg")`
                              : undefined,
                          }}
                        />
                        <span class="background-copy grid min-w-0 gap-1">
                          <strong class="overflow-hidden leading-[1.05] font-medium whitespace-normal">
                            {props.backgroundChoices()[2]?.title}
                          </strong>
                          <small class="leading-[1.35] whitespace-normal">
                            {props.backgroundChoices()[2]?.artist},{" "}
                            {props.backgroundChoices()[2]?.date}
                          </small>
                        </span>
                      </span>
                    </span>
                  </Show>
                  <span class="background-expand-label flex min-h-9 items-center justify-center gap-2 rounded-popover-item p-1.5 font-medium group-hover:bg-accent">
                    {props.backgroundPickerExpanded()
                      ? t("desktop.showFewerBackgrounds")
                      : t("desktop.showAllBackgrounds", {
                          count: props.backgroundChoices().length,
                        })}
                    <Icon name="chevron" />
                  </span>
                </button>
                <Show when={props.backgroundSaves()[props.selectedProjectID() ?? ""]}>
                  <p
                    class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted"
                    role="status"
                  >
                    {t("desktop.savingProjectBackground")}
                  </p>
                </Show>
              </fieldset>
            )}
          </Show>
        </Show>
      </DialogContent>
    </Dialog>
  );
}
