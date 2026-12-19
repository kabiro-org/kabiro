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
  type DesktopActionsContextValue,
  type DesktopLayoutContextValue,
  type DesktopProjectContextValue,
  type DesktopSessionContextValue,
  useDesktopActions,
  useDesktopLayout,
  useDesktopProject,
  useDesktopSession,
} from "./desktop-space-state";

export type CommandPaletteEntry = {
  id: string;
  group: "Tickets" | "Actions" | "Spaces" | "Projects";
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

const GROUP_LABELS: Record<CommandPaletteEntry["group"], TranslationKey> = {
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

const action = (
  id: string,
  label: string,
  icon: IconName,
  keywords: string,
  run: () => void,
  meta?: string,
  shortcut?: string,
): CommandPaletteEntry => ({
  id,
  group: "Actions",
  label,
  icon,
  keywords,
  run,
  ...(meta ? { meta } : {}),
  ...(shortcut ? { shortcut } : {}),
});

function buildPaletteEntries(
  props: CommandPaletteProps,
  deps: {
    session: DesktopSessionContextValue;
    project: DesktopProjectContextValue;
    layout: DesktopLayoutContextValue;
    actions: DesktopActionsContextValue;
  },
  assistantShortcut: string,
): CommandPaletteEntry[] {
  const { permissions } = deps.session;
  const { signals, board, planning } = deps.project;
  const { windowState } = deps.layout;
  const { workspaceActions } = deps.actions.controllers;
  const { projectCommands, spaceActions } = deps.actions.commands;
  const project = board.selectedProject();
  const prefEntries: CommandPaletteEntry[] = [
    ...DESKTOP_THEME_OPTIONS.map((o) =>
      action(
        `action:theme:${o.id}`,
        t(o.paletteLabel),
        "preview",
        t(o.keywords),
        () => setThemePreference(o.id),
        t(themePreference() === o.id ? "common.active" : "common.appearance"),
      ),
    ),
    ...LOCALE_OPTIONS.map(([id, labelKey, kwKey]) =>
      action(
        `action:locale:${id}`,
        t(labelKey),
        "settings",
        t(kwKey),
        () => void setLocalePreference(id),
        t(localePreference() === id ? "common.active" : "common.languageLabel"),
      ),
    ),
  ];
  const entries: CommandPaletteEntry[] = [];

  if (project) {
    const canDev = permissions.canDevelopProject();
    entries.push(
      action(
        "action:new-chat",
        t("desktop.kabiroAssistant"),
        "agent",
        t("desktop.paletteKeywordsAssistant"),
        () => void spaceActions.openOrchestrator(true, { toggle: true }),
        project.name,
        assistantShortcut,
      ),
      action(
        "action:new-ticket",
        t("common.newTicket"),
        "plus",
        t("desktop.paletteKeywordsNewTicket"),
        () => projectCommands.openTicketDraft(),
        project.name,
        "N",
      ),
      action(
        "action:toggle-history",
        t(
          signals.boardHistoryOpen()
            ? "desktop.paletteShowActiveWork"
            : "desktop.paletteShowCompletedHistory",
        ),
        "history",
        t("desktop.paletteKeywordsHistory"),
        () => {
          spaceActions.openHome();
          signals.setBoardHistoryOpen((o) => !o);
        },
        project.name,
      ),
      action(
        "action:wallpaper",
        t("desktop.paletteChangeWallpaper"),
        "preview",
        t("desktop.paletteKeywordsWallpaper"),
        () => {
          spaceActions.openHome();
          windowState.setActiveMenu("profile-menu");
        },
        t("common.appearance"),
      ),
      ...prefEntries,
      action(
        "action:trash",
        t("desktop.paletteOpenTrash"),
        "trash",
        t("desktop.paletteKeywordsTrash"),
        () =>
          workspaceActions.openWorkspaceTab({
            id: "trash",
            view: "trash",
            label: t("common.trash"),
          }),
        project.name,
      ),
      ...(canDev && props.onOpenLocalConnect
        ? [
            action(
              "action:local-connect",
              t("desktop.paletteLocalConnect"),
              "agent",
              t("desktop.paletteKeywordsLocalConnect"),
              () => props.onOpenLocalConnect?.(),
              project.name,
            ),
          ]
        : []),
      ...(canDev && props.onCopyAgentPrompt
        ? [
            action(
              "action:copy-agent-prompt",
              t("desktop.paletteCopyAgentPrompt"),
              "agent",
              t("desktop.paletteKeywordsCopyAgentPrompt"),
              () => props.onCopyAgentPrompt?.(),
              project.name,
            ),
          ]
        : []),
      ...(props.onOpenShortcuts
        ? [
            action(
              "action:shortcuts",
              t("desktop.keyboardShortcuts"),
              "search",
              t("desktop.paletteKeywordsShortcuts"),
              props.onOpenShortcuts,
              t("desktop.paletteMetaHelp"),
              "?",
            ),
          ]
        : []),
      ...DESKTOP_SPACES.filter((s) => s.isAvailable(deps)).map(
        (s): CommandPaletteEntry => ({
          id: s.paletteId,
          group: "Spaces",
          label: t(s.label),
          meta: project.name,
          icon: s.icon,
          keywords: t(s.keywords),
          run: () => s.open(deps, false),
        }),
      ),
    );
  } else entries.push(...prefEntries);

  entries.push(
    {
      id: "space:inbox",
      group: "Spaces",
      label: t("common.inbox"),
      meta: t("knowledge.inboxPersonal"),
      icon: "inbox",
      keywords: "inbox posteingang notifications benachrichtigungen anfragen requests updates",
      run: () =>
        workspaceActions.openWorkspaceTab({ id: "inbox", view: "inbox", label: t("common.inbox") }),
    },
    {
      id: "space:settings",
      group: "Spaces",
      label: t("common.settings"),
      meta: t("desktop.paletteMetaSettings"),
      icon: "settings",
      keywords: t("desktop.paletteKeywordsSettings"),
      run: () => workspaceActions.openSettings(),
    },
    ...board
      .scopedTickets()
      .filter((tk) => !tk.trashedAt && !tk.convertedToEpicId)
      .map((tk): CommandPaletteEntry => {
        const ref = ticketReference(tk.id);
        const raw = board.boardStatus(tk);
        const status = localizeBoardStatus(raw);
        return {
          id: `ticket:${tk.id}`,
          group: "Tickets",
          label: tk.title,
          meta: `${ref} · ${status}`,
          icon: "ticket",
          keywords: `${ref} ${tk.title} ${status} ${raw} ticket`,
          run: () => workspaceActions.selectTicket(tk.id, false, true, true),
        };
      }),
    ...(planning.projects.data() ?? [])
      .filter((p) => p.id !== project?.id)
      .map(
        (p): CommandPaletteEntry => ({
          id: `project:${p.id}`,
          group: "Projects",
          label: t("desktop.paletteSwitchToProject", { name: p.name }),
          meta: p.slug,
          icon: "folder",
          keywords: `project projekt switch wechseln ${p.name} ${p.slug}`,
          run: () => workspaceActions.selectProject(p.id),
        }),
      ),
  );
  return entries;
}

export function CommandPalette(props: CommandPaletteProps) {
  const session = useDesktopSession();
  const project = useDesktopProject();
  const layout = useDesktopLayout();
  const actions = useDesktopActions();
  const [query, setQuery] = createSignal<string>((prev) => (props.open ? "" : (prev ?? "")));
  const quickJumpShortcut = () => formatShortcut("mod+k");
  const assistantShortcut = () => formatShortcut("mod+j");
  const allEntries = createMemo(() =>
    props.open
      ? buildPaletteEntries(props, { session, project, layout, actions }, assistantShortcut())
      : [],
  );

  const filtered = createMemo(() => {
    if (!props.open) return [];
    const terms = query().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const entries = allEntries();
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
    const groups: { group: CommandPaletteEntry["group"]; items: CommandPaletteEntry[] }[] = [];
    for (const entry of filtered()) {
      const last = groups.at(-1);
      if (last?.group === entry.group) last.items.push(entry);
      else groups.push({ group: entry.group, items: [entry] });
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
            const entry = entryById().get(id);
            if (!entry) return;
            props.onClose();
            entry.run();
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
                    {(entry) => (
                      <CommandItem
                        value={entry().id}
                        label={entry().label}
                        class="command-palette-option"
                      >
                        <CommandItemIcon class="command-palette-option-icon inline-grid size-4 flex-none place-items-center text-ink-muted group-data-[highlighted]:text-river-deep [&_svg]:size-[15px]">
                          <Icon name={entry().icon} />
                        </CommandItemIcon>
                        <span class="command-palette-option-label min-w-0 flex-1 truncate">
                          {entry().label}
                        </span>
                        <Show when={entry().meta}>
                          {(meta) => (
                            <span class="command-palette-option-meta max-w-[40%] flex-none truncate text-xs font-normal text-ink-faint group-data-[highlighted]:text-river-deep group-data-[highlighted]:opacity-85">
                              {meta()}
                            </span>
                          )}
                        </Show>
                        <Show when={entry().shortcut}>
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
