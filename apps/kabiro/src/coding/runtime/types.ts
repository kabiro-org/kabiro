export type RuntimeAttemptView = {
  id: string;
  projectId: string;
  changeId: string | null;
  workspaceId: string | null;
  workspaceKind: "personal" | "ticket" | null;
  ownerUserId: string | null;
  generation: string;
  revision: string;
  runtimeKind: "personal" | "ticket" | "staging" | "verification" | "publication" | null;
  currentStaging?: boolean;
  state: string;
  computeWait?: string | null;
  failure: string | null;
  createdAt: string;
  updatedAt: string;
  readyAt?: string | null;
  appReadyAt?: Record<string, string>;
  native?: {
    engine: "substrate";
    actorUID?: string;
    state: string;
    version?: string;
  };
};
