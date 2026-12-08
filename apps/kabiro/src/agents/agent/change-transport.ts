import type { createDatabase } from "#db/client";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createAgentTurnStore } from "./turn-store";

// Kabiro serializes the frame send with persisted Stop, not the HTTP response.
// The Connector then retains that order through admission and control loss.
export function createChangeAgentTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  attemptID: string,
  turnID: string,
  ownerToken: string,
) {
  const turns = createAgentTurnStore(database);
  return (request: Request, path: string) =>
    hub.request(
      attemptID,
      "agent",
      request,
      path,
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : async (send) => {
            const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
              const queryStarted = performance.now();
              const current = await sql<Array<{ id: string; leaseRemainingMS: number }>>`
                SELECT turn.id AS id,
                  EXTRACT(EPOCH FROM (turn.owner_expires_at - clock_timestamp()))::float8 * 1000 AS "leaseRemainingMS"
                FROM kabiro.agent_turn turn
                JOIN kabiro.change change ON change.id = turn.change_id
                JOIN kabiro.runtime_attempt attempt ON attempt.id = turn.coding_runtime_attempt_id
                WHERE turn.id = ${turnID} AND turn.coding_prompt_id IS NOT NULL
                  AND turn.coding_runtime_attempt_id = ${attemptID}
                  AND turn.owner_token = ${ownerToken} AND turn.owner_expires_at > clock_timestamp()
                  AND turn.state IN ('pending', 'dispatching', 'running')
                  AND change.writer_state = 'agent' AND (change.meta->>'writerTurnId')::uuid = turn.id
                  AND change.runtime_attempt_id = ${attemptID} AND attempt.state = 'ready'
                  AND change.session_runtime_attempt_id = ${attemptID} AND change.session_active_turn_id = ${turnID}
                  AND change.opencode_session_id = turn.coding_session_id
                  AND change.session_state IN ('starting', 'working', 'failed') AND NOT change.session_stop_pending`;
              // Include SQL/result delivery time conservatively. This uses the
              // database lease clock without assuming the app clock matches it.
              if (!current[0] || performance.now() - queryStarted >= current[0].leaseRemainingMS)
                throw new CommandError(
                  "conflict",
                  "Build runtime authority changed before dispatch",
                );
              send();
            });
            if (!allowed)
              throw new CommandError("conflict", "Build authority changed before dispatch");
          },
    );
}
