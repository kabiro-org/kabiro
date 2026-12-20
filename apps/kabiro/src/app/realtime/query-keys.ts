export const queryKeys = {
  inbox: () => "inbox:main",
  planningProjects: (userId: string) => `planning:projects:${userId}`,
  planningBoard: (userId: string, projectId: string) => `planning:board:${userId}:${projectId}`,
  planningOutline: (userId: string, projectId: string) => `planning:outline:${userId}:${projectId}`,
  planningPage: (userId: string, projectId: string, pageId: string) =>
    `planning:page:${userId}:${projectId}:${pageId}`,
  lifecycle: (projectId: string) => `lifecycle:${projectId}`,
  ticketDetail: (projectId: string, ticketId: string) => `ticket-detail:${projectId}:${ticketId}`,
  delivery: (projectId: string, changeId: string) => `delivery:${projectId}:${changeId}`,
  systemStudio: (projectId: string) => `system-studio:${projectId}`,
  personalCoding: (workspaceId: string) => `personal-coding:${workspaceId}`,
  personalCodingSessions: (workspaceId: string) => `personal-coding-sessions:${workspaceId}`,
  conversation: (scopeKey: string) => `conversation:${scopeKey}`,
} as const;
