import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { localizeBoardStatus } from "../../planning/tickets/ticket-board";
import {
  type LocalePreference,
  localePreference,
  setLocalePreference,
  type TranslationKey,
  t,
} from "../i18n/client";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandList,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
} from "../ui/dialog";
import { Icon, type IconName } from "../ui/icon";
import { setThemePreference, themePreference } from "../ui/theme";
import {
  DESKTOP_SPACES,
  DESKTOP_THEME_OPTIONS,
  type DesktopShellContextValue,
  useDesktopShell,
} from "./desktop-space-state";

type PaletteGroup = "Tickets" | "Actions" | "Spaces" | "Projects";
type Entry = {
  id: string;
  group: PaletteGroup;
  label: string;
  meta?: string | undefined;
  shortcut?: string | undefined;
  icon: IconName;
  keywords: string;
  run: () => void;
};
type Props = {
  open: boolean;
  onClose: () => void;
  onOpenLocalConnect?: (() => void) | undefined;
  onCopyAgentPrompt?: (() => void) | undefined;
  onOpenShortcuts?: (() => void) | undefined;
};

const GROUP_LABELS: Record<PaletteGroup, TranslationKey> = {
  Tickets: "common.tickets",
  Actions: "desktop.paletteGroupActions",
  Spaces: "desktop.paletteGroupSpaces",
  Projects: "common.projects",
};
const LOCALE_OPTIONS: readonly [LocalePreference, TranslationKey, TranslationKey][] = [
  ["system", "desktop.paletteLanguageSystem", "desktop.paletteKeywordsLanguageSystem"],
  ["en", "desktop.paletteLanguageEn", "desktop.paletteKeywordsLanguageEn"],
  ["de", "desktop.paletteLanguageDe", "desktop.paletteKeywordsLanguageDe"],
];

function buildProjectEntries(
  props: Props,
  shell: DesktopShellContextValue,
  projectName: string,
): Entry[] {
  const { permissions, store, setStore, windowState, workspaceActions, commands } = shell;
  const canDev = permissions.canDevelopProject();
  return [
    {
      id: "action:new-chat",
      group: "Actions",
      label: t("desktop.kabiroAssistant"),
      icon: "agent",
      keywords: t("desktop.paletteKeywordsAssistant"),
      meta: projectName,
      shortcut: formatShortcut("mod+j"),
      run: () => void commands.spaceActions.openOrchestrator(true, { toggle: true }),
    },
    {
      id: "action:new-ticket",
      group: "Actions",
      label: t("common.newTicket"),
      icon: "plus",
      keywords: t("desktop.paletteKeywordsNewTicket"),
      meta: projectName,
      shortcut: "N",
      run: () => commands.projectCommands.openTicketDraft(),
    },
    {
      id: "action:toggle-history",
      group: "Actions",
      label: t(
        store.boardHistoryOpen
          ? "desktop.paletteShowActiveWork"
          : "desktop.paletteShowCompletedHistory",
      ),
      icon: "history",
      keywords: t("desktop.paletteKeywordsHistory"),
      meta: projectName,
      run: () => {
        workspaceActions.openBoard();
        setStore((s) => {
          s.boardHistoryOpen = !s.boardHistoryOpen;
        });
      },
    },
    ...(permissions.canManageProject()
      ? [
          {
            id: "action:wallpaper",
            group: "Actions" as const,
            label: t("desktop.paletteChangeWallpaper"),
            icon: "preview" as const,
            keywords: t("desktop.paletteKeywordsWallpaper"),
            meta: t("common.appearance"),
            run: () => {
              workspaceActions.openBoard();
              windowState.setActiveMenu("profile-menu");
            },
          },
        ]
      : []),
    {
      id: "action:trash",
      group: "Actions",
      label: t("desktop.paletteOpenTrash"),
      icon: "trash",
      keywords: t("desktop.paletteKeywordsTrash"),
      meta: projectName,
      run: () =>
        workspaceActions.openWorkspaceTab({ id: "trash", view: "trash", label: t("common.trash") }),
    },
    ...(canDev && props.onOpenLocalConnect
      ? [
          {
            id: "action:local-connect",
            group: "Actions" as const,
            label: t("desktop.paletteLocalConnect"),
            icon: "agent" as const,
            keywords: t("desktop.paletteKeywordsLocalConnect"),
            meta: projectName,
            run: () => props.onOpenLocalConnect?.(),
          },
        ]
      : []),
    ...(canDev && props.onCopyAgentPrompt
      ? [
          {
            id: "action:copy-agent-prompt",
            group: "Actions" as const,
            label: t("desktop.paletteCopyAgentPrompt"),
            icon: "agent" as const,
            keywords: t("desktop.paletteKeywordsCopyAgentPrompt"),
            meta: projectName,
            run: () => props.onCopyAgentPrompt?.(),
          },
        ]
      : []),
    ...DESKTOP_SPACES.filter((s) => s.isAvailable(shell)).map(
      (s): Entry => ({
        id: s.paletteId,
        group: "Spaces",
        label: t(s.label),
        icon: s.icon,
        keywords: t(s.keywords),
        meta: projectName,
        shortcut: `G ${s.chordKey.toUpperCase()}`,
        run: () => s.open(shell, false),
      }),
    ),
  ];
}

function buildEntries(props: Props, shell: DesktopShellContextValue): Entry[] {
  const { board, planning, projectSetup, windowState, workspaceActions } = shell;
  const project = board.selectedProject();
  return [
    ...(project ? buildProjectEntries(props, shell, project.name) : []),
    ...(projectSetup
      ? [
          {
            id: "action:new-project",
            group: "Actions" as const,
            label: t("common.createProject"),
            icon: "plus" as const,
            keywords: "project projekt create new neu",
            meta: t("common.projects"),
            run: () => {
              windowState.closeMenus();
              projectSetup.open();
            },
          },
        ]
      : []),
    ...(props.onOpenShortcuts
      ? [
          {
            id: "action:shortcuts",
            group: "Actions" as const,
            label: t("desktop.keyboardShortcuts"),
            icon: "info" as const,
            keywords: t("desktop.paletteKeywordsShortcuts"),
            meta: t("desktop.paletteMetaHelp"),
            shortcut: "?",
            run: props.onOpenShortcuts,
          },
        ]
      : []),
    ...DESKTOP_THEME_OPTIONS.map(
      (o): Entry => ({
        id: `action:theme:${o.id}`,
        group: "Actions",
        label: t(o.paletteLabel),
        icon: "preview",
        keywords: t(o.keywords),
        meta: t(themePreference() === o.id ? "common.active" : "common.appearance"),
        run: () => setThemePreference(o.id),
      }),
    ),
    ...LOCALE_OPTIONS.map(
      ([id, labelKey, kwKey]): Entry => ({
        id: `action:locale:${id}`,
        group: "Actions",
        label: t(labelKey),
        icon: "settings",
        keywords: t(kwKey),
        meta: t(localePreference() === id ? "common.active" : "common.languageLabel"),
        run: () => void setLocalePreference(id),
      }),
    ),
    {
      id: "space:settings",
      group: "Spaces",
      label: t("common.settings"),
      icon: "settings",
      keywords: t("desktop.paletteKeywordsSettings"),
      meta: t("desktop.paletteMetaSettings"),
      shortcut: formatShortcut("mod+,"),
      run: () => workspaceActions.openSettings(),
    },
    ...board
      .scopedTickets()
      .filter((tk) => !tk.trashedAt && !tk.convertedToEpicId)
      .map((tk): Entry => {
        const [ref, raw] = [ticketReference(tk.id), board.boardStatus(tk)];
        const status = localizeBoardStatus(raw);
        return {
          id: `ticket:${tk.id}`,
          group: "Tickets",
          label: tk.title,
          icon: "ticket",
          keywords: `${ref} ${tk.title} ${status} ${raw} ticket`,
          meta: `${ref} · ${status}`,
          run: () => workspaceActions.selectTicket(tk.id, false, true, true),
        };
      }),
    ...(planning.projects.data() ?? [])
      .filter((p) => p.id !== project?.id)
      .map(
        (p): Entry => ({
          id: `project:${p.id}`,
          group: "Projects",
          label: t("desktop.paletteSwitchToProject", { name: p.name }),
          icon: "folder",
          keywords: `project projekt switch wechseln ${p.name} ${p.slug}`,
          meta: p.slug,
          run: () => workspaceActions.selectProject(p.id),
        }),
      ),
  ];
}

export function CommandPalette(props: Props) {
  const shell = useDesktopShell();
  const [query, setQuery] = createSignal<string>((prev) => (props.open ? "" : (prev ?? "")));
  const allEntries = createMemo(() => (props.open ? buildEntries(props, shell) : []));
  const filtered = createMemo(() => {
    const entries = allEntries();
    const terms = query().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length)
      return [
        ...entries.filter((e) => e.group === "Actions" || e.group === "Spaces"),
        ...entries.filter((e) => e.group === "Tickets").slice(0, 5),
        ...entries.filter((e) => e.group === "Projects").slice(0, 3),
      ];
    return entries.filter((e) => {
      const hay = `${e.label} ${e.meta ?? ""} ${e.keywords}`.toLocaleLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  });
  const grouped = createMemo(() => {
    const groups: { group: PaletteGroup; items: Entry[] }[] = [];
    for (const item of filtered()) {
      const last = groups.at(-1);
      if (last?.group === item.group) last.items.push(item);
      else groups.push({ group: item.group, items: [item] });
    }
    return groups;
  });

  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && props.onClose()}>
      <DialogBackdrop class="bg-[color-mix(in_srgb,var(--color-ink)_22%,transparent)] [backdrop-filter:blur(2px)]" />
      <DialogContent
        class="command-palette mx-auto mt-[var(--palette-top-offset)] mb-auto max-h-[min(520px,calc(100dvh-120px))] w-[min(560px,calc(100vw-24px))] overflow-hidden p-0"
        initialFocus="input"
      >
        <DialogTitle class="sr-only">{t("desktop.paletteAria")}</DialogTitle>
        <Command
          class="command-palette-surface flex max-h-[inherit] flex-col"
          filter={false}
          query={query()}
          onQueryChange={setQuery}
          onAction={(id) => {
            const item = filtered().find((e) => e.id === id);
            if (!item) return;
            props.onClose();
            item.run();
          }}
        >
          <div class="command-palette-search flex items-center gap-2.5 border-b border-line-subtle px-3.5 py-3 [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-ink-muted">
            <Icon name="search" />
            <CommandInput
              type="search"
              class="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-md leading-[1.4] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint"
              placeholder={t("desktop.paletteSearchPlaceholder")}
              aria-label={t("desktop.paletteSearchAria")}
              autocomplete="off"
              spellcheck={false}
            />
            <kbd class="command-palette-esc flex-none rounded-xs border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-1.5 py-0.5 font-mono text-[11px] font-medium leading-[1.2] text-ink-muted">
              Esc
            </kbd>
          </div>
          <CommandEmpty class="command-palette-empty m-0 px-4 py-6 text-center text-sm text-ink-muted">
            {t("desktop.paletteNoMatches", { query: query().trim() })}
          </CommandEmpty>
          <CommandList
            class="command-palette-results min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
            aria-label={t("desktop.paletteResultsAria")}
          >
            <For each={grouped()} keyed={(s) => s.group}>
              {(section) => (
                <CommandGroup>
                  <CommandGroupLabel class="command-palette-group">
                    {t(GROUP_LABELS[section().group])}
                  </CommandGroupLabel>
                  <For each={section().items} keyed={(e) => e.id}>
                    {(item) => (
                      <CommandItem
                        value={item().id}
                        label={item().label}
                        class="command-palette-option"
                      >
                        <CommandItemIcon class="command-palette-option-icon inline-grid size-4 flex-none place-items-center text-ink-muted group-data-[highlighted]:text-river-deep [&_svg]:size-[15px]">
                          <Icon name={item().icon} />
                        </CommandItemIcon>
                        <span class="command-palette-option-label min-w-0 flex-1 truncate">
                          {item().label}
                        </span>
                        <Show when={item().meta}>
                          {(meta) => (
                            <span class="command-palette-option-meta max-w-[40%] flex-none truncate text-xs font-normal text-ink-faint group-data-[highlighted]:text-river-deep group-data-[highlighted]:opacity-85">
                              {meta()}
                            </span>
                          )}
                        </Show>
                        <Show when={item().shortcut}>
                          {(shortcut) => (
                            <kbd class="command-palette-kbd flex-none rounded-xs border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-1.5 py-0.5 font-mono text-[11px] font-medium leading-[1.2] text-ink-muted">
                              {shortcut()}
                            </kbd>
                          )}
                        </Show>
                      </CommandItem>
                    )}
                  </For>
                </CommandGroup>
              )}
            </For>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
