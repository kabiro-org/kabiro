import type { z } from "zod";
import type { DatabaseTransaction } from "#db/client";
import type { monitoringChange, monitoringSave } from "#domain/conversation/monitoring";
import { monitoringAuthorityIn } from "./authority";
import {
  changeMonitoringHook,
  ensureDefaultOtelHook,
  type MonitoringControllerDeps,
  type MonitoringDatabase,
  saveMonitoringHook,
  viewMonitoring,
} from "./controller-hooks";
import {
  authenticateDeployOtelHook,
  authenticateHook,
  receiveMonitoringSignals,
  receiveOtelPayload,
} from "./controller-ingest";
import type { MonitoringSignal } from "./payload";

export function createMonitoringController(
  database: MonitoringDatabase,
  signingKey: string,
  origin: string,
  wake: (projectId: string) => void,
) {
  const deps: MonitoringControllerDeps = { database, signingKey, origin, wake };
  const authorityIn = (sql: DatabaseTransaction, incidentId: string) =>
    monitoringAuthorityIn(database, sql, incidentId);

  return {
    authorityIn,
    authorize: (incidentId: string) => database.client.begin((sql) => authorityIn(sql, incidentId)),
    view: (projectId: string, userId: string) => viewMonitoring(deps, projectId, userId),
    save: (projectId: string, userId: string, value: z.input<typeof monitoringSave>) =>
      saveMonitoringHook(deps, projectId, userId, value),
    change: (
      projectId: string,
      id: string,
      userId: string,
      action: "disable" | "rotate",
      value: z.input<typeof monitoringChange>,
    ) => changeMonitoringHook(deps, projectId, id, userId, action, value),
    ensureDefaultOtelHook: (projectId: string, userId: string) =>
      ensureDefaultOtelHook(deps, projectId, userId),
    authenticate: (id: string, presented: string) => authenticateHook(database, id, presented),
    authenticateDeployOtel: (id: string, presented: string) =>
      authenticateDeployOtelHook(database, signingKey, id, presented),
    receive: (id: string, presented: string, payloadDigest: string, signals: MonitoringSignal[]) =>
      receiveMonitoringSignals(deps, id, presented, payloadDigest, signals),
    receiveOtel: (
      id: string,
      presented: string,
      payloadDigest: string,
      rawPayload: unknown,
      authKind: "secret" | "deploy-bearer" = "secret",
    ) => receiveOtelPayload(deps, id, presented, payloadDigest, rawPayload, authKind),
  };
}
