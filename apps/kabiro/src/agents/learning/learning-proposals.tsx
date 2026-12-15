import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import { type LearningView, learningBatchAgeMs, learningBatchSize } from "#domain/learning";
import {
  formatDateTime,
  formatNumber,
  formatPlural,
  type TranslationKey,
  t,
} from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";

type Proposal = LearningView["proposals"][number];
type Application = LearningView["applications"][number];

export type LearningReviewNow = (request: { kind: "work" | "repo-audit"; cases?: number }) => void;
export type LearningDecision =
  | { decision: "dismiss"; proposalId: string }
  | { decision: "apply"; proposalId: string; editDigest: string }
  | { decision: "create-ticket"; proposalIds: string[]; editDigest?: string | null };

export const WORK_NOTE_CLASS =
  "work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted";
const WORK_LIST_CLASS =
  "work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]";
const WORK_ITEM_CLASS =
  "grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus";
const WORK_HEADING_CLASS =
  "work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted";
const WORK_ACTIONS_CLASS = "work-proposal-actions flex flex-wrap items-center gap-3";
const WORK_EVIDENCE_CASE_CLASS =
  "work-evidence-case my-4 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&_details]:focus:outline-2 [&_details]:focus:outline-offset-4 [&_details]:focus:outline-focus [&_:is(h4,h5)]:m-0 [&_:is(h4,h5)]:mb-2 [&_:is(h4,h5)]:text-sm [&_:is(h4,h5)]:font-medium [&_pre]:max-h-[24rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)]";

export const focusElementById = (id: string, block: ScrollLogicalPosition = "nearest") => {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block, behavior: "instant" });
  el?.focus({ preventScroll: true });
};
export const formatCountPlural = (
  count: number,
  one: TranslationKey,
  other: TranslationKey,
  extra?: Record<string, string | number>,
) => formatPlural(count, { one, other }, { count: formatNumber(count), ...extra });
export const waitingDate = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const LABELS: Record<string, Record<string, TranslationKey>> = {
  targetScope: {
    system: "knowledge.learningScopeKabiroWide",
    personal: "common.personal",
    project: "common.project",
  },
  appScope: { system: "common.brandName", personal: "common.personal", project: "common.project" },
  editEffect: {
    skill: "knowledge.learningEditEffectSkill",
    knowledge: "knowledge.learningEditEffectKnowledge",
  },
  targetKind: {
    guardrail: "knowledge.learningTargetGuardrail",
    skill: "knowledge.learningTargetSkill",
    knowledge: "common.wiki",
    input: "knowledge.learningTargetInput",
    tests: "common.tests",
    ci: "knowledge.learningTargetCi",
    instructions: "knowledge.learningTargetInstructions",
    "kabiro-defect": "knowledge.learningTargetKabiroDefect",
  },
  targetField: {
    instructions: "common.instructions",
    description: "common.description",
    body: "knowledge.learningFieldBody",
  },
  reviewState: {
    running: "common.chatActivityRunning",
    completed: "common.chatActivityGroupCompleted",
    failed: "common.chatActivityFailed",
  },
  activity: {
    research: "common.research",
    requirements: "common.requirements",
    coding: "common.coding",
    wiki: "common.wiki",
    setup: "knowledge.learningActivitySetup",
    input: "knowledge.learningTargetInput",
    "project-message": "knowledge.learningActivityProjectMessage",
    "project-answer": "knowledge.learningActivityProjectAnswer",
    "change-start": "knowledge.learningActivityChangeStart",
    "change-prompt": "knowledge.learningActivityChangePrompt",
    "change-repair": "knowledge.learningActivityChangeRepair",
    "change-review": "knowledge.learningActivityChangeReview",
  },
  outcome: {
    completed: "common.chatActivityGroupCompleted",
    failed: "common.chatActivityFailed",
    interrupted: "common.chatActivityInterrupted",
    unknown: "common.unknown",
  },
  fulfillment: {
    supported: "knowledge.learningSupported",
    problem: "knowledge.learningProblem",
    unknown: "knowledge.learningInsufficientEvidence",
  },
  evidenceKind: {
    task: "common.task",
    outcome: "common.outcome",
    artifact: "knowledge.learningEvidenceKindArtifact",
    feedback: "common.feedback",
    configuration: "knowledge.learningEvidenceKindConfiguration",
  },
  verification: {
    supported: "knowledge.learningVerificationSupported",
    problem: "knowledge.learningVerificationProblem",
  },
};

const labelFor = (
  group: string,
  value: string | null | undefined,
  fallbackKey?: TranslationKey,
) => {
  const table = LABELS[group];
  const key = table && value && Object.hasOwn(table, value) ? table[value] : fallbackKey;
  return key ? t(key) : (value ?? "");
};
function EditPassageDiff(props: {
  before: string;
  after: string;
  beforeAriaLabel: string;
  afterAriaLabel: string;
}) {
  return (
    <div class="work-edit-passages my-2 grid grid-cols-2 gap-3 max-[760px]:grid-cols-1 [&>section]:min-w-0 [&_h5]:m-0 [&_h5]:mb-2 [&_h5]:text-sm [&_h5]:font-medium [&_pre]:m-0 [&_pre]:max-h-[22rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] [&_pre]:text-ink">
      <section aria-label={props.beforeAriaLabel}>
        <h5>{t("knowledge.learningBefore")}</h5>
        <pre>{props.before}</pre>
      </section>
      <section aria-label={props.afterAriaLabel}>
        <h5>{t("knowledge.learningAfter")}</h5>
        <pre>{props.after}</pre>
      </section>
    </div>
  );
}
export function LearningInfoDialog(props: {
  open: boolean;
  title: string;
  subtitle: string;
  wide?: boolean;
  onClose: () => void;
  children: JSX.Element;
}) {
  return (
    <SettingsDialog
      open={props.open}
      title={props.title}
      subtitle={props.subtitle}
      wide={props.wide}
      onClose={props.onClose}
      footer={
        <button type="button" class="primary-button" onClick={props.onClose}>
          {t("common.done")}
        </button>
      }
    >
      {props.children}
    </SettingsDialog>
  );
}

function ReviewNow(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
}) {
  const [confirming, setConfirming] = createSignal(false);
  const cases = () => Math.min(props.view.waiting, learningBatchSize);
  return (
    <Show
      when={!props.view.reviewRunning && !props.view.reviewRequestedAt}
      fallback={
        <p class={WORK_NOTE_CLASS} role="status" data-review-state>
          {props.view.reviewRunning
            ? t("knowledge.learningReviewRunning")
            : t("knowledge.learningReviewRequestedStatus", {
                clock: waitingDate(props.view.reviewRequestedAt ?? ""),
              })}
        </p>
      }
    >
      <Show
        when={confirming()}
        fallback={
          <div class="control-actions work-review-now-actions my-2 justify-start">
            <button
              type="button"
              class="quiet-button"
              data-review-now
              disabled={props.busy || !props.view.runtimeReady}
              onClick={() => setConfirming(true)}
            >
              {t("knowledge.learningReviewNow")}
            </button>
          </div>
        }
      >
        <fieldset
          class="work-review-now my-3 grid min-w-0 max-w-[72ch] gap-2 border-0 border-t border-line-subtle px-0 pt-3 pb-0"
          aria-label={t("knowledge.learningConfirmReviewNowAria")}
        >
          <p class={WORK_NOTE_CLASS} data-review-now-confirmation>
            {formatCountPlural(
              cases(),
              "knowledge.learningReviewNowConfirmOne",
              "knowledge.learningReviewNowConfirmOther",
              { calls: t("knowledge.learningReviewCallsPassed") },
            )}
          </p>
          <div class="control-actions">
            <button
              type="button"
              class="quiet-button"
              disabled={props.busy}
              onClick={() => setConfirming(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              data-review-now-confirm
              disabled={props.busy || !props.view.runtimeReady || cases() === 0}
              onClick={() => {
                setConfirming(false);
                props.onReviewNow?.({ kind: "work", cases: cases() });
              }}
            >
              {t("knowledge.learningStartPaidReview")}
            </button>
          </div>
        </fieldset>
      </Show>
    </Show>
  );
}

function waitingStatusText(
  enabled: boolean,
  runtimeReady: boolean,
  waitingSince: string | null,
): string {
  if (!runtimeReady) return t("knowledge.learningRuntimeNotReady");
  if (!enabled) return t("knowledge.learningWaitingPaused");
  if (!waitingSince) return t("knowledge.learningWaitingDefault");
  const due = Date.parse(waitingSince) + learningBatchAgeMs;
  const clock = waitingDate(new Date(due).toISOString());
  return due > Date.now()
    ? t("knowledge.learningWaitingStartsAt", { clock })
    : t("knowledge.learningWaitingPassed", { clock });
}

function LearningEditPreview(props: {
  proposal: Proposal;
  busy?: boolean | undefined;
  canRequest: boolean;
  onDecide?: ((input: LearningDecision) => void) | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const actionDisabled = () => props.busy || !props.proposal.editDigest;

  return (
    <Show when={props.proposal.content.edit}>
      {(edit) => (
        <div class="work-edit-preview min-w-0">
          <button type="button" class="quiet-button" onClick={() => setOpen(true)}>
            {t("knowledge.learningReviewExactEdit")}
          </button>
          <SettingsDialog
            open={open()}
            title={props.proposal.content.title}
            subtitle={t("knowledge.learningReviewExactEdit")}
            wide
            onClose={() => setOpen(false)}
          >
            <p class={WORK_NOTE_CLASS}>
              {t("knowledge.learningEditMeta", {
                scope: labelFor(
                  "targetScope",
                  props.proposal.targetScope,
                  "knowledge.learningScopeExact",
                ),
                kind: labelFor("targetKind", edit().target.kind),
                field: labelFor("targetField", edit().target.field),
                version: edit().target.version,
              })}
            </p>
            <p class={WORK_NOTE_CLASS}>
              {props.proposal.targetLabel
                ? `${props.proposal.targetLabel} · `
                : `${t("knowledge.learningResourceLabel")} `}
              <code>{edit().target.id}</code>
            </p>
            <EditPassageDiff
              before={edit().before}
              after={edit().after}
              beforeAriaLabel={t("knowledge.learningCurrentPassage")}
              afterAriaLabel={t("knowledge.learningProposedPassage")}
            />
            <p class={WORK_NOTE_CLASS}>
              {labelFor("editEffect", edit().target.kind, "knowledge.learningEditEffectInput")}
            </p>
            <Show when={!props.proposal.canApply}>
              <p class={WORK_NOTE_CLASS}>
                {props.proposal.applyBlockedReason ?? t("knowledge.learningApplyBlockedDefault")}
              </p>
            </Show>
            <Show when={props.proposal.canApply || props.canRequest}>
              <div class="control-actions">
                <button type="button" class="quiet-button" onClick={() => setOpen(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  class="primary-button"
                  type="button"
                  disabled={actionDisabled()}
                  onClick={() => {
                    const digest = props.proposal.editDigest;
                    if (!digest) return;
                    setOpen(false);
                    if (props.proposal.canApply) {
                      props.onDecide?.({
                        decision: "apply",
                        proposalId: props.proposal.id,
                        editDigest: digest,
                      });
                    } else {
                      props.onDecide?.({
                        decision: "create-ticket",
                        proposalIds: [props.proposal.id],
                        editDigest: digest,
                      });
                    }
                  }}
                >
                  {props.proposal.canApply
                    ? t("knowledge.learningApplyExactEdit")
                    : t("knowledge.learningRequestSettingsEditTicket")}
                </button>
              </div>
            </Show>
          </SettingsDialog>
        </div>
      )}
    </Show>
  );
}

export function ProposalEvidenceDialog(props: {
  proposal: Proposal | undefined;
  onClose: () => void;
  onInspectSource: (reviewId: string, reference: string, kind: "case" | "evidence") => void;
}) {
  return (
    <LearningInfoDialog
      open={Boolean(props.proposal)}
      title={props.proposal?.content.title ?? t("knowledge.learningProposalEvidence")}
      subtitle={t("knowledge.learningProposalEvidenceSubtitle")}
      wide
      onClose={props.onClose}
    >
      <Show when={props.proposal}>
        {(proposal) => {
          const refs = () => [
            ...proposal().content.caseIds.map((id) => ({
              kind: "case" as const,
              label: t("knowledge.learningCaseLabel"),
              id,
            })),
            ...proposal().content.evidenceIds.map((id) => ({
              kind: "evidence" as const,
              label: t("knowledge.learningEvidenceLabel"),
              id,
            })),
          ];
          return (
            <dl class="work-proposal-evidence m-0 grid gap-2 [&_dd]:m-0 [&_dd]:mb-3 [&_dd]:leading-[var(--leading-body)] [&_dt]:font-medium">
              <dt>{t("knowledge.learningExpectedEffect")}</dt>
              <dd>{proposal().content.expectedEffect}</dd>
              <dt>{t("knowledge.learningValidation")}</dt>
              <dd>{proposal().content.validation}</dd>
              <dt>{t("knowledge.learningSource")}</dt>
              <dd>
                <Show when={proposal().content.caseIds.length > 0}>
                  {formatCountPlural(
                    proposal().content.caseIds.length,
                    "knowledge.learningSourceCasesOne",
                    "knowledge.learningSourceCasesOther",
                  )}{" "}
                  ·{" "}
                </Show>
                {t("knowledge.learningSourceEvidenceRefs", {
                  count: formatNumber(proposal().content.evidenceIds.length),
                })}
                <ul class="work-source-references mt-2 mb-0 list-none p-0 [&_button]:text-left [&_button]:[overflow-wrap:anywhere]">
                  <For each={refs()}>
                    {(ref) => (
                      <li>
                        <button
                          type="button"
                          class="text-button"
                          onClick={() =>
                            props.onInspectSource(proposal().reviewId, ref.id, ref.kind)
                          }
                        >
                          {ref.label} <code>{ref.id}</code>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </dd>
            </dl>
          );
        }}
      </Show>
    </LearningInfoDialog>
  );
}

export function PendingProposalsCard(props: {
  view: LearningView;
  proposed: readonly Proposal[];
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onDecide?: ((input: LearningDecision) => void) | undefined;
  onShowEvidence: (proposalId: string) => void;
}) {
  const MAX_BUNDLE = 12;
  const [selectedIds, setSelectedIds] = createSignal<string[]>([]);
  const bundleableIds = createMemo(
    () => new Set(props.proposed.filter((p) => !p.content.edit).map((p) => p.id)),
  );
  const activeSelected = createMemo(() =>
    selectedIds()
      .filter((id) => bundleableIds().has(id))
      .slice(0, MAX_BUNDLE),
  );
  const toggleSelected = (id: string, checked: boolean) =>
    setSelectedIds((prev) =>
      checked
        ? prev.includes(id) || prev.length >= MAX_BUNDLE
          ? prev
          : [...prev, id]
        : prev.filter((item) => item !== id),
    );

  const cardTitle = () =>
    props.proposed.length > 0
      ? t("knowledge.learningPendingProposalsCount", { count: formatNumber(props.proposed.length) })
      : props.view.reviewRunning
        ? t("knowledge.learningActiveReview")
        : t("knowledge.learningQueuedForReview");

  return (
    <Show
      when={
        props.view.projectId &&
        (props.proposed.length > 0 || props.view.waiting > 0 || props.view.reviewRunning)
      }
    >
      <SettingsCard
        title={cardTitle()}
        description={
          props.proposed.length > 0 ? t("knowledge.learningPendingProposalsDesc") : undefined
        }
      >
        <Show when={props.view.waiting}>
          <div class="work-waiting-bar grid gap-2 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] p-3">
            <p class={WORK_NOTE_CLASS} data-waiting={props.view.waiting}>
              {formatCountPlural(
                props.view.waiting,
                "knowledge.learningWaitingCaseOne",
                "knowledge.learningWaitingCaseOther",
              )}{" "}
              {waitingStatusText(
                props.view.enabled,
                props.view.runtimeReady,
                props.view.waitingSince,
              )}
            </p>
            <Show when={props.view.canManage && props.view.enabled}>
              <ReviewNow view={props.view} busy={props.busy} onReviewNow={props.onReviewNow} />
            </Show>
          </div>
        </Show>
        <Show when={!props.view.waiting && props.view.reviewRunning}>
          <p class={WORK_NOTE_CLASS} role="status" data-review-state>
            {t("knowledge.learningReviewRunning")}
          </p>
        </Show>
        <Show when={props.view.canManage && activeSelected().length >= 2}>
          <div
            class="work-bundle-bar my-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-3 py-2"
            data-bundle-bar
          >
            <button
              type="button"
              class="primary-button"
              data-bundle-create-ticket
              disabled={props.busy}
              onClick={() => {
                props.onDecide?.({ decision: "create-ticket", proposalIds: activeSelected() });
              }}
            >
              {t("knowledge.learningBundleCreateTicket", {
                count: formatNumber(activeSelected().length),
              })}
            </button>
            <button
              type="button"
              class="text-button"
              disabled={props.busy}
              onClick={() => setSelectedIds([])}
            >
              {t("knowledge.learningBundleClearSelection")}
            </button>
          </div>
        </Show>
        <Show when={props.proposed.length > 0}>
          <ol class={WORK_LIST_CLASS}>
            <For each={props.proposed}>
              {(proposal) => (
                <li
                  id={`work-proposal-${proposal.id}`}
                  tabindex="-1"
                  class={`work-proposal ${WORK_ITEM_CLASS}`}
                >
                  <div class={WORK_HEADING_CLASS}>
                    <div class="flex items-start gap-2">
                      <Show
                        when={
                          props.view.canManage &&
                          !proposal.content.edit &&
                          bundleableIds().size >= 2
                        }
                      >
                        <Checkbox
                          class="mt-0.5"
                          aria-label={t("knowledge.learningSelectProposalAria", {
                            title: proposal.content.title,
                          })}
                          disabled={
                            props.busy ||
                            (!activeSelected().includes(proposal.id) &&
                              activeSelected().length >= MAX_BUNDLE)
                          }
                          checked={activeSelected().includes(proposal.id)}
                          onCheckedChange={(checked) =>
                            toggleSelected(proposal.id, checked === true)
                          }
                        />
                      </Show>
                      <h4 class="m-0 mb-2 text-sm font-medium">{proposal.content.title}</h4>
                    </div>
                    <span class="work-proposal-target whitespace-nowrap rounded-pill bg-code px-2 py-0.5 text-xs font-medium text-ink-muted">
                      {labelFor("targetKind", proposal.content.target)}
                    </span>
                  </div>
                  <p>{proposal.content.change}</p>
                  <div class={WORK_ACTIONS_CLASS}>
                    <Show when={proposal.content.edit && proposal.canApply && proposal.editDigest}>
                      <button
                        type="button"
                        class="primary-button"
                        disabled={props.busy}
                        onClick={() => {
                          if (!proposal.editDigest) return;
                          props.onDecide?.({
                            decision: "apply",
                            proposalId: proposal.id,
                            editDigest: proposal.editDigest,
                          });
                        }}
                      >
                        {t("knowledge.learningApplyExactEdit")}
                      </button>
                    </Show>
                    <LearningEditPreview
                      proposal={proposal}
                      busy={props.busy ?? false}
                      canRequest={props.view.canManage}
                      onDecide={props.onDecide}
                    />
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => props.onShowEvidence(proposal.id)}
                    >
                      {t("knowledge.learningWhyThisChange")}
                    </button>
                    <Show when={props.view.canManage}>
                      <Show when={!proposal.content.edit}>
                        <button
                          class="quiet-button"
                          type="button"
                          disabled={props.busy}
                          onClick={() =>
                            props.onDecide?.({
                              decision: "create-ticket",
                              proposalIds: [proposal.id],
                            })
                          }
                        >
                          {t("knowledge.learningCreateTicket")}
                        </button>
                      </Show>
                      <button
                        class="text-button"
                        type="button"
                        disabled={props.busy}
                        onClick={() =>
                          props.onDecide?.({ decision: "dismiss", proposalId: proposal.id })
                        }
                      >
                        {t("knowledge.learningDismissProposal")}
                      </button>
                    </Show>
                  </div>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </SettingsCard>
    </Show>
  );
}

export function LearningEvidenceDetails(props: {
  view: LearningView;
  selectedReviewId?: string | undefined;
}) {
  const [activeReviewId, setActiveReviewId] = createSignal<string | undefined>(
    () => props.selectedReviewId,
  );
  const focusedReview = () => {
    const id = activeReviewId();
    return id ? props.view.reviews.find((item) => item.id === id) : undefined;
  };

  return (
    <div class="work-evidence-drawer grid gap-5">
      <section
        class="work-review-history border-t border-line-subtle pt-3 text-sm [&>summary]:list-item [&>summary>span]:ml-3"
        aria-label={t("knowledge.learningReviewHistoryAria")}
      >
        <h4>
          {t("knowledge.learningReviewHistoryCount", {
            count: formatNumber(props.view.reviews.length),
          })}
        </h4>
        <Show
          when={props.view.reviews.length}
          fallback={<p class={WORK_NOTE_CLASS}>{t("knowledge.learningNoReviewYet")}</p>}
        >
          <div class="settings-rows">
            <For each={props.view.reviews}>
              {(review) => (
                <div class="settings-row" id={`work-review-${review.id}`}>
                  <div class="settings-row-copy">
                    <strong>
                      {review.kind === "repo-audit"
                        ? `${t("knowledge.learningRepoAuditLabel")}${review.commitSha ? ` · ${review.commitSha.slice(0, 8)}` : ""}`
                        : formatCountPlural(
                            review.cases.length,
                            "knowledge.learningWorkCasesOne",
                            "knowledge.learningWorkCasesOther",
                          )}
                    </strong>
                    <small>
                      {labelFor("reviewState", review.state)} · {review.modelId} ·{" "}
                      {formatDateTime(review.createdAt)}
                    </small>
                  </div>
                  <div class="settings-row-control">
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() =>
                        setActiveReviewId(focusedReview()?.id === review.id ? undefined : review.id)
                      }
                    >
                      {t(
                        focusedReview()?.id === review.id
                          ? "knowledge.learningHideEvidence"
                          : "knowledge.learningInspect",
                      )}
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
          <Show when={focusedReview()}>
            {(review) => (
              <article class="work-review mt-3 border-b border-line-subtle py-2 [&_.work-note]:my-3 [&>summary]:list-item [&>summary>span:last-child]:float-right [&>summary>span:last-child]:ml-3">
                <p class={WORK_NOTE_CLASS}>
                  {review().modelId} · {review().rubric}
                  {review().commitSha ? ` · ${review().commitSha?.slice(0, 8)}` : ""} ·{" "}
                  {formatDateTime(review().createdAt)}
                </p>
                <Show when={review().reason}>
                  <p role="status">{review().reason}</p>
                </Show>
                <For each={review().result?.findings ?? []}>
                  {(finding) => (
                    <div class="work-case-result my-3 [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]">
                      <p>
                        <strong>{finding.dimension}</strong> · {finding.cause}
                      </p>
                      <p class={WORK_NOTE_CLASS}>{finding.observation}</p>
                      <p class={WORK_NOTE_CLASS}>
                        {finding.evidenceIds.map((id) => (
                          <code class="mr-2">{id}</code>
                        ))}
                      </p>
                    </div>
                  )}
                </For>
                <For each={review().result?.cases ?? []}>
                  {(result) => (
                    <div class="work-case-result my-3 [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]">
                      <p>
                        <strong>
                          {labelFor(
                            "fulfillment",
                            result.fulfillment,
                            "knowledge.learningNotReviewed",
                          )}
                        </strong>{" "}
                        · {result.explanation}
                      </p>
                      <p class={WORK_NOTE_CLASS}>
                        {labelFor(
                          "verification",
                          result.verification,
                          "knowledge.learningVerificationNotEstablished",
                        )}
                      </p>
                      <code>{result.caseId}</code>
                    </div>
                  )}
                </For>
                <For each={review().cases}>
                  {(item, caseIndex) => (
                    <section
                      class={WORK_EVIDENCE_CASE_CLASS}
                      tabindex="-1"
                      id={`work-case-${review().id}-${caseIndex()}`}
                    >
                      <h5>
                        {labelFor("activity", item.activity)} · {labelFor("outcome", item.outcome)}
                      </h5>
                      <code>{item.id}</code>
                      <For each={item.evidence}>
                        {(ev, evIdx) => (
                          <section
                            tabindex={-1}
                            id={`work-evidence-${review().id}-${caseIndex()}-${evIdx()}`}
                          >
                            <p class={WORK_NOTE_CLASS}>
                              {labelFor("evidenceKind", ev.kind)} · {ev.id}
                              {ev.truncated ? ` · ${t("knowledge.learningShortened")}` : ""}
                            </p>
                            <pre>{ev.body}</pre>
                          </section>
                        )}
                      </For>
                    </section>
                  )}
                </For>
              </article>
            )}
          </Show>
        </Show>
      </section>
    </div>
  );
}

function uniqueCreatedTickets(proposals: readonly Proposal[]) {
  const byTicket = new Map<string, { proposal: Proposal; count: number }>();
  for (const proposal of proposals) {
    if (!proposal.ticketId) continue;
    const hit = byTicket.get(proposal.ticketId);
    if (hit) hit.count += 1;
    else byTicket.set(proposal.ticketId, { proposal, count: 1 });
  }
  return [...byTicket.values()];
}

export function LearningHistory(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const [inspecting, setInspecting] = createSignal<Application | undefined>();
  const onOpenTicket = (proposal: Proposal) => {
    if (proposal.ticketId && props.view.projectId)
      props.onOpenTicket?.(proposal.ticketId, props.view.projectId);
  };
  return (
    <>
      <Show when={props.view.applications.length}>
        <section
          class="settings-section work-applied my-4 [&>h4]:m-0 [&>h4]:mb-2 [&>h4]:text-sm [&>h4]:font-medium"
          aria-label={t("knowledge.learningAppliedImprovementsAria")}
        >
          <div class="settings-section-header">
            <div>
              <h3>{t("knowledge.learningAppliedChanges")}</h3>
              <p>{t("knowledge.learningAppliedChangesDesc")}</p>
            </div>
          </div>
          <ol class={WORK_LIST_CLASS}>
            <For each={props.view.applications}>
              {(application) => {
                const canRevert = () => application.state === "applied" && application.canRevert;
                return (
                  <li
                    tabindex="-1"
                    id={`work-application-${application.id}`}
                    class={`work-application ${WORK_ITEM_CLASS} [&>button]:justify-self-start`}
                  >
                    <div class={WORK_HEADING_CLASS}>
                      <h4 class="m-0 mb-2 text-sm font-medium">{application.title}</h4>
                      <span>
                        {t(
                          application.state === "reverted"
                            ? "knowledge.learningStateReverted"
                            : "knowledge.learningStateApplied",
                        )}
                      </span>
                    </div>
                    <p class={WORK_NOTE_CLASS}>
                      {t("knowledge.learningAppliedMeta", {
                        scope: labelFor(
                          "appScope",
                          application.targetScope,
                          "knowledge.learningScopeExact",
                        ),
                        kind: labelFor("targetKind", application.target.kind),
                        label: application.targetLabel ?? t("knowledge.learningResourceLabel"),
                        version: application.appliedVersion,
                        date: formatDateTime(application.createdAt),
                      })}
                    </p>
                    <p class={WORK_NOTE_CLASS}>{t("knowledge.learningAppliedHuman")}</p>
                    <div class={WORK_ACTIONS_CLASS}>
                      <button
                        type="button"
                        class="quiet-button"
                        onClick={() => setInspecting(application)}
                      >
                        {t("knowledge.learningInspectEdit")}
                      </button>
                      <Show when={canRevert()}>
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={props.busy}
                          onClick={() =>
                            props.onRollback?.(application.id, application.appliedRevisionId)
                          }
                        >
                          {t("knowledge.learningUndoEdit")}
                        </button>
                      </Show>
                    </div>
                    <Show when={canRevert() && application.target.kind === "knowledge"}>
                      <p class={WORK_NOTE_CLASS}>{t("knowledge.learningRevertKnowledgeWarning")}</p>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
          <LearningInfoDialog
            open={Boolean(inspecting())}
            title={inspecting()?.title ?? t("knowledge.learningAppliedEditTitle")}
            subtitle={t("knowledge.learningAppliedEditSubtitle")}
            wide
            onClose={() => setInspecting(undefined)}
          >
            <Show when={inspecting()}>
              {(application) => (
                <>
                  <p class={WORK_NOTE_CLASS}>
                    {t("knowledge.learningTargetLabel")} <code>{application().target.id}</code> ·{" "}
                    {t("knowledge.learningRevisionLabel")}{" "}
                    <code>{application().appliedRevisionId}</code>
                  </p>
                  <EditPassageDiff
                    before={application().edit.before}
                    after={application().edit.after}
                    beforeAriaLabel={t("knowledge.learningPreviousPassage")}
                    afterAriaLabel={t("knowledge.learningAcceptedPassage")}
                  />
                </>
              )}
            </Show>
          </LearningInfoDialog>
        </section>
      </Show>
      <Show when={props.view.proposals.some((proposal) => proposal.state === "ticket-created")}>
        <SettingsCard title={t("knowledge.learningImprovementTickets")}>
          <ul
            class="work-created-tickets m-0 list-none p-0 [&_li]:mb-3 [&_li]:grid [&_li]:justify-items-start [&_li]:gap-1 [&_li:last-child]:mb-0 [&_li>span]:text-xs [&_li>span]:text-ink-muted"
            aria-label={t("knowledge.learningCreatedTicketsAria")}
          >
            <For each={uniqueCreatedTickets(props.view.proposals)}>
              {({ proposal, count }) => (
                <li>
                  <button
                    type="button"
                    class="text-button justify-self-start text-left"
                    onClick={() => onOpenTicket(proposal)}
                  >
                    {count > 1
                      ? `${proposal.content.title} (+${count - 1})`
                      : proposal.content.title}
                  </button>
                  <span>{t("knowledge.learningTicketCreatedApproval")}</span>
                </li>
              )}
            </For>
          </ul>
        </SettingsCard>
      </Show>
    </>
  );
}
