import type { WriterView } from "../agent/contracts";
import { t } from "../i18n/client";

function humanWriterStatusText(view: WriterView): string {
  if (view.canWrite) return t("workspace.writerYouAreEditing");
  const name = view.actor?.user?.name ?? t("workspace.writerAnotherDeveloper");
  return view.presence?.idle
    ? t("workspace.writerHoldsEditingIdle", { name })
    : t("workspace.writerIsEditing", { name });
}

function handoffWriterStatusText(view: WriterView): string {
  if (view.handoffKind === "release") return t("workspace.writerReleasing");
  return view.requester
    ? t("workspace.writerTransferringTo", { name: view.requester.name })
    : t("workspace.writerHandoffInProgress");
}

function agentWorkLabel(view: WriterView): string {
  const work = view.actor?.workState;
  if (work === "uncertain") return t("workspace.writerAgentOutcomeUnconfirmed");
  if (work === "failed") return t("workspace.writerAgentWorkFailed");
  if (work === "completed" || work === "stopped") return t("workspace.writerAgentWorkSettled");
  if (view.state === "agent-preparing") return t("workspace.writerAgentPreparing");
  return t("workspace.writerAgentWorking");
}

function agentWriterStatusText(view: WriterView): string {
  const label = agentWorkLabel(view);
  if (!view.actor?.user) return label;
  return view.actor.delegated
    ? t("workspace.writerAgentDelegatedBy", { label, name: view.actor.user.name })
    : t("workspace.writerAgentRequestedBy", { label, name: view.actor.user.name });
}

export function writerStatusText(view: WriterView) {
  if (view.stopPending) return t("workspace.writerStopPending");
  if (view.state === "human") return humanWriterStatusText(view);
  if (view.state === "handoff") return handoffWriterStatusText(view);
  if (view.state === "agent" || view.state === "agent-preparing")
    return agentWriterStatusText(view);
  return t("workspace.writerEditingAvailable");
}
