import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  type ComponentProps,
  createMemo,
  createRoot,
  createSignal,
  For,
  Match,
  omit,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  type ConversationEntry,
  type InterviewQuestion,
  unansweredClarification,
} from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import type { ProjectReadinessView } from "#domain/project";
import { asRecord } from "#domain/schema-primitives";
import { AgentBlockers } from "../../agents/agent/configuration";
import {
  type AgentMessage,
  type AgentView,
  mergeIncrementalMessages,
  settledMessageCursor,
} from "../../agents/agent/contracts";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
  conversationQuestion,
  KabiroActionGroup,
} from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import { stageEnvironmentSecretPrefill } from "../../coding/environments/settings-state";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createAsyncRead } from "../realtime/reads";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../ui/menu";
import { notify } from "../ui/toast";
import { interviewReplyLabel, projectConversationTimeline } from "./assistant-presentation";
import { buildAgentActivityStopped, buildAgentHint } from "./kabiro-agent-state";
import { ChatScrollViewport, ChatWorkingBubble, setTextareaValue } from "./chat-primitives";
import {
  buildComposerContextEntries,
  buildProjectMentionCatalog,
  type ComposerQueueEntry,
  companionDraftScope,
  normalizeContextEntries,
  selectRunningBuilds,
} from "./companion-context";
import {
  conversationCommandTarget,
  createStandaloneConversation,
  extractInterviewFormAnswer,
  type StandaloneConversationTarget,
} from "./conversation-commands";
import {
  type createConversationState,
  indexInterviewAnswers,
  useDraftText,
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  type DesktopShellContextValue,
  type InterviewReplyTarget,
  selectedSessionId,
  useDesktopShell,
} from "./desktop-space-state";
import { type ContextChipEntry, KabiroComposer } from "./kabiro-composer";
import { ThreadSwitcher } from "./thread-switcher";

export type { StandaloneConversationTarget };

export type CompanionBannerActivity = {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly badge?: string | undefined;
  readonly label: string;
  readonly actionLabel?: string | undefined;
  readonly pulse?: boolean | undefined;
  readonly onOpen?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
};

const TONE_BG = {
  danger: "bg-danger-surface/80 text-danger",
  warning: "bg-warning-soft/55 text-ink",
  success: "bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] text-ink",
  info: "bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] text-ink",
} as const;
const TONE_DOT = {
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
  info: "bg-river-deep",
} as const;

export const CompanionActivityBanner = (p: {
  activity: CompanionBannerActivity;
  class?: string | undefined;
}) => (
  <div
    class={[
      "flex flex-none items-center justify-between gap-2 border-b border-line-subtle/65 px-3.5 py-1.5 text-xs",
      TONE_BG[p.activity.tone],
      p.class,
    ]}
    role={p.activity.tone === "danger" ? "alert" : "status"}
  >
    <button
      type="button"
      class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs text-inherit"
      onClick={() => p.activity.onOpen?.()}
    >
      <span
        class={[
          "size-2 flex-none rounded-full",
          TONE_DOT[p.activity.tone],
          p.activity.pulse ? "animate-pulse motion-reduce:animate-none" : "",
        ]}
        aria-hidden="true"
      />
      {p.activity.badge && (
        <span class="flex-none font-mono font-semibold text-river-deep">{p.activity.badge}</span>
      )}
      <span class={["min-w-0 truncate font-medium", p.activity.pulse ? "text-shimmer" : ""]}>
        {p.activity.label}
      </span>
    </button>
    <div class="flex flex-none items-center gap-1.5">
      {p.activity.actionLabel && p.activity.onOpen && (
        <button
          type="button"
          class="cursor-pointer rounded-pill border border-line-accent/60 bg-accent px-2 py-0.5 text-[11px] font-semibold text-river-deep transition-colors hover:bg-river-deep hover:text-ink-inverse"
          onClick={() => p.activity.onOpen?.()}
        >
          {p.activity.actionLabel}
        </button>
      )}
      {p.activity.onDismiss && (
        <button
          type="button"
          class="inline-grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:text-ink [&_svg]:size-3"
          aria-label={t("common.dismiss")}
          onClick={() => p.activity.onDismiss?.()}
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  </div>
);

export const ticketTitleFor = (s: DesktopShellContextValue, ticketID: string) =>
  s.detail()?.ticket.id === ticketID
    ? s.detail()?.ticket.title
    : s.board.ticketIndex().byID.get(ticketID)?.title;

function notificationToBanner(
  shell: DesktopShellContextValue,
): CompanionBannerActivity | undefined {
  const notif = shell.store.islandNotification;
  if (!notif) return undefined;
  const clear = () =>
    shell.setStore((s) => {
      s.islandNotification = undefined;
    });
  return {
    tone: notif.tone,
    badge: notif.badge,
    label: notif.title,
    actionLabel: notif.onOpen ? t("desktop.openNotificationAction") : undefined,
    onOpen: notif.onOpen
      ? () => {
          const run = notif.onOpen;
          clear();
          run?.();
        }
      : undefined,
    onDismiss: clear,
  };
}

// Shared by both mounted surfaces, including when the Island is docked or restored.
const [dismissedReadiness, setDismissedReadiness] = createRoot(() =>
  createSignal<Record<string, boolean>>({}),
);

function buildReadinessBanner(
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
): CompanionBannerActivity {
  const base = { badge: t("onboarding.readinessTitle"), onDismiss: opts.onDismiss };
  const activeTicket = data.setupTicket?.active ? data.setupTicket : undefined;
  if (data.workImageBuilding)
    return {
      ...base,
      tone: "info",
      label: t("onboarding.workImageBuilding"),
      pulse: true,
    };
  if (activeTicket)
    return {
      ...base,
      tone: "info",
      label: t("onboarding.readinessRunning"),
      actionLabel: t("onboarding.readinessViewSetup"),
      pulse: true,
      onOpen: () => s.nav.selectTicket(activeTicket.id),
    };
  if (data.hasWorkDockerfile && data.workImageBuildAvailable)
    return {
      ...base,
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
      tone: "warning",
      label: t("onboarding.adminStepConnectModel"),
      actionLabel: t("onboarding.adminModelsAction"),
      onOpen: () => s.nav.openSettings({ scope: "system", category: "models" }),
    };
  if (data.setupTicket?.startError)
    return {
      ...base,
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
    tone: "info",
    label: data.configErrors[0]?.message ?? t("onboarding.readinessIslandHint"),
    actionLabel: opts.startingSetup
      ? t("onboarding.readinessRunning")
      : t("onboarding.readinessRunAutoSetup"),
    onOpen: opts.onRunSetup,
  };
}

function useProjectReadinessActivity(s: DesktopShellContextValue, active: () => boolean) {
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
  const isDismissed = (pid: string) => {
    if (dismissedReadiness()[pid]) return true;
    try {
      return (
        typeof localStorage !== "undefined" &&
        localStorage.getItem(`kabiro:readiness-dismissed:${pid}`) === "1"
      );
    } catch {
      return false;
    }
  };
  const dismiss = (pid: string) => {
    try {
      if (typeof localStorage !== "undefined")
        localStorage.setItem(`kabiro:readiness-dismissed:${pid}`, "1");
    } catch {}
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
  return (): CompanionBannerActivity | undefined => {
    const pid = projectID();
    const data = readinessQuery.data();
    if (!pid || !data || data.ready || isDismissed(pid)) return undefined;
    return buildReadinessBanner(s, pid, data, {
      startingSetup: startingSetup(),
      buildingWorkImage: buildingWorkImage(),
      onRunSetup: () => void runSetup(pid),
      onBuildWorkImage: () => void runWorkImageBuild(pid),
      onDismiss: () => dismiss(pid),
    });
  };
}

/** One activity strip: acute notification, waiting question, chat turn, then readiness. */
export function useCompanionBannerActivity(
  s: DesktopShellContextValue,
  onOpenChat: () => void,
  active: () => boolean = () => true,
) {
  const readinessActivity = useProjectReadinessActivity(s, active);
  return createMemo<CompanionBannerActivity | undefined>(() => {
    const notification = notificationToBanner(s);
    if (notification) return notification;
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
    if (waiting && tid)
      return {
        tone: "warning",
        label: t("desktop.islandQuestionWaiting", {
          ref: ticketTitleFor(s, tid)?.trim() || t("desktop.ticket"),
        }),
        actionLabel: t("desktop.islandAnswerQuestion"),
        onOpen: () => void s.inbox.open(waiting),
      };
    if (s.assistantPending()) {
      const progress =
        s.conversationState.liveProgress() ?? s.conversationState.current()?.turn?.progress;
      return {
        tone: "info",
        label: progress?.step || t("desktop.progressPreparing"),
        pulse: true,
        onOpen: onOpenChat,
      };
    }
    return readinessActivity();
  });
}

export async function dispatchQueuedMessage(
  shell: DesktopShellContextValue,
  entry: ComposerQueueEntry,
  stopCurrent = false,
) {
  const target = conversationCommandTarget(
    shell,
    entry.targetTicketId === undefined
      ? shell.assistantTicketID()
      : (entry.targetTicketId ?? undefined),
  );
  if (entry.isBuild) {
    if (stopCurrent && target.ticketID) await shell.commands.coding.stopAgent(target.ticketID);
    return void (await shell.commands.coding.sendBuildText(target, entry.text, undefined, {
      preserveComposer: true,
    }));
  }
  if (stopCurrent) await shell.commands.conversation.stopProjectTurn();
  await shell.commands.conversation.sendProjectMessage(
    target,
    entry.text,
    undefined,
    entry.contextItems,
    undefined,
    {
      preserveComposer: true,
    },
  );
}

export const proposalTicketID = (
  entry: Pick<ConversationEntry, "id" | "payload">,
  byID: ReadonlyMap<string, { id: string }>,
) =>
  typeof entry.payload["ticketId"] === "string" && entry.payload["ticketId"].trim()
    ? entry.payload["ticketId"]
    : byID.get(entry.id)?.id;

export function openProposalEntry(s: DesktopShellContextValue, entry: ConversationEntry) {
  const existingID = s.assistantTicketID() ?? proposalTicketID(entry, s.board.ticketIndex().byID);
  if (existingID) return s.nav.selectTicket(existingID);
  const raw = asRecord(entry.payload["ticket"]);
  const [title, rawDesc] = [
    typeof raw?.["title"] === "string" ? raw["title"].trim() : "",
    typeof raw?.["description"] === "string" ? raw["description"].trim() : "",
  ];
  const req = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!title || title.length > 200 || rawDesc.length > 10_000 || !req.success) return;
  const formattedReq = formatRequirementMarkdown({
    ...req.data,
    summary: req.data.summary.trim() === rawDesc ? "" : req.data.summary,
  });
  const description = [rawDesc, formattedReq].filter(Boolean).join("\n\n");
  if (description.length > 10_000) return s.setError(t("desktop.proposalTooLongError"));
  const convId = activeOrchestratorConversationId(s.store.session, s.conversationState.current());
  s.commands.project.openTicketDraft({
    id: entry.id,
    title,
    description,
    ...(convId ? { conversationId: convId } : {}),
  });
}

const contextPlaceholder = (
  surface: "island" | "sidebar",
  first: ContextChipEntry | undefined,
): string | undefined =>
  !first || first.item.kind === "ticket"
    ? undefined
    : surface === "island"
      ? t("desktop.askOrchestratorPlaceholder")
      : first.passive
        ? t("desktop.askAboutContextPlaceholder", { label: first.item.label })
        : undefined;

export function useCompanionSurface(options: {
  shell: DesktopShellContextValue;
  surface: "island" | "sidebar";
  canConsumeComposerRequest: () => boolean;
}) {
  const { shell: s, surface } = options;
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [multiSelection, setMultiSelection] = createSignal<Record<string, string[]>>({});
  const [draft, setDraft] = useDraftText(() => companionDraftScope(s));

  createChangeEffect(
    () => [s.composerRequest(), textareaEl(), options.canConsumeComposerRequest()] as const,
    ([req, el, active]) => {
      if (!req || !active || !el?.isConnected) return;
      s.consumeComposerRequest(req.seq);
      if (req.text && (req.replace || !untrack(draft).trim())) {
        setDraft(req.text);
        setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
      }
      if (req.focus && !el.disabled) el.focus({ preventScroll: true });
    },
  );

  const clearInput = (expected?: string) => {
    if (expected !== undefined && draft().trim() !== expected) return;
    setDraft("");
    const el = textareaEl();
    if (el) {
      setTextareaValue(el, "");
      el.form?.reset();
    }
  };
  const queueScope = () => s.conversationScopeKey();
  const submitInterviewReply = (entryID: string, question: InterviewQuestion, rawText: string) => {
    const selected = multiSelection()[entryID] ?? [];
    if (!rawText && !selected.length) return;
    clearInput();
    setMultiSelection((prev) => {
      if (!(entryID in prev)) return prev;
      const { [entryID]: _, ...rest } = prev;
      return rest;
    });
    void s.commands.conversation.submitInterviewAnswer(entryID, question, {
      selectedOptionIds: question.type === "single-select" && rawText ? [] : selected,
      customText: rawText,
    });
  };
  const canSteerBuild = () => {
    const view = s.agentState.agent();
    return Boolean(
      view.state === "working" && view.runtimeConnected && view.turn?.purpose !== "review",
    );
  };
  const submitBuild = (rawText: string, isStartBuild: boolean) => {
    if (
      !s.permissions.canDevelopProject() ||
      s.board.blockersFor(s.assistantTicketID() ?? "").length > 0
    )
      return;
    if (isStartBuild) {
      if (!s.modelRelayConfigured()) return;
      clearInput();
      return void s.commands.coding.startAgent(rawText || undefined);
    }
    if (!rawText) return;
    if (s.presentation.agentTurnBusy(s.presentation.threadChange()?.id) && !canSteerBuild()) {
      if (
        s.composerQueue.enqueue(queueScope(), {
          text: rawText,
          isBuild: true,
          targetTicketId: s.assistantTicketID() ?? null,
        })
      )
        clearInput();
      return;
    }
    const draftScope = companionDraftScope(s);
    clearInput(rawText);
    void s.commands.coding
      .sendBuildText(conversationCommandTarget(s, s.assistantTicketID()), rawText, undefined, {
        draftScope,
        preserveComposer: true,
      })
      .then((ok) => {
        if (!ok && companionDraftScope(s) === draftScope && !draft().trim()) setDraft(rawText);
      });
  };
  const submitIsland = (rawText: string, targetTicket: string | undefined) => {
    const prevDraftScope = companionDraftScope(s);
    const clear = () => {
      if (companionDraftScope(s) === prevDraftScope) clearInput(rawText);
    };
    const target = conversationCommandTarget(s, targetTicket);
    if (targetTicket) {
      const ch = s.changes().find((c) => c.id === targetTicket);
      const isTicketBuild =
        (s.assistantTicketID() === targetTicket && s.presentation.conversationMode() === "build") ||
        ch?.state === "active" ||
        ch?.state === "starting";
      s.setStore((st) => {
        st.chatTarget = { kind: "ticket", ticketID: targetTicket };
        st.islandMode = "peek";
      });
      return void (isTicketBuild
        ? s.commands.coding.sendBuildText(target, rawText, clear, { draftScope: prevDraftScope })
        : s.commands.conversation.sendProjectMessage(target, rawText, undefined, undefined, clear, {
            prevDraftScope,
          }));
    }
    s.setStore((st) => {
      st.chatTarget = { kind: "orchestrator" };
      st.islandMode = "peek";
    });
    if (s.store.session.kind === "draft") s.conversationState.replace(undefined);
    void s.commands.conversation.sendProjectMessage(target, rawText, undefined, undefined, clear, {
      prevDraftScope,
    });
  };

  const buildPlaceholder = () =>
    t(
      canSteerBuild()
        ? "desktop.placeholderBuildSteer"
        : s.agentState.agent().state === "failed"
          ? "desktop.placeholderBuildFailed"
          : "desktop.placeholderBuildDefault",
    );

  return {
    textareaEl,
    setTextareaEl,
    draft,
    setDraft,
    multiSelection,
    setMultiFor: (entryID: string, ids: string[]) =>
      setMultiSelection((prev) => ({ ...prev, [entryID]: ids })),
    clearInput,
    queueScope,
    runningBuilds: createMemo(() => selectRunningBuilds(s)),
    mentionItems: createMemo(() => buildProjectMentionCatalog(s)),
    activeReply(enabled: boolean): InterviewReplyTarget | undefined {
      if (!enabled || !s.presentation.pendingInterview()) return undefined;
      const entry = s.presentation.currentInterviewQuestion();
      const question = entry ? conversationQuestion(entry) : undefined;
      return entry && question
        ? {
            entryID: entry.id,
            question,
            label: interviewReplyLabel(s.assistantTicketID()),
            selectedOptionIds: multiSelection()[entry.id] ?? [],
          }
        : undefined;
    },
    contextEntries(ticketID: string | undefined): ContextChipEntry[] {
      if (!ticketID || surface !== "island") return buildComposerContextEntries(s, !ticketID);
      const title = ticketTitleFor(s, ticketID)?.trim();
      return normalizeContextEntries([
        {
          item: {
            kind: "ticket",
            id: ticketID,
            label: title || t("desktop.ticket"),
          },
          passive: true,
        },
        ...s.studio.pinnedContextItems().map((item) => ({ item, passive: false })),
      ]);
    },
    placeholder(opts: {
      isBuild?: boolean | undefined;
      isStartBuild?: boolean | undefined;
      replyQuestion?: InterviewQuestion | undefined;
      activeTicketID?: string | undefined;
      contextItems?: readonly ContextChipEntry[] | undefined;
    }): string {
      if (opts.isStartBuild) return t("desktop.placeholderBuildStartGuidance");
      if (opts.isBuild) return buildPlaceholder();
      if (opts.replyQuestion)
        return opts.replyQuestion.type === "free-text"
          ? opts.replyQuestion.placeholder || t("desktop.writeYourAnswerPlaceholder")
          : t("desktop.customAnswerPlaceholder");
      const ctxPlaceholder = contextPlaceholder(surface, opts.contextItems?.[0]);
      if (ctxPlaceholder) return ctxPlaceholder;
      if (opts.activeTicketID)
        return t(
          s.presentation.selectedChange()?.id === opts.activeTicketID
            ? "desktop.placeholderReviewChange"
            : "desktop.placeholderClarifyTicket",
        );
      if (surface !== "island") return t("desktop.placeholderPlanProject");
      const name = s.board.selectedProject()?.name;
      return name
        ? t("desktop.askProjectPlaceholder", { project: name })
        : t("desktop.askOrchestratorPlaceholder");
    },
    submit(
      rawText: string,
      opts: {
        isBuild?: boolean | undefined;
        isStartBuild?: boolean | undefined;
        reply?: Pick<InterviewReplyTarget, "entryID" | "question"> | undefined;
        targetTicketID?: string | undefined;
        onBeforeSend?: (() => void) | undefined;
      },
    ) {
      if (opts.isBuild) return submitBuild(rawText, Boolean(opts.isStartBuild));
      if (opts.reply) return submitInterviewReply(opts.reply.entryID, opts.reply.question, rawText);
      if (!rawText) return;
      const targetTicket = opts.targetTicketID;
      if (
        s.assistantPending() &&
        (surface === "sidebar" || targetTicket === s.assistantTicketID())
      ) {
        const targetTicketId =
          surface === "island" ? (targetTicket ?? null) : (s.assistantTicketID() ?? null);
        if (
          s.composerQueue.enqueue(queueScope(), {
            text: rawText,
            contextItems: buildComposerContextEntries(s, !targetTicketId).map((e) => e.item),
            ...(targetTicketId !== undefined ? { targetTicketId } : {}),
          })
        ) {
          clearInput();
          s.studio.clearPinnedContextItems();
        }
        return;
      }
      opts.onBeforeSend?.();
      if (surface === "sidebar")
        return void s.commands.conversation.sendProjectMessage(
          conversationCommandTarget(s, s.assistantTicketID()),
          rawText,
          undefined,
          undefined,
          () => clearInput(rawText),
        );
      submitIsland(rawText, targetTicket);
    },
  };
}

export function CompanionThreadSwitcher(
  p: Pick<
    ComponentProps<typeof ThreadSwitcher>,
    | "open"
    | "onOpenChange"
    | "onDockSidebar"
    | "trigger"
    | "triggerClass"
    | "triggerAriaLabel"
    | "triggerTip"
    | "triggerTipKbd"
  > & {
    surface: "island" | "sidebar";
    runningBuilds: ReturnType<typeof selectRunningBuilds>;
  },
) {
  const s = useDesktopShell();
  const isSidebar = () => p.surface === "sidebar";
  const coding = () => s.coding;
  return (
    <ThreadSwitcher
      {...omit(p, "surface", "runningBuilds")}
      side={isSidebar() ? "bottom" : "top"}
      align="start"
      projectID={s.selectedProjectID()}
      projectName={s.board.selectedProject()?.name}
      activeKind={s.store.chatTarget.kind}
      activeTicketID={s.assistantTicketID()}
      activeOrchestratorSessionID={selectedSessionId(s.store.session)}
      activeCodingSessionID={coding().view()?.sessionId}
      needsYou={s.inbox.allNeedsYou()}
      runningBuilds={p.runningBuilds}
      orchestratorSessions={s.sessions()}
      codingSessions={s.permissions.canDevelopProject() ? coding().sessions() : undefined}
      codingAvailable={coding().isAvailable()}
      tickets={s.board.ticketList()}
      onSelectOrchestrator={(sessionID) => {
        if (sessionID) void s.commands.space.selectSession(sessionID, { dock: isSidebar() });
        else if (isSidebar())
          void s.commands.space.selectChatTarget(
            { kind: "orchestrator" },
            { openDock: true, sessionID: undefined },
          );
        else
          s.setStore((st) => {
            st.chatTarget = { kind: "orchestrator" };
            st.session = { kind: "latest" };
            st.islandMode = "peek";
          });
      }}
      onNewOrchestrator={() =>
        s.commands.space.startNewSession(isSidebar() ? { dock: true } : undefined)
      }
      onSettleOrchestrator={(id) => void s.commands.space.settleSession(id, true)}
      onSelectTicket={(ticketID) => {
        if (isSidebar() || s.board.changeFor(ticketID))
          return void s.commands.space.selectChatTarget(
            { kind: "ticket", ticketID },
            { openDock: true },
          );
        s.setStore((st) => {
          st.chatTarget = { kind: "ticket", ticketID };
          st.islandMode = "peek";
        });
      }}
      onSelectInboxItem={(item, cross) => {
        if (cross) return void s.inbox.openCrossProject(item);
        if (
          isSidebar() &&
          item.ticketId &&
          (item.target === "conversation" || item.target === "coding")
        )
          return void s.commands.space.selectChatTarget(
            { kind: "ticket", ticketID: item.ticketId },
            { openDock: true },
          );
        void s.inbox.open(item);
      }}
      onArchiveInboxItem={(item) => void s.inbox.client.mark(item, "archive")}
      onSelectCoding={
        s.permissions.canDevelopProject()
          ? (sessionID) => {
              if (sessionID) coding().selectSession(sessionID);
              s.setStore((st) => {
                st.chatTarget = { kind: "coding" };
                st.islandMode = "idle";
              });
              s.windowState.setAgentOpen(true);
              if (s.windowState.desktopSpace() !== "ide") void s.commands.space.openPersonalIDE();
            }
          : undefined
      }
      onNewCoding={
        s.permissions.canDevelopProject()
          ? () => {
              s.setStore((st) => {
                st.chatTarget = { kind: "coding" };
                st.islandMode = "idle";
              });
              s.windowState.setAgentOpen(true);
              if (s.windowState.desktopSpace() !== "ide") void s.commands.space.openPersonalIDE();
              void coding().newSession();
            }
          : undefined
      }
      onRenameCoding={(id, title) => void coding().renameSession(id, title)}
      onDeleteCoding={(id) => void coding().deleteSession(id)}
    />
  );
}

export function CompanionComposer(
  p: Omit<
    ComponentProps<typeof KabiroComposer>,
    | "draft"
    | "onDraftChange"
    | "busyMode"
    | "queue"
    | "onRemoveContext"
    | "onPinContext"
    | "mentionItems"
    | "skillPicker"
    | "topBanner"
    | "onTextareaRef"
  > & { controller: ReturnType<typeof useCompanionSurface>; isBuild?: boolean | undefined },
) {
  const s = useDesktopShell();
  const scope = () => p.controller.queueScope();
  const canSteer = () => {
    if (!p.isBuild) return false;
    const view = s.agentState.agent();
    return Boolean(
      view.state === "working" && view.runtimeConnected && view.turn?.purpose !== "review",
    );
  };
  return (
    <KabiroComposer
      {...omit(p, "controller", "isBuild")}
      draft={p.controller.draft()}
      onDraftChange={p.controller.setDraft}
      busyMode={canSteer() ? "steer" : "queue"}
      queue={{
        items: s.composerQueue.items(scope()),
        editingId: s.composerQueue.editingId(scope()),
        onEditingChange: (id) => s.composerQueue.setEditingId(scope(), id),
        onRemove: (id) => s.composerQueue.remove(scope(), id),
        onUpdate: (id, text) => s.composerQueue.update(scope(), id, text),
        onSendNow: (id) =>
          void s.composerQueue.sendNow(scope(), id, (found) =>
            dispatchQueuedMessage(s, found, true),
          ),
      }}
      onRemoveContext={(key) => {
        s.studio.dismissPassiveContext(key);
        s.studio.removePinnedContextItem(key);
      }}
      onPinContext={p.isBuild ? undefined : s.studio.pinContextItem}
      mentionItems={p.isBuild ? [] : p.controller.mentionItems()}
      skillPicker={{
        projectID: s.selectedProjectID(),
        workType: p.isBuild ? "build" : "planning",
        scope: companionDraftScope(s),
      }}
      topBanner={
        <AgentBlockers
          projectID={s.selectedProjectID()}
          mode={s.presentation.conversationMode()}
          settingsOpen={s.windowState.desktopSpace() === "settings"}
          onSettings={() => s.nav.openSettings()}
          turn={
            p.isBuild && s.presentation.threadChange()
              ? s.agentState.agent().turn
              : s.conversationState.current()?.turn
          }
        />
      }
      onTextareaRef={p.controller.setTextareaEl}
    />
  );
}

export const CompanionSwitcherTrigger = (p: {
  title: string;
  refCode?: string | undefined;
  subtitle?: string | undefined;
  subtitleClass?: string | undefined;
  badgeCount: number;
}) => (
  <>
    {p.refCode && (
      <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
        {p.refCode}
      </span>
    )}
    <span class="chat-header-title-stack flex min-w-0 flex-1 flex-col">
      <strong class="chat-header-title min-w-0 truncate text-sm font-semibold leading-tight text-ink">
        {p.title}
      </strong>
      {p.subtitle && (
        <span
          class={[
            "chat-header-subtitle truncate text-xs leading-tight text-ink-muted",
            p.subtitleClass,
          ]}
        >
          {p.subtitle}
        </span>
      )}
    </span>
    <NotificationBadge count={p.badgeCount} />
    <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
      <Icon name="chevron" />
    </span>
  </>
);

function projectConversationTranscript(
  entries: ConversationEntry[],
  messages: AgentMessage[] = [],
) {
  const items = projectConversationTimeline(entries, messages);
  type BaseItem = (typeof items)[number];
  type RenderItem =
    | (BaseItem & { grouped: boolean })
    | { kind: "action-group"; id: string; entries: ConversationEntry[] };
  const isActionEntry = (it: BaseItem): boolean =>
    it.kind === "conversation" &&
    it.entry.actor === "system" &&
    Boolean(it.entry.payload["kabiroAction"]);
  const out: RenderItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as BaseItem;
    if (item.kind === "conversation" && isActionEntry(item)) {
      const entries = [item.entry];
      while (i + 1 < items.length) {
        const next = items[i + 1] as BaseItem;
        if (next.kind !== "conversation" || !isActionEntry(next)) break;
        entries.push(next.entry);
        i++;
      }
      out.push({ kind: "action-group", id: `actions:${item.id}`, entries });
      continue;
    }
    const prev = items[i - 1];
    out.push({
      ...item,
      grouped:
        item.kind === "conversation" &&
        prev?.kind === "conversation" &&
        !isActionEntry(prev) &&
        prev.entry.actor === item.entry.actor &&
        prev.entry.kind !== "question" &&
        item.entry.kind !== "question",
    });
  }
  return out;
}

export function ConversationTranscript(p: {
  entries: ConversationEntry[];
  messages?: AgentMessage[] | undefined;
  state: ReturnType<typeof createConversationState>;
  stopped?: boolean | undefined;
  working?: boolean | undefined;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
  onRewind?: ((messageId: string) => void) | undefined;
  onCitation: NonNullable<Parameters<typeof KabiroActionGroup>[0]["onCitation"]>;
  renderEntry: (entry: Accessor<ConversationEntry>, grouped: Accessor<boolean>) => JSX.Element;
  onRetry: (text: string) => void;
}) {
  const rows = createMemo(() => projectConversationTranscript(p.entries, p.messages));
  const lastStreamingId = createMemo(() => {
    if (!p.working || p.stopped) return undefined;
    const last = rows().at(-1);
    return last?.kind === "change-agent" && last.message.role === "assistant" ? last.id : undefined;
  });
  return (
    <>
      <For each={rows()} keyed={(row) => row.id}>
        {(row) => (
          <Switch>
            <Match when={row().kind === "action-group"}>
              <KabiroActionGroup
                entries={
                  (row() as Extract<ReturnType<typeof row>, { kind: "action-group" }>).entries
                }
                onCitation={p.onCitation}
              />
            </Match>
            <Match when={row().kind === "activity-group"}>
              <ChangeAgentActivityGroup
                messages={
                  (row() as Extract<ReturnType<typeof row>, { kind: "activity-group" }>).messages
                }
                stopped={Boolean(p.stopped)}
                onNavigate={p.onNavigate}
              />
            </Match>
            <Match when={row().kind === "change-agent"}>
              <ChangeAgentMessage
                message={
                  (row() as Extract<ReturnType<typeof row>, { kind: "change-agent" }>).message
                }
                stopped={Boolean(p.stopped)}
                streaming={row().id === lastStreamingId()}
                onNavigate={p.onNavigate}
                onRewind={p.onRewind}
              />
            </Match>
            <Match when={row().kind === "conversation"}>
              {() =>
                p.renderEntry(
                  () => (row() as Extract<ReturnType<typeof row>, { kind: "conversation" }>).entry,
                  () =>
                    (row() as Extract<ReturnType<typeof row>, { kind: "conversation" }>).grouped,
                )
              }
            </Match>
          </Switch>
        )}
      </For>
      <For each={p.state.provisionalUserMessages()} keyed={(msg) => msg.commandId}>
        {(msg) => (
          <ChatMessageBubble
            sender="user"
            text={msg().text}
            showCopy={false}
            articleClass={`first:mt-0 ${msg().state === "failed" ? "opacity-100" : "opacity-85"}`}
            surfaceClass={msg().state === "failed" ? "border-line-danger" : undefined}
            provisionalState={msg().state}
            ariaLabel={t("desktop.provisionalMessageAria")}
            ariaBusy={msg().state === "sending" ? "true" : undefined}
            footer={
              <div
                class={[
                  "mt-1 flex items-center justify-end gap-2 font-sans text-xs font-medium leading-[1.2] select-none",
                  msg().state === "failed" ? "text-danger" : "text-ink-faint",
                ]}
                role="status"
              >
                <span>
                  {t(
                    msg().state === "failed"
                      ? "desktop.messageSendFailed"
                      : "desktop.messageSending",
                  )}
                </span>
                {msg().state === "failed" && (
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                    onClick={() => {
                      const text = msg().text;
                      p.state.clearProvisionalUserMessage(p.state.scopeKey(), msg().commandId);
                      p.onRetry(text);
                    }}
                  >
                    {t("common.retry")}
                  </button>
                )}
              </div>
            }
          />
        )}
      </For>
      <Show when={p.state.provisional()}>
        {(prov) => (
          <ChatMessageBubble
            sender="assistant"
            text={prov().text}
            streaming
            showCopy={false}
            ariaLabel={t("desktop.assistantStreamingAria")}
            ariaBusy="true"
          />
        )}
      </Show>
    </>
  );
}

export function TicketHandoverBar(p: {
  agent: AgentView;
  currentUserID?: string | undefined;
  busy?: boolean | undefined;
  onTakeOver: () => void;
  onHandBack: () => void;
  onSubmitAndVerify: () => void;
}) {
  const mode = () => {
    const view = p.agent;
    if (view.humanControl) {
      const owned = !p.currentUserID || view.humanControl.userId === p.currentUserID;
      return {
        kind: "human" as const,
        owned,
        label: owned
          ? t("desktop.inYourControl")
          : t("desktop.inHumanControl", { name: view.humanControl.userName }),
      };
    }
    if (["starting", "working"].includes(view.state) && view.turn?.purpose !== "review")
      return { kind: "running" as const };
    return undefined;
  };
  return (
    <Show when={mode()}>
      {(state) => (
        <div
          data-kabiro-handover={state().kind}
          class="mx-2 mb-1.5 flex flex-col gap-1.5 rounded-md border border-line-subtle bg-subpane px-2.5 py-2 text-xs text-ink-muted"
        >
          <Show
            when={state().kind === "human"}
            fallback={
              <div class="flex items-center justify-between gap-2">
                <span class="flex min-w-0 items-center gap-1.5 truncate">
                  <span class="size-1.5 flex-none rounded-full bg-river-deep" aria-hidden="true" />
                  <span class="truncate">{buildAgentHint(p.agent)}</span>
                </span>
                <Button
                  variant="quiet"
                  size="xs"
                  class="h-6 flex-none px-2 text-xs text-ink"
                  disabled={Boolean(p.busy)}
                  onClick={() => p.onTakeOver()}
                >
                  <Icon name="ide" />
                  <span>{t("desktop.takeOverInAde")}</span>
                </Button>
              </div>
            }
          >
            <span class="flex min-w-0 items-center gap-1.5 font-medium text-ink">
              <span
                class="size-1.5 flex-none rounded-full bg-[var(--color-success)]"
                aria-hidden="true"
              />
              <span class="truncate">
                {(state() as Extract<ReturnType<typeof state>, { kind: "human" }>).label}
              </span>
            </span>
            <Show when={(state() as Extract<ReturnType<typeof state>, { kind: "human" }>).owned}>
              <div class="flex flex-wrap items-center justify-end gap-1.5">
                <Button
                  variant="quiet"
                  size="xs"
                  class="h-6 px-2.5 text-xs text-ink"
                  disabled={Boolean(p.busy)}
                  onClick={() => p.onSubmitAndVerify()}
                >
                  <Icon name="check" />
                  <span>{t("desktop.submitAndVerify")}</span>
                </Button>
                <Button
                  variant="quiet"
                  size="xs"
                  class="h-6 px-2.5 text-xs text-ink"
                  disabled={Boolean(p.busy)}
                  onClick={() => p.onHandBack()}
                >
                  <Icon name="play" />
                  <span>{t("desktop.handBackToAgent")}</span>
                </Button>
              </div>
            </Show>
          </Show>
        </div>
      )}
    </Show>
  );
}

export function StandaloneConversationPane(p: {
  projectID: string;
  target: StandaloneConversationTarget;
  onSessionCreated: (sessionID: string) => void;
  onSessionsChanged: () => void;
  onTitleChange?: ((title: string | undefined) => void) | undefined;
  onOpenTicket: (ticketID: string) => void;
  onOpenProject: () => void;
  onOpenFile?: ((path: string, line?: number, opts?: { openDiff?: boolean }) => void) | undefined;
  onAgentTurnComplete?: (() => void) | undefined;
}) {
  const conv = createStandaloneConversation({
    projectID: () => p.projectID,
    target: () => p.target,
    onAdmittedSend: (text) => {
      if (draft().trim() === text.trim()) setDraft("");
    },
    onSessionCreated: (id) => p.onSessionCreated(id),
    onSessionsChanged: () => p.onSessionsChanged(),
  });
  const [draft, setDraft] = useDraftText(conv.scopeKey);
  const [agentError, setAgentError] = createSignal("");
  const [agentActionBusy, setAgentActionBusy] = createSignal(false);
  const ticketID = () => (p.target.kind === "ticket" ? p.target.ticketID : undefined);
  let lastAgentScope: string | undefined;
  let lastAgentView: AgentView | undefined;
  const agentQuery = createAsyncRead<AgentView, string>({
    scope: ticketID,
    noAbortOnInvalidate: true,
    readSource: (id) => ({ projectId: p.projectID, scope: "agent" as const, resourceId: id }),
    fetch: async (id, signal) => {
      const prev = lastAgentScope === id ? lastAgentView : undefined;
      const afterMessageId = prev ? settledMessageCursor(prev.messages) : undefined;
      const next = await rpc.getAgentView(
        { changeId: id, history: true, ...(afterMessageId ? { afterMessageId } : {}) },
        signal,
      );
      const merged = next.incremental
        ? {
            ...next,
            incremental: undefined,
            afterMessageId: undefined,
            messages: mergeIncrementalMessages(
              prev?.messages,
              next.messages,
              next.afterMessageId,
              next.incremental,
            ),
          }
        : next;
      lastAgentScope = id;
      lastAgentView = merged;
      return merged;
    },
    fallbackError: "",
  });
  const entries = () => (conv.creatingNew() ? [] : (conv.convQuery.data()?.entries ?? []));
  const answers = createMemo(() => indexInterviewAnswers(entries()));
  const activeQuestion = createMemo(() => unansweredClarification(entries()));
  const isBuild = () => {
    if (!ticketID()) return false;
    const view = agentQuery.data();
    return Boolean(
      conv.convQuery.data()?.mode === "build" ||
        view?.sessionAvailable ||
        view?.humanControl ||
        (view?.messages.length ?? 0) > 0,
    );
  };
  const agentView = () => agentQuery.data();
  const buildBusy = () =>
    Boolean(isBuild() && ["starting", "working"].includes(agentView()?.state ?? ""));
  const canSteer = () =>
    Boolean(
      isBuild() &&
        agentView()?.state === "working" &&
        agentView()?.runtimeConnected &&
        agentView()?.turn?.purpose !== "review",
    );

  createChangeEffect(
    () => (conv.creatingNew() ? undefined : conv.convQuery.data()?.title?.trim()),
    (title) => p.onTitleChange?.(title),
  );
  createChangeEffect(
    () => buildBusy(),
    (working, prev) => {
      if (prev && !working) p.onAgentTurnComplete?.();
    },
    { defer: true },
  );

  const runBuildAction = async (
    work: () => Promise<AgentView | undefined>,
    options?: {
      refreshIDE?: boolean;
      optimistic?: (cur: AgentView) => AgentView;
      lockComposer?: boolean;
    },
  ) => {
    setAgentError("");
    const applyAgent = (next: AgentView) => {
      lastAgentScope = ticketID();
      lastAgentView = next;
      agentQuery.mutate(next);
    };
    const prev = untrack(() => agentQuery.data());
    if (prev && options?.optimistic) applyAgent(options.optimistic(prev));
    if (options?.lockComposer !== false) setAgentActionBusy(true);
    try {
      const next = await work();
      if (next)
        applyAgent(
          next.incremental
            ? {
                ...next,
                incremental: undefined,
                afterMessageId: undefined,
                messages: mergeIncrementalMessages(
                  prev?.messages,
                  next.messages,
                  next.afterMessageId,
                  next.incremental,
                ),
              }
            : next,
        );
      else await agentQuery.reload();
      if (options?.refreshIDE) p.onAgentTurnComplete?.();
      return true;
    } catch (cause) {
      if (prev && options?.optimistic) applyAgent(prev);
      setAgentError(
        cause instanceof Error ? plainErrorMessage(cause.message) : "Action could not complete.",
      );
      return false;
    } finally {
      if (options?.lockComposer !== false) setAgentActionBusy(false);
    }
  };

  const sendText = (rawText: string) => {
    const id = ticketID();
    if (!isBuild() || !id) return void conv.send(rawText);
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const commandId = crypto.randomUUID();
    const optimisticID = `msg_kabiro_${commandId.replaceAll("-", "")}`;
    if (draft().trim() === trimmed) setDraft("");
    void runBuildAction(() => rpc.sendCodingPrompt({ id, input: { commandId, text: trimmed } }), {
      lockComposer: false,
      optimistic: (cur) => ({
        ...cur,
        state: "working",
        admittedMessages: [
          ...(cur.admittedMessages ?? []),
          { id: optimisticID, commandId, role: "user" as const, text: trimmed, at: Date.now() },
        ],
      }),
    }).then((ok) => {
      if (!ok && !draft().trim()) setDraft(trimmed);
    });
  };

  const buildMessages = () => {
    const view = agentView();
    return isBuild() && view ? [...view.messages, ...(view.admittedMessages ?? [])] : [];
  };

  const navigateActivity = (message: AgentMessage, kind: "file" | "diff") => {
    const nav = message.activity?.navigation;
    if (nav?.path)
      p.onOpenFile?.(nav.path, nav.line, kind === "diff" ? { openDiff: true } : undefined);
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ChatScrollViewport resetKey={conv.scopeKey()} ariaLive="polite">
        <ConversationTranscript
          entries={entries()}
          messages={buildMessages()}
          state={conv.convState}
          stopped={agentView() ? buildAgentActivityStopped(agentView() as AgentView) : false}
          working={buildBusy()}
          onNavigate={p.onOpenFile ? navigateActivity : undefined}
          onRewind={
            isBuild() && ticketID() && agentView()?.canRewind
              ? (messageId) =>
                  void runBuildAction(
                    () => rpc.rewindCoding({ id: ticketID() as string, input: { messageId } }),
                    {
                      refreshIDE: true,
                      optimistic: (cur) => {
                        const cut = cur.messages.findIndex((m) => m.id === messageId);
                        return cut >= 0
                          ? {
                              ...cur,
                              messages: cur.messages.slice(0, cut),
                              admittedMessages: undefined,
                            }
                          : cur;
                      },
                    },
                  )
              : undefined
          }
          onRetry={(text) => sendText(text)}
          onCitation={(c) => {
            if (c.source === "ticket") p.onOpenTicket(c.id);
          }}
          renderEntry={(entry, grouped) => (
            <ConversationEntryCard
              entry={entry()}
              grouped={grouped()}
              answered={answers().has(entry().id)}
              answerSummary={answers().get(entry().id)?.summary}
              selectedOptionIds={answers().get(entry().id)?.selectedOptionIds}
              requirementApproved={false}
              requirementCurrent={true}
              requirementVisible={false}
              pending={conv.busy()}
              answerStorageKey={`standalone-interview:${entry().id}`}
              canAnswer={activeQuestion()?.id === entry().id}
              onResume={() => conv.send(t("common.continue"))}
              onAnswer={(ev, q: InterviewQuestion) =>
                conv.answer(entry().id, extractInterviewFormAnswer(ev, q))
              }
              onQuickAnswer={(_q, a) => conv.answer(entry().id, a)}
              onReviewRequirements={() => {
                const tid = entry().payload["ticketId"];
                if (typeof tid === "string") p.onOpenTicket(tid);
                else p.onOpenProject();
              }}
              onCitation={(c) => c.source === "ticket" && p.onOpenTicket(c.id)}
            />
          )}
        />
        <Show when={conv.busy() && !conv.convState.provisional() && !isBuild()}>
          <ChatWorkingBubble label={t("desktop.progressPreparing")} />
        </Show>
      </ChatScrollViewport>
      <Show when={isBuild() && ticketID() ? agentView() : undefined}>
        {(view) => (
          <TicketHandoverBar
            agent={view()}
            busy={agentActionBusy()}
            onTakeOver={() =>
              void runBuildAction(() => rpc.takeOverCoding(ticketID() as string), {
                optimistic: (cur) => ({
                  ...cur,
                  state: cur.commitSHA ? "committed" : "waiting",
                  canRewind: cur.messages.some((m) => m.role === "user"),
                  humanControl: {
                    userId: "",
                    userName: "You",
                    takenOverAt: new Date().toISOString(),
                  },
                }),
              })
            }
            onHandBack={() =>
              void runBuildAction(
                () => rpc.handBackCoding({ id: ticketID() as string, input: {} }),
                {
                  refreshIDE: true,
                  optimistic: (cur) => ({
                    ...cur,
                    state: "working",
                    canRewind: false,
                    humanControl: undefined,
                  }),
                },
              )
            }
            onSubmitAndVerify={() =>
              void runBuildAction(
                async () => {
                  const res = await rpc.submitTicketWorkspace({
                    id: ticketID() as string,
                    input: {},
                  });
                  const cur = untrack(() => agentQuery.data());
                  return cur
                    ? {
                        ...cur,
                        state: "committed",
                        commitSHA: res.commitSHA,
                        humanControl: undefined,
                      }
                    : rpc.getAgentView({ changeId: ticketID() as string, history: true });
                },
                {
                  refreshIDE: true,
                  optimistic: (cur) => ({ ...cur, state: "committed", humanControl: undefined }),
                },
              )
            }
          />
        )}
      </Show>
      <KabiroComposer
        surface="sidebar"
        ariaLabel={t("desktop.askOrchestratorAria")}
        placeholder={t(
          canSteer()
            ? "desktop.placeholderBuildSteer"
            : isBuild()
              ? "desktop.placeholderBuildDefault"
              : "desktop.askOrchestratorPlaceholder",
        )}
        draft={draft()}
        onDraftChange={setDraft}
        busy={isBuild() ? buildBusy() : conv.busy()}
        busyMode={canSteer() ? "steer" : "queue"}
        disabled={agentActionBusy()}
        error={agentError() || conv.error() || undefined}
        onStop={() => {
          const id = ticketID();
          if (isBuild() && id) void runBuildAction(() => rpc.stopCoding(id));
          else conv.stop();
        }}
        onSubmit={sendText}
      />
    </div>
  );
}
