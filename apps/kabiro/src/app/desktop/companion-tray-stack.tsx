import { bindLayer } from "@ui-sdk/core";
import { createMemo, createRoot, createSignal, For, runWithOwner, Show } from "solid-js";
import type { ProjectReadinessView } from "#domain/project";
import { stageEnvironmentSecretPrefill } from "../../coding/environments/settings-state";
import { ticketReference } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { readStorageText, writeStorageText } from "../../shared/browser-storage";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { createAsyncRead } from "../realtime/reads";
import { Icon } from "../ui/icon";
import { notify } from "../ui/toast";
import type { DesktopShellContextValue } from "./desktop-space-state";

type CompanionTrayStep = {
  readonly id: string;
  readonly label: string;
  readonly done: boolean;
  readonly actionLabel?: string | undefined;
  readonly onAction?: (() => void) | undefined;
};

export type CompanionTrayItem = {
  readonly id: string;
  readonly kind: "attention" | "live" | "readiness" | "onboarding";
  readonly priority: 10 | 20 | 30 | 40;
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly badge?: string | undefined;
  readonly label: string;
  readonly actionLabel?: string | undefined;
  readonly pulse?: boolean | undefined;
  readonly onOpen?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly checklist?: readonly CompanionTrayStep[] | undefined;
};

const TONE_DOT = {
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
  info: "bg-river-deep",
} as const;

const DOCKED_TONE_BG = {
  danger: "bg-danger-surface/80 text-danger",
  warning: "bg-warning-soft/50 text-ink",
  success: "bg-subpane/60 text-ink",
  info: "bg-subpane/60 text-ink",
} as const;

// Shared reactive dismissal/progress stores across Floating Island and Docked Sidebar.
const [dismissedReadiness, setDismissedReadiness] = runWithOwner(null, () =>
  createRoot(() => createSignal<Record<string, boolean>>({})),
);
const [dismissedOnboarding, setDismissedOnboarding] = runWithOwner(null, () =>
  createRoot(() => createSignal<Record<string, boolean>>({})),
);
const [completedOnboardingSteps, setCompletedOnboardingSteps] = runWithOwner(null, () =>
  createRoot(() => createSignal<Record<string, boolean>>({})),
);

function readStorageFlag(key: string): boolean {
  return readStorageText(key) === "1";
}

function writeStorageFlag(key: string): void {
  writeStorageText(key, "1");
}

function buildReadinessTrayItem(
  s: DesktopShellContextValue,
  pid: string,
  data: ProjectReadinessView,
  opts: {
    startingSetup: boolean;
    buildingWorkImage: boolean;
    onRunSetup: () => void;
    onBuildWorkImage: () => void;
    onDismiss: () => void;
  },
): CompanionTrayItem {
  const base = {
    id: `readiness:${pid}`,
    onDismiss: opts.onDismiss,
  };
  const activeTicket = data.setupTicket?.active ? data.setupTicket : undefined;
  if (data.workImageBuilding)
    return {
      ...base,
      kind: "live",
      priority: 20,
      tone: "info",
      label: t("onboarding.workImageBuilding"),
      pulse: true,
    };
  if (activeTicket)
    return {
      ...base,
      kind: "live",
      priority: 20,
      tone: "info",
      label: t("onboarding.readinessRunning"),
      actionLabel: t("onboarding.readinessViewSetup"),
      pulse: true,
      onOpen: () => s.nav.selectTicket(activeTicket.id),
    };
  if (data.hasWorkDockerfile && data.workImageBuildAvailable)
    return {
      ...base,
      kind: "readiness",
      priority: 30,
      tone: "info",
      label: t("onboarding.workImageReadyToBuild"),
      actionLabel: opts.buildingWorkImage
        ? t("onboarding.workImageBuilding")
        : t("onboarding.workImageBuildAction"),
      pulse: opts.buildingWorkImage,
      onOpen: opts.onBuildWorkImage,
    };
  const needsModel = !s.bootstrap.modelRelayConfigured && s.bootstrap.session.systemManager;
  if (needsModel && (data.setupTicket?.startError || !data.missingSecretNames.length))
    return {
      ...base,
      kind: "readiness",
      priority: 30,
      tone: "warning",
      label: t("onboarding.adminStepConnectModel"),
      actionLabel: t("onboarding.adminModelsAction"),
      onOpen: () => s.nav.openSettings({ scope: "system", category: "models" }),
    };
  if (data.setupTicket?.startError)
    return {
      ...base,
      kind: "readiness",
      priority: 30,
      tone: "danger",
      label: data.setupTicket.startError,
      actionLabel: opts.startingSetup
        ? t("onboarding.readinessRunning")
        : t("onboarding.readinessRetrySetup"),
      onOpen: opts.onRunSetup,
    };
  if (data.missingSecretNames.length > 0) {
    const canManage = s.permissions.canManageSettingsProject(pid);
    return {
      ...base,
      kind: "readiness",
      priority: 30,
      tone: "warning",
      label: t("onboarding.readinessMissingSecrets", {
        names: data.missingSecretNames.slice(0, 3).join(", "),
      }),
      ...(canManage
        ? {
            actionLabel: t("onboarding.readinessAddSecrets"),
            onOpen: () => {
              stageEnvironmentSecretPrefill(pid, data.missingSecretNames);
              void s.nav.openSettings({ scope: "project", category: "environment" });
            },
          }
        : {}),
    };
  }
  return {
    ...base,
    kind: "readiness",
    priority: 30,
    tone: "info",
    label: data.configErrors[0]?.message ?? t("onboarding.readinessIslandHint"),
    actionLabel: opts.startingSetup
      ? t("onboarding.readinessRunning")
      : t("onboarding.readinessRunAutoSetup"),
    onOpen: opts.onRunSetup,
  };
}

function useProjectReadinessTrayItem(s: DesktopShellContextValue, active: () => boolean) {
  const [startingSetup, setStartingSetup] = createSignal(false);
  const [buildingWorkImage, setBuildingWorkImage] = createSignal(false);
  const projectID = () =>
    active() && s.permissions.canDevelopProject() ? s.selectedProjectID() : undefined;
  const readinessQuery = createAsyncRead<ProjectReadinessView, string>({
    scope: projectID,
    dedupeKey: (pid) => `project-readiness:${pid}`,
    readSource: (pid) => ({ projectId: pid, scope: "lifecycle", resourceId: pid }),
    fetch: (pid, signal) => rpc.getProjectReadiness(pid, signal),
    fallbackError: t("settingsCore.setupUnavailable"),
  });
  const dismissalScope = (pid: string) => `${s.bootstrap.session.user.id}:${pid}`;
  const isDismissed = (pid: string) =>
    Boolean(dismissedReadiness()[dismissalScope(pid)]) ||
    readStorageFlag(`kabiro:readiness-dismissed:${dismissalScope(pid)}`);
  const dismiss = (pid: string) => {
    const key = dismissalScope(pid);
    writeStorageFlag(`kabiro:readiness-dismissed:${key}`);
    setDismissedReadiness((prev) => ({ ...prev, [key]: true }));
  };
  const runSetup = async (pid: string) => {
    if (startingSetup()) return;
    setStartingSetup(true);
    try {
      const res = await rpc.startProjectFactorySetup(pid);
      if (projectID() !== pid) return;
      readinessQuery.mutate(res.readiness);
      if (res.startError) notify.error(res.startError);
    } catch {
      notify.error(t("settingsCore.setupUnavailable"));
    } finally {
      setStartingSetup(false);
    }
  };
  const runWorkImageBuild = async (pid: string) => {
    if (buildingWorkImage()) return;
    setBuildingWorkImage(true);
    try {
      const res = await rpc.buildProjectWorkImage(pid);
      if (projectID() !== pid) return;
      notify.success(t("onboarding.workImageBuiltNotice", { branch: res.branch }));
      void readinessQuery.reload();
    } catch (cause) {
      notify.error(cause instanceof Error ? cause.message : t("settingsCore.setupUnavailable"));
    } finally {
      setBuildingWorkImage(false);
    }
  };
  return (): CompanionTrayItem | undefined => {
    const pid = projectID();
    const data = readinessQuery.data();
    if (!pid || !data || data.ready || isDismissed(pid)) return undefined;
    return buildReadinessTrayItem(s, pid, data, {
      startingSetup: startingSetup(),
      buildingWorkImage: buildingWorkImage(),
      onRunSetup: () => void runSetup(pid),
      onBuildWorkImage: () => void runWorkImageBuild(pid),
      onDismiss: () => dismiss(pid),
    });
  };
}

function buildOnboardingSteps(
  s: DesktopShellContextValue,
  isStepStored: (id: string) => boolean,
  markStep: (id: string) => void,
): CompanionTrayStep[] {
  const hasProjects = (s.planning.projects()?.length ?? 0) > 0;
  if (s.bootstrap.session.systemManager) {
    return [
      {
        id: "models",
        label: t("onboarding.stepModels"),
        done: s.modelRelayConfigured(),
        actionLabel: t("onboarding.adminModelsAction"),
        onAction: () => void s.nav.openSettings({ scope: "system", category: "models" }),
      },
      {
        id: "project",
        label: t("onboarding.stepProject"),
        done: hasProjects,
        actionLabel: t("onboarding.actionOpen"),
        onAction: () => s.projectSetup?.open("import"),
      },
      {
        id: "team",
        label: t("onboarding.stepInviteTeam"),
        done: isStepStored("team"),
        actionLabel: t("onboarding.adminInviteAction"),
        onAction: () => {
          markStep("team");
          void s.nav.openSettings({ scope: "system", category: "people" });
        },
      },
      {
        id: "preview",
        label: t("onboarding.stepTryPreview"),
        done: isStepStored("preview") || s.windowState.desktopSpace() === "ide",
        actionLabel: t("onboarding.actionOpen"),
        onAction: () => {
          markStep("preview");
          void s.nav.openPane("preview");
        },
      },
    ];
  }

  const allTickets = s.board.ticketList();
  if (s.permissions.canDevelopProject()) {
    const firstReady = allTickets.find((tk) => tk.state === "ready");
    const hasBuild = allTickets.some((tk) =>
      ["implementation", "review", "history"].includes(s.board.lane(tk)),
    );
    return [
      { id: "sandbox", label: t("onboarding.stepOpenSandbox"), done: hasProjects },
      {
        id: "tools",
        label: t("onboarding.stepConnectTools"),
        done: isStepStored("tools"),
        actionLabel: t("onboarding.actionOpen"),
        onAction: () => {
          markStep("tools");
          void s.nav.openSettings({ scope: "personal", category: "security" });
        },
      },
      {
        id: "ide",
        label: t("onboarding.stepOpenIde"),
        done: isStepStored("ide") || s.windowState.desktopSpace() === "ide",
        actionLabel: t("onboarding.actionOpen"),
        onAction: () => {
          markStep("ide");
          void s.nav.openPane("ide");
        },
      },
      {
        id: "build",
        label: t("onboarding.stepStartBuild"),
        done: hasBuild,
        actionLabel: firstReady ? t("onboarding.actionOpen") : undefined,
        onAction: firstReady ? () => s.nav.selectTicket(firstReady.id) : undefined,
      },
    ];
  }

  const firstTicket = allTickets[0];
  const hasReady = allTickets.some((tk) => tk.state === "ready" || s.board.lane(tk) !== "ideas");
  return [
    {
      id: "idea",
      label: t("onboarding.stepCaptureIdea"),
      done: allTickets.length > 0 || isStepStored("idea"),
      actionLabel: firstTicket ? t("onboarding.actionOpen") : undefined,
      onAction: firstTicket
        ? () => {
            markStep("idea");
            s.nav.selectTicket(firstTicket.id);
          }
        : undefined,
    },
    {
      id: "spec",
      label: t("onboarding.stepRefineSpec"),
      done: hasReady || isStepStored("spec"),
      actionLabel: firstTicket ? t("onboarding.actionOpen") : undefined,
      onAction: firstTicket
        ? () => {
            markStep("spec");
            s.nav.selectTicket(firstTicket.id);
          }
        : undefined,
    },
    {
      id: "preview",
      label: t("onboarding.stepInspectPreview"),
      done: isStepStored("preview"),
      actionLabel: t("onboarding.actionOpen"),
      onAction: () => {
        markStep("preview");
        void s.nav.openPane("preview");
      },
    },
  ];
}

function useOnboardingTrayItem(s: DesktopShellContextValue, active: () => boolean) {
  const userID = () => s.bootstrap.session.user.id;
  const stepKey = (stepId: string) => `kabiro:onboarding-step:${userID()}:${stepId}`;
  const isStepStored = (stepId: string) =>
    Boolean(completedOnboardingSteps()[stepKey(stepId)]) || readStorageFlag(stepKey(stepId));
  const markStep = (stepId: string) => {
    const key = stepKey(stepId);
    writeStorageFlag(key);
    setCompletedOnboardingSteps((prev) => ({ ...prev, [key]: true }));
  };
  const isDismissed = () => {
    const uid = userID();
    return (
      Boolean(dismissedOnboarding()[uid]) || readStorageFlag(`kabiro:onboarding-dismissed:${uid}`)
    );
  };
  const dismiss = () => {
    const uid = userID();
    writeStorageFlag(`kabiro:onboarding-dismissed:${uid}`);
    setDismissedOnboarding((prev) => ({ ...prev, [uid]: true }));
  };

  return (): CompanionTrayItem | undefined => {
    const pid = s.selectedProjectID();
    if (!active() || !pid || isDismissed()) return undefined;
    const steps = buildOnboardingSteps(s, isStepStored, markStep);
    const doneCount = steps.filter((step) => step.done).length;
    if (doneCount >= steps.length) return undefined;

    return {
      id: `onboarding:${userID()}`,
      kind: "onboarding",
      priority: 40,
      tone: "info",
      badge: t("onboarding.checklistTitle"),
      label: t("onboarding.checklistProgress", { done: doneCount, total: steps.length }),
      onDismiss: dismiss,
      checklist: steps,
    };
  };
}

function buildAttentionTrayItems(s: DesktopShellContextValue): CompanionTrayItem[] {
  const currentPid = s.selectedProjectID();
  const sorted = [...s.inbox.allNeedsYou()].sort(
    (a, b) => Number(b.projectId === currentPid) - Number(a.projectId === currentPid),
  );
  return sorted.map((item) => {
    const isReview = item.target === "review";
    const ref = item.ticketId ? ticketReference(item.ticketId) : undefined;
    const crossProject = Boolean(currentPid && item.projectId !== currentPid);
    const badge = crossProject ? (ref ? `${item.projectName} · ${ref}` : item.projectName) : ref;
    return {
      id: `attention:${item.id}`,
      kind: "attention" as const,
      priority: 10 as const,
      tone: isReview ? ("success" as const) : ("warning" as const),
      badge,
      label: item.title.trim() || item.ticketTitle.trim(),
      actionLabel: isReview
        ? t("desktop.openNotificationAction")
        : t("desktop.islandAnswerQuestion"),
      onOpen: () => void s.inbox.openCrossProject(item),
    };
  });
}

function buildLiveTrayItems(
  s: DesktopShellContextValue,
  onOpenChat: () => void,
): CompanionTrayItem[] {
  const items: CompanionTrayItem[] = [];
  if (s.assistantPending()) {
    const progress =
      s.conversationState.liveProgress() ?? s.conversationState.current()?.turn?.progress;
    items.push({
      id: "live:assistant-turn",
      kind: "live",
      priority: 20,
      tone: "info",
      label: progress?.step || t("desktop.progressPreparing"),
      pulse: true,
      onOpen: onOpenChat,
    });
  }
  if (s.coding.isWorking()) {
    items.push({
      id: "live:personal-coding",
      kind: "live",
      priority: 20,
      tone: "info",
      label: t("desktop.workspaceWorking"),
      actionLabel: t("onboarding.actionOpen"),
      pulse: true,
      onOpen: () => void s.nav.openPane("ide"),
    });
  }
  for (const build of s.presentation.runningBuilds()) {
    if (build.buildTurnState !== "running") continue;
    items.push({
      id: `live:build:${build.id}`,
      kind: "live",
      priority: 20,
      tone: "info",
      badge: ticketReference(build.id),
      label: build.title || t("desktop.activeBuild"),
      actionLabel: t("onboarding.readinessViewSetup"),
      pulse: true,
      onOpen: () => s.nav.selectTicket(build.id),
    });
  }
  return items;
}

/**
 * Deterministic, state-driven Companion Attention & Live-Activity list (Schnitt 2):
 * P1 Needs You (all waiting Interviews & Reviews) -> P2 Live Execution -> P3 Readiness -> P4 Onboarding.
 */
export function useCompanionTrayItems(
  s: DesktopShellContextValue,
  onOpenChat: () => void,
  active: () => boolean = () => true,
) {
  const readinessItem = useProjectReadinessTrayItem(s, active);
  const onboardingItem = useOnboardingTrayItem(s, active);

  return createMemo<readonly CompanionTrayItem[]>(() => {
    const items: CompanionTrayItem[] = [
      ...buildAttentionTrayItems(s),
      ...buildLiveTrayItems(s, onOpenChat),
    ];

    const readiness = readinessItem();
    if (readiness) items.push(readiness);

    const onboarding = onboardingItem();
    if (onboarding) items.push(onboarding);

    return items.sort((a, b) => a.priority - b.priority);
  });
}

function SheetRow(props: {
  item: CompanionTrayItem;
  docked: boolean;
  checklistOpen: boolean;
  onToggleChecklist: () => void;
}) {
  const hasChecklist = () => Boolean(props.item.checklist?.length);
  const handlePrimary = () => {
    if (hasChecklist()) props.onToggleChecklist();
    else props.item.onOpen?.();
  };
  return (
    <div
      class={[
        "group/row flex flex-col overflow-hidden text-xs",
        props.docked
          ? ["border-b border-line-subtle/60", DOCKED_TONE_BG[props.item.tone]]
          : "rounded-popover-item transition-colors hover:bg-row-hover",
      ]}
      data-tray-kind={props.item.kind}
      role={props.item.tone === "danger" ? "alert" : "status"}
    >
      <div class="flex min-h-8 items-center justify-between gap-2 px-2.5 py-1">
        <button
          type="button"
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs text-inherit"
          aria-expanded={hasChecklist() ? (props.checklistOpen ? "true" : "false") : undefined}
          onClick={handlePrimary}
        >
          <span
            class={[
              "size-1.5 flex-none rounded-pill",
              TONE_DOT[props.item.tone],
              props.item.pulse ? "animate-pulse motion-reduce:animate-none" : "",
            ]}
            aria-hidden="true"
          />
          <Show when={props.item.badge}>
            {(badge) => (
              <span class="flex-none font-mono text-[11px] font-medium text-ink-muted">
                {badge()}
              </span>
            )}
          </Show>
          <span class={["min-w-0 truncate text-ink", props.item.pulse ? "text-shimmer" : ""]}>
            {props.item.label}
          </span>
        </button>

        <div class="flex flex-none items-center gap-1.5">
          <Show when={props.item.actionLabel && props.item.onOpen}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1 py-0.5 text-[11.5px] font-medium text-river-deep transition-opacity hover:underline"
              onClick={() => props.item.onOpen?.()}
            >
              {props.item.actionLabel}
            </button>
          </Show>
          <Show when={hasChecklist()}>
            <span
              class={[
                "inline-grid size-4 place-items-center text-ink-faint transition-transform duration-150 [&_svg]:size-3",
                props.checklistOpen ? "rotate-180" : "",
              ]}
              aria-hidden="true"
            >
              <Icon name="chevron" />
            </span>
          </Show>
          <Show when={props.item.onDismiss}>
            <button
              type="button"
              class={[
                "inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-[color,opacity] hover:text-ink [&_svg]:size-3",
                props.docked
                  ? "opacity-75 hover:opacity-100"
                  : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100",
              ]}
              aria-label={t("common.dismiss")}
              onClick={() => props.item.onDismiss?.()}
            >
              <Icon name="close" />
            </button>
          </Show>
        </div>
      </div>

      <Show when={hasChecklist() && props.checklistOpen}>
        <ol class="m-0 grid list-none gap-0.5 border-t border-line-subtle/60 px-2 py-1.5 text-xs">
          <For each={props.item.checklist ?? []} keyed={(step) => step.id}>
            {(step) => {
              const interactive = () => Boolean(!step().done && step().onAction);
              return (
                <li>
                  <button
                    type="button"
                    disabled={!interactive()}
                    class={[
                      "flex w-full items-center justify-between gap-2 rounded-popover-item border-0 bg-transparent px-1.5 py-1 text-left text-xs transition-colors",
                      interactive()
                        ? "cursor-pointer text-ink hover:bg-row-hover"
                        : "cursor-default text-ink-muted",
                    ]}
                    onClick={() => interactive() && step().onAction?.()}
                  >
                    <span class="inline-flex min-w-0 flex-1 items-center gap-2">
                      <span
                        class={[
                          "inline-grid size-4 flex-none place-items-center rounded-pill border text-[10px] [&_svg]:size-2.5",
                          step().done
                            ? "border-line-accent bg-accent text-river-deep"
                            : "border-line-default text-transparent",
                        ]}
                        aria-hidden="true"
                      >
                        <Icon name="check" />
                      </span>
                      <span class={["truncate", step().done ? "line-through" : ""]}>
                        {step().label}
                      </span>
                    </span>
                    <Show when={interactive() && step().actionLabel}>
                      <span class="flex-none text-[11px] font-medium text-river-deep">
                        {step().actionLabel}
                      </span>
                    </Show>
                  </button>
                </li>
              );
            }}
          </For>
        </ol>
      </Show>
    </div>
  );
}

/**
 * Apple Liquid Glass Option A built strictly on Kabiro's tokens (`glass-sheet`, `glass-lift`,
 * `rounded-pill`, `rounded-window`, `rounded-popover-item`, `bindLayer`):
 * - Floating collapsed: crisp `glass-sheet` full-pill + detached circular glass counter bubble.
 * - Floating expanded: morphs symmetrically to Composer width (`540px`/`640px`), zero extra close chrome.
 * - Docked Sidebar: renders the exact same deterministic items at the top of the Sidebar.
 */
export function CompanionTrayStack(props: {
  items: readonly CompanionTrayItem[];
  variant: "floating" | "docked";
  compact?: boolean | undefined;
  onBeforeExpand?: (() => void) | undefined;
  sheetWidthClass?: string | undefined;
  class?: string | undefined;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [openChecklistID, setOpenChecklistID] = createSignal<string | undefined>(undefined);
  const [stackHostEl, setStackHostEl] = createSignal<HTMLElement | undefined>(undefined);

  const front = () => props.items[0];
  const isSheetOpen = () =>
    props.variant === "floating" &&
    props.items.length > 0 &&
    !props.compact &&
    (expanded() || (props.items.length === 1 && openChecklistID() === front()?.id));

  // Keep expansion & checklist state strictly synchronized with live item membership.
  createChangeEffect(
    () => props.items.map((item) => item.id).join("\0"),
    () => {
      const ids = new Set(props.items.map((item) => item.id));
      const openId = openChecklistID();
      if (openId && !ids.has(openId)) setOpenChecklistID(undefined);
      if (props.items.length === 0) {
        setExpanded(false);
        setOpenChecklistID(undefined);
        setStackHostEl(undefined);
      } else if (props.items.length === 1 && (!openId || !ids.has(openId))) {
        setExpanded(false);
      }
    },
  );

  // Collapse floating tray sheet whenever Island enters Peek mode.
  createChangeEffect(
    () => Boolean(props.compact),
    (isCompact) => {
      if (isCompact) {
        setExpanded(false);
        setOpenChecklistID(undefined);
      }
    },
  );

  createChangeEffect(
    () => (isSheetOpen() ? stackHostEl() : undefined),
    (host) =>
      host
        ? bindLayer(host, {
            onDismiss: () => {
              setExpanded(false);
              setOpenChecklistID(undefined);
            },
          })
        : undefined,
  );

  const openFloatingSheet = (checklistId?: string) => {
    props.onBeforeExpand?.();
    if (checklistId) setOpenChecklistID(checklistId);
    setExpanded(true);
  };

  const toggleChecklist = (id: string) =>
    setOpenChecklistID((prev) => (prev === id ? undefined : id));

  const handlePillPrimary = (item: CompanionTrayItem) => {
    if (item.checklist?.length) {
      openFloatingSheet(item.id);
    } else if (item.onOpen) {
      item.onOpen();
    } else if (props.items.length > 1) {
      openFloatingSheet();
    }
  };

  return (
    <Show when={props.items.length > 0}>
      <Show
        when={props.variant === "floating"}
        fallback={
          <section
            aria-label={t("onboarding.readinessTitle")}
            class={["companion-tray-stack w-full flex-none", props.class]}
            data-stack-variant="docked"
            data-stack-expanded={expanded() ? "true" : "false"}
            data-stack-count={String(props.items.length)}
          >
            <Show when={front()}>
              {(top) => (
                <div class="flex flex-col">
                  <div class="flex items-stretch">
                    <div class="min-w-0 flex-1">
                      <SheetRow
                        item={top()}
                        docked
                        checklistOpen={openChecklistID() === top().id}
                        onToggleChecklist={() => toggleChecklist(top().id)}
                      />
                    </div>
                    <Show when={props.items.length > 1}>
                      <button
                        type="button"
                        class="flex flex-none cursor-pointer items-center border-0 border-b border-line-subtle/60 bg-subpane/60 px-2.5 font-mono text-[11px] font-semibold text-ink-muted transition-colors hover:bg-row-hover hover:text-ink"
                        aria-expanded={expanded() ? "true" : "false"}
                        aria-label={
                          expanded()
                            ? t("onboarding.checklistCollapse")
                            : t("onboarding.checklistExpand")
                        }
                        onClick={() => setExpanded((prev) => !prev)}
                      >
                        {expanded() ? "−" : String(props.items.length)}
                      </button>
                    </Show>
                  </div>
                  <Show when={expanded()}>
                    <For each={props.items.slice(1)} keyed={(item) => item.id}>
                      {(item) => (
                        <SheetRow
                          item={item()}
                          docked
                          checklistOpen={openChecklistID() === item().id}
                          onToggleChecklist={() => toggleChecklist(item().id)}
                        />
                      )}
                    </For>
                  </Show>
                </div>
              )}
            </Show>
          </section>
        }
      >
        <section
          ref={setStackHostEl}
          aria-label={t("onboarding.readinessTitle")}
          class={[
            "companion-tray-stack pointer-events-auto flex justify-center",
            isSheetOpen() ? (props.sheetWidthClass ?? "w-[min(540px,100%)]") : "max-w-full",
            props.class,
          ]}
          data-stack-variant="floating"
          data-stack-expanded={isSheetOpen() ? "true" : "false"}
          data-stack-count={String(props.items.length)}
        >
          <Show
            when={isSheetOpen()}
            fallback={
              <Show when={front()}>
                {(top) => (
                  <div class="flex max-w-full items-center justify-center gap-1.5 animate-[island-bloom-in_var(--duration-fast)_var(--ease-spring)]">
                    <div
                      class="glass-sheet glass-lift flex h-7 max-w-[min(360px,calc(100vw-80px))] items-center gap-2 rounded-pill px-3 text-xs text-ink"
                      data-tray-kind={top().kind}
                      role={top().tone === "danger" ? "alert" : "status"}
                    >
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs text-inherit"
                        onClick={() => handlePillPrimary(top())}
                      >
                        <span
                          class={[
                            "size-1.5 flex-none rounded-pill",
                            TONE_DOT[top().tone],
                            top().pulse ? "animate-pulse motion-reduce:animate-none" : "",
                          ]}
                          aria-hidden="true"
                        />
                        <Show when={top().badge}>
                          {(badge) => (
                            <span class="flex-none font-mono text-[11px] font-medium text-ink-muted">
                              {badge()}
                            </span>
                          )}
                        </Show>
                        <span
                          class={[
                            "min-w-0 truncate font-medium text-ink",
                            top().pulse ? "text-shimmer" : "",
                          ]}
                        >
                          {top().label}
                        </span>
                      </button>
                      <Show when={top().actionLabel && top().onOpen}>
                        <button
                          type="button"
                          class="flex-none cursor-pointer border-0 bg-transparent p-0 text-[11.5px] font-medium text-river-deep hover:underline"
                          onClick={() => top().onOpen?.()}
                        >
                          {top().actionLabel}
                        </button>
                      </Show>
                      <Show when={top().onDismiss && props.items.length === 1}>
                        <button
                          type="button"
                          class="inline-grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-colors hover:text-ink [&_svg]:size-2.5"
                          aria-label={t("common.dismiss")}
                          onClick={() => top().onDismiss?.()}
                        >
                          <Icon name="close" />
                        </button>
                      </Show>
                    </div>

                    <Show when={props.items.length > 1}>
                      <button
                        type="button"
                        class="glass-sheet glass-lift inline-grid size-7 flex-none cursor-pointer place-items-center rounded-pill font-mono text-[11px] font-semibold text-ink tabular-nums"
                        aria-expanded="false"
                        aria-label={t("onboarding.checklistExpand")}
                        onClick={() => openFloatingSheet()}
                      >
                        {props.items.length}
                      </button>
                    </Show>
                  </div>
                )}
              </Show>
            }
          >
            <div class="glass-sheet flex max-h-[min(45vh,360px)] w-full flex-col gap-0.5 overflow-y-auto rounded-window p-[var(--popover-padding)] animate-[island-bloom-in_var(--duration-fast)_var(--ease-spring)]">
              <For each={props.items} keyed={(item) => item.id}>
                {(item) => (
                  <SheetRow
                    item={item()}
                    docked={false}
                    checklistOpen={openChecklistID() === item().id}
                    onToggleChecklist={() => toggleChecklist(item().id)}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>
      </Show>
    </Show>
  );
}
