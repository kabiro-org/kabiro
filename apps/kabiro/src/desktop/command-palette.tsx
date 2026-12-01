import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Ticket } from "../change/contracts";
import { type LocalePreference, localePreference, setLocalePreference, t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { setThemePreference, type ThemePreference, themePreference } from "../theme";
import { localizeBoardStatus } from "../tickets/ticket-board";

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
  hasLiveApp: () => boolean;
  boardHistoryOpen: () => boolean;
  onSelectTicket: (ticketID: string) => void;
  onSelectProject: (projectID: string) => void;
  onOpenBoard: () => void;
  onOpenWiki: () => void;
  onOpenLiveApp: () => void;
  onOpenIDE: () => void;
  onOpenSettings: () => void;
  onNewChat: () => void;
  onNewTicket: () => void;
  onToggleHistory: () => void;
  onOpenWallpaper: () => void;
  onOpenTrash: () => void;
  onOpenShortcuts?: (() => void) | undefined;
}

const isMac = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? "");

export function CommandPalette(props: CommandPaletteProps) {
  let dialog: HTMLDialogElement | undefined;
  let searchInput: HTMLInputElement | undefined;
  let opener: HTMLElement | null = null;
  const [query, setQuery] = createSignal("");
  const [activeIndex, setActiveIndex] = createSignal(0);

  const modKey = () => (isMac() ? "⌘" : `${t("desktop.keyCtrl")}+`);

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
          label: t("desktop.factoryAssistant"),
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

  createEffect(
    () => filtered().length,
    () => {
      setActiveIndex(0);
    },
  );

  createEffect(props.open, (isOpen) => {
    const el = dialog;
    if (!el) return;
    if (isOpen) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setActiveIndex(0);
      if (!el.open) el.showModal();
      queueMicrotask(() => searchInput?.focus({ preventScroll: true }));
    } else if (el.open) {
      el.close();
      opener?.focus({ preventScroll: true });
      opener = null;
    }
  });

  onCleanup(() => {
    if (dialog?.open) dialog.close();
  });

  function activate(entry: CommandPaletteEntry) {
    props.onClose();
    entry.run();
  }

  function handleKeyDown(event: KeyboardEvent) {
    const list = filtered();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (list.length > 0) setActiveIndex((i) => (i + 1) % list.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (list.length > 0) setActiveIndex((i) => (i - 1 + list.length) % list.length);
    } else if (event.key === "Enter") {
      const selected = list[activeIndex()];
      if (selected) {
        event.preventDefault();
        activate(selected);
      }
    }
  }

  return (
    <dialog
      ref={dialog}
      class="command-palette glass-dialog mx-auto mt-[var(--palette-top-offset)] mb-auto max-h-[min(520px,calc(100dvh-120px))] w-[min(560px,calc(100vw-24px))] overflow-hidden p-0 animate-[dialog-in_var(--duration-fast)_var(--ease-enter)] backdrop:bg-[color-mix(in_srgb,var(--color-ink)_22%,transparent)] backdrop:[backdrop-filter:blur(2px)]"
      aria-label={t("desktop.paletteAria")}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === dialog) props.onClose();
      }}
    >
      <div class="command-palette-surface flex max-h-[inherit] flex-col">
        <label class="command-palette-search flex items-center gap-2.5 border-b border-line-subtle px-3.5 py-3 [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-ink-muted">
          <Icon name="search" />
          <input
            ref={searchInput}
            type="search"
            class="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-md leading-[1.4] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint"
            value={query()}
            placeholder={t("desktop.paletteSearchPlaceholder")}
            aria-label={t("desktop.paletteSearchAria")}
            autocomplete="off"
            spellcheck={false}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <kbd class="command-palette-esc flex-none rounded-xs border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-1.5 py-0.5 font-mono text-[11px] font-medium leading-[1.2] text-ink-muted">
            Esc
          </kbd>
        </label>

        <div
          class="command-palette-results min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
          role="listbox"
          aria-label={t("desktop.paletteResultsAria")}
        >
          <Show
            when={filtered().length > 0}
            fallback={
              <p
                class="command-palette-empty m-0 px-4 py-6 text-center text-sm text-ink-muted"
                role="status"
              >
                {t("desktop.paletteNoMatches", { query: query().trim() })}
              </p>
            }
          >
            <For each={filtered()} keyed={(entry) => entry.id}>
              {(entry, index) => {
                const isFirstInGroup = () =>
                  index() === 0 || filtered()[index() - 1]?.group !== entry().group;
                const isActive = () => index() === activeIndex();
                return (
                  <>
                    <Show when={isFirstInGroup()}>
                      <div class="command-palette-group px-2.5 pt-2 pb-1 first:pt-1 font-mono text-[10px] font-semibold leading-[1.2] tracking-[0.08em] text-ink-faint uppercase">
                        {groupLabel(entry().group)}
                      </div>
                    </Show>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive() ? "true" : "false"}
                      class="command-palette-option group flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left font-sans text-sm font-medium leading-[1.3] text-ink shadow-none data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                      data-selected={isActive() ? "true" : "false"}
                      onMouseEnter={() => setActiveIndex(index())}
                      onClick={() => activate(entry())}
                    >
                      <span
                        class="command-palette-option-icon inline-grid size-4 flex-none place-items-center text-ink-muted group-data-[selected=true]:text-river-deep [&_svg]:size-[15px]"
                        aria-hidden="true"
                      >
                        <Icon name={entry().icon} />
                      </span>
                      <span class="command-palette-option-label min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                        {entry().label}
                      </span>
                      <Show when={entry().meta}>
                        {(meta) => (
                          <span class="command-palette-option-meta max-w-[40%] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-ink-faint group-data-[selected=true]:text-river-deep group-data-[selected=true]:opacity-85">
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
                    </button>
                  </>
                );
              }}
            </For>
          </Show>
        </div>

        <footer
          class="command-palette-footer flex flex-wrap items-center gap-3 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_45%,transparent)] px-3.5 py-2 text-[11px] text-ink-faint"
          aria-hidden="true"
        >
          <span>{t("desktop.paletteFooterNavigate")}</span>
          <span>{t("desktop.paletteFooterOpen")}</span>
          <span>{t("desktop.paletteFooterQuickJump", { modKey: modKey() })}</span>
          <span>{t("desktop.paletteFooterAssistant", { modKey: modKey() })}</span>
        </footer>
      </div>
    </dialog>
  );
}
