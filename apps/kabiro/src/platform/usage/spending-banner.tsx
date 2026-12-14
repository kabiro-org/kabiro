import { createMemo, Show } from "solid-js";
import type { SpendingStatusView } from "#domain/usage";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { getSpendingStatus } from "../server-functions/platform";
import { usd, usdCap } from "./settings-cards";

const formatNanoUsd = (nano: string) => usd(nano, 2);
const formatCapUsd = usdCap;

function spendingBannerMessage(status: SpendingStatusView): string | null {
  if (!status.allowed) {
    if (
      status.blockingKind === "installation-user" &&
      status.personal &&
      status.personal.capUSD !== null
    ) {
      return t("desktop.spendingBlockedPersonal", {
        used: formatNanoUsd(status.personal.usedNanoUSD),
        cap: formatCapUsd(status.personal.capUSD),
      });
    }
    if (
      status.blockingKind === "project-member" &&
      status.projectMember &&
      status.projectMember.capUSD !== null
    ) {
      return t("desktop.spendingBlockedProjectMember", {
        used: formatNanoUsd(status.projectMember.usedNanoUSD),
        cap: formatCapUsd(status.projectMember.capUSD),
      });
    }
    if (status.blockingKind === "project") return t("desktop.spendingBlockedProject");
    if (status.blockingKind === "installation") return t("desktop.spendingBlockedInstallation");
    return t("desktop.spendingBlockedProject");
  }
  if (!status.warning) return null;
  if (
    status.warningKind === "installation-user" &&
    status.personal &&
    status.personal.capUSD !== null
  ) {
    return t("desktop.spendingWarningPersonal", {
      used: formatNanoUsd(status.personal.usedNanoUSD),
      cap: formatCapUsd(status.personal.capUSD),
    });
  }
  if (
    status.warningKind === "project-member" &&
    status.projectMember &&
    status.projectMember.capUSD !== null
  ) {
    return t("desktop.spendingWarningProjectMember", {
      used: formatNanoUsd(status.projectMember.usedNanoUSD),
      cap: formatCapUsd(status.projectMember.capUSD),
    });
  }
  if (status.warningKind === "project") return t("desktop.spendingWarningProject");
  if (status.warningKind === "installation") return t("desktop.spendingWarningInstallation");
  return null;
}

export function SpendingCapBanner(props: {
  projectID: string | undefined;
  onOpenLimits: () => void;
}) {
  const query = createLiveQuery<SpendingStatusView, string>({
    scope: () => props.projectID,
    staleCacheKey: (projectID) => `spending-status:${projectID}`,
    readSource: (projectID) => ({
      projectId: projectID,
      scope: "usage" as const,
      resourceId: projectID,
    }),
    fetch: (projectID, signal) =>
      getSpendingStatus({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: "",
  });

  const banner = createMemo(() => {
    const data = query.data();
    if (!data || (data.allowed && !data.warning)) return null;
    const message = spendingBannerMessage(data);
    if (!message) return null;
    return { blocked: !data.allowed, message };
  });

  return (
    <Show when={banner()}>
      {(item) => (
        <div
          role="status"
          class={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
            item().blocked
              ? "border-danger/30 bg-danger-soft text-danger"
              : "border-warning/30 bg-warning-soft text-warning"
          }`}
        >
          <span class="min-w-0 truncate font-medium">{item().message}</span>
          <button
            type="button"
            class="shrink-0 border-0 bg-transparent p-0 text-xs font-semibold underline cursor-pointer text-current"
            onClick={() => props.onOpenLimits()}
          >
            {t("desktop.spendingViewLimits")}
          </button>
        </div>
      )}
    </Show>
  );
}
