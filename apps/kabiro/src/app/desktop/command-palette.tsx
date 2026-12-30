import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { localizeBoardStatus } from "../../planning/tickets/ticket-board";
import {
  type LocalePreference,
  localePreference,
  setLocalePreference,
  type TranslationKey,
  t,
} from "../i18n/client";
import { KBD_CLASS } from "../ui/client";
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
import {
  canInstallApp,
  canToggleFullscreen,
  isDocumentFullscreen,
  promptInstallApp,
  toggleDocumentFullscreen,
} from "../ui/pwa";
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
const LOCALES: readonly [LocalePreference, TranslationKey, TranslationKey][] = [
  ["system", "desktop.paletteLanguageSystem", "desktop.paletteKeywordsLanguageSystem"],
  ["en", "desktop.paletteLanguageEn", "desktop.paletteKeywordsLanguageEn"],
  ["de", "desktop.paletteLanguageDe", "desktop.paletteKeywordsLanguageDe"],
];

function projectEntries(p: Props, s: DesktopShellContextValue, name: string): Entry[] {
  const canDev = s.permissions.canDevelopProject();
  const rows: readonly [
    boolean,
    string,
    IconName,
    TranslationKey,
    TranslationKey,
    () => void,
    string?,
    string?,
  ][] = [
    [
      true,
      "action:new-chat",
      "agent",
      "desktop.kabiroAssistant",
      "desktop.paletteKeywordsAssistant",
      () => void s.commands.space.openOrchestrator(true, { toggle: true }),
      name,
      formatShortcut("mod+j"),
    ],
    [
      true,
      "action:new-ticket",
      "plus",
      "common.newTicket",
      "desktop.paletteKeywordsNewTicket",
      () => s.commands.project.openTicketDraft(),
      name,
      "N",
    ],
    [
      true,
      "action:toggle-history",
      "history",
      s.store.boardArchiveTab !== "closed"
        ? "desktop.paletteShowActiveWork"
        : "desktop.paletteShowCompletedHistory",
      "desktop.paletteKeywordsHistory",
      () => {
        s.nav.openBoard();
        s.setStore((st) => {
          st.boardArchiveTab = st.boardArchiveTab === "closed" ? "completed" : "closed";
        });
      },
      name,
    ],
    [
      s.permissions.canManageProject(),
      "action:wallpaper",
      "preview",
      "desktop.paletteChangeWallpaper",
      "desktop.paletteKeywordsWallpaper",
      () => {
        s.nav.openBoard();
        s.windowState.setActiveMenu("profile-menu");
      },
      t("common.appearance"),
    ],
    [
      true,
      "action:trash",
      "trash",
      "desktop.paletteOpenTrash",
      "desktop.paletteKeywordsTrash",
      () => {
        s.nav.openBoard();
        s.setStore((st) => {
          st.boardArchiveTab = "trash";
        });
      },
      name,
    ],
    [
      Boolean(canDev && p.onOpenLocalConnect),
      "action:local-connect",
      "agent",
      "desktop.paletteLocalConnect",
      "desktop.paletteKeywordsLocalConnect",
      () => p.onOpenLocalConnect?.(),
      name,
    ],
    [
      Boolean(canDev && p.onCopyAgentPrompt),
      "action:copy-agent-prompt",
      "agent",
      "desktop.paletteCopyAgentPrompt",
      "desktop.paletteKeywordsCopyAgentPrompt",
      () => p.onCopyAgentPrompt?.(),
      name,
    ],
  ];
  return [
    ...rows
      .filter(([ok]) => ok)
      .map(
        ([, id, icon, lk, kw, run, meta, shortcut]): Entry => ({
          id,
          group: "Actions",
          icon,
          label: t(lk),
          keywords: t(kw),
          run,
          meta,
          shortcut,
        }),
      ),
    ...DESKTOP_SPACES.filter((sp) => sp.isAvailable(s)).map(
      (sp): Entry => ({
        id: sp.paletteId,
        group: "Spaces",
        icon: sp.icon,
        label: t(sp.label),
        keywords: t(sp.keywords),
        run: () => sp.open(s),
        meta: name,
        shortcut: `G ${sp.chordKey.toUpperCase()}`,
      }),
    ),
  ];
}

function buildEntries(p: Props, s: DesktopShellContextValue): Entry[] {
  const project = s.board.selectedProject();
  const list: Entry[] = project ? projectEntries(p, s, project.name) : [];
  const push = (
    group: PaletteGroup,
    id: string,
    icon: IconName,
    label: string,
    keywords: string,
    run: () => void,
    meta?: string,
    shortcut?: string,
  ) => list.push({ id, group, icon, label, keywords, run, meta, shortcut });
  if (s.projectSetup)
    push(
      "Actions",
      "action:new-project",
      "plus",
      t("common.createProject"),
      "project projekt create new neu",
      () => {
        s.windowState.closeMenus();
        s.projectSetup?.open();
      },
      t("common.projects"),
    );
  if (p.onOpenShortcuts)
    push(
      "Actions",
      "action:shortcuts",
      "info",
      t("desktop.keyboardShortcuts"),
      t("desktop.paletteKeywordsShortcuts"),
      p.onOpenShortcuts,
      t("desktop.paletteMetaHelp"),
      "?",
    );
  if (canInstallApp())
    push(
      "Actions",
      "action:install-app",
      "download",
      t("desktop.installApp"),
      t("desktop.paletteKeywordsInstallApp"),
      () => void promptInstallApp(),
      t("desktop.installAppMeta"),
    );
  if (canToggleFullscreen())
    push(
      "Actions",
      "action:fullscreen",
      isDocumentFullscreen() ? "dock-window" : "expand-window",
      t(isDocumentFullscreen() ? "desktop.exitFullscreen" : "desktop.enterFullscreen"),
      t("desktop.paletteKeywordsFullscreen"),
      () => void toggleDocumentFullscreen(),
      t("common.appearance"),
    );
  for (const o of DESKTOP_THEME_OPTIONS)
    push(
      "Actions",
      `action:theme:${o.id}`,
      "preview",
      t(o.paletteLabel),
      t(o.keywords),
      () => setThemePreference(o.id),
      t(themePreference() === o.id ? "common.active" : "common.appearance"),
    );
  for (const [id, lk, kw] of LOCALES)
    push(
      "Actions",
      `action:locale:${id}`,
      "settings",
      t(lk),
      t(kw),
      () => void setLocalePreference(id),
      t(localePreference() === id ? "common.active" : "common.languageLabel"),
    );
  push(
    "Spaces",
    "space:settings",
    "settings",
    t("common.settings"),
    t("desktop.paletteKeywordsSettings"),
    () => s.nav.openSettings(),
    t("desktop.paletteMetaSettings"),
    formatShortcut("mod+,"),
  );
  for (const tk of s.board.scopedTickets()) {
    if (tk.trashedAt) continue;
    const [ref, raw] = [ticketReference(tk.id), s.board.boardStatus(tk)];
    const status = localizeBoardStatus(raw);
    push(
      "Tickets",
      `ticket:${tk.id}`,
      "ticket",
      tk.title,
      `${ref} ${tk.title} ${status} ${raw} ticket`,
      () => s.nav.selectTicket(tk.id),
      `${ref} · ${status}`,
    );
  }
  for (const proj of s.planning.projects() ?? [])
    if (proj.id !== project?.id)
      push(
        "Projects",
        `project:${proj.id}`,
        "folder",
        t("desktop.paletteSwitchToProject", { name: proj.name }),
        `project projekt switch wechseln ${proj.name} ${proj.slug}`,
        () => s.nav.selectProject(proj.id),
        proj.slug,
      );
  return list;
}

export function CommandPalette(props: Props) {
  const s = useDesktopShell();
  const [query, setQuery] = createSignal<string>((prev) => (props.open ? "" : (prev ?? "")));
  const allEntries = createMemo(() => (props.open ? buildEntries(props, s) : []));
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
          <div class="command-palette-search flex items-center gap-2.5 border-b border-line-subtle px-3.5 py-2.5 [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-ink-muted">
            <Icon name="search" />
            <CommandInput
              type="search"
              class="h-6 min-h-0 min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-md leading-[1.4] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint"
              placeholder={t("desktop.paletteSearchPlaceholder")}
              aria-label={t("desktop.paletteSearchAria")}
              autocomplete="off"
              spellcheck={false}
            />
            <kbd class={`command-palette-esc ${KBD_CLASS}`}>Esc</kbd>
          </div>
          <CommandEmpty class="command-palette-empty m-0 hidden px-4 py-6 text-center text-sm text-ink-muted data-[empty]:block">
            {t("desktop.paletteNoMatches", { query: query().trim() })}
          </CommandEmpty>
          <CommandList
            class="command-palette-results min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            aria-label={t("desktop.paletteResultsAria")}
          >
            <For each={grouped()} keyed={(g) => g.group}>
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
                        {item().meta && (
                          <span class="command-palette-option-meta max-w-[40%] flex-none truncate text-xs font-normal text-ink-faint group-data-[highlighted]:text-river-deep group-data-[highlighted]:opacity-85">
                            {item().meta}
                          </span>
                        )}
                        {item().shortcut && (
                          <kbd class={`command-palette-kbd ${KBD_CLASS}`}>{item().shortcut}</kbd>
                        )}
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
