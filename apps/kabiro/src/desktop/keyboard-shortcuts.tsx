import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { For } from "solid-js";
import { t } from "../i18n/client";
import { SettingsDialog } from "../ui/settings-dialog";

interface ShortcutGroup {
  readonly title: string;
  readonly items: ReadonlyArray<{
    readonly label: string;
    readonly keys: readonly string[];
  }>;
}

export function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const groups = (): readonly ShortcutGroup[] => [
    {
      title: t("desktop.shortcutsGroupNavigation"),
      items: [
        { label: t("desktop.shortcutQuickJump"), keys: [formatShortcut("mod+k")] },
        { label: t("desktop.shortcutToggleOrchestrator"), keys: [formatShortcut("mod+j")] },
        { label: t("desktop.shortcutGoHome"), keys: ["G", "H"] },
        { label: t("desktop.shortcutGoAgents"), keys: ["G", "A"] },
        { label: t("desktop.shortcutGoSystem"), keys: ["G", "S"] },
        { label: t("desktop.shortcutGoWiki"), keys: ["G", "W"] },
        { label: t("desktop.shortcutGoIde"), keys: ["G", "I"] },
        { label: t("desktop.shortcutGoPreview"), keys: ["G", "P"] },
        { label: t("desktop.shortcutOpenSettings"), keys: [formatShortcut("mod+,")] },
      ],
    },
    {
      title: t("desktop.shortcutsGroupTicketsWriting"),
      items: [
        { label: t("desktop.shortcutNewManualTicket"), keys: ["N"] },
        { label: t("desktop.shortcutMoveBoardCards"), keys: ["J", "K"] },
        { label: t("desktop.shortcutOpenFocusedCard"), keys: ["Enter"] },
        { label: t("desktop.shortcutOpenBeside"), keys: ["⌥", t("desktop.keyClick")] },
        { label: t("desktop.shortcutInsertOrVoice"), keys: ["/"] },
        { label: t("desktop.shortcutSendOrQueue"), keys: ["Enter"] },
        { label: t("desktop.shortcutNewLine"), keys: ["Shift", "Enter"] },
      ],
    },
    {
      title: t("desktop.shortcutsGroupPanelsControls"),
      items: [
        { label: t("desktop.shortcutResetSplit"), keys: [t("desktop.keyDoubleClickDivider")] },
        { label: t("desktop.shortcutNavigateMenus"), keys: ["↑", "↓", "Enter"] },
        { label: t("desktop.shortcutDismissPopover"), keys: ["Esc"] },
        { label: t("desktop.shortcutShowShortcuts"), keys: ["?"] },
      ],
    },
  ];

  return (
    <SettingsDialog
      open={props.open()}
      title={t("desktop.keyboardShortcuts")}
      subtitle={t("desktop.shortcutsSubtitle")}
      onClose={props.onClose}
    >
      <div class="shortcuts-grid grid gap-4">
        <For each={groups()}>
          {(group) => (
            <section class="shortcuts-group grid gap-2" aria-label={group.title}>
              <h3 class="m-0 font-mono text-xs font-semibold leading-[1.3] tracking-[var(--tracking-wide)] text-ink-muted uppercase">
                {group.title}
              </h3>
              <ul class="shortcuts-list m-0 grid list-none divide-y divide-line-subtle overflow-hidden rounded-md border border-line-subtle bg-card p-0">
                <For each={group.items}>
                  {(item) => (
                    <li class="shortcuts-row flex items-center justify-between gap-3 px-3 py-2 text-sm text-ink">
                      <span>{item.label}</span>
                      <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                        <For each={item.keys}>
                          {(key) => (
                            <kbd class="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-xs border border-line-default bg-chrome px-1.5 font-mono text-[11px] font-semibold leading-none text-ink-soft">
                              {key}
                            </kbd>
                          )}
                        </For>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          )}
        </For>
      </div>
    </SettingsDialog>
  );
}
