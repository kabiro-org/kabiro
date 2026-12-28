import { z } from "zod";
import { trimmed } from "./schema-primitives";

export const monitoringSave = z.strictObject({
  id: z.uuid(),
  name: trimmed(100),
  enabled: z.boolean(),
});

export type MonitoringView = {
  canManage: boolean;
  hooks: Array<{
    id: string;
    name: string;
    enabled: boolean;
    lastReceivedAt: string | null;
  }>;
  incidents: Array<{
    id: string;
    hookId: string;
    title: string;
    occurrences: number;
    receivedAt: string;
    lastSeenAt: string;
  }>;
};
