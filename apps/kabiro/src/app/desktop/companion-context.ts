import { createSignal } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import type { SlashQuickAction } from "../../agents/skills/chat-picker";
import { ticketReference } from "../../planning/projects/contracts";
import { type TranslationKey, t } from "../i18n/client";
import {
  activeOrchestratorConversationId,
  type DesktopShellContextValue,
  isRunningProjectChange,
  sessionSelectionKey,
} from "./desktop-space-state";
import type { ContextChipEntry, QueuedComposerMessage, StarterChip } from "./kabiro-composer";
import type { SwitcherBuildSummary } from "./thread-switcher";

export type ComposerQueueEntry = QueuedComposerMessage & {
  readonly targetTicketId?: string | null | undefined;
  readonly isBuild?: boolean | undefined;
};

const clampField = (v: string, max: number) => {
  const s = v.trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

export function normalizeContextEntries(entries: readonly ContextChipEntry[]): ContextChipEntry[] {
  const [seen, out] = [new Set<string>(), [] as ContextChipEntry[]];
  for (const entry of entries) {
    const [id, label] = [entry.item.id.trim().slice(0, 400), clampField(entry.item.label, 160)];
    const key = `${entry.item.kind}:${id}`;
    if (!id || !label || seen.has(key)) continue;
    seen.add(key);
    const sub = entry.item.subtitle ? clampField(entry.item.subtitle, 160) : undefined;
    out.push({
      item: {
        kind: entry.item.kind,
        id,
        label,
        ...(sub ? { subtitle: sub } : {}),
        ...(entry.item.meta ? { meta: entry.item.meta } : {}),
      },
      passive: entry.passive,
    });
    if (out.length >= 6) break;
  }
  return out;
}

export const normalizeContextItems = (items: readonly ContextItem[]): ContextItem[] =>
  normalizeContextEntries(items.map((item) => ({ item }))).map((e) => e.item);

export function companionDraftScope(
  shell: DesktopShellContextValue,
  ticketOverride?: string | null,
): string {
  const tid =
    ticketOverride !== undefined ? (ticketOverride ?? undefined) : shell.assistantTicketID();
  return shell.agentState.agentCommandScope(
    "project-message",
    tid ?? sessionSelectionKey(shell.store.session) ?? null,
  );
}

export function selectRunningBuilds(shell: DesktopShellContextValue): SwitcherBuildSummary[] {
  const [pid, byId] = [shell.selectedProjectID(), shell.board.ticketIndex().byID];
  return shell
    .changes()
    .filter((c) => isRunningProjectChange(c, pid))
    .map((c) => ({
      id: c.id,
      title: byId.get(c.id)?.title ?? t("desktop.activeBuild"),
      state: c.state,
      deliveryState: c.deliveryState,
      buildTurnState: c.buildTurnState,
    }));
}

export function buildOrchestratorSlashActions(
  shell: DesktopShellContextValue,
  options?: { readonly dock?: boolean | undefined },
): SlashQuickAction[] {
  const sid = activeOrchestratorConversationId(
    shell.store.session,
    shell.conversationState.current(),
  );
  return [
    {
      id: "new",
      command: "new",
      label: t("desktop.islandNewSession"),
      description: t("desktop.slashActionNewThreadDesc"),
      run: () => shell.commands.space.startNewSession(options?.dock ? { dock: true } : undefined),
    },
    {
      id: "ticket",
      command: "ticket",
      label: t("common.newTicket"),
      description: t("desktop.slashActionNewTicketDesc"),
      run: () => shell.commands.project.openTicketDraft(),
    },
    ...(sid && !shell.assistantTicketID()
      ? [
          {
            id: "settle",
            command: "settle",
            label: t("desktop.islandSettle"),
            description: t("desktop.islandSettleSessionTip"),
            run: () => void shell.commands.space.settleSession(sid, true),
          },
        ]
      : []),
  ];
}

const SPACE_EXPLICIT_KINDS: Readonly<Record<string, ReadonlySet<ContextItem["kind"]>>> = {
  system: new Set(["service", "datastore", "topology", "release", "incident"]),
  knowledge: new Set(["wiki", "file"]),
  "ticket-draft": new Set(["draft"]),
  board: new Set(["epic"]),
};

export function resolvePassiveContextItem(
  core: Pick<
    DesktopShellContextValue,
    "windowState" | "studio" | "planning" | "board" | "personalDrafts" | "selectedProjectID"
  >,
  projectIDOverride?: string,
): ContextItem | undefined {
  const [space, explicit] = [core.windowState.desktopSpace(), core.studio.activeContextItem()];
  if (explicit && SPACE_EXPLICIT_KINDS[space]?.has(explicit.kind)) return explicit;
  if (space === "board") {
    const epicId = core.planning.selectedEpicID();
    const epic = epicId ? core.board.epicList().find((e) => e.id === epicId) : undefined;
    return epic
      ? { kind: "epic", id: epic.id, label: epic.title, subtitle: t("common.epic") }
      : undefined;
  }
  if (space === "ticket-draft") {
    const [active, pid] = [
      core.windowState.activeEphemeral(),
      projectIDOverride ?? core.selectedProjectID(),
    ];
    const tabID =
      active?.view === "ticket-draft" ? active.id : pid ? `ticket-draft:${pid}` : undefined;
    if (!tabID) return undefined;
    const draft = core.personalDrafts.get(tabID);
    return {
      kind: "draft",
      id: draft?.id ?? tabID,
      label: draft?.title?.trim() || t("common.newTicket"),
      subtitle: t("common.draft"),
    };
  }
  return undefined;
}

export function buildComposerContextEntries(
  shell: DesktopShellContextValue,
  includePassive: boolean,
): ContextChipEntry[] {
  const passive = includePassive ? resolvePassiveContextItem(shell) : undefined;
  return normalizeContextEntries([
    ...(passive && !shell.studio.isPassiveDismissed(`${passive.kind}:${passive.id}`)
      ? [{ item: passive, passive: true }]
      : []),
    ...shell.studio.pinnedContextItems().map((item) => ({ item, passive: false })),
  ]);
}

export function buildProjectMentionCatalog(shell: DesktopShellContextValue): ContextItem[] {
  const items: ContextItem[] = [
    ...shell.board
      .ticketList()
      .filter((tk) => !tk.trashedAt && !tk.convertedToEpicId)
      .map(
        (tk): ContextItem => ({
          kind: "ticket",
          id: tk.id,
          label: tk.title,
          subtitle: ticketReference(tk.id),
        }),
      ),
    ...shell.board.epicList().map(
      (e): ContextItem => ({
        kind: "epic",
        id: e.id,
        label: e.title,
        subtitle: t("common.epic"),
      }),
    ),
  ];
  const activeCtx = shell.studio.activeContextItem();
  if (activeCtx && !items.some((i) => i.kind === activeCtx.kind && i.id === activeCtx.id))
    items.unshift(activeCtx);
  return items;
}

const makeStarters = (
  defs: readonly [string, TranslationKey, TranslationKey, boolean][],
  vars?: Record<string, string>,
): StarterChip[] =>
  defs.map(([id, lk, pk, autoSend]) => ({ id, label: t(lk), prompt: t(pk, vars), autoSend }));

export function buildContextualStarters(shell: DesktopShellContextValue): StarterChip[] {
  const [space, passive] = [shell.windowState.desktopSpace(), resolvePassiveContextItem(shell)];
  if (space === "knowledge" && passive?.kind === "wiki")
    return makeStarters(
      [
        [
          "wiki-check-code",
          "desktop.starterWikiCheckCode",
          "desktop.starterWikiCheckCodePrompt",
          true,
        ],
        [
          "wiki-tickets",
          "desktop.starterWikiDeriveTickets",
          "desktop.starterWikiDeriveTicketsPrompt",
          false,
        ],
      ],
      { title: passive.label },
    );
  if (space === "system" && passive)
    return makeStarters(
      [
        [
          "studio-explain",
          "desktop.starterStudioExplain",
          "desktop.starterStudioExplainPrompt",
          true,
        ],
        [
          "studio-change",
          "desktop.starterStudioPlanChange",
          "desktop.starterStudioPlanChangePrompt",
          false,
        ],
      ],
      { label: passive.label },
    );
  if (space === "ticket-draft")
    return makeStarters([
      [
        "draft-criteria",
        "desktop.starterDraftCriteria",
        "desktop.starterDraftCriteriaPrompt",
        true,
      ],
    ]);
  if (space === "board")
    return makeStarters([
      ["board-idea", "desktop.starterIdeaLabel", "desktop.starterIdeaPrompt", false],
      ["board-status", "desktop.starterStatusLabel", "desktop.starterStatusPrompt", true],
      [
        "board-arch",
        "desktop.starterArchitectureLabel",
        "desktop.starterArchitecturePrompt",
        false,
      ],
    ]);
  return [];
}

export function createComposerQueueStore() {
  const [queues, setQueues] = createSignal<Record<string, ComposerQueueEntry[]>>({});
  const [editingByScope, setEditingByScope] = createSignal<Record<string, string | undefined>>({});
  const [drainingScopes, setDrainingScopes] = createSignal<ReadonlySet<string>>(new Set());

  const items = (scope: string): readonly ComposerQueueEntry[] => queues()[scope] ?? [];
  const editingId = (scope: string) => {
    const id = editingByScope()[scope];
    return id && items(scope).some((m) => m.id === id) ? id : undefined;
  };
  const setEditingId = (scope: string, id: string | undefined) =>
    setEditingByScope((prev) => ({ ...prev, [scope]: id }));
  const patchQueue = (scope: string, fn: (cur: ComposerQueueEntry[]) => ComposerQueueEntry[]) =>
    setQueues((prev) => ({ ...prev, [scope]: fn(prev[scope] ?? []) }));

  return {
    items,
    editingId,
    setEditingId,
    isDraining: (scope: string) => drainingScopes().has(scope),
    enqueue(
      scope: string,
      input: {
        readonly text: string;
        readonly contextItems?: readonly ContextItem[] | undefined;
        readonly targetTicketId?: string | null | undefined;
        readonly isBuild?: boolean | undefined;
      },
    ): boolean {
      if ((queues()[scope] ?? []).length >= 5) return false;
      patchQueue(scope, (cur) => [
        ...cur,
        {
          id: crypto.randomUUID(),
          text: input.text,
          ...(input.contextItems?.length ? { contextItems: [...input.contextItems] } : {}),
          ...(input.targetTicketId !== undefined ? { targetTicketId: input.targetTicketId } : {}),
          ...(input.isBuild ? { isBuild: true } : {}),
        },
      ]);
      return true;
    },
    update(scope: string, id: string, text: string) {
      const trimmed = text.trim();
      patchQueue(scope, (cur) =>
        trimmed
          ? cur.map((m) => (m.id === id ? { ...m, text: trimmed } : m))
          : cur.filter((m) => m.id !== id),
      );
      if (!trimmed && editingByScope()[scope] === id) setEditingId(scope, undefined);
    },
    remove(scope: string, id: string) {
      patchQueue(scope, (cur) => cur.filter((m) => m.id !== id));
      if (editingByScope()[scope] === id) setEditingId(scope, undefined);
    },
    popNext(scope: string): ComposerQueueEntry | undefined {
      if (drainingScopes().has(scope) || editingId(scope)) return undefined;
      const [head, ...rest] = queues()[scope] ?? [];
      if (!head) return undefined;
      setQueues((prev) => ({ ...prev, [scope]: rest }));
      return head;
    },
    async sendNow(scope: string, id: string, runner: (entry: ComposerQueueEntry) => Promise<void>) {
      const found = (queues()[scope] ?? []).find((m) => m.id === id);
      if (!found) return;
      patchQueue(scope, (cur) => cur.filter((m) => m.id !== id));
      if (editingByScope()[scope] === id) setEditingId(scope, undefined);
      setDrainingScopes((prev) => new Set([...prev, scope]));
      try {
        await runner(found);
      } finally {
        setDrainingScopes((prev) => {
          const next = new Set(prev);
          next.delete(scope);
          return next;
        });
      }
    },
  };
}
