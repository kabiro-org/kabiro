import type { JSX } from "@solidjs/web";
import { children, createSignal, For, onCleanup } from "solid-js";
import { useAttachmentPending } from "../attachments/ui";
import { type TranslationKey, t } from "../i18n/client";
import { WorkspaceActionBar } from "../ui/workspace-actions";

const TICKET_ACTION_KEYS: Readonly<Record<string, TranslationKey>> = {
  Deliver: "tickets.actionDeliver",
  "Open IDE": "tickets.actionOpenIDE",
  "Open Live Preview": "tickets.actionOpenLivePreview",
  "Add feedback": "tickets.actionAddFeedback",
  Implement: "tickets.actionImplement",
  "Queue implementation": "tickets.actionQueueImplementation",
  "Queue Implementation": "tickets.actionQueueImplementation",
  "Ask AI to clarify": "tickets.actionAskAiToClarify",
  "Clarify further with AI": "tickets.actionClarifyFurtherWithAi",
  "Continue clarification": "tickets.actionContinueClarification",
  "Clarification in progress": "tickets.actionClarificationInProgress",
  "Continue technical planning": "tickets.actionContinueTechnicalPlanning",
  "Stop implementation": "tickets.actionStopImplementation",
  Restore: "tickets.actionRestore",
  "Confirm product spec": "tickets.actionConfirmProductSpec",
  "Confirm answers": "tickets.actionConfirmAnswers",
  "Cancel queued implementation": "tickets.actionCancelQueuedImplementation",
  "Resume implementation": "tickets.actionResumeImplementation",
  "Resume checks": "tickets.actionResumeChecks",
  "Retry checks": "tickets.actionRetryChecks",
  "Retry review": "tickets.actionRetryReview",
  "Retry Main Preview": "tickets.actionRetryMainPreview",
  "Open Epic": "tickets.actionOpenEpic",
  "Create follow-up": "tickets.actionCreateFollowUp",
};

export function localizeTicketActionLabel(label: string): string {
  const key = TICKET_ACTION_KEYS[label];
  if (key) return t(key);
  const revision = /^(Requesting revision…|Request revision) · (\d+) Threads?$/.exec(label);
  if (revision) {
    const count = Number(revision[2]);
    const requesting = revision[1] === "Requesting revision…";
    const revisionKey: TranslationKey = requesting
      ? count === 1
        ? "tickets.actionRequestingRevisionOne"
        : "tickets.actionRequestingRevisionOther"
      : count === 1
        ? "tickets.actionRequestRevisionOne"
        : "tickets.actionRequestRevisionOther";
    return t(revisionKey, { count });
  }
  return label;
}

export type TicketHeaderAction = {
  id: string;
  label: string;
  disabled?: boolean;
  title?: string | undefined;
  describedBy?: string | undefined;
  primary?: boolean;
  persistent?: boolean;
  danger?: boolean;
  run(): void;
};

/** Frequent actions remain visible; secondary actions stay in the trailing menu. */
export function TicketActionBar(props: {
  actions: readonly TicketHeaderAction[];
  menu?: JSX.Element;
  people?: JSX.Element;
  collapsible?: boolean;
}) {
  const menu = children(() => props.menu);
  const uploading = useAttachmentPending();
  const [impact, setImpact] = createSignal<{ id: string; tone: "success" | "accent" | "danger" }>();
  let impactTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(impactTimer));
  function triggerImpact(action: TicketHeaderAction) {
    clearTimeout(impactTimer);
    const tone = action.danger ? "danger" : action.id === primary() ? "success" : "accent";
    setImpact({ id: action.id, tone });
    impactTimer = setTimeout(() => setImpact(undefined), 300);
  }
  const primary = () => props.actions.find((action) => action.primary)?.id;
  const ordered = () => [
    ...props.actions.filter((action) => action.id === primary()),
    ...props.actions.filter((action) => action.id !== primary()),
  ];
  return (
    <WorkspaceActionBar
      class="ticket-header-actions [&>.ticket-attention-controls]:min-w-[calc(6ch+var(--space-4)+var(--space-2))] max-[760px]:data-[has-primary=true]:data-[collapsible=true]:[&>.ticket-header-action:not([data-primary='true'],[data-persistent='true'])]:hidden"
      label={t("tickets.ticketActions")}
      hasPrimary={Boolean(primary())}
      collapsible={props.collapsible ?? Boolean(menu())}
    >
      <For each={ordered()} keyed={(action) => action.id}>
        {(action) => (
          <button
            type="button"
            class="workspace-action ticket-header-action h-[var(--control-height)] min-h-[var(--control-height)] rounded-pill border border-line-default bg-card px-3 text-sm font-medium text-ink transition-[background,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink data-[primary=true]:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] data-[primary=true]:bg-river-deep data-[primary=true]:[background-image:var(--material-primary-sheen)] data-[primary=true]:font-medium data-[primary=true]:text-ink-inverse data-[primary=true]:shadow-primary data-[primary=true]:hover:not-disabled:border-[color-mix(in_srgb,var(--color-river-deep)_56%,white_44%)] data-[primary=true]:hover:not-disabled:bg-river-deep data-[primary=true]:hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] data-[primary=true]:hover:not-disabled:text-ink-inverse data-[danger=true]:border-line-danger data-[danger=true]:bg-card data-[danger=true]:text-danger data-[danger=true]:hover:not-disabled:border-danger data-[danger=true]:hover:not-disabled:bg-danger-surface data-[danger=true]:hover:not-disabled:text-danger pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)]"
            data-glass-interactive="lift"
            data-primary={action().id === primary() ? "true" : undefined}
            data-persistent={action().persistent ? "true" : undefined}
            data-danger={action().danger ? "true" : undefined}
            data-impact={impact()?.id === action().id ? impact()?.tone : undefined}
            disabled={action().disabled || uploading()}
            title={uploading() ? t("tickets.waitFilePreparation") : action().title}
            aria-describedby={action().describedBy}
            onClick={() => {
              triggerImpact(action());
              action().run();
            }}
          >
            {localizeTicketActionLabel(action().label)}
          </button>
        )}
      </For>
      {props.people}
      {menu()}
    </WorkspaceActionBar>
  );
}
