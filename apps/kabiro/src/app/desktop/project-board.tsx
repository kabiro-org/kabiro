import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Show } from "solid-js";
import type { BoardStage } from "#domain/interface";
import { type Epic, ticketReference } from "../../planning/projects/contracts";
import type { Ticket } from "../../planning/tickets/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { rpc } from "../../platform/rpc/client";
import { plainErrorFor, plainErrorMessage } from "../../shared/command-error";
import { formatPlural, t } from "../i18n/client";
import { createAsyncRead, runOptimistic } from "../realtime/reads";
import { Button } from "../ui/button";
import { hasOpenDialog } from "../ui/client";
import { definePanel } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { notify } from "../ui/toast";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { useDesktopShell } from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";

const TrashPanel = definePanel(
  async () => (await import("../../planning/tickets/trash-workspace")).TrashWorkspace,
);

async function withViewTransition(run: () => void | Promise<void>): Promise<void> {
  const doc = document as Document & {
    startViewTransition?: (cb: () => void | Promise<void>) => {
      updateCallbackDone?: Promise<void>;
    };
  };
  if (
    typeof doc.startViewTransition !== "function" ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ) {
    await run();
    return;
  }
  let transition: { updateCallbackDone?: Promise<void> } | undefined;
  try {
    transition = doc.startViewTransition(() => run());
  } catch {
    await run();
    return;
  }
  await transition?.updateCallbackDone;
}

function ProjectBoardEmpty() {
  const s = useDesktopShell();
  const openSandbox = () => {
    s.windowState.closeMenus();
    void s.personalSandbox.open().then((id) => {
      if (id) s.nav.selectProject(id);
    });
  };
  const openSetup = (kind: "starter" | "import") => () => {
    s.windowState.closeMenus();
    s.projectSetup?.open(kind);
  };
  return (
    <DesktopEmpty
      hasProjects={(s.planning.projects()?.length ?? 0) > 0}
      modelRelayConfigured={s.bootstrap.modelRelayConfigured}
      sandboxBusy={s.personalSandbox.busy()}
      onChoose={() => s.windowState.setActiveMenu("project-menu")}
      onCreate={s.projectSetup ? openSetup("starter") : undefined}
      onImport={s.projectSetup ? openSetup("import") : undefined}
      onOpenSandbox={s.personalSandbox.enabled() ? openSandbox : undefined}
      onOpenModels={
        s.bootstrap.session.systemManager
          ? () => s.nav.openSettings({ scope: "system", category: "models" })
          : undefined
      }
      onInviteTeam={
        s.bootstrap.session.systemManager
          ? () => s.nav.openSettings({ scope: "system", category: "people" })
          : undefined
      }
    />
  );
}

export function ProjectBoard() {
  const s = useDesktopShell();
  const [epicRunBusyID, setEpicRunBusyID] = createSignal<string | null>(null);
  const archiveTab = () => s.store.boardArchiveTab;
  const trashQuery = createAsyncRead({
    scope: () => {
      const projectId = s.selectedProjectID();
      return projectId && archiveTab() === "trash"
        ? { projectId, limit: s.planning.trashLimit() + 1 }
        : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => rpc.getPlanningTrash(tr, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  const canMoveToStage = (tk: Ticket, target: BoardStage): boolean => {
    if (s.pending()) return false;
    const from = s.board.lane(tk);
    if (from === target || from === "implementation") return false;
    if (from === "review")
      return (
        target === "implementation" &&
        s.permissions.canDevelopProject() &&
        s.board.changeFor(tk.id)?.state !== "delivering" &&
        s.board.changeFor(tk.id)?.state !== "queued"
      );
    if (s.changes().some((c) => c.id === tk.id)) return false;
    if (target === "ideas") return from === "requirements" && tk.state === "ready";
    if (target === "requirements") return from === "ideas";
    return (
      target === "implementation" &&
      from === "requirements" &&
      s.permissions.canDevelopProject() &&
      s.board.blockersFor(tk.id).length === 0
    );
  };
  const sendReviewBackToBuild = async (tk: Ticket) => {
    const ch = s.board.changeFor(tk.id);
    if ((ch?.openReviewThreads ?? 0) > 0) {
      const view = await rpc.getVisualReview(tk.id);
      const pending = view.feedback.filter((i) => i.state !== "resolved");
      if (pending.length > 0) {
        await rpc.sendReviewRevision({
          id: tk.id,
          input: { feedback: pending.map((i) => ({ id: i.id })) },
        });
        notify.info(t("workspace.reviewRevisionRequestedNotice"));
        return;
      }
    }
    s.nav.selectTicket(tk.id);
  };
  const startSpecBuild = async (tk: Ticket) => {
    try {
      await rpc.implementTicket({ id: tk.id });
    } catch (err) {
      const msg = plainErrorMessage(err instanceof Error ? err.message : String(err));
      if (msg.includes("specification")) {
        s.nav.selectTicket(tk.id);
        notify.info(t("tickets.incompleteRequirementsReason"), {
          id: `spec-incomplete:${tk.id}`,
          meta: { badge: ticketReference(tk.id), role: "status" },
        });
        return;
      }
      throw err;
    }
  };
  const moveToStage = async (tk: Ticket, target: BoardStage) => {
    const projectId = s.selectedProjectID();
    if (!projectId || !canMoveToStage(tk, target)) return;
    const from = s.board.lane(tk);
    try {
      if (from === "review" && target === "implementation") return await sendReviewBackToBuild(tk);
      if (target === "implementation") return await startSpecBuild(tk);
      await rpc.movePlanningTicket({
        projectId,
        ticketId: tk.id,
        state: target === "ideas" ? "inbox" : "ready",
      });
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  const canPublishTicket = (tk: Ticket): boolean => {
    const ch = s.board.changeFor(tk.id);
    return Boolean(
      !s.pending() &&
        s.permissions.canDevelopProject() &&
        s.board.lane(tk) === "review" &&
        ch?.deliveryState === "ready" &&
        (ch.openReviewThreads ?? 0) === 0,
    );
  };
  const publishTicket = (tk: Ticket) => {
    if (!canPublishTicket(tk)) return;
    void withViewTransition(() => s.commands.ticket.approveDelivery(tk.id));
  };
  const canTrashTicket = (tk: Ticket): boolean => {
    const st = s.board.changeFor(tk.id)?.state;
    return Boolean(!s.pending() && !tk.trashedAt && st !== "delivering" && st !== "queued");
  };
  const trashTicketFromBoard = async (tk: Ticket) => {
    if (!canTrashTicket(tk)) return;
    try {
      await withViewTransition(() => s.commands.ticket.ticketTrashCommand(tk.id, "trash"));
      notify.info(t("tickets.movedToTrash", { title: tk.title }), {
        action: {
          label: t("common.restore"),
          onAction: () => void s.commands.ticket.ticketTrashCommand(tk.id, "restore"),
          dismiss: true,
        },
      });
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  useShortcut("n", () => s.commands.project.openTicketDraft(), {
    allowInInput: false,
    when: () =>
      Boolean(s.board.selectedProject()) &&
      s.windowState.activeMenu() === "none" &&
      !hasOpenDialog(),
  });

  const saveEpic = async (input: EpicEdit, current?: Epic) => {
    const projectId = s.selectedProjectID();
    if (!projectId) return false;
    const id = current?.id ?? crypto.randomUUID();
    const saved = current
      ? await rpc.updatePlanningEpic({ projectId, epicId: id, ...input })
      : await rpc.createPlanningEpic({ projectId, id, ...input });
    const board = s.planning.boardQuery.data();
    if (board && s.selectedProjectID() === projectId)
      s.planning.boardQuery.mutate({
        ...board,
        epics: board.epics.some((epic) => epic.id === id)
          ? board.epics.map((epic) => (epic.id === id ? saved : epic))
          : [...board.epics, saved],
      });
    if (s.selectedProjectID() === projectId) s.planning.setSelectedEpicID(id);
    return true;
  };

  const needsYouItems = createMemo(() =>
    s.inbox
      .allNeedsYou()
      .filter((item) => !s.selectedProjectID() || item.projectId === s.selectedProjectID()),
  );
  const trashTickets = createMemo(
    () =>
      (trashQuery.data()?.tickets as Ticket[] | undefined)?.slice(0, s.planning.trashLimit()) ?? [],
  );

  const toggleEpicRun = async (epic: Epic, action: "start" | "pause") => {
    const projectId = s.selectedProjectID();
    if (!projectId || epicRunBusyID() === epic.id) return;
    setEpicRunBusyID(epic.id);
    const nextRunState = action === "start" ? ("running" as const) : ("paused" as const);
    const patchEpics = (
      cur: NonNullable<ReturnType<typeof s.planning.boardQuery.data>>,
      runState: typeof nextRunState,
    ) => ({
      ...cur,
      epics: cur.epics.map((e) => (e.id === epic.id ? { ...e, runState } : e)),
    });
    try {
      await runOptimistic(
        s.planning.boardQuery,
        (cur) => patchEpics(cur, nextRunState),
        () => rpc.setEpicRun({ projectId, epicId: epic.id, action }),
        (cur, res) => patchEpics(cur, res.runState === "running" ? "running" : "paused"),
      );
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    } finally {
      setEpicRunBusyID((prev) => (prev === epic.id ? null : prev));
    }
  };

  const boardHasMore = () =>
    archiveTab() === "completed"
      ? (s.planning.history()?.length ?? 0) > s.planning.historyLimit()
      : archiveTab() === "closed"
        ? (s.planning.tickets()?.length ?? 0) > s.planning.ticketLimit()
        : false;
  const boardPageLabel = () =>
    t(
      s.planning.boardQuery.loading()
        ? archiveTab() === "completed"
          ? "desktop.loadingCompletedTickets"
          : "desktop.loadingActiveTickets"
        : archiveTab() === "completed"
          ? "desktop.showMoreCompletedTickets"
          : "desktop.showMoreActiveTickets",
    );

  return (
    <section
      class="kanban-desktop @container/board relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(1px)]"
      aria-label={t("desktop.ticketBoardAria")}
      tabindex="-1"
    >
      <Show
        when={s.board.selectedProject()}
        fallback={
          s.planning.projectsQuery.loading() || s.routeProjectID() ? null : <ProjectBoardEmpty />
        }
      >
        <Show when={archiveTab() !== "closed"}>
          <div class="home-history-bar-wrap mx-auto flex w-[min(1240px,100%)] flex-wrap items-center justify-between gap-2 px-6 pt-3 max-[760px]:px-3">
            <button
              type="button"
              class="home-history-return glass-chrome inline-flex h-7 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 text-xs font-medium text-ink-muted shadow-control transition-[color,background-color,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:text-ink active:scale-[var(--glass-press-scale)] [&_svg]:size-3.5"
              onClick={() =>
                s.setStore((st) => {
                  st.boardArchiveTab = "closed";
                })
              }
            >
              <Icon name="chevron-left" />
              <span>{t("desktop.returnToActiveWork")}</span>
            </button>
            <nav
              class="home-history-bar glass-chrome inline-flex items-center gap-0.5 rounded-pill p-0.5 shadow-control"
              aria-label={t("tickets.boardArchiveAria")}
            >
              <button
                type="button"
                aria-current={archiveTab() === "completed" ? "page" : undefined}
                data-active={archiveTab() === "completed" ? "true" : "false"}
                class="home-history-tab inline-flex h-6 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-[background-color,color,box-shadow,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:text-ink active:scale-[var(--glass-press-scale)] data-[active=true]:bg-segment-active data-[active=true]:text-ink data-[active=true]:shadow-segment-active [&_svg]:size-3"
                onClick={() =>
                  s.setStore((st) => {
                    st.boardArchiveTab = "completed";
                  })
                }
              >
                <Icon name="check" weight={archiveTab() === "completed" ? "duotone" : "regular"} />
                <span>{t("tickets.boardArchive")}</span>
                <span class="font-mono text-[11px] tabular-nums text-ink-muted">
                  {s.board.historyTickets().length}
                </span>
              </button>
              <button
                type="button"
                aria-current={archiveTab() === "trash" ? "page" : undefined}
                data-active={archiveTab() === "trash" ? "true" : "false"}
                class="home-history-tab inline-flex h-6 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-[background-color,color,box-shadow,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:text-ink active:scale-[var(--glass-press-scale)] data-[active=true]:bg-segment-active data-[active=true]:text-ink data-[active=true]:shadow-segment-active [&_svg]:size-3"
                onClick={() =>
                  s.setStore((st) => {
                    st.boardArchiveTab = "trash";
                  })
                }
              >
                <Icon name="trash" weight={archiveTab() === "trash" ? "duotone" : "regular"} />
                <span>{t("common.trash")}</span>
              </button>
            </nav>
          </div>
        </Show>

        <Show
          when={archiveTab() === "trash"}
          fallback={
            <TicketBoardContents
              tickets={s.board.scopedTickets()}
              epics={s.board.epicList()}
              archivedTickets={s.board.historyTickets()}
              historyOpen={archiveTab() === "completed"}
              pending={s.pending()}
              selectedTicketID={s.selectedTicketID()}
              stage={s.board.lane}
              status={s.board.boardStatus}
              changeFor={s.board.changeFor}
              liveProgressFor={(ticketID) => {
                const ch = s.board.changeFor(ticketID);
                if (!ch) return undefined;
                const ag = s.agentState.agent(ch.id);
                const todos = ag.todos ?? [];
                const active = s.presentation.agentTurnBusy(ch.id);
                const activity = active ? latestAgentToolActivity(ag.messages) : undefined;
                if (!todos.length && !activity) return undefined;
                return {
                  done: todos.filter((i) => i.status === "completed").length,
                  total: todos.length,
                  activity,
                };
              }}
              blockers={s.board.blockersFor}
              dependencies={s.planning.dependencies() ?? []}
              reference={ticketReference}
              onSelect={(ticketID, beside) => {
                const pid = s.selectedProjectID();
                if (beside && pid && !s.windowState.narrowViewport()) {
                  s.windowState.showStage();
                  void s.nav.navigate({
                    to: "/projects/$projectId/tickets/$ticketId",
                    params: { projectId: pid, ticketId: ticketID },
                    search: { beside: "board" },
                  });
                  return;
                }
                s.nav.selectTicket(ticketID);
              }}
              onCreateTicket={() => s.commands.project.openTicketDraft()}
              needsYouItems={needsYouItems()}
              onOpenInboxItem={(item) => void s.inbox.open(item)}
              canMoveToStage={canMoveToStage}
              onMoveToStage={moveToStage}
              canPublishTicket={canPublishTicket}
              onPublishTicket={publishTicket}
              canTrashTicket={canTrashTicket}
              onTrashTicket={trashTicketFromBoard}
              onOpenArchive={(tab) =>
                s.setStore((st) => {
                  st.boardArchiveTab = tab;
                })
              }
              epicID={s.planning.selectedEpicID()}
              onEpic={s.planning.setSelectedEpicID}
              onSaveEpic={saveEpic}
              canRunEpic={s.permissions.canDevelopProject()}
              epicRunPending={epicRunBusyID() !== null}
              onToggleEpicRun={toggleEpicRun}
              ticketsIncomplete={
                s.planning.boardQuery.loading() ||
                (s.planning.tickets()?.length ?? 0) > s.planning.ticketLimit() ||
                (s.planning.history()?.length ?? 0) > s.planning.historyLimit()
              }
            />
          }
        >
          <div class="board board-history board-enter mx-auto block min-h-0 w-[min(1240px,100%)] flex-1 overflow-auto px-6 pt-3 pb-20 max-[760px]:px-3">
            <section
              class="ticket-archive glass-window grid w-full gap-0.5 rounded-lg p-3"
              aria-label={t("common.trash")}
            >
              <header class="ticket-archive-heading mb-1 flex justify-between gap-3 border-b border-line-subtle px-2 pt-1 pb-2 text-sm font-medium text-ink">
                <span>{t("common.trash")}</span>
                <span class="whitespace-nowrap text-ink-muted">
                  {formatPlural(trashTickets().length, {
                    one: "tickets.boardTicketCountOne",
                    other: "tickets.boardTicketCountOther",
                  })}
                </span>
              </header>
              <TrashPanel
                embedded
                tickets={trashTickets()}
                loading={trashQuery.loading()}
                error={trashQuery.error() || undefined}
                onRetry={() => void trashQuery.reload()}
                pending={s.pending()}
                onOpen={s.nav.selectTicket}
                onRestore={(id) => void s.commands.ticket.ticketTrashCommand(id, "restore")}
                hasMore={(trashQuery.data()?.tickets.length ?? 0) > s.planning.trashLimit()}
                onShowMore={() => s.planning.setTrashLimit((l) => l + 50)}
              />
            </section>
          </div>
        </Show>

        {boardHasMore() && (
          <div class="home-board-more flex justify-center pt-2 pb-24">
            <Button
              variant="quiet"
              size="md"
              class="home-board-more-button"
              disabled={s.planning.boardQuery.loading()}
              onClick={() =>
                archiveTab() === "completed"
                  ? s.planning.setHistoryLimit((l) => l + 50)
                  : s.planning.setTicketLimit((l) => l + 200)
              }
            >
              {boardPageLabel()}
            </Button>
          </div>
        )}
      </Show>
    </section>
  );
}
