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
import { labelFor } from "./learning-labels";

type Proposal = LearningView["proposals"][number];
type Application = LearningView["applications"][number];
type Review = LearningView["reviews"][number];

export type LearningReviewNow = (request: { kind: "work" | "repo-audit"; cases?: number }) => void;
export type LearningDecision =
  | { decision: "dismiss"; proposalId: string }
  | { decision: "apply"; proposalId: string; editDigest: string }
  | { decision: "create-ticket"; proposalIds: string[]; editDigest?: string | null };

export const WORK_NOTE_CLASS =
  "work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted";
const LIST_CLS =
  "work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]";
const ITEM_CLS =
  "grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus";
const HEAD_CLS =
  "work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted";
const ACT_CLS = "work-proposal-actions flex flex-wrap items-center gap-3";
const CASE_CLS =
  "work-evidence-case my-4 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&_details]:focus:outline-2 [&_details]:focus:outline-offset-4 [&_details]:focus:outline-focus [&_:is(h4,h5)]:m-0 [&_:is(h4,h5)]:mb-2 [&_:is(h4,h5)]:text-sm [&_:is(h4,h5)]:font-medium [&_pre]:max-h-[24rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)]";
const DIFF_CLS =
  "work-edit-passages my-2 grid grid-cols-2 gap-3 max-[760px]:grid-cols-1 [&>section]:min-w-0 [&_h5]:m-0 [&_h5]:mb-2 [&_h5]:text-sm [&_h5]:font-medium [&_pre]:m-0 [&_pre]:max-h-[22rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:bg-code [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] [&_pre]:text-ink";
const BAR_CLS =
  "rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)]";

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

const editMeta = (p: Proposal, edit: NonNullable<Proposal["content"]["edit"]>) =>
  t("knowledge.learningEditMeta", {
    scope: labelFor("targetScope", p.targetScope, "knowledge.learningScopeExact"),
    kind: labelFor("targetKind", edit.target.kind),
    field: labelFor("targetField", edit.target.field),
    version: edit.target.version,
  });

const appliedMeta = (app: Application) =>
  t("knowledge.learningAppliedMeta", {
    scope: labelFor("appScope", app.targetScope, "knowledge.learningScopeExact"),
    kind: labelFor("targetKind", app.target.kind),
    label: app.targetLabel ?? t("knowledge.learningResourceLabel"),
    version: app.appliedVersion,
    date: formatDateTime(app.createdAt),
  });

const reviewTitle = (r: Review) =>
  r.kind === "repo-audit"
    ? `${t("knowledge.learningRepoAuditLabel")}${r.commitSha ? ` · ${r.commitSha.slice(0, 8)}` : ""}`
    : formatCountPlural(
        r.cases.length,
        "knowledge.learningWorkCasesOne",
        "knowledge.learningWorkCasesOther",
      );

function waitingStatus(enabled: boolean, runtimeReady: boolean, waitingSince: string | null) {
  if (!runtimeReady) return t("knowledge.learningRuntimeNotReady");
  if (!enabled) return t("knowledge.learningWaitingPaused");
  if (!waitingSince) return t("knowledge.learningWaitingDefault");
  const due = Date.parse(waitingSince) + learningBatchAgeMs;
  const clock = waitingDate(new Date(due).toISOString());
  return t(
    due > Date.now() ? "knowledge.learningWaitingStartsAt" : "knowledge.learningWaitingPassed",
    { clock },
  );
}

function EditPassageDiff(p: {
  before: string;
  after: string;
  beforeAria: string;
  afterAria: string;
}) {
  return (
    <div class={DIFF_CLS}>
      <section aria-label={p.beforeAria}>
        <h5>{t("knowledge.learningBefore")}</h5>
        <pre>{p.before}</pre>
      </section>
      <section aria-label={p.afterAria}>
        <h5>{t("knowledge.learningAfter")}</h5>
        <pre>{p.after}</pre>
      </section>
    </div>
  );
}

export function LearningInfoDialog(p: {
  open: boolean;
  title: string;
  subtitle: string;
  wide?: boolean;
  onClose: () => void;
  children: JSX.Element;
}) {
  return (
    <SettingsDialog
      open={p.open}
      title={p.title}
      subtitle={p.subtitle}
      wide={p.wide}
      onClose={p.onClose}
      footer={
        <button type="button" class="primary-button" onClick={p.onClose}>
          {t("common.done")}
        </button>
      }
    >
      {p.children}
    </SettingsDialog>
  );
}

function ReviewNow(p: {
  view: LearningView;
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
}) {
  const [confirming, setConfirming] = createSignal(false);
  const cases = () => Math.min(p.view.waiting, learningBatchSize);
  const confirm = () => {
    setConfirming(false);
    p.onReviewNow?.({ kind: "work", cases: cases() });
  };
  return (
    <Show
      when={!p.view.reviewRunning && !p.view.reviewRequestedAt}
      fallback={
        <p class={WORK_NOTE_CLASS} role="status" data-review-state>
          {p.view.reviewRunning
            ? t("knowledge.learningReviewRunning")
            : t("knowledge.learningReviewRequestedStatus", {
                clock: waitingDate(p.view.reviewRequestedAt ?? ""),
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
              disabled={p.busy || !p.view.runtimeReady}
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
              disabled={p.busy}
              onClick={() => setConfirming(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              data-review-now-confirm
              disabled={p.busy || !p.view.runtimeReady || cases() === 0}
              onClick={confirm}
            >
              {t("knowledge.learningStartPaidReview")}
            </button>
          </div>
        </fieldset>
      </Show>
    </Show>
  );
}

function LearningEditPreview(p: {
  proposal: Proposal;
  busy?: boolean | undefined;
  canRequest: boolean;
  onDecide?: ((input: LearningDecision) => void) | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const submit = () => {
    const editDigest = p.proposal.editDigest;
    if (!editDigest) return;
    setOpen(false);
    p.onDecide?.(
      p.proposal.canApply
        ? { decision: "apply", proposalId: p.proposal.id, editDigest }
        : { decision: "create-ticket", proposalIds: [p.proposal.id], editDigest },
    );
  };
  return (
    <Show when={p.proposal.content.edit}>
      {(edit) => (
        <div class="work-edit-preview min-w-0">
          <button type="button" class="quiet-button" onClick={() => setOpen(true)}>
            {t("knowledge.learningReviewExactEdit")}
          </button>
          <SettingsDialog
            open={open()}
            title={p.proposal.content.title}
            subtitle={t("knowledge.learningReviewExactEdit")}
            wide
            onClose={() => setOpen(false)}
          >
            <p class={WORK_NOTE_CLASS}>{editMeta(p.proposal, edit())}</p>
            <p class={WORK_NOTE_CLASS}>
              {p.proposal.targetLabel
                ? `${p.proposal.targetLabel} · `
                : `${t("knowledge.learningResourceLabel")} `}
              <code>{edit().target.id}</code>
            </p>
            <EditPassageDiff
              before={edit().before}
              after={edit().after}
              beforeAria={t("knowledge.learningCurrentPassage")}
              afterAria={t("knowledge.learningProposedPassage")}
            />
            <p class={WORK_NOTE_CLASS}>
              {labelFor("editEffect", edit().target.kind, "knowledge.learningEditEffectInput")}
            </p>
            <Show when={!p.proposal.canApply}>
              <p class={WORK_NOTE_CLASS}>
                {p.proposal.applyBlockedReason ?? t("knowledge.learningApplyBlockedDefault")}
              </p>
            </Show>
            <Show when={p.proposal.canApply || p.canRequest}>
              <div class="control-actions">
                <button type="button" class="quiet-button" onClick={() => setOpen(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  class="primary-button"
                  type="button"
                  disabled={p.busy || !p.proposal.editDigest}
                  onClick={submit}
                >
                  {t(
                    p.proposal.canApply
                      ? "knowledge.learningApplyExactEdit"
                      : "knowledge.learningRequestSettingsEditTicket",
                  )}
                </button>
              </div>
            </Show>
          </SettingsDialog>
        </div>
      )}
    </Show>
  );
}

export function ProposalEvidenceDialog(p: {
  proposal: Proposal | undefined;
  review?: Review | undefined;
  onClose: () => void;
  onInspectSource: (reviewId: string, reference: string, kind: "case" | "evidence") => void;
}) {
  return (
    <LearningInfoDialog
      open={Boolean(p.proposal)}
      title={p.proposal?.content.title ?? t("knowledge.learningProposalEvidence")}
      subtitle={t("knowledge.learningProposalEvidenceSubtitle")}
      wide
      onClose={p.onClose}
    >
      <Show when={p.proposal}>
        {(proposal) => {
          const isAudit = () => p.review?.kind === "repo-audit";
          const findings = () => {
            if (!isAudit()) return [];
            const ids = new Set(proposal().content.evidenceIds);
            return (p.review?.result?.findings ?? []).filter((f) =>
              f.evidenceIds.some((id) => ids.has(id)),
            );
          };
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
                <Show when={isAudit()}>
                  <p class={WORK_NOTE_CLASS}>
                    {t("knowledge.learningRepoAuditLabel")}
                    <Show when={p.review?.commitSha}>
                      {(sha) => (
                        <>
                          {" "}
                          · <code>{sha().slice(0, 8)}</code>
                        </>
                      )}
                    </Show>
                  </p>
                </Show>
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
                        <Show
                          when={!isAudit()}
                          fallback={
                            <span class="text-xs text-ink-muted">
                              {ref.label} <code>{ref.id}</code>
                            </span>
                          }
                        >
                          <button
                            type="button"
                            class="text-button"
                            onClick={() => p.onInspectSource(proposal().reviewId, ref.id, ref.kind)}
                          >
                            {ref.label} <code>{ref.id}</code>
                          </button>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
                <Show when={findings().length > 0}>
                  <div class="mt-3 grid gap-2 border-t border-line-subtle pt-3">
                    <For each={findings()}>
                      {(f) => (
                        <div class="text-xs leading-[var(--leading-body)]">
                          <p class="m-0">
                            <strong>{f.dimension}</strong> · {f.cause}
                          </p>
                          <p class={WORK_NOTE_CLASS}>{f.observation}</p>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </dd>
            </dl>
          );
        }}
      </Show>
    </LearningInfoDialog>
  );
}

function ProposalItem(p: {
  proposal: Proposal;
  canManage: boolean;
  canSelect: boolean;
  checked: boolean;
  selectDisabled: boolean;
  busy?: boolean | undefined;
  onToggle: (checked: boolean) => void;
  onDecide?: ((input: LearningDecision) => void) | undefined;
  onShowEvidence: () => void;
}) {
  const apply = () =>
    p.proposal.editDigest &&
    p.onDecide?.({
      decision: "apply",
      proposalId: p.proposal.id,
      editDigest: p.proposal.editDigest,
    });
  return (
    <li id={`work-proposal-${p.proposal.id}`} tabindex="-1" class={`work-proposal ${ITEM_CLS}`}>
      <div class={HEAD_CLS}>
        <div class="flex items-start gap-2">
          <Show when={p.canSelect}>
            <Checkbox
              class="mt-0.5"
              aria-label={t("knowledge.learningSelectProposalAria", {
                title: p.proposal.content.title,
              })}
              disabled={p.selectDisabled}
              checked={p.checked}
              onCheckedChange={(v) => p.onToggle(v === true)}
            />
          </Show>
          <h4 class="m-0 mb-2 text-sm font-medium">{p.proposal.content.title}</h4>
        </div>
        <span class="work-proposal-target whitespace-nowrap rounded-pill bg-code px-2 py-0.5 text-xs font-medium text-ink-muted">
          {labelFor("targetKind", p.proposal.content.target)}
        </span>
      </div>
      <p>{p.proposal.content.change}</p>
      <div class={ACT_CLS}>
        <Show when={p.proposal.content.edit && p.proposal.canApply && p.proposal.editDigest}>
          <button type="button" class="primary-button" disabled={p.busy} onClick={apply}>
            {t("knowledge.learningApplyExactEdit")}
          </button>
        </Show>
        <LearningEditPreview
          proposal={p.proposal}
          busy={p.busy ?? false}
          canRequest={p.canManage}
          onDecide={p.onDecide}
        />
        <button type="button" class="quiet-button" onClick={p.onShowEvidence}>
          {t("knowledge.learningWhyThisChange")}
        </button>
        <Show when={p.canManage}>
          <Show when={!p.proposal.content.edit}>
            <button
              class="quiet-button"
              type="button"
              disabled={p.busy}
              onClick={() =>
                p.onDecide?.({ decision: "create-ticket", proposalIds: [p.proposal.id] })
              }
            >
              {t("knowledge.learningCreateTicket")}
            </button>
          </Show>
          <button
            class="text-button"
            type="button"
            disabled={p.busy}
            onClick={() => p.onDecide?.({ decision: "dismiss", proposalId: p.proposal.id })}
          >
            {t("knowledge.learningDismissProposal")}
          </button>
        </Show>
      </div>
    </li>
  );
}

export function PendingProposalsCard(p: {
  view: LearningView;
  proposed: readonly Proposal[];
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onDecide?: ((input: LearningDecision) => void) | undefined;
  onShowEvidence: (proposalId: string) => void;
}) {
  const MAX = 12;
  const [selectedIds, setSelectedIds] = createSignal<string[]>([]);
  const bundleable = createMemo(
    () => new Set(p.proposed.filter((i) => !i.content.edit).map((i) => i.id)),
  );
  const active = createMemo(() =>
    selectedIds()
      .filter((id) => bundleable().has(id))
      .slice(0, MAX),
  );
  const toggle = (id: string, on: boolean) =>
    setSelectedIds((prev) =>
      on
        ? prev.includes(id) || prev.length >= MAX
          ? prev
          : [...prev, id]
        : prev.filter((x) => x !== id),
    );
  const title = () =>
    p.proposed.length > 0
      ? t("knowledge.learningPendingProposalsCount", { count: formatNumber(p.proposed.length) })
      : t(
          p.view.reviewRunning
            ? "knowledge.learningActiveReview"
            : "knowledge.learningQueuedForReview",
        );

  return (
    <Show
      when={
        p.view.projectId && (p.proposed.length > 0 || p.view.waiting > 0 || p.view.reviewRunning)
      }
    >
      <SettingsCard
        title={title()}
        description={
          p.proposed.length > 0 ? t("knowledge.learningPendingProposalsDesc") : undefined
        }
      >
        <Show when={p.view.waiting}>
          <div class={`work-waiting-bar grid gap-2 p-3 ${BAR_CLS}`}>
            <p class={WORK_NOTE_CLASS} data-waiting={p.view.waiting}>
              {formatCountPlural(
                p.view.waiting,
                "knowledge.learningWaitingCaseOne",
                "knowledge.learningWaitingCaseOther",
              )}{" "}
              {waitingStatus(p.view.enabled, p.view.runtimeReady, p.view.waitingSince)}
            </p>
            <Show when={p.view.canManage && p.view.enabled}>
              <ReviewNow view={p.view} busy={p.busy} onReviewNow={p.onReviewNow} />
            </Show>
          </div>
        </Show>
        <Show when={!p.view.waiting && p.view.reviewRunning}>
          <p class={WORK_NOTE_CLASS} role="status" data-review-state>
            {t("knowledge.learningReviewRunning")}
          </p>
        </Show>
        <Show when={p.view.canManage && active().length >= 2}>
          <div
            class={`work-bundle-bar my-2 flex flex-wrap items-center justify-between gap-2 px-3 py-2 ${BAR_CLS}`}
            data-bundle-bar
          >
            <button
              type="button"
              class="primary-button"
              data-bundle-create-ticket
              disabled={p.busy}
              onClick={() => p.onDecide?.({ decision: "create-ticket", proposalIds: active() })}
            >
              {t("knowledge.learningBundleCreateTicket", { count: formatNumber(active().length) })}
            </button>
            <button
              type="button"
              class="text-button"
              disabled={p.busy}
              onClick={() => setSelectedIds([])}
            >
              {t("knowledge.learningBundleClearSelection")}
            </button>
          </div>
        </Show>
        <Show when={p.proposed.length > 0}>
          <ol class={LIST_CLS}>
            <For each={p.proposed}>
              {(proposal) => (
                <ProposalItem
                  proposal={proposal}
                  canManage={p.view.canManage}
                  canSelect={p.view.canManage && !proposal.content.edit && bundleable().size >= 2}
                  checked={active().includes(proposal.id)}
                  selectDisabled={
                    Boolean(p.busy) || (!active().includes(proposal.id) && active().length >= MAX)
                  }
                  busy={p.busy}
                  onToggle={(on) => toggle(proposal.id, on)}
                  onDecide={p.onDecide}
                  onShowEvidence={() => p.onShowEvidence(proposal.id)}
                />
              )}
            </For>
          </ol>
        </Show>
      </SettingsCard>
    </Show>
  );
}

function FocusedReviewArticle(p: { review: Review }) {
  return (
    <article class="work-review mt-3 border-b border-line-subtle py-2 [&_.work-note]:my-3 [&>summary]:list-item [&>summary>span:last-child]:float-right [&>summary>span:last-child]:ml-3">
      <p class={WORK_NOTE_CLASS}>
        {p.review.modelId} · {p.review.rubric}
        {p.review.commitSha ? ` · ${p.review.commitSha.slice(0, 8)}` : ""} ·{" "}
        {formatDateTime(p.review.createdAt)}
      </p>
      <Show when={p.review.reason}>
        <p role="status">{p.review.reason}</p>
      </Show>
      <For each={p.review.result?.findings ?? []}>
        {(f, fi) => (
          <div
            id={`work-finding-${p.review.id}-${fi()}`}
            tabindex="-1"
            class="work-case-result my-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]"
          >
            <p>
              <strong>{f.dimension}</strong> · {f.cause}
            </p>
            <p class={WORK_NOTE_CLASS}>{f.observation}</p>
            <p class={WORK_NOTE_CLASS}>
              {f.evidenceIds.map((id) => (
                <code class="mr-2">{id}</code>
              ))}
            </p>
          </div>
        )}
      </For>
      <For each={p.review.result?.cases ?? []}>
        {(res) => (
          <div class="work-case-result my-3 [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]">
            <p>
              <strong>
                {labelFor("fulfillment", res.fulfillment, "knowledge.learningNotReviewed")}
              </strong>{" "}
              · {res.explanation}
            </p>
            <p class={WORK_NOTE_CLASS}>
              {labelFor(
                "verification",
                res.verification,
                "knowledge.learningVerificationNotEstablished",
              )}
            </p>
            <code>{res.caseId}</code>
          </div>
        )}
      </For>
      <For each={p.review.cases}>
        {(item, ci) => (
          <section class={CASE_CLS} tabindex="-1" id={`work-case-${p.review.id}-${ci()}`}>
            <h5>
              {labelFor("activity", item.activity)} · {labelFor("outcome", item.outcome)}
            </h5>
            <code>{item.id}</code>
            <For each={item.evidence}>
              {(ev, ei) => (
                <section tabindex={-1} id={`work-evidence-${p.review.id}-${ci()}-${ei()}`}>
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
  );
}

export function LearningEvidenceDetails(p: {
  view: LearningView;
  selectedReviewId?: string | undefined;
}) {
  const [activeId, setActiveId] = createSignal<string | undefined>(() => p.selectedReviewId);
  const focused = () => (activeId() ? p.view.reviews.find((r) => r.id === activeId()) : undefined);
  return (
    <div class="work-evidence-drawer grid gap-5">
      <section
        class="work-review-history border-t border-line-subtle pt-3 text-sm [&>summary]:list-item [&>summary>span]:ml-3"
        aria-label={t("knowledge.learningReviewHistoryAria")}
      >
        <h4>
          {t("knowledge.learningReviewHistoryCount", {
            count: formatNumber(p.view.reviews.length),
          })}
        </h4>
        <Show
          when={p.view.reviews.length}
          fallback={<p class={WORK_NOTE_CLASS}>{t("knowledge.learningNoReviewYet")}</p>}
        >
          <div class="settings-rows">
            <For each={p.view.reviews}>
              {(r) => (
                <div class="settings-row" id={`work-review-${r.id}`}>
                  <div class="settings-row-copy">
                    <strong>{reviewTitle(r)}</strong>
                    <small>
                      {labelFor("reviewState", r.state)} · {r.modelId} ·{" "}
                      {formatDateTime(r.createdAt)}
                    </small>
                  </div>
                  <div class="settings-row-control">
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => setActiveId(focused()?.id === r.id ? undefined : r.id)}
                    >
                      {t(
                        focused()?.id === r.id
                          ? "knowledge.learningHideEvidence"
                          : "knowledge.learningInspect",
                      )}
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
          <Show when={focused()}>{(r) => <FocusedReviewArticle review={r()} />}</Show>
        </Show>
      </section>
    </div>
  );
}

const uniqueTickets = (proposals: readonly Proposal[]) => {
  const map = new Map<string, { proposal: Proposal; count: number }>();
  for (const item of proposals) {
    if (!item.ticketId) continue;
    const hit = map.get(item.ticketId);
    map.set(item.ticketId, { proposal: hit?.proposal ?? item, count: (hit?.count ?? 0) + 1 });
  }
  return [...map.values()];
};

export function LearningHistory(p: {
  view: LearningView;
  busy?: boolean | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const [inspecting, setInspecting] = createSignal<Application | undefined>();
  return (
    <>
      <Show when={p.view.applications.length}>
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
          <ol class={LIST_CLS}>
            <For each={p.view.applications}>
              {(app) => {
                const canRevert = () => app.state === "applied" && app.canRevert;
                return (
                  <li
                    tabindex="-1"
                    id={`work-application-${app.id}`}
                    class={`work-application ${ITEM_CLS} [&>button]:justify-self-start`}
                  >
                    <div class={HEAD_CLS}>
                      <h4 class="m-0 mb-2 text-sm font-medium">{app.title}</h4>
                      <span>
                        {t(
                          app.state === "reverted"
                            ? "knowledge.learningStateReverted"
                            : "knowledge.learningStateApplied",
                        )}
                      </span>
                    </div>
                    <p class={WORK_NOTE_CLASS}>{appliedMeta(app)}</p>
                    <p class={WORK_NOTE_CLASS}>{t("knowledge.learningAppliedHuman")}</p>
                    <div class={ACT_CLS}>
                      <button type="button" class="quiet-button" onClick={() => setInspecting(app)}>
                        {t("knowledge.learningInspectEdit")}
                      </button>
                      <Show when={canRevert()}>
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={p.busy}
                          onClick={() => p.onRollback?.(app.id, app.appliedRevisionId)}
                        >
                          {t("knowledge.learningUndoEdit")}
                        </button>
                      </Show>
                    </div>
                    <Show when={canRevert() && app.target.kind === "knowledge"}>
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
              {(app) => (
                <>
                  <p class={WORK_NOTE_CLASS}>
                    {t("knowledge.learningTargetLabel")} <code>{app().target.id}</code> ·{" "}
                    {t("knowledge.learningRevisionLabel")} <code>{app().appliedRevisionId}</code>
                  </p>
                  <EditPassageDiff
                    before={app().edit.before}
                    after={app().edit.after}
                    beforeAria={t("knowledge.learningPreviousPassage")}
                    afterAria={t("knowledge.learningAcceptedPassage")}
                  />
                </>
              )}
            </Show>
          </LearningInfoDialog>
        </section>
      </Show>
      <Show when={p.view.proposals.some((i) => i.state === "ticket-created")}>
        <SettingsCard title={t("knowledge.learningImprovementTickets")}>
          <ul
            class="work-created-tickets m-0 list-none p-0 [&_li]:mb-3 [&_li]:grid [&_li]:justify-items-start [&_li]:gap-1 [&_li:last-child]:mb-0 [&_li>span]:text-xs [&_li>span]:text-ink-muted"
            aria-label={t("knowledge.learningCreatedTicketsAria")}
          >
            <For each={uniqueTickets(p.view.proposals)}>
              {({ proposal, count }) => (
                <li>
                  <button
                    type="button"
                    class="text-button justify-self-start text-left"
                    onClick={() =>
                      proposal.ticketId &&
                      p.view.projectId &&
                      p.onOpenTicket?.(proposal.ticketId, p.view.projectId)
                    }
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
