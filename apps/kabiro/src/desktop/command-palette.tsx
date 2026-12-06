import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Ticket } from "../change/contracts";
import { type LocalePreference, localePreference, setLocalePreference, t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { setThemePreference, type ThemePreference, themePreference } from "../theme";
import { localizeBoardStatus } from "../tickets/ticket-board";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandList,
} from "../ui/command";
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from "../ui/dialog";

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
  selectedProject: () => { readonly id: string; readonly name: string } | undefined;
  projects: () => readonly {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
  }[];
  tickets: () => readonly Ticket[];
  boardStatus: (ticket: Ticket) => string;
  canDevelop: () => boolean;
  canManage?: (() => boolean) | undefined;
  hasLiveApp: () => boolean;
  boardHistoryOpen: () => boolean;
  onSelectTicket: (ticketID: string) => void;
  onSelectProject: (projectID: string) => void;
  onOpenBoard: () => void;
  onOpenAgents: () => void;
  onOpenSystem: () => void;
  onOpenWiki: () => void;
  onOpenLiveApp: () => void;
  onOpenIDE: () => void;
  onOpenLocalConnect?: (() => void) | undefined;
  onCopyAgentPrompt?: (() => void) | undefined;
  onOpenSettings: () => void;
  onNewChat: () => void;
  onNewTicket: () => void;
  onToggleHistory: () => void;
  onOpenWallpaper: () => void;
  onOpenTrash: () => void;
  onOpenShortcuts?: (() => void) | undefined;
}

export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = createSignal("");

  const modKey = () => formatShortcut("mod+k").replace(/k$/i, "");

  function groupLabel(group: CommandPaletteEntry["group"]): string {
    switch (group) {
      case "Tickets":
        return t("common.tickets");
      case "Actions":
        return t("desktop.paletteGroupActions");
      case "Spaces":
        return t("desktop.paletteGroupSpaces");
      case "Projects":
        return t("common.projects");
    }
  }

  const allEntries = createMemo<CommandPaletteEntry[]>(() => {
    const entries: CommandPaletteEntry[] = [];
    const project = props.selectedProject();

    const appearanceAndLanguageEntries: CommandPaletteEntry[] = [
      ...(
        [
          {
            id: "system" as const,
            label: t("desktop.paletteAppearanceSystem"),
            keywords: t("desktop.paletteKeywordsThemeSystem"),
          },
          {
            id: "light" as const,
            label: t("desktop.paletteAppearanceLight"),
            keywords: t("desktop.paletteKeywordsThemeLight"),
          },
          {
            id: "dark" as const,
            label: t("desktop.paletteAppearanceDark"),
            keywords: t("desktop.paletteKeywordsThemeDark"),
          },
        ] satisfies readonly { id: ThemePreference; label: string; keywords: string }[]
      ).map((option) => ({
        id: `action:theme:${option.id}`,
        group: "Actions" as const,
        label: option.label,
        meta: themePreference() === option.id ? t("common.active") : t("common.appearance"),
        icon: "preview" as const,
        keywords: option.keywords,
        run: () => setThemePreference(option.id),
      })),
      ...(
        [
          {
            id: "system" as const,
            label: t("desktop.paletteLanguageSystem"),
            keywords: t("desktop.paletteKeywordsLanguageSystem"),
          },
          {
            id: "en" as const,
            label: t("desktop.paletteLanguageEn"),
            keywords: t("desktop.paletteKeywordsLanguageEn"),
          },
          {
            id: "de" as const,
            label: t("desktop.paletteLanguageDe"),
            keywords: t("desktop.paletteKeywordsLanguageDe"),
          },
        ] satisfies readonly { id: LocalePreference; label: string; keywords: string }[]
      ).map((option) => ({
        id: `action:locale:${option.id}`,
        group: "Actions" as const,
        label: option.label,
        meta: localePreference() === option.id ? t("common.active") : t("common.languageLabel"),
        icon: "settings" as const,
        keywords: option.keywords,
        run: () => void setLocalePreference(option.id),
      })),
    ];

    if (project) {
      entries.push(
        {
          id: "action:new-chat",
          group: "Actions",
          label: t("desktop.kabiroAssistant"),
          meta: project.name,
          shortcut: `${modKey()}J`,
          icon: "agent",
          keywords: t("desktop.paletteKeywordsAssistant"),
          run: props.onNewChat,
        },
        {
          id: "action:new-ticket",
          group: "Actions",
          label: t("desktop.newTicket"),
          meta: project.name,
          shortcut: "N",
          icon: "plus",
          keywords: t("desktop.paletteKeywordsNewTicket"),
          run: props.onNewTicket,
        },
        {
          id: "action:toggle-history",
          group: "Actions",
          label: props.boardHistoryOpen()
            ? t("desktop.paletteShowActiveWork")
            : t("desktop.paletteShowCompletedHistory"),
          meta: project.name,
          icon: "history",
          keywords: t("desktop.paletteKeywordsHistory"),
          run: props.onToggleHistory,
        },
        {
          id: "action:wallpaper",
          group: "Actions",
          label: t("desktop.paletteChangeWallpaper"),
          meta: t("common.appearance"),
          icon: "preview",
          keywords: t("desktop.paletteKeywordsWallpaper"),
          run: props.onOpenWallpaper,
        },
        ...appearanceAndLanguageEntries,
        {
          id: "action:trash",
          group: "Actions",
          label: t("desktop.paletteOpenTrash"),
          meta: project.name,
          icon: "trash",
          keywords: t("desktop.paletteKeywordsTrash"),
          run: props.onOpenTrash,
        },
        ...(props.canDevelop() && props.onOpenLocalConnect
          ? [
              {
                id: "action:local-connect",
                group: "Actions" as const,
                label: t("desktop.paletteLocalConnect"),
                meta: project.name,
                icon: "agent" as const,
                keywords: t("desktop.paletteKeywordsLocalConnect"),
                run: () => props.onOpenLocalConnect?.(),
              },
            ]
          : []),
        ...(props.canDevelop() && props.onCopyAgentPrompt
          ? [
              {
                id: "action:copy-agent-prompt",
                group: "Actions" as const,
                label: t("desktop.paletteCopyAgentPrompt"),
                meta: project.name,
                icon: "agent" as const,
                keywords: t("desktop.paletteKeywordsCopyAgentPrompt"),
                run: () => props.onCopyAgentPrompt?.(),
              },
            ]
          : []),
        ...(props.onOpenShortcuts
          ? [
              {
                id: "action:shortcuts",
                group: "Actions" as const,
                label: t("desktop.keyboardShortcuts"),
                meta: t("desktop.paletteMetaHelp"),
                shortcut: "?",
                icon: "search" as const,
                keywords: t("desktop.paletteKeywordsShortcuts"),
                run: props.onOpenShortcuts,
              },
            ]
          : []),
      );
    } else {
      entries.push(...appearanceAndLanguageEntries);
    }

    if (project) {
      entries.push(
        {
          id: "space:board",
          group: "Spaces",
          label: t("desktop.home"),
          meta: project.name,
          icon: "home",
          keywords: t("desktop.paletteKeywordsHome"),
          run: props.onOpenBoard,
        },
        {
          id: "space:agents",
          group: "Spaces",
          label: t("desktop.agents"),
          meta: project.name,
          icon: "agents",
          keywords: t("desktop.paletteKeywordsAgents"),
          run: props.onOpenAgents,
        },
        ...(props.canDevelop() || props.canManage?.()
          ? [
              {
                id: "space:system",
                group: "Spaces" as const,
                label: t("desktop.system"),
                meta: project.name,
                icon: "system" as const,
                keywords: t("desktop.paletteKeywordsSystem"),
                run: props.onOpenSystem,
              },
            ]
          : []),
        {
          id: "space:wiki",
          group: "Spaces",
          label: t("common.wiki"),
          meta: project.name,
          icon: "knowledge",
          keywords: t("desktop.paletteKeywordsWiki"),
          run: props.onOpenWiki,
        },
      );
      if (props.hasLiveApp()) {
        entries.push({
          id: "space:live-app",
          group: "Spaces",
          label: t("desktop.preview"),
          meta: project.name,
          icon: "preview",
          keywords: t("desktop.paletteKeywordsPreview"),
          run: props.onOpenLiveApp,
        });
      }
      if (props.canDevelop()) {
        entries.push({
          id: "space:my-ide",
          group: "Spaces",
          label: t("desktop.ide"),
          meta: project.name,
          icon: "ide",
          keywords: t("desktop.paletteKeywordsIde"),
          run: props.onOpenIDE,
        });
      }
    }

    entries.push({
      id: "space:settings",
      group: "Spaces",
      label: t("common.settings"),
      meta: t("desktop.paletteMetaSettings"),
      icon: "settings",
      keywords: t("desktop.paletteKeywordsSettings"),
      run: props.onOpenSettings,
    });

    const activeTickets = props
      .tickets()
      .filter((ticket) => !ticket.trashedAt && !ticket.convertedToEpicId);
    for (const ticket of activeTickets) {
      const ref = ticketReference(ticket.id);
      const rawStatus = props.boardStatus(ticket);
      const status = localizeBoardStatus(rawStatus);
      entries.push({
        id: `ticket:${ticket.id}`,
        group: "Tickets",
        label: ticket.title,
        meta: `${ref} · ${status}`,
        icon: "ticket",
        keywords: `${ref} ${ticket.title} ${status} ${rawStatus} ticket`,
        run: () => props.onSelectTicket(ticket.id),
      });
    }

    const otherProjects = props.projects().filter((p) => p.id !== project?.id);
    for (const candidate of otherProjects) {
      entries.push({
        id: `project:${candidate.id}`,
        group: "Projects",
        label: t("desktop.paletteSwitchToProject", { name: candidate.name }),
        meta: candidate.slug,
        icon: "folder",
        keywords: `project projekt switch wechseln ${candidate.name} ${candidate.slug}`,
        run: () => props.onSelectProject(candidate.id),
      });
    }

    return entries;
  });

  const filtered = createMemo(() => {
    const terms = query().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const entries = allEntries();
    if (terms.length === 0) {
      const topTickets = entries.filter((e) => e.group === "Tickets").slice(0, 5);
      const actionsAndSpaces = entries.filter((e) => e.group === "Actions" || e.group === "Spaces");
      const projects = entries.filter((e) => e.group === "Projects").slice(0, 3);
      return [...actionsAndSpaces, ...topTickets, ...projects];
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
      if (last && last.group === entry.group) last.items.push(entry);
      else groups.push({ group: entry.group, items: [entry] });
    }
    return groups;
  });

  const entryById = createMemo(() => new Map(filtered().map((entry) => [entry.id, entry])));

  createEffect(props.open, (isOpen) => {
    if (isOpen) setQuery("");
  });

  function activateById(id: string) {
    const entry = entryById().get(id);
    if (!entry) return;
    props.onClose();
    entry.run();
  }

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
          onAction={activateById}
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
                    {groupLabel(section().group)}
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
            <span>{t("desktop.paletteFooterQuickJump", { modKey: modKey() })}</span>
            <span>{t("desktop.paletteFooterAssistant", { modKey: modKey() })}</span>
          </footer>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
