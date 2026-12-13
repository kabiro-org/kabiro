import type { Accessor } from "solid-js";
import {
  type LibraryCoverKey,
  type MCPChoice,
  type MCPLibraryView,
  type MCPRole,
  mcpSaveContent,
} from "#domain/skills-and-mcp";
import {
  connectMCP,
  disconnectMCP,
  grantMCPProject,
  reviewMCPAccess,
  saveMCPChoice,
  saveMCPCover,
  saveMCPDefinition,
} from "../../platform/server-functions/integrations";
import { serverCall } from "../../platform/server-functions/result";
import type { SettingsAction } from "../../shared/settings-action";
import {
  type MCPDetailState,
  type MCPDraftState,
  type MCPEntry,
  type MCPScope,
  resolvePendingMCPSave,
} from "./library-state";

export function createMCPLibraryCommands(options: {
  projectId: Accessor<string | undefined>;
  monitoringSetup: Accessor<boolean>;
  setupBlocked: Accessor<boolean>;
  draftForMonitoring: Accessor<boolean>;
  view: Accessor<MCPLibraryView | undefined>;
  reload: () => Promise<void>;
  scope: Accessor<MCPScope>;
  entry: Accessor<MCPEntry | undefined>;
  action: SettingsAction;
  draftState: Accessor<MCPDraftState>;
  detailState: Accessor<MCPDetailState>;
  setDraftState: (next: MCPDraftState) => void;
  updateDetailState: (updater: (current: MCPDetailState) => MCPDetailState) => void;
  setEditor: (open: boolean) => void;
  setSelected: (id: string | undefined) => void;
  setScope: (scope: MCPScope) => void;
  onFocusDetail: () => void;
}) {
  const setError = (error: string) => options.action.setError(error);

  async function mutate(run: () => Promise<unknown>, text: string) {
    const outcome = await options.action.run(
      async () => {
        await run();
        await options.reload();
      },
      { notice: text },
    );
    return outcome.ok;
  }

  async function saveDraft(event: SubmitEvent) {
    event.preventDefault();
    const currentState = options.draftState();
    if (
      !currentState ||
      options.setupBlocked() ||
      (options.monitoringSetup() && !options.draftForMonitoring())
    )
      return;
    const parsed = mcpSaveContent.safeParse(currentState.draft.content);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the MCP definition");
      return;
    }
    const { nextState, submitted } = resolvePendingMCPSave(currentState, parsed.data);
    options.setDraftState(nextState);
    const libraryId = submitted.input.libraryId;
    const saved = await mutate(
      async () => {
        await serverCall(saveMCPDefinition({ data: [submitted.input] }));
        options.setDraftState(null);
        options.setEditor(false);
        options.setSelected(libraryId);
        options.setScope(currentState.draft.scope);
        options.updateDetailState((detail) => ({ ...detail, allowed: [] }));
      },
      options.monitoringSetup()
        ? "Project connection saved. Connect to continue."
        : "MCP definition saved. Connect it before enabling.",
    );
    if (saved) options.onFocusDetail();
  }

  async function choose(item: MCPEntry, role: MCPRole, state: MCPChoice["state"]) {
    const revision = item.revisions[0];
    if (!revision) {
      setError("This MCP definition has no saved version. Reload before continuing.");
      return;
    }
    const scope = options.scope();
    const projectId = options.projectId();
    const current = options
      .view()
      ?.choices.find(
        (choice) => choice.libraryId === item.id && choice.role === role && choice.scope === scope,
      );
    await mutate(
      () =>
        serverCall(
          saveMCPChoice({
            data: [
              {
                libraryId: item.id,
                revisionId: revision.id,
                scope,
                role,
                state,
                expectedVersion: current?.version ?? 0,
                ...(scope !== "system" && projectId ? { projectId } : {}),
              },
            ],
          }),
        ),
      "MCP choice saved for new work.",
    );
  }

  async function connect() {
    const item = options.entry();
    if (!item || options.setupBlocked()) return;
    const revision = item.revisions[0];
    if (!revision) {
      setError("This MCP definition has no saved version. Reload before continuing.");
      return;
    }
    const token = options.detailState().token;
    options.updateDetailState((current) => ({ ...current, authorizationUrl: undefined }));
    await mutate(async () => {
      const result = await serverCall(
        connectMCP({
          data: [
            item.id,
            {
              commandId: crypto.randomUUID(),
              revisionId: revision.id,
              expectedVersion: item.connection?.version ?? 0,
              ...(revision.content.authentication === "bearer" ? { token } : {}),
            },
          ],
        }),
      );
      options.updateDetailState(() => ({
        token: "",
        allowed: [],
        ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      }));
    }, "Connected. Finish sign-in if prompted.");
  }

  function saveCover(libraryId: string, key: LibraryCoverKey, expectedVersion: number) {
    return mutate(
      () => serverCall(saveMCPCover({ data: [{ libraryId, key, expectedVersion }] })),
      "Cover saved. Connection access is unchanged.",
    );
  }

  function disconnect(libraryId: string) {
    void mutate(
      () => serverCall(disconnectMCP({ data: [libraryId] })),
      "Connection disconnected. Further MCP lookups are blocked.",
    );
  }

  function approveTools(item: MCPEntry) {
    const connection = item.connection;
    if (!connection) return;
    const allowed = options.detailState().allowed;
    void mutate(
      () =>
        serverCall(
          reviewMCPAccess({
            data: [
              item.id,
              {
                expectedVersion: connection.version,
                tools: connection.tools
                  .filter((tool) => allowed.includes(tool.name))
                  .map(({ name, digest }) => ({ name, digest })),
              },
            ],
          }),
        ),
      options.monitoringSetup()
        ? "Enabled tools updated. Continue to the Input."
        : "Enabled tools updated.",
    );
  }

  function toggleProjectGrant(item: MCPEntry) {
    const connection = item.connection;
    const projectId = options.projectId();
    if (!connection || !projectId) return;
    void mutate(
      () =>
        serverCall(
          grantMCPProject({
            data: [
              item.id,
              {
                projectId,
                expectedVersion: connection.version,
                enabled: !connection.projectGrants.includes(projectId),
              },
            ],
          }),
        ),
      "Project connection access updated.",
    );
  }

  function refreshStatus() {
    void mutate(() => Promise.resolve(), "Connection status refreshed.");
  }

  return {
    saveDraft,
    choose,
    connect,
    saveCover,
    disconnect,
    approveTools,
    toggleProjectGrant,
    refreshStatus,
  };
}
