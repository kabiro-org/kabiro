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
import type { SettingsAction } from "../../shared/settings-action";
import {
  type MCPDetailState,
  type MCPDraftState,
  type MCPEntry,
  type MCPNavigation,
  resolvePendingMCPSave,
} from "./library-state";

type LibrarySnapshot = {
  projectId: string | undefined;
  monitoringSetup: boolean;
  setupBlocked: boolean;
  draftForMonitoring: boolean;
  view: MCPLibraryView | undefined;
  entry: MCPEntry | undefined;
  draftState: MCPDraftState;
  detailState: MCPDetailState;
};

export function createMCPLibraryCommands(options: {
  read: () => LibrarySnapshot;
  navigation: MCPNavigation;
  action: SettingsAction;
  reload: () => Promise<void>;
  setDraftState: (next: MCPDraftState) => void;
  updateDetailState: (updater: (current: MCPDetailState) => MCPDetailState) => void;
  onFocusDetail: () => void;
}) {
  const { navigation, action } = options;

  async function mutate(run: () => Promise<unknown>, notice: string) {
    const outcome = await action.run(
      async () => {
        await run();
        await options.reload();
      },
      { notice },
    );
    return outcome.ok;
  }

  function requireLatestRevision(item: MCPEntry) {
    const revision = item.revisions[0];
    if (!revision) {
      action.setError("This MCP definition has no saved version. Reload before continuing.");
    }
    return revision;
  }

  async function saveDraft(event: SubmitEvent) {
    event.preventDefault();
    const { draftState, setupBlocked, monitoringSetup, draftForMonitoring } = options.read();
    if (!draftState || setupBlocked || (monitoringSetup && !draftForMonitoring)) return;
    const parsed = mcpSaveContent.safeParse(draftState.draft.content);
    if (!parsed.success) {
      action.setError(parsed.error.issues[0]?.message ?? "Check the MCP definition");
      return;
    }
    const { nextState, submitted } = resolvePendingMCPSave(draftState, parsed.data);
    options.setDraftState(nextState);
    const saved = await mutate(
      async () => {
        await saveMCPDefinition({ data: [submitted.input] });
        options.setDraftState(null);
        navigation.setEditor(false);
        navigation.setSelected(submitted.input.libraryId);
        navigation.setScope(draftState.draft.scope);
        options.updateDetailState((detail) => ({ ...detail, allowed: [] }));
      },
      monitoringSetup
        ? "Project connection saved. Connect to continue."
        : "MCP definition saved. Connect it before enabling.",
    );
    if (saved) options.onFocusDetail();
  }

  async function choose(item: MCPEntry, role: MCPRole, state: MCPChoice["state"]) {
    const revision = requireLatestRevision(item);
    if (!revision) return;
    const scope = navigation.scope();
    const { projectId, view } = options.read();
    const current = view?.choices.find(
      (choice) => choice.libraryId === item.id && choice.role === role && choice.scope === scope,
    );
    await mutate(
      () =>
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
      "MCP choice saved for new work.",
    );
  }

  async function connect() {
    const { entry: item, setupBlocked, detailState } = options.read();
    if (!item || setupBlocked) return;
    const revision = requireLatestRevision(item);
    if (!revision) return;
    options.updateDetailState((current) => ({ ...current, authorizationUrl: undefined }));
    await mutate(async () => {
      const result = await connectMCP({
        data: [
          item.id,
          {
            commandId: crypto.randomUUID(),
            revisionId: revision.id,
            expectedVersion: item.connection?.version ?? 0,
            ...(revision.content.authentication === "bearer" ? { token: detailState.token } : {}),
          },
        ],
      });
      options.updateDetailState(() => ({
        token: "",
        allowed: [],
        ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      }));
    }, "Connected. Finish sign-in if prompted.");
  }

  const saveCover = (libraryId: string, key: LibraryCoverKey, expectedVersion: number) =>
    mutate(
      () => saveMCPCover({ data: [{ libraryId, key, expectedVersion }] }),
      "Cover saved. Connection access is unchanged.",
    );

  const disconnect = (libraryId: string) =>
    void mutate(
      () => disconnectMCP({ data: [libraryId] }),
      "Connection disconnected. Further MCP lookups are blocked.",
    );

  function approveTools(item: MCPEntry) {
    const connection = item.connection;
    if (!connection) return;
    const { detailState, monitoringSetup } = options.read();
    void mutate(
      () =>
        reviewMCPAccess({
          data: [
            item.id,
            {
              expectedVersion: connection.version,
              tools: connection.tools
                .filter((tool) => detailState.allowed.includes(tool.name))
                .map(({ name, digest }) => ({ name, digest })),
            },
          ],
        }),
      monitoringSetup ? "Enabled tools updated. Continue to the Input." : "Enabled tools updated.",
    );
  }

  function toggleProjectGrant(item: MCPEntry) {
    const connection = item.connection;
    const { projectId } = options.read();
    if (!connection || !projectId) return;
    void mutate(
      () =>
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
      "Project connection access updated.",
    );
  }

  const refreshStatus = () => void mutate(() => Promise.resolve(), "Connection status refreshed.");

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
