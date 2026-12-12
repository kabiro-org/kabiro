import { createSignal, For, Show } from "solid-js";
import { type LearningView, learningBatchAgeMs, learningBatchSize } from "#domain/learning";
import { formatDateTime, formatNumber, formatPlural, t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";

export type LearningReviewNow = (request: { developerOnly: boolean; cases: number }) => void;

const waitingDate = (value: string) =>
  formatDateTime(value, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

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
        <p
          class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
          role="status"
          data-review-state
        >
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
              disabled={props.busy}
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
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-review-now-confirmation
          >
            {formatPlural(
              cases(),
              {
                one: "knowledge.learningReviewNowConfirmOne",
                other: "knowledge.learningReviewNowConfirmOther",
              },
              { count: formatNumber(cases()), calls: t("knowledge.learningReviewCallsPassed") },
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
              disabled={props.busy}
              onClick={() => {
                setConfirming(false);
                props.onReviewNow?.({
                  developerOnly: props.view.waitingDeveloperOnly,
                  cases: cases(),
                });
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

export type LearningDecision = (
  id: string,
  decision: "dismiss" | "create-ticket" | "apply",
  releasePrivate: boolean,
  editDigest?: string | null,
) => void;

function targetScopeLabel(scope: LearningView["proposals"][number]["targetScope"]): string {
  if (scope === "system") return t("knowledge.learningScopeKabiroWide");
  if (scope === "personal") return t("knowledge.learningScopePersonal");
  if (scope === "project") return t("knowledge.learningScopeProject");
  return t("knowledge.learningScopeExact");
}

function editEffectNote(kind: string): string {
  if (kind === "skill") return t("knowledge.learningEditEffectSkill");
  if (kind === "knowledge") return t("knowledge.learningEditEffectKnowledge");
  return t("knowledge.learningEditEffectInput");
}

export function targetKindLabel(kind: string): string {
  switch (kind) {
    case "skill":
      return t("knowledge.learningTargetSkill");
    case "knowledge":
      return t("knowledge.learningTargetKnowledge");
    case "input":
      return t("knowledge.learningTargetInput");
    default:
      return kind;
  }
}

function targetFieldLabel(field: string): string {
  switch (field) {
    case "instructions":
      return t("knowledge.learningFieldInstructions");
    case "description":
      return t("knowledge.learningFieldDescription");
    case "body":
      return t("knowledge.learningFieldBody");
    default:
      return field;
  }
}

function targetLabel(target: LearningView["proposals"][number]["content"]["target"]): string {
  switch (target) {
    case "skill":
      return t("knowledge.learningTargetSkill");
    case "knowledge":
      return t("knowledge.learningTargetKnowledge");
    case "input":
      return t("knowledge.learningTargetInput");
    case "tests":
      return t("knowledge.learningTargetTests");
    case "ci":
      return t("knowledge.learningTargetCi");
    case "instructions":
      return t("knowledge.learningTargetInstructions");
    case "kabiro-defect":
      return t("knowledge.learningTargetKabiroDefect");
  }
}

function waitingClock(since: string): string {
  const due = Date.parse(since) + learningBatchAgeMs;
  const clock = waitingDate(new Date(due).toISOString());
  return due > Date.now()
    ? t("knowledge.learningWaitingStartsAt", { clock })
    : t("knowledge.learningWaitingPassed", { clock });
}

function pendingCardTitle(proposedCount: number, reviewRunning: boolean): string {
  if (proposedCount > 0)
    return t("knowledge.learningPendingProposalsCount", { count: formatNumber(proposedCount) });
  return reviewRunning
    ? t("knowledge.learningActiveReview")
    : t("knowledge.learningQueuedForReview");
}

function waitingStatusText(enabled: boolean, waitingSince: string | null): string {
  if (!enabled) return t("knowledge.learningWaitingPaused");
  return waitingSince ? waitingClock(waitingSince) : t("knowledge.learningWaitingDefault");
}

function EditDecisionActions(props: {
  proposal: LearningView["proposals"][number];
  busy?: boolean | undefined;
  canRequest: boolean;
  needsRelease: boolean;
  release: boolean;
  onClose: () => void;
  onDecide?: LearningDecision | undefined;
}) {
  const actionDisabled = () =>
    props.busy || !props.proposal.editDigest || (props.needsRelease && !props.release);
  return (
    <>
      <Show
        when={props.proposal.canApply}
        fallback={
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.proposal.applyBlockedReason ?? t("knowledge.learningApplyBlockedDefault")}
          </p>
        }
      >
        <div class="control-actions">
          <button type="button" class="quiet-button" onClick={props.onClose}>
            {t("common.cancel")}
          </button>
          <button
            class="primary-button"
            type="button"
            disabled={actionDisabled()}
            onClick={() => {
              props.onClose();
              props.onDecide?.(
                props.proposal.id,
                "apply",
                props.release,
                props.proposal.editDigest,
              );
            }}
          >
            {t("knowledge.learningApplyExactEdit")}
          </button>
        </div>
      </Show>
      <Show when={!props.proposal.canApply && props.canRequest}>
        <div class="control-actions">
          <button type="button" class="quiet-button" onClick={props.onClose}>
            {t("common.cancel")}
          </button>
          <button
            class="primary-button"
            type="button"
            disabled={actionDisabled()}
            onClick={() => {
              props.onClose();
              props.onDecide?.(
                props.proposal.id,
                "create-ticket",
                props.release,
                props.proposal.editDigest,
              );
            }}
          >
            {props.proposal.private
              ? t("knowledge.learningShareExactEditTicket")
              : t("knowledge.learningRequestSettingsEditTicket")}
          </button>
        </div>
      </Show>
    </>
  );
}

function LearningEditPreview(props: {
  proposal: LearningView["proposals"][number];
  busy?: boolean;
  canRequest: boolean;
  onDecide?: LearningDecision | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const [release, setRelease] = createSignal(false);
  const needsRelease = () =>
    Boolean(
      props.proposal.private && (props.proposal.requiresPrivateRelease || !props.proposal.canApply),
    );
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
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {t("knowledge.learningEditMeta", {
                scope: targetScopeLabel(props.proposal.targetScope),
                kind: targetKindLabel(edit().target.kind),
                field: targetFieldLabel(edit().target.field),
                version: edit().target.version,
              })}
            </p>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {props.proposal.targetLabel
                ? `${props.proposal.targetLabel} · `
                : `${t("knowledge.learningResourceLabel")} `}
              <code>{edit().target.id}</code>
            </p>
            <div class="work-edit-passages my-2 grid grid-cols-2 gap-3 max-[760px]:grid-cols-1 [&>section]:min-w-0 [&_h5]:m-0 [&_h5]:mb-2 [&_h5]:text-sm [&_h5]:font-medium [&_pre]:m-0 [&_pre]:max-h-[22rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] [&_pre]:text-ink">
              <section aria-label={t("knowledge.learningCurrentPassage")}>
                <h5>{t("knowledge.learningBefore")}</h5>
                <pre>{edit().before}</pre>
              </section>
              <section aria-label={t("knowledge.learningProposedPassage")}>
                <h5>{t("knowledge.learningAfter")}</h5>
                <pre>{edit().after}</pre>
              </section>
            </div>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {editEffectNote(edit().target.kind)}
            </p>
            <Show when={needsRelease()}>
              <label class="work-edit-release my-3 flex items-start gap-2 font-sans text-sm font-normal leading-[var(--leading-body)] tracking-normal normal-case">
                <Checkbox
                  class="mt-1"
                  checked={release()}
                  onCheckedChange={(checked) => setRelease(checked === true)}
                />
                {t("knowledge.learningShareExactEditCheckbox")}
              </label>
            </Show>
            <EditDecisionActions
              proposal={props.proposal}
              busy={props.busy}
              canRequest={props.canRequest}
              needsRelease={needsRelease()}
              release={release()}
              onClose={() => setOpen(false)}
              onDecide={props.onDecide}
            />
          </SettingsDialog>
        </div>
      )}
    </Show>
  );
}

export function ProposalEvidenceDialog(props: {
  proposal: LearningView["proposals"][number] | undefined;
  onClose: () => void;
  onInspectSource: (reviewId: string, reference: string, kind: "case" | "evidence") => void;
}) {
  return (
    <SettingsDialog
      open={Boolean(props.proposal)}
      title={props.proposal?.content.title ?? t("knowledge.learningProposalEvidence")}
      subtitle={t("knowledge.learningProposalEvidenceSubtitle")}
      wide
      onClose={props.onClose}
      footer={
        <button type="button" class="primary-button" onClick={props.onClose}>
          {t("common.done")}
        </button>
      }
    >
      <Show when={props.proposal}>
        {(proposal) => (
          <>
            <dl class="work-proposal-evidence m-0 grid gap-2 [&_dd]:m-0 [&_dd]:mb-3 [&_dd]:leading-[var(--leading-body)] [&_dt]:font-medium">
              <dt>{t("knowledge.learningExpectedEffect")}</dt>
              <dd>{proposal().content.expectedEffect}</dd>
              <dt>{t("knowledge.learningValidation")}</dt>
              <dd>{proposal().content.validation}</dd>
              <dt>{t("knowledge.learningSource")}</dt>
              <dd>
                {formatPlural(
                  proposal().content.caseIds.length,
                  {
                    one: "knowledge.learningSourceCasesOne",
                    other: "knowledge.learningSourceCasesOther",
                  },
                  { count: formatNumber(proposal().content.caseIds.length) },
                )}{" "}
                ·{" "}
                {t("knowledge.learningSourceEvidenceRefs", {
                  count: formatNumber(proposal().content.evidenceIds.length),
                })}
                <ul class="work-source-references mt-2 mb-0 list-none p-0 [&_button]:text-left [&_button]:[overflow-wrap:anywhere]">
                  <For each={proposal().content.caseIds}>
                    {(id) => (
                      <li>
                        <button
                          type="button"
                          class="text-button"
                          onClick={() => props.onInspectSource(proposal().reviewId, id, "case")}
                        >
                          {t("knowledge.learningCaseLabel")} <code>{id}</code>
                        </button>
                      </li>
                    )}
                  </For>
                  <For each={proposal().content.evidenceIds}>
                    {(id) => (
                      <li>
                        <button
                          type="button"
                          class="text-button"
                          onClick={() => props.onInspectSource(proposal().reviewId, id, "evidence")}
                        >
                          {t("knowledge.learningEvidenceLabel")} <code>{id}</code>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </dd>
            </dl>
            <Show when={proposal().private}>
              <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
                {t("knowledge.learningPrivateTicketNotice")}
              </p>
            </Show>
          </>
        )}
      </Show>
    </SettingsDialog>
  );
}

export function PendingProposalsCard(props: {
  view: LearningView;
  proposed: readonly LearningView["proposals"][number][];
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onDecide?: LearningDecision | undefined;
  onShowEvidence: (proposalId: string) => void;
}) {
  return (
    <Show
      when={
        props.view.projectId &&
        (props.proposed.length > 0 || props.view.waiting > 0 || props.view.reviewRunning)
      }
    >
      <SettingsCard
        title={pendingCardTitle(props.proposed.length, props.view.reviewRunning)}
        description={
          props.proposed.length > 0 ? t("knowledge.learningPendingProposalsDesc") : undefined
        }
      >
        <Show when={props.view.waiting}>
          <div class="work-waiting-bar grid gap-2 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] p-3">
            <p
              class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
              data-waiting={props.view.waiting}
            >
              {formatPlural(
                props.view.waiting,
                {
                  one: "knowledge.learningWaitingCaseOne",
                  other: "knowledge.learningWaitingCaseOther",
                },
                { count: formatNumber(props.view.waiting) },
              )}{" "}
              {waitingStatusText(props.view.enabled, props.view.waitingSince)}
            </p>
            <Show when={props.view.canManage && props.view.enabled}>
              <ReviewNow view={props.view} busy={props.busy} onReviewNow={props.onReviewNow} />
            </Show>
          </div>
        </Show>
        <Show when={!props.view.waiting && props.view.reviewRunning}>
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            role="status"
            data-review-state
          >
            {t("knowledge.learningReviewRunning")}
          </p>
        </Show>
        <Show when={props.proposed.length > 0}>
          <ol class="work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]">
            <For each={props.proposed}>
              {(proposal) => (
                <li
                  id={`work-proposal-${proposal.id}`}
                  tabindex="-1"
                  class="work-proposal grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus"
                >
                  <div class="work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted">
                    <h4 class="m-0 mb-2 text-sm font-medium">{proposal.content.title}</h4>
                    <span class="work-proposal-target whitespace-nowrap rounded-pill bg-code px-2 py-0.5 text-xs font-medium text-ink-muted">
                      {targetLabel(proposal.content.target)}
                    </span>
                  </div>
                  <p>{proposal.content.change}</p>
                  <div class="work-proposal-actions flex flex-wrap items-center gap-3">
                    <Show
                      when={
                        proposal.content.edit &&
                        proposal.canApply &&
                        proposal.editDigest &&
                        !proposal.requiresPrivateRelease
                      }
                    >
                      <button
                        type="button"
                        class="primary-button"
                        disabled={props.busy}
                        onClick={() =>
                          props.onDecide?.(proposal.id, "apply", false, proposal.editDigest)
                        }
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
                            props.onDecide?.(proposal.id, "create-ticket", proposal.private)
                          }
                        >
                          {proposal.private
                            ? t("knowledge.learningShareAsTicket")
                            : t("knowledge.learningCreateTicket")}
                        </button>
                      </Show>
                      <button
                        class="text-button"
                        type="button"
                        disabled={props.busy}
                        onClick={() => props.onDecide?.(proposal.id, "dismiss", false)}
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
