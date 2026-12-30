import { createMemo, createRoot, createSignal, For, Show } from "solid-js";
import type { ProjectReadinessView } from "#domain/project";
import { stageEnvironmentSecretPrefill } from "../../coding/environments/settings-state";
import { rpc } from "../../platform/rpc/client";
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
  readonly kind: "question" | "live" | "readiness" | "onboarding";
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
  info: "bg-river-deep/80",
} as const;

const FLOATING_TONE_BORDER = {
  danger: "border-line-danger/70",
  warning: "border-[color-mix(in_srgb,var(--color-warning)_32%,var(--glass-border))]",
  success: "border-[color-mix(in_srgb,var(--color-success)_28%,var(--glass-border))]",
  info: "border-glass-border/75",
} as const;

const DOCKED_TONE_BG = {
  danger: "bg-danger-surface/70 text-danger",
  warning: "bg-warning-soft/45 text-ink",
  success: "bg-[color-mix(in_srgb,var(--color-ink)_2.5%,transparent)] text-ink",
  info: "bg-[color-mix(in_srgb,var(--color-ink)_2.5%,transparent)] text-ink",
} as const;

// Shared reactive dismissal/progress stores across Floating Island and Docked Sidebar.
const [dismissedReadiness, setDismissedReadiness] = createRoot(() =>
  createSignal<Record<string, boolean>>({}),
);
const [dismissedOnboarding, setDismissedOnboarding] = createRoot(() =>
  createSignal<Record<string, boolean>>({}),
);
const [completedOnboardingSteps, setCompletedOnboardingSteps] = createRoot(() =>
  createSignal<Record<string, boolean>>({}),
);

function readStorageFlag(key: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeStorageFlag(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, "1");
  } catch {}
}

function ticketTitleFor(s: DesktopShellContextValue, ticketID: string) {
  return s.detail()?.ticket.id === ticketID
    ? s.detail()?.ticket.title
    : s.board.ticketIndex().byID.get(ticketID)?.title;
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
    badge: t("onboarding.readinessTitle"),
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
  const readinessQuery = createAsyncRead<ProjectReadinessView | undefined, string>({
    scope: projectID,
    readSource: (pid) => ({ projectId: pid, scope: "lifecycle", resourceId: pid }),
    fetch: (pid, signal) => rpc.getProjectReadiness(pid, signal).catch(() => undefined),
    fallbackError: "",
  });
  const isDismissed = (pid: string) =>
    Boolean(dismissedReadiness()[pid]) || readStorageFlag(`kabiro:readiness-dismissed:${pid}`);
  const dismiss = (pid: string) => {
    writeStorageFlag(`kabiro:readiness-dismissed:${pid}`);
    setDismissedReadiness((prev) => ({ ...prev, [pid]: true }));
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
        done: hasBuild || isStepStored("build"),
        actionLabel: firstReady ? t("onboarding.actionOpen") : undefined,
        onAction: firstReady
          ? () => {
              markStep("build");
              s.nav.selectTicket(firstReady.id);
            }
          : undefined,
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

/** Deterministic, state-driven Tray Stack items sorted P1 (question) -> P2 (live) -> P3 (readiness) -> P4 (onboarding). */
export function useCompanionTrayItems(
  s: DesktopShellContextValue,
  onOpenChat: () => void,
  active: () => boolean = () => true,
) {
  const readinessItem = useProjectReadinessTrayItem(s, active);
  const onboardingItem = useOnboardingTrayItem(s, active);

  return createMemo<readonly CompanionTrayItem[]>(() => {
    const items: CompanionTrayItem[] = [];
    const contextualTicketID =
      s.windowState.desktopSpace() === "ticket" ? s.selectedTicketID() : s.assistantTicketID();
    const tid =
      contextualTicketID && !s.studio.isPassiveDismissed(`ticket:${contextualTicketID}`)
        ? contextualTicketID
        : undefined;
    const waiting = tid
      ? s.inbox
          .allNeedsYou()
          .find(
            (item) =>
              item.projectId === s.selectedProjectID() &&
              item.ticketId === tid &&
              item.target === "conversation",
          )
      : undefined;
    if (waiting && tid) {
      items.push({
        id: `question:${waiting.id}`,
        kind: "question",
        priority: 10,
        tone: "warning",
        label: t("desktop.islandQuestionWaiting", {
          ref: ticketTitleFor(s, tid)?.trim() || t("desktop.ticket"),
        }),
        actionLabel: t("desktop.islandAnswerQuestion"),
        onOpen: () => void s.inbox.open(waiting),
      });
    }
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
    const readiness = readinessItem();
    if (readiness) items.push(readiness);
    const onboarding = onboardingItem();
    if (onboarding) items.push(onboarding);

    return items.sort((a, b) => a.priority - b.priority);
  });
}

function TrayCardBody(props: {
  item: CompanionTrayItem;
  variant: "floating" | "docked";
  totalCount: number;
  activeIndex: number;
  showStackControls: boolean;
  stackExpanded: boolean;
  onToggleStack: () => void;
  onCycleNext: () => void;
  checklistOpen: boolean;
  onToggleChecklist: () => void;
}) {
  const hasChecklist = () => Boolean(props.item.checklist?.length);
  const handlePrimaryClick = () => {
    if (hasChecklist()) props.onToggleChecklist();
    else props.item.onOpen?.();
  };
  return (
    <div
      class={[
        "flex flex-col overflow-hidden text-[11px] leading-[1.35] transition-[background-color,border-color,box-shadow] duration-150 ease-standard",
        props.variant === "floating"
          ? [
              props.checklistOpen
                ? "glass-sheet shadow-float"
                : "border bg-[color-mix(in_srgb,var(--color-chrome)_74%,transparent)] backdrop-blur-md shadow-[0_2px_10px_color-mix(in_srgb,var(--color-ink)_7%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-chrome)_88%,transparent)]",
              "rounded-[11px] text-ink",
              FLOATING_TONE_BORDER[props.item.tone],
            ]
          : ["border-b border-line-subtle/60", DOCKED_TONE_BG[props.item.tone]],
      ]}
      data-tray-kind={props.item.kind}
      role={props.item.tone === "danger" ? "alert" : "status"}
    >
      <div class="flex min-h-[28px] items-center justify-between gap-2 px-2.5 py-1">
        <button
          type="button"
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-[11px] text-inherit"
          aria-expanded={hasChecklist() ? (props.checklistOpen ? "true" : "false") : undefined}
          onClick={handlePrimaryClick}
        >
          <span
            class={[
              "size-1.5 flex-none rounded-full",
              TONE_DOT[props.item.tone],
              props.item.pulse ? "animate-pulse motion-reduce:animate-none" : "",
            ]}
            aria-hidden="true"
          />
          <Show when={props.item.badge}>
            {(badge) => (
              <span class="flex-none font-mono text-[10.5px] font-medium text-ink-muted">
                {badge()}
              </span>
            )}
          </Show>
          <span
            class={[
              "min-w-0 truncate font-normal text-ink-soft",
              props.item.pulse ? "text-shimmer" : "",
            ]}
          >
            {props.item.label}
          </span>
        </button>
        <div class="flex flex-none items-center gap-0.5">
          <Show when={props.item.actionLabel && props.item.onOpen}>
            <button
              type="button"
              class="cursor-pointer rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-river-deep transition-colors hover:bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)]"
              onClick={() => props.item.onOpen?.()}
            >
              {props.item.actionLabel}
            </button>
          </Show>
          <Show when={hasChecklist()}>
            <button
              type="button"
              class={[
                "inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-[color,transform] duration-150 hover:text-ink [&_svg]:size-2.5",
                props.checklistOpen ? "rotate-180" : "",
              ]}
              aria-label={
                props.checklistOpen
                  ? t("onboarding.checklistCollapse")
                  : t("onboarding.checklistExpand")
              }
              onClick={() => props.onToggleChecklist()}
            >
              <Icon name="chevron" />
            </button>
          </Show>
          <Show when={props.showStackControls && props.totalCount > 1}>
            <button
              type="button"
              class="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-pill border-0 bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-1.5 font-mono text-[10px] font-medium text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_11%,transparent)] hover:text-ink"
              aria-expanded={props.stackExpanded ? "true" : "false"}
              aria-label={
                props.stackExpanded
                  ? t("onboarding.checklistCollapse")
                  : t("onboarding.checklistExpand")
              }
              onClick={() => props.onToggleStack()}
            >
              {props.stackExpanded ? "−" : `${props.activeIndex + 1}/${props.totalCount}`}
            </button>
            <Show when={!props.stackExpanded}>
              <button
                type="button"
                class="inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-colors hover:text-ink [&_svg]:size-2.5 [&_svg]:-rotate-90"
                aria-label={t("onboarding.checklistCycleNext")}
                onClick={() => props.onCycleNext()}
              >
                <Icon name="chevron" />
              </button>
            </Show>
          </Show>
          <Show when={props.item.onDismiss}>
            <button
              type="button"
              class="inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-colors hover:text-ink [&_svg]:size-2.5"
              aria-label={t("common.dismiss")}
              onClick={() => props.item.onDismiss?.()}
            >
              <Icon name="close" />
            </button>
          </Show>
        </div>
      </div>

      <Show when={hasChecklist() && props.checklistOpen}>
        <ol class="m-0 grid list-none gap-0.5 border-t border-line-subtle/50 px-2.5 py-1.5 text-[11.5px]">
          <For each={props.item.checklist ?? []} keyed={(step) => step.id}>
            {(step) => (
              <li class="flex items-center justify-between gap-2 rounded-xs px-1 py-0.5 transition-colors hover:bg-row-hover/60">
                <span
                  class={[
                    "inline-flex min-w-0 flex-1 items-center gap-2",
                    step().done ? "text-ink-muted line-through" : "text-ink",
                  ]}
                >
                  <span
                    class={[
                      "inline-grid size-3.5 flex-none place-items-center rounded-pill border text-[9px] [&_svg]:size-2",
                      step().done
                        ? "border-line-accent bg-accent text-river-deep"
                        : "border-line-default text-transparent",
                    ]}
                    aria-hidden="true"
                  >
                    <Icon name="check" />
                  </span>
                  <span class="truncate">{step().label}</span>
                </span>
                <Show when={!step().done && step().actionLabel && step().onAction}>
                  <button
                    type="button"
                    class="flex-none cursor-pointer rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-river-deep transition-colors hover:bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)]"
                    onClick={() => step().onAction?.()}
                  >
                    {step().actionLabel}
                  </button>
                </Show>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </div>
  );
}

/** Quiet, subordinate Sonner-style Tray Stack shared between Floating Island and Docked Sidebar. */
export function CompanionTrayStack(props: {
  items: readonly CompanionTrayItem[];
  variant: "floating" | "docked";
  compact?: boolean | undefined;
  class?: string | undefined;
}) {
  const [pinnedOpen, setPinnedOpen] = createSignal(false);
  const [frontId, setFrontId] = createSignal<string | undefined>(undefined);
  const [openChecklistID, setOpenChecklistID] = createSignal<string | undefined>(undefined);

  const activeIndex = createMemo(() => {
    const id = frontId();
    if (!id) return 0;
    const found = props.items.findIndex((item) => item.id === id);
    return Math.max(found, 0);
  });

  const orderedItems = createMemo(() => {
    const idx = activeIndex();
    if (idx <= 0 || idx >= props.items.length) return props.items;
    const front = props.items[idx];
    if (!front) return props.items;
    return [front, ...props.items.slice(0, idx), ...props.items.slice(idx + 1)];
  });

  const isExpanded = () => !props.compact && props.items.length > 1 && pinnedOpen();
  const visibleItems = () => (isExpanded() ? orderedItems() : orderedItems().slice(0, 1));
  const ghostCount = () =>
    props.variant === "floating" && !isExpanded() && !props.compact
      ? Math.min(2, Math.max(0, props.items.length - 1))
      : 0;

  const cycleNext = () => {
    if (props.items.length < 2) return;
    const next = props.items[(activeIndex() + 1) % props.items.length];
    if (next) setFrontId(next.id);
  };

  return (
    <Show when={props.items.length > 0}>
      <section
        aria-label={t("onboarding.readinessTitle")}
        class={[
          "companion-tray-stack relative",
          props.variant === "floating" ? "pointer-events-auto" : "w-full flex-none",
          props.class,
        ]}
        data-stack-variant={props.variant}
        data-stack-expanded={isExpanded() ? "true" : "false"}
        data-stack-count={String(props.items.length)}
      >
        <Show when={ghostCount() > 0}>
          <div class="pointer-events-none absolute inset-x-0 top-0" aria-hidden="true">
            <Show when={ghostCount() >= 2}>
              <div class="mx-auto h-5 w-[88%] -translate-y-2 rounded-[11px] border border-glass-border/50 bg-[color-mix(in_srgb,var(--color-chrome)_45%,transparent)] backdrop-blur-sm transition-transform duration-200 ease-enter motion-reduce:transition-none" />
            </Show>
            <div class="absolute inset-x-0 top-0 mx-auto h-6 w-[94%] -translate-y-1 rounded-[11px] border border-glass-border/60 bg-[color-mix(in_srgb,var(--color-chrome)_58%,transparent)] backdrop-blur-sm transition-transform duration-200 ease-enter motion-reduce:transition-none" />
          </div>
        </Show>

        <div
          class={[
            "relative z-10 flex transition-all duration-200 ease-enter",
            props.variant === "floating" ? "flex-col-reverse gap-1" : "flex-col",
          ]}
        >
          <For each={visibleItems()} keyed={(item) => item.id}>
            {(item, idx) => (
              <TrayCardBody
                item={item()}
                variant={props.variant}
                totalCount={props.items.length}
                activeIndex={activeIndex()}
                showStackControls={idx() === 0}
                stackExpanded={isExpanded()}
                onToggleStack={() => setPinnedOpen((prev) => !prev)}
                onCycleNext={cycleNext}
                checklistOpen={openChecklistID() === item().id && !props.compact}
                onToggleChecklist={() =>
                  setOpenChecklistID((prev) => (prev === item().id ? undefined : item().id))
                }
              />
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}
