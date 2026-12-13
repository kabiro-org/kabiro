import { createSignal, For, Show } from "solid-js";
import type { LearningView } from "#domain/learning";
import {
  formatDateTime,
  formatNumber,
  formatPlural,
  type TranslationKey,
  t,
} from "../../app/i18n/client";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { lookupLabel, targetKindLabel } from "./learning-proposals";

type Application = LearningView["applications"][number];
type Review = LearningView["reviews"][number];

const REVIEW_STATE_LABELS: Record<string, TranslationKey> = {
  running: "common.chatActivityRunning",
  completed: "common.chatActivityGroupCompleted",
  failed: "common.chatActivityFailed",
  uncertain: "knowledge.learningReviewStateUncertain",
};

const ACTIVITY_LABELS: Record<string, TranslationKey> = {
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
};

const OUTCOME_LABELS: Record<string, TranslationKey> = {
  completed: "common.chatActivityGroupCompleted",
  failed: "common.chatActivityFailed",
  interrupted: "common.chatActivityInterrupted",
  unknown: "common.unknown",
};

const FULFILLMENT_LABELS: Record<string, TranslationKey> = {
  supported: "knowledge.learningSupported",
  problem: "knowledge.learningProblem",
  unknown: "knowledge.learningInsufficientEvidence",
};

const EVIDENCE_KIND_LABELS: Record<string, TranslationKey> = {
  task: "common.task",
  outcome: "common.outcome",
  artifact: "knowledge.learningEvidenceKindArtifact",
  feedback: "common.feedback",
  configuration: "knowledge.learningEvidenceKindConfiguration",
};

const APPLICATION_SCOPE_LABELS: Record<string, TranslationKey> = {
  system: "common.brandName",
  personal: "common.personal",
  project: "common.project",
};

const VERIFICATION_LABELS: Record<string, TranslationKey> = {
  supported: "knowledge.learningVerificationSupported",
  problem: "knowledge.learningVerificationProblem",
};

const WORK_NOTE_CLASS =
  "work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted";
const WORK_EDIT_PASSAGES_CLASS =
  "work-edit-passages my-2 grid grid-cols-2 gap-3 max-[760px]:grid-cols-1 [&>section]:min-w-0 [&_h5]:m-0 [&_h5]:mb-2 [&_h5]:text-sm [&_h5]:font-medium [&_pre]:m-0 [&_pre]:max-h-[22rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] [&_pre]:text-ink";
const WORK_EVIDENCE_CASE_CLASS =
  "work-evidence-case my-4 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&_details]:focus:outline-2 [&_details]:focus:outline-offset-4 [&_details]:focus:outline-focus [&_:is(h4,h5)]:m-0 [&_:is(h4,h5)]:mb-2 [&_:is(h4,h5)]:text-sm [&_:is(h4,h5)]:font-medium [&_pre]:max-h-[24rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)]";

function AppliedImprovements(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
}) {
  const [inspecting, setInspecting] = createSignal<Application | undefined>();

  return (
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
        <ol class="work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]">
          <For each={props.view.applications}>
            {(application) => (
              <li
                tabindex="-1"
                id={`work-application-${application.id}`}
                class="work-application grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&>button]:justify-self-start"
              >
                <div class="work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted">
                  <h4 class="m-0 mb-2 text-sm font-medium">{application.title}</h4>
                  <span>
                    {application.state === "reverted"
                      ? t("knowledge.learningStateReverted")
                      : t("knowledge.learningStateApplied")}
                  </span>
                </div>
                <p class={WORK_NOTE_CLASS}>
                  {t("knowledge.learningAppliedMeta", {
                    scope: lookupLabel(
                      APPLICATION_SCOPE_LABELS,
                      application.targetScope,
                      "knowledge.learningScopeExact",
                    ),
                    kind: targetKindLabel(application.target.kind),
                    label: application.targetLabel ?? t("knowledge.learningResourceLabel"),
                    version: application.appliedVersion,
                    date: formatDateTime(application.createdAt),
                  })}
                </p>
                <p class={WORK_NOTE_CLASS}>
                  {t("knowledge.learningAppliedHuman")}{" "}
                  {t("knowledge.learningLaterUse", {
                    sampled: formatNumber(application.subsequent.sampled),
                    reviewed: formatNumber(application.subsequent.reviewed),
                    problems: formatNumber(application.subsequent.problems),
                  })}
                </p>
                <div class="work-proposal-actions flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => setInspecting(application)}
                  >
                    {t("knowledge.learningInspectEditUses")}
                  </button>
                  <Show when={application.state === "applied" && application.canRevert}>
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
                <Show
                  when={
                    application.state === "applied" &&
                    application.canRevert &&
                    application.target.kind === "knowledge"
                  }
                >
                  <p class={WORK_NOTE_CLASS}>{t("knowledge.learningRevertKnowledgeWarning")}</p>
                </Show>
              </li>
            )}
          </For>
        </ol>

        <SettingsDialog
          open={Boolean(inspecting())}
          title={inspecting()?.title ?? t("knowledge.learningAppliedEditTitle")}
          subtitle={t("knowledge.learningAppliedEditSubtitle")}
          wide
          onClose={() => setInspecting(undefined)}
          footer={
            <button type="button" class="primary-button" onClick={() => setInspecting(undefined)}>
              {t("common.done")}
            </button>
          }
        >
          <Show when={inspecting()}>
            {(application) => (
              <>
                <p class={WORK_NOTE_CLASS}>
                  {t("knowledge.learningTargetLabel")} <code>{application().target.id}</code> ·{" "}
                  {t("knowledge.learningRevisionLabel")}{" "}
                  <code>{application().appliedRevisionId}</code>
                </p>
                <div class={WORK_EDIT_PASSAGES_CLASS}>
                  <section aria-label={t("knowledge.learningPreviousPassage")}>
                    <h5>{t("knowledge.learningBefore")}</h5>
                    <pre>{application().edit.before}</pre>
                  </section>
                  <section aria-label={t("knowledge.learningAcceptedPassage")}>
                    <h5>{t("knowledge.learningAfter")}</h5>
                    <pre>{application().edit.after}</pre>
                  </section>
                </div>
                <Show when={application().subsequent.cases.length}>
                  <section
                    class="work-later-uses"
                    aria-label={t("knowledge.learningLatestSampledUses")}
                  >
                    <h4>
                      {t("knowledge.learningLatestSampledUsesCount", {
                        shown: formatNumber(application().subsequent.cases.length),
                        total: formatNumber(application().subsequent.sampled),
                      })}
                    </h4>
                    <p class={WORK_NOTE_CLASS}>
                      {t("knowledge.learningCasesExactRevisionPrefix")}{" "}
                      <code>{application().appliedRevisionId}</code>.
                    </p>
                    <For each={application().subsequent.cases}>
                      {(use) => (
                        <article class={WORK_EVIDENCE_CASE_CLASS}>
                          <h5>
                            {lookupLabel(ACTIVITY_LABELS, use.source.activity)} ·{" "}
                            {lookupLabel(
                              FULFILLMENT_LABELS,
                              use.verdict?.fulfillment,
                              "knowledge.learningNotReviewed",
                            )}{" "}
                            · <code>{use.source.id}</code>
                          </h5>
                          <p>{use.verdict?.explanation ?? t("knowledge.learningNoVerdictYet")}</p>
                          <Show when={use.reviewId}>
                            <p class={WORK_NOTE_CLASS}>
                              {t("knowledge.learningReviewLabel")} <code>{use.reviewId}</code>
                            </p>
                          </Show>
                          <For each={use.source.evidence}>
                            {(source) => (
                              <section>
                                <p class={WORK_NOTE_CLASS}>
                                  {lookupLabel(EVIDENCE_KIND_LABELS, source.kind)} · {source.id}
                                  {source.truncated ? ` · ${t("knowledge.learningExcerpt")}` : ""}
                                </p>
                                <pre>{source.body}</pre>
                              </section>
                            )}
                          </For>
                        </article>
                      )}
                    </For>
                  </section>
                </Show>
              </>
            )}
          </Show>
        </SettingsDialog>
      </section>
    </Show>
  );
}

function CreatedTickets(props: {
  view: LearningView;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  return (
    <Show when={props.view.proposals.some((proposal) => proposal.state === "ticket-created")}>
      <section class="settings-section" aria-label={t("knowledge.learningCreatedTicketsAria")}>
        <h4>{t("knowledge.learningImprovementTickets")}</h4>
        <ul class="work-created-tickets my-3 list-none p-0 [&_li]:mb-3 [&_li]:grid [&_li]:gap-1 [&_li>span]:text-xs [&_li>span]:text-ink-muted">
          <For each={props.view.proposals.filter((proposal) => proposal.ticketId)}>
            {(proposal) => (
              <li>
                <button
                  type="button"
                  class="text-button"
                  onClick={() => {
                    const projectID = props.view.projectId;
                    if (proposal.ticketId && projectID)
                      props.onOpenTicket?.(proposal.ticketId, projectID);
                  }}
                >
                  {proposal.content.title}
                </button>
                <span>{t("knowledge.learningTicketCreatedApproval")}</span>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

export function LearningEvidenceDetails(props: {
  view: LearningView;
  selectedReviewId?: string | undefined;
}) {
  const [activeReview, setActiveReview] = createSignal<Review | undefined>();

  const focusedReview = () =>
    activeReview() ??
    (props.selectedReviewId
      ? props.view.reviews.find((item) => item.id === props.selectedReviewId)
      : undefined);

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
                      {formatPlural(
                        review.cases.length,
                        {
                          one: "knowledge.learningWorkCasesOne",
                          other: "knowledge.learningWorkCasesOther",
                        },
                        { count: formatNumber(review.cases.length) },
                      )}
                    </strong>
                    <small>
                      {lookupLabel(REVIEW_STATE_LABELS, review.state)} · {review.modelId} ·{" "}
                      {formatDateTime(review.createdAt)}
                    </small>
                  </div>
                  <div class="settings-row-control">
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() =>
                        setActiveReview(focusedReview()?.id === review.id ? undefined : review)
                      }
                    >
                      {focusedReview()?.id === review.id
                        ? t("knowledge.learningHideEvidence")
                        : t("knowledge.learningInspect")}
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
                  {review().modelId} · {review().rubric} · {formatDateTime(review().createdAt)}
                </p>
                <Show when={review().reason}>
                  <p role="status">{review().reason}</p>
                </Show>
                <For each={review().result?.cases ?? []}>
                  {(result) => (
                    <div class="work-case-result my-3 [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]">
                      <p>
                        <strong>
                          {lookupLabel(
                            FULFILLMENT_LABELS,
                            result.fulfillment,
                            "knowledge.learningNotReviewed",
                          )}
                        </strong>{" "}
                        · {result.explanation}
                      </p>
                      <p class={WORK_NOTE_CLASS}>
                        {lookupLabel(
                          VERIFICATION_LABELS,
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
                        {lookupLabel(ACTIVITY_LABELS, item.activity)} ·{" "}
                        {lookupLabel(OUTCOME_LABELS, item.outcome)}
                      </h5>
                      <code>{item.id}</code>
                      <For each={item.evidence}>
                        {(evidence, evidenceIndex) => (
                          <section
                            tabindex="-1"
                            id={`work-evidence-${review().id}-${caseIndex()}-${evidenceIndex()}`}
                          >
                            <p class={WORK_NOTE_CLASS}>
                              {lookupLabel(EVIDENCE_KIND_LABELS, evidence.kind)} · {evidence.id}
                              {evidence.truncated ? ` · ${t("knowledge.learningShortened")}` : ""}
                            </p>
                            <pre>{evidence.body}</pre>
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

export function LearningHistory(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  return (
    <>
      <AppliedImprovements view={props.view} busy={props.busy} onRollback={props.onRollback} />
      <CreatedTickets view={props.view} onOpenTicket={props.onOpenTicket} />
    </>
  );
}
