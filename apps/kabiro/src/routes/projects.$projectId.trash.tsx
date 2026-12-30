import { createFileRoute } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import { isUuid } from "../app/navigation/params";
import { createAsyncRead } from "../app/realtime/reads";
import { definePanel } from "../app/ui/feedback";
import type { Ticket } from "../planning/tickets/contracts";
import { rpc } from "../platform/rpc/client";
import { plainErrorFor } from "../shared/command-error";
import { UnavailableRouteView } from "./$";

const TrashPanel = definePanel(
  async () => (await import("../planning/tickets/trash-workspace")).TrashWorkspace,
);

function TrashRouteView() {
  const params = Route.useParams();
  const s = useDesktopShell();
  const validProjectID = () => (isUuid(params().projectId) ? params().projectId : undefined);
  const trashQuery = createAsyncRead({
    scope: () => {
      const projectId = validProjectID();
      return projectId ? { projectId, limit: s.planning.trashLimit() + 1 } : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => rpc.getPlanningTrash(tr, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  return (
    <Show when={validProjectID()} fallback={<UnavailableRouteView />}>
      <TrashPanel
        tickets={
          (trashQuery.data()?.tickets as Ticket[] | undefined)?.slice(0, s.planning.trashLimit()) ??
          []
        }
        completedCount={s.board.historyTickets().length}
        loading={trashQuery.loading()}
        error={trashQuery.error() || undefined}
        onRetry={() => void trashQuery.reload()}
        pending={s.pending()}
        onOpen={s.nav.selectTicket}
        onRestore={(id) => void s.commands.ticket.ticketTrashCommand(id, "restore")}
        onOpenCompleted={() => {
          s.setStore((st) => {
            st.boardArchiveTab = "completed";
          });
          s.nav.openBoard();
        }}
        onReturnToBoard={() => {
          s.setStore((st) => {
            st.boardArchiveTab = "closed";
          });
          s.nav.openBoard();
        }}
        hasMore={(trashQuery.data()?.tickets.length ?? 0) > s.planning.trashLimit()}
        onShowMore={() => s.planning.setTrashLimit((l) => l + 50)}
      />
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/trash")({
  staticData: { view: "trash" },
  component: TrashRouteView,
});
