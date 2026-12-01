import type { WriterView } from "./agent/contracts";
import { t } from "./i18n/client";

export function writerStatusText(view: WriterView) {
  if (view.stopPending) return t("workspace.writerStopPending");
  if (view.state === "human") {
    if (view.canWrite) return t("workspace.writerYouAreEditing");
    const name = view.actor?.user?.name ?? t("workspace.writerAnotherDeveloper");
    return view.presence?.idle
      ? t("workspace.writerHoldsEditingIdle", { name })
      : t("workspace.writerIsEditing", { name });
  }
  if (view.state === "handoff") {
    if (view.handoffKind === "release") return t("workspace.writerReleasing");
    return view.requester
      ? t("workspace.writerTransferringTo", { name: view.requester.name })
      : t("workspace.writerHandoffInProgress");
  }
  if (view.state === "agent" || view.state === "agent-preparing") {
    const work = view.actor?.workState;
    const label =
      work === "uncertain"
        ? t("workspace.writerAgentOutcomeUnconfirmed")
        : work === "failed"
          ? t("workspace.writerAgentWorkFailed")
          : ["completed", "stopped"].includes(work ?? "")
            ? t("workspace.writerAgentWorkSettled")
            : view.state === "agent-preparing"
              ? t("workspace.writerAgentPreparing")
              : t("workspace.writerAgentWorking");
    if (!view.actor?.user) return label;
    return view.actor.delegated
      ? t("workspace.writerAgentDelegatedBy", { label, name: view.actor.user.name })
      : t("workspace.writerAgentRequestedBy", { label, name: view.actor.user.name });
  }
  return t("workspace.writerEditingAvailable");
}
