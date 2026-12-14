import type { z } from "zod";
import {
  defaultInputInstructions,
  type MonitoringView,
  type monitoringSave,
} from "#domain/monitoring";
import { formatDateTime, type TranslationKey, t } from "../../app/i18n/client";

export type { MonitoringView };
export type MonitoringHook = MonitoringView["hooks"][number];
export type MonitoringDraft = {
  projectId: string;
  projectName: string;
  input: z.infer<typeof monitoringSave>;
};
export type MonitoringScreen =
  | { kind: "list"; rotatingHook?: MonitoringHook }
  | { kind: "edit"; draft: MonitoringDraft; sourcePickerOpen: boolean }
  | { kind: "secret"; projectId: string; url: string; rotated: boolean; revealed: boolean };

const INCIDENT_STATE_KEYS: Record<MonitoringView["incidents"][number]["state"], TranslationKey> = {
  queued: "settingsOps.releaseStatePending",
  diagnosing: "settingsOps.monitoringIncidentDiagnosing",
  prepared: "settingsOps.monitoringIncidentPrepared",
  "insufficient-context": "settingsOps.monitoringIncidentInsufficientContext",
  "not-application-defect": "settingsOps.monitoringIncidentNotAppDefect",
  blocked: "settingsOps.monitoringIncidentBlocked",
};

export const incidentStateLabel = (state: MonitoringView["incidents"][number]["state"]) =>
  t(INCIDENT_STATE_KEYS[state]);

export const payloadExample = JSON.stringify(
  {
    id: "request-42",
    title: "Make invoice exports easier to find",
    description: "People cannot find the export action from the invoice list.",
    context: { source: "Product feedback" },
  },
  null,
  2,
);

export const formatMonitoringTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function createMonitoringDraft(
  project: { id: string; name: string },
  hook?: MonitoringHook,
  connectionId?: string,
): MonitoringDraft {
  return {
    projectId: project.id,
    projectName: project.name,
    input: {
      commandId: crypto.randomUUID(),
      id: hook?.id ?? crypto.randomUUID(),
      expectedVersion: hook?.version ?? 0,
      name: hook?.name ?? "",
      instructions: hook?.instructions ?? defaultInputInstructions,
      connectionIds: [
        ...new Set([...(hook?.connectionIds ?? []), ...(connectionId ? [connectionId] : [])]),
      ],
      enabled: true,
      captureOtelPayloads: hook?.captureOtelPayloads ?? false,
    },
  };
}

export const monitoringSaveNotice = (expectedVersion: number, wasEnabled: boolean) =>
  t(
    expectedVersion > 0 && !wasEnabled
      ? "settingsOps.monitoringNoticeReenabled"
      : "settingsOps.monitoringNoticeEnabled",
  );
