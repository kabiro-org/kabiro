import { t } from "../../app/i18n/client";
import type { TicketTechnicalBadgeState } from "./ticket-section-state";

export function resolveHeaderPlanningBadges(options: {
  technicalBadge: TicketTechnicalBadgeState;
  hasChange: boolean;
  hasProposal: boolean;
  technicalPlanningPending: boolean;
  planningBusy: boolean;
  canInterview: boolean;
  clarificationAction: { label: string; status: boolean; working?: boolean | undefined };
}): {
  technicalBadge: { label: string; live: boolean } | undefined;
  clarificationStatus: string | undefined;
} {
  const clarificationWorking =
    options.clarificationAction.working ??
    (options.clarificationAction.label === "Clarification in progress" ||
      options.clarificationAction.label === t("tickets.actionClarificationInProgress"));
  const technicalPlanningActive = Boolean(
    !options.hasChange &&
      !options.hasProposal &&
      options.technicalPlanningPending &&
      (options.planningBusy || (options.clarificationAction.status && clarificationWorking)),
  );
  const technicalBadge =
    options.technicalBadge.kind === "hidden"
      ? undefined
      : options.technicalBadge.kind === "planning-required" && technicalPlanningActive
        ? { label: "Technical planning in progress", live: true }
        : { label: options.technicalBadge.label, live: false };
  const clarificationStatus =
    options.canInterview && options.clarificationAction.status && !technicalPlanningActive
      ? options.clarificationAction.label
      : undefined;
  return { technicalBadge, clarificationStatus };
}
