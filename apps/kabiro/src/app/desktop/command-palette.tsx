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
import { searchTickets } from "./board-projection";
import {
  DESKTOP_SPACES,
  DESKTOP_THEME_OPTIONS,
  type DesktopShellContextValue,
  useDesktopShell,
} from "./desktop-space-state";

type PaletteGroup = "Tickets" | "Actions" | "Spaces" | "Projects";
export type CommandPaletteEntry = {
  id: string;
  group: PaletteGroup;
  label: string;
  meta?: string;
  shortcut?: string;
  icon: IconName;
  keywords: string;
  run: () => void;
};
export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onOpenLocalConnect?: (() => void) | undefined;
  onCopyAgentPrompt?: (() => void) | undefined;
  onOpenShortcuts?: (() => void) | undefined;
}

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

const entry = (
  id: string,
  group: PaletteGroup,
  label: string,
  icon: IconName,
  keywords: string,
  run: () => void,
  meta?: string,
  shortcut?: string,
): CommandPaletteEntry => ({
  id,
  group,
  label,
  icon,
  keywords,
  run,
  ...(meta ? { meta } : {}),
  ...(shortcut ? { shortcut } : {}),
});

function buildProjectEntries(
  props: CommandPaletteProps,
  shell: DesktopShellContextValue,
  project: NonNullable<ReturnType<DesktopShellContextValue["board"]["selectedProject"]>>,
  assistantShortcut: string,
): CommandPaletteEntry[] {
  const { permissions, store, setStore, windowState, controllers, commands } = shell;
  const { workspaceActions } = controllers;
  const { projectCommands, spaceActions } = commands;
  const canDev = permissions.canDevelopProject();
  const rows: Array<
    [string, string, IconName, string, () => void, string?, string?] | false | undefined
  > = [
    [
      "action:new-chat",
      t("desktop.kabiroAssistant"),
      "agent",
      t("desktop.paletteKeywordsAssistant"),
      () => void spaceActions.openOrchestrator(true, { toggle: true }),
      project.name,
      assistantShortcut,
    ],
    [
      "action:new-ticket",
      t("common.newTicket"),
      "plus",
      t("desktop.paletteKeywordsNewTicket"),
      () => projectCommands.openTicketDraft(),
      project.name,
      "N",
    ],
    [
      "action:toggle-history",
      t(
        store.boardHistoryOpen
          ? "desktop.paletteShowActiveWork"
          : "desktop.paletteShowCompletedHistory",
      ),
      "history",
      t("desktop.paletteKeywordsHistory"),
      () => {
        spaceActions.openHome();
        setStore((s) => {
          s.boardHistoryOpen = !s.boardHistoryOpen;
        });
      },
      project.name,
    ],
    permissions.canManageProject() && [
      "action:wallpaper",
      t("desktop.paletteChangeWallpaper"),
      "preview",
      t("desktop.paletteKeywordsWallpaper"),
      () => {
        spaceActions.openHome();
        windowState.setActiveMenu("profile-menu");
      },
      t("common.appearance"),
    ],
    [
      "action:trash",
      t("desktop.paletteOpenTrash"),
      "trash",
      t("desktop.paletteKeywordsTrash"),
      () =>
        workspaceActions.openWorkspaceTab({ id: "trash", view: "trash", label: t("common.trash") }),
      project.name,
    ],
    canDev &&
      props.onOpenLocalConnect && [
        "action:local-connect",
        t("desktop.paletteLocalConnect"),
        "agent",
        t("desktop.paletteKeywordsLocalConnect"),
        () => props.onOpenLocalConnect?.(),
        project.name,
      ],
    canDev &&
      props.onCopyAgentPrompt && [
        "action:copy-agent-prompt",
        t("desktop.paletteCopyAgentPrompt"),
        "agent",
        t("desktop.paletteKeywordsCopyAgentPrompt"),
        () => props.onCopyAgentPrompt?.(),
        project.name,
      ],
  ];
  return [
    ...rows
      .filter((r): r is NonNullable<Exclude<typeof r, false>> => Boolean(r))
      .map(([id, label, icon, kw, run, meta, shortcut]) =>
        entry(id, "Actions", label, icon, kw, run, meta, shortcut),
      ),
    ...DESKTOP_SPACES.filter((s) => s.isAvailable(shell)).map((s) =>
      entry(
        s.paletteId,
        "Spaces",
        t(s.label),
        s.icon,
        t(s.keywords),
        () => s.open(shell, false),
        project.name,
        `G ${s.chordKey.toUpperCase()}`,
      ),
    ),
  ];
}

function buildPaletteEntries(
  props: CommandPaletteProps,
  shell: DesktopShellContextValue,
  assistantShortcut: string,
): CommandPaletteEntry[] {
  const { board, planning, projectSetup, windowState, controllers } = shell;
  const { workspaceActions } = controllers;
  const project = board.selectedProject();
  const globalActions: CommandPaletteEntry[] = [
    ...(projectSetup
      ? [
          entry(
            "action:new-project",
            "Actions",
            t("common.createProject"),
            "plus",
            "project projekt create new neu",
            () => {
              windowState.closeMenus();
              projectSetup.open();
            },
            t("common.projects"),
          ),
        ]
      : []),
    ...(props.onOpenShortcuts
      ? [
          entry(
            "action:shortcuts",
            "Actions",
            t("desktop.keyboardShortcuts"),
            "info",
            t("desktop.paletteKeywordsShortcuts"),
            props.onOpenShortcuts,
            t("desktop.paletteMetaHelp"),
            "?",
          ),
        ]
      : []),
  ];
  const prefs = [
    ...DESKTOP_THEME_OPTIONS.map((o) =>
      entry(
        `action:theme:${o.id}`,
        "Actions",
        t(o.paletteLabel),
        "preview",
        t(o.keywords),
        () => setThemePreference(o.id),
        t(themePreference() === o.id ? "common.active" : "common.appearance"),
      ),
    ),
    ...LOCALE_OPTIONS.map(([id, labelKey, kwKey]) =>
      entry(
        `action:locale:${id}`,
        "Actions",
        t(labelKey),
        "settings",
        t(kwKey),
        () => void setLocalePreference(id),
        t(localePreference() === id ? "common.active" : "common.languageLabel"),
      ),
    ),
  ];
  return [
    ...(project ? buildProjectEntries(props, shell, project, assistantShortcut) : []),
    ...globalActions,
    ...prefs,
    entry(
      "space:settings",
      "Spaces",
      t("common.settings"),
      "settings",
      t("desktop.paletteKeywordsSettings"),
      () => workspaceActions.openSettings(),
      t("desktop.paletteMetaSettings"),
      formatShortcut("mod+,"),
    ),
    ...board
      .scopedTickets()
      .filter((tk) => !tk.trashedAt && !tk.convertedToEpicId)
      .map((tk) => {
        const [ref, raw] = [ticketReference(tk.id), board.boardStatus(tk)];
        const status = localizeBoardStatus(raw);
        return entry(
          `ticket:${tk.id}`,
          "Tickets",
          tk.title,
          "ticket",
          `${ref} ${tk.title} ${status} ${raw} ticket`,
          () => workspaceActions.selectTicket(tk.id, false, true, true),
          `${ref} · ${status}`,
        );
      }),
    ...(planning.projects.data() ?? [])
      .filter((p) => p.id !== project?.id)
      .map((p) =>
        entry(
          `project:${p.id}`,
          "Projects",
          t("desktop.paletteSwitchToProject", { name: p.name }),
          "folder",
          `project projekt switch wechseln ${p.name} ${p.slug}`,
          () => workspaceActions.selectProject(p.id),
          p.slug,
        ),
      ),
  ];
}

export function CommandPalette(props: CommandPaletteProps) {
  const shell = useDesktopShell();
  const [query, setQuery] = createSignal<string>((prev) => (props.open ? "" : (prev ?? "")));
  const quickJumpShortcut = () => formatShortcut("mod+k");
  const assistantShortcut = () => formatShortcut("mod+j");
  const allEntries = createMemo(() =>
    props.open ? buildPaletteEntries(props, shell, assistantShortcut()) : [],
  );

  const filtered = createMemo(() => {
    if (!props.open) return [];
    const q = query().trim();
    const terms = q.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const entries = allEntries();
    if (!terms.length)
      return [
        ...entries.filter((e) => e.group === "Actions" || e.group === "Spaces"),
        ...entries.filter((e) => e.group === "Tickets").slice(0, 5),
        ...entries.filter((e) => e.group === "Projects").slice(0, 3),
      ];
    const nonTickets = entries.filter((e) => {
      if (e.group === "Tickets") return false;
      const hay = `${e.label} ${e.meta ?? ""} ${e.keywords}`.toLocaleLowerCase();
      return terms.every((term) => hay.includes(term));
    });
    const ticketEntries = new Map(
      entries.filter((e) => e.group === "Tickets").map((e) => [e.id, e]),
    );
    const matchedTickets = searchTickets(
      shell.board.scopedTickets().filter((tk) => !tk.convertedToEpicId),
      q,
      {
        extraText: (tk) => {
          const raw = shell.board.boardStatus(tk);
          return `${raw} ${localizeBoardStatus(raw)} ticket`;
        },
      },
    )
      .map((tk) => ticketEntries.get(`ticket:${tk.id}`))
      .filter((e): e is CommandPaletteEntry => Boolean(e));
    return [...nonTickets, ...matchedTickets];
  });

  const grouped = createMemo(() => {
    const groups: { group: PaletteGroup; items: CommandPaletteEntry[] }[] = [];
    for (const item of filtered()) {
      const last = groups.at(-1);
      if (last?.group === item.group) last.items.push(item);
      else groups.push({ group: item.group, items: [item] });
    }
    return groups;
  });
  const entryById = createMemo(() => new Map(filtered().map((e) => [e.id, e])));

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
            const item = entryById().get(id);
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
          <footer
            class="command-palette-footer flex flex-wrap items-center gap-3 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_45%,transparent)] px-3.5 py-2 text-[11px] text-ink-faint"
            aria-hidden="true"
          >
            <span>{t("desktop.paletteFooterNavigate")}</span>
            <span>{t("desktop.paletteFooterOpen")}</span>
            <span>{t("desktop.paletteFooterQuickJump", { modKey: quickJumpShortcut() })}</span>
            <span>{t("desktop.paletteFooterAssistant", { modKey: assistantShortcut() })}</span>
          </footer>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
