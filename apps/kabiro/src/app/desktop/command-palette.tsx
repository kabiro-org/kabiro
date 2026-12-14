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
import { createChangeEffect } from "../realtime/reads";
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
import { setThemePreference, type ThemePreference, themePreference } from "../ui/theme";
import { type DesktopContext, useDesktopWorkspace } from "./kabiro-view-models";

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
  open: () => boolean;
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

const THEME_OPTIONS: readonly [ThemePreference, TranslationKey, TranslationKey][] = [
  ["system", "desktop.paletteAppearanceSystem", "desktop.paletteKeywordsThemeSystem"],
  ["light", "desktop.paletteAppearanceLight", "desktop.paletteKeywordsThemeLight"],
  ["dark", "desktop.paletteAppearanceDark", "desktop.paletteKeywordsThemeDark"],
];

const LOCALE_OPTIONS: readonly [LocalePreference, TranslationKey, TranslationKey][] = [
  ["system", "desktop.paletteLanguageSystem", "desktop.paletteKeywordsLanguageSystem"],
  ["en", "desktop.paletteLanguageEn", "desktop.paletteKeywordsLanguageEn"],
  ["de", "desktop.paletteLanguageDe", "desktop.paletteKeywordsLanguageDe"],
];

function buildAppearanceAndLanguageEntries(): CommandPaletteEntry[] {
  return [
    ...THEME_OPTIONS.map(([id, labelKey, kwKey]) => ({
      id: `action:theme:${id}`,
      group: "Actions" as const,
      label: t(labelKey),
      meta: themePreference() === id ? t("common.active") : t("common.appearance"),
      icon: "preview" as const,
      keywords: t(kwKey),
      run: () => setThemePreference(id),
    })),
    ...LOCALE_OPTIONS.map(([id, labelKey, kwKey]) => ({
      id: `action:locale:${id}`,
      group: "Actions" as const,
      label: t(labelKey),
      meta: localePreference() === id ? t("common.active") : t("common.languageLabel"),
      icon: "settings" as const,
      keywords: t(kwKey),
      run: () => void setLocalePreference(id),
    })),
  ];
}

function buildPaletteEntries(
  props: CommandPaletteProps,
  desktop: DesktopContext,
  assistantShortcut: string,
): CommandPaletteEntry[] {
  const { signals, permissions, windowState, board, planning } = desktop.core;
  const { workspaceActions } = desktop.controllers;
  const { projectCommands, spaceActions, openWikiSpace } = desktop.commands;
  const { derived } = desktop;
  const project = board.selectedProject();
  const prefEntries = buildAppearanceAndLanguageEntries();
  const entries: CommandPaletteEntry[] = [];

  if (project) {
    const canDev = permissions.canDevelopProject();
    entries.push(
      {
        id: "action:new-chat",
        group: "Actions",
        label: t("desktop.kabiroAssistant"),
        meta: project.name,
        shortcut: assistantShortcut,
        icon: "agent",
        keywords: t("desktop.paletteKeywordsAssistant"),
        run: () => void spaceActions.openOrchestrator(true, { toggle: true }),
      },
      {
        id: "action:new-ticket",
        group: "Actions",
        label: t("common.newTicket"),
        meta: project.name,
        shortcut: "N",
        icon: "plus",
        keywords: t("desktop.paletteKeywordsNewTicket"),
        run: () => projectCommands.openTicketDraft(),
      },
      {
        id: "action:toggle-history",
        group: "Actions",
        label: signals.boardHistoryOpen()
          ? t("desktop.paletteShowActiveWork")
          : t("desktop.paletteShowCompletedHistory"),
        meta: project.name,
        icon: "history",
        keywords: t("desktop.paletteKeywordsHistory"),
        run: () => {
          spaceActions.openHome();
          signals.setBoardHistoryOpen((open) => !open);
        },
      },
      {
        id: "action:wallpaper",
        group: "Actions",
        label: t("desktop.paletteChangeWallpaper"),
        meta: t("common.appearance"),
        icon: "preview",
        keywords: t("desktop.paletteKeywordsWallpaper"),
        run: () => {
          spaceActions.openHome();
          windowState.setActiveMenu("wallpaper-menu");
        },
      },
      ...prefEntries,
      {
        id: "action:trash",
        group: "Actions",
        label: t("desktop.paletteOpenTrash"),
        meta: project.name,
        icon: "trash",
        keywords: t("desktop.paletteKeywordsTrash"),
        run: () =>
          workspaceActions.openWorkspaceTab({
            id: "trash",
            view: "trash",
            label: t("common.trash"),
          }),
      },
    );
    if (canDev && props.onOpenLocalConnect) {
      entries.push({
        id: "action:local-connect",
        group: "Actions",
        label: t("desktop.paletteLocalConnect"),
        meta: project.name,
        icon: "agent",
        keywords: t("desktop.paletteKeywordsLocalConnect"),
        run: () => props.onOpenLocalConnect?.(),
      });
    }
    if (canDev && props.onCopyAgentPrompt) {
      entries.push({
        id: "action:copy-agent-prompt",
        group: "Actions",
        label: t("desktop.paletteCopyAgentPrompt"),
        meta: project.name,
        icon: "agent",
        keywords: t("desktop.paletteKeywordsCopyAgentPrompt"),
        run: () => props.onCopyAgentPrompt?.(),
      });
    }
    if (props.onOpenShortcuts) {
      entries.push({
        id: "action:shortcuts",
        group: "Actions",
        label: t("desktop.keyboardShortcuts"),
        meta: t("desktop.paletteMetaHelp"),
        shortcut: "?",
        icon: "search",
        keywords: t("desktop.paletteKeywordsShortcuts"),
        run: props.onOpenShortcuts,
      });
    }

    const spaceDefs: readonly [
      string,
      TranslationKey,
      IconName,
      TranslationKey,
      () => void,
      boolean,
    ][] = [
      [
        "space:board",
        "desktop.home",
        "home",
        "desktop.paletteKeywordsHome",
        spaceActions.openHome,
        true,
      ],
      [
        "space:agents",
        "desktop.agents",
        "agents",
        "desktop.paletteKeywordsAgents",
        () => derived.openAgentsSpace(false),
        true,
      ],
      [
        "space:system",
        "common.system",
        "system",
        "desktop.paletteKeywordsSystem",
        () => derived.openSystemSpace(false),
        canDev || permissions.canManageProject(),
      ],
      [
        "space:wiki",
        "common.wiki",
        "knowledge",
        "desktop.paletteKeywordsWiki",
        () => void openWikiSpace(false),
        true,
      ],
      [
        "space:live-app",
        "common.preview",
        "preview",
        "desktop.paletteKeywordsPreview",
        () => void spaceActions.openLiveApp(false),
        Boolean(spaceActions.mainPreviewTarget()),
      ],
      [
        "space:my-ide",
        "desktop.ide",
        "ide",
        "desktop.paletteKeywordsIde",
        () => void spaceActions.openPersonalIDE(false),
        canDev,
      ],
    ];
    for (const [id, labelKey, icon, kwKey, run, enabled] of spaceDefs) {
      if (!enabled) continue;
      entries.push({
        id,
        group: "Spaces",
        label: t(labelKey),
        meta: project.name,
        icon,
        keywords: t(kwKey),
        run,
      });
    }
  } else {
    entries.push(...prefEntries);
  }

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
      .filter((ticket) => !ticket.trashedAt && !ticket.convertedToEpicId)
      .map((ticket): CommandPaletteEntry => {
        const ref = ticketReference(ticket.id);
        const rawStatus = board.boardStatus(ticket);
        const status = localizeBoardStatus(rawStatus);
        return {
          id: `ticket:${ticket.id}`,
          group: "Tickets",
          label: ticket.title,
          meta: `${ref} · ${status}`,
          icon: "ticket",
          keywords: `${ref} ${ticket.title} ${status} ${rawStatus} ticket`,
          run: () => workspaceActions.selectTicket(ticket.id, false, true, true),
        };
      }),
    ...(planning.projects.data() ?? [])
      .filter((p) => p.id !== project?.id)
      .map(
        (candidate): CommandPaletteEntry => ({
          id: `project:${candidate.id}`,
          group: "Projects",
          label: t("desktop.paletteSwitchToProject", { name: candidate.name }),
          meta: candidate.slug,
          icon: "folder",
          keywords: `project projekt switch wechseln ${candidate.name} ${candidate.slug}`,
          run: () => workspaceActions.selectProject(candidate.id),
        }),
      ),
  );
  return entries;
}

export function CommandPalette(props: CommandPaletteProps) {
  const desktop = useDesktopWorkspace();
  const [query, setQuery] = createSignal("");
  const quickJumpShortcut = () => formatShortcut("mod+k");
  const assistantShortcut = () => formatShortcut("mod+j");

  const allEntries = createMemo(() => buildPaletteEntries(props, desktop, assistantShortcut()));

  const filtered = createMemo(() => {
    const terms = query().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const entries = allEntries();
    if (!terms.length) {
      return [
        ...entries.filter((e) => e.group === "Actions" || e.group === "Spaces"),
        ...entries.filter((e) => e.group === "Tickets").slice(0, 5),
        ...entries.filter((e) => e.group === "Projects").slice(0, 3),
      ];
    }
    return entries.filter((entry) => {
      const hay = `${entry.label} ${entry.meta ?? ""} ${entry.keywords}`.toLocaleLowerCase();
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

  const entryById = createMemo(() => new Map(filtered().map((entry) => [entry.id, entry])));

  createChangeEffect(props.open, (isOpen) => {
    if (isOpen) setQuery("");
  });

  return (
    <Dialog
      open={props.open()}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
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
            <For each={grouped()} keyed={(section) => section.group}>
              {(section) => (
                <CommandGroup>
                  <CommandGroupLabel class="command-palette-group">
                    {t(GROUP_LABELS[section().group])}
                  </CommandGroupLabel>
                  <For each={section().items} keyed={(entry) => entry.id}>
                    {(entry) => (
                      <CommandItem
                        value={entry().id}
                        label={entry().label}
                        class="command-palette-option"
                      >
                        <CommandItemIcon class="command-palette-option-icon inline-grid size-4 flex-none place-items-center text-ink-muted group-data-[highlighted]:text-river-deep [&_svg]:size-[15px]">
                          <Icon name={entry().icon} />
                        </CommandItemIcon>
                        <span class="command-palette-option-label min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                          {entry().label}
                        </span>
                        <Show when={entry().meta}>
                          {(meta) => (
                            <span class="command-palette-option-meta max-w-[40%] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-ink-faint group-data-[highlighted]:text-river-deep group-data-[highlighted]:opacity-85">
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
