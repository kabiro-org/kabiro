export type RuntimeAttempt = {
  id: string;
  projectId: string;
  changeId?: string | undefined;
  workspaceId?: string | undefined;
  workspaceKind?: "personal" | "ticket" | undefined;
  runtimeKind?: "personal" | "ticket" | "staging" | "verification" | "publication" | undefined;
  currentStaging?: boolean | undefined;
  ownerUserId?: string | undefined;
  state: string;
  failure?: string | undefined;
  generation?: string | undefined;
  revision?: string | undefined;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  readyAt?: string | undefined;
  native?:
    | {
        engine: "substrate";
        actorUID?: string | undefined;
        state: string;
        version?: string | undefined;
      }
    | undefined;
};

export type AppPreview = {
  attemptID?: string | undefined;
  projectID: string;
  channel: string;
  label: string;
  state?: string | undefined;
  port?: number | undefined;
  process?: { state: string; exitCode?: number | undefined } | undefined;
};

export type RuntimeDockTarget = {
  id: string;
  label: string;
  detail: string;
  attemptId?: string;
  changeId?: string;
  projectId?: string;
  appChannel?: string;
  workspaceId?: string;
};
