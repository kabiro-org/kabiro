import type { Accessor, Setter, SourceAccessor } from "solid-js";
import type {
  InterviewQuestion,
  NonTicketConversationSpace,
  StudioFocus,
} from "#domain/conversation/conversation";
import type { EpicProposal } from "#domain/conversation/epic-proposal";
import type { KabiroZeroContext, KabiroZeroSchema } from "#zero-schema";
import type { useZero } from "#zero-solid";
import type { UserProfileSnapshot } from "../access/profile-settings";
import type { WriterView } from "../agent/contracts";
import type { Change, PersonalTicketDraft, TicketDraft } from "../change/contracts";
import type { DeliveryView } from "../delivery/contracts";
import type { ActivityNavigationRequest } from "../ide-messages";
import type { InboxItem } from "../inbox/contracts";
import type { createKnowledgeState } from "../knowledge/state";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createConversationSelection } from "../project-agent/selection";
import type { createProjectPlanning } from "../projects/planning";
import type { AppPreview, RuntimeAttempt } from "../runtime/contracts";
import type { createProjectSetupInteraction } from "../setup/panel";
import type { createWorkspaceState } from "../workspace/state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createCodingCommands } from "./coding-commands";
import type { DesktopMutation, KabiroDesktopProps, TicketDetail } from "./contracts";
import type { createConversationCommands } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import type { createDesktopSpaceActions } from "./desktop-space-actions";
import type { SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroInboxState } from "./kabiro-inbox-state";
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import type { createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { ComposerRequestController } from "./kabiro-workspace-commands";
import type { createProjectCommands } from "./project-commands";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";
import type { createTicketCommands } from "./ticket-commands";
import type { OpenTicketPill } from "./top-dock";

export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
}

interface StudioViewModelDependencies {
  assistantSpace?: Accessor<NonTicketConversationSpace>;
  setAssistantSpace?: Setter<NonTicketConversationSpace>;
  activeStudioFocus?: Accessor<StudioFocus | undefined>;
  setActiveStudioFocus?: Setter<StudioFocus | undefined>;
  studioWorkspaceID?: Accessor<string | undefined>;
  studioQueuedPrompt?: Accessor<
    { text: string; mode: "build" | "plan"; focus?: StudioFocus | undefined } | undefined
  >;
  setStudioQueuedPrompt?: Setter<
    { text: string; mode: "build" | "plan"; focus?: StudioFocus | undefined } | undefined
  >;
}

interface DesktopRuntimeSignals {
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  detail: Accessor<TicketDetail | undefined>;
  delivery: Accessor<DeliveryView | undefined>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  appPreviews: Accessor<AppPreview[]>;
  modelRelayConfigured: SourceAccessor<boolean>;
}

export interface KabiroViewModelsDependencies {
  bootstrap: KabiroDesktopProps;
  userProfile?: Accessor<UserProfileSnapshot>;
  onProfileSaved?: (profile: UserProfileSnapshot) => void;
  completedReceipts?: Accessor<readonly PersistedReceipt[]>;
  recordCompletedReceipt?: (receipt: {
    id: string;
    ticketId?: string | null | undefined;
    ref?: string | null | undefined;
    label: string;
  }) => void;
  navigation: KabiroNavigation | undefined;
  zero: ReturnType<typeof useZero<KabiroZeroSchema, undefined, KabiroZeroContext>>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  reads: ReturnType<typeof createDesktopReads>;
  inboxState: ReturnType<typeof createKabiroInboxState>;
  urlSync: ReturnType<typeof createKabiroUrlSync>;
  projectCommands: ReturnType<typeof createProjectCommands>;
  ticketCommands: ReturnType<typeof createTicketCommands>;
  codingCommands: ReturnType<typeof createCodingCommands>;
  conversationCommands: ReturnType<typeof createConversationCommands>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  spaceActions: ReturnType<typeof createDesktopSpaceActions>;
  openWikiSpace: (beside?: boolean, companion?: SplitPaneSlot | null) => Promise<void>;
  composerRequests: ComposerRequestController;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  studio?: StudioViewModelDependencies;
  setChatThreadTicketID: Setter<string | undefined>;
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  runtimeState: DesktopRuntimeSignals;
  refreshModelAvailability: () => Promise<void>;
  browserRepository: () => string | undefined;
  canDevelopProject: () => boolean;
  canManageProject: () => boolean;
  canManageSettingsProject: (projectID: string | undefined) => boolean;
  pending: () => boolean;
  mutate: DesktopMutation;
  setError: Setter<string>;
  personalDrafts: Map<string, PersonalTicketDraft>;
  ticketDrafts: Map<string, TicketDraft>;
  trashTickets: ReturnType<typeof createProjectPlanning>["tickets"];
  projectSearchQuery: SourceAccessor<string>;
  setProjectSearchQuery: Setter<string>;
  boardHistoryOpen: SourceAccessor<boolean>;
  setBoardHistoryOpen: Setter<boolean>;
  ideNavigation: SourceAccessor<ActivityNavigationRequest | undefined>;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
  setCodingWriter: Setter<{ changeID: string; view: WriterView | undefined } | undefined>;
}

export interface SharedDesktopViewContext {
  readonly needsYouItems: Accessor<InboxItem[]>;
  readonly runningBuildCount: Accessor<number>;
  readonly chatOpen: Accessor<boolean>;
  readonly settingsAlertCount: Accessor<number>;
  readonly activeSlots: Accessor<SplitPaneSlot[]>;
  readonly openTicketPills: Accessor<OpenTicketPill[]>;
  readonly agentsInitialTarget: Accessor<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >;
  readonly systemInitialTab: Accessor<"topology" | "releases" | "signals" | "targets" | undefined>;
  readonly openAgentsSpace: (
    beside?: boolean,
    companion?: SplitPaneSlot | null,
    target?: { kind: "agent" | "workflow"; id: string },
  ) => void;
  readonly openSystemSpace: (
    beside?: boolean,
    companion?: SplitPaneSlot | null,
    initialTab?: "topology" | "releases" | "signals" | "targets",
  ) => void;
  readonly openTicketBeside: (ticketID: string, companion?: SplitPaneSlot | null) => void;
  readonly planAgentInTicketThread: (input: {
    title?: string | undefined;
    prompt: string;
  }) => Promise<void>;
  readonly openStudioOrchestrator: (input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
  }) => Promise<void>;
  readonly askFromHome: (message: string) => Promise<void>;
  readonly openInboxFromHome: (item: InboxItem, beside?: boolean) => Promise<void>;
}
