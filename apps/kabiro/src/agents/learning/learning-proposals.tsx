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
type Review = LearningView["reviews"][number];
type Finding = NonNullable<Review["result"]>["findings"][number];

export type LearningReviewNow = (request: { kind: "work" | "repo-audit"; cases?: number }) => void;
export type LearningDecision =
  | { decision: "dismiss"; proposalId: string }
  | { decision: "create-ticket"; proposalIds: string[] };

export const WORK_NOTE_CLASS =
  "work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted";
const LIST_CLS =
  "work-proposals my-3 list-none p-0 [&_p]:m-0 [&_p]:max-w-[72ch] [&_p]:leading-[var(--leading-body)]";
const ITEM_CLS =
  "grid gap-2 border-t border-line-subtle py-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus";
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

export function Btn(p: {
  label: string;
  variant?: "primary" | "quiet" | "text";
  class?: string;
  disabled?: boolean | undefined;
  onClick: () => void;
}) {
  const cls = () => `${p.variant ?? "quiet"}-button${p.class ? ` ${p.class}` : ""}`;
  return (
    <button type="button" class={cls()} disabled={p.disabled} onClick={p.onClick}>
      {p.label}
    </button>
  );
}

export function SettingsRow(p: {
  id?: string | undefined;
  copy: JSX.Element;
  control?: JSX.Element;
}) {
  return (
    <div class="settings-row" id={p.id}>
      <div class="settings-row-copy">{p.copy}</div>
      <Show when={p.control}>
        <div class="settings-row-control">{p.control}</div>
      </Show>
    </div>
  );
}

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
  return t(
    due > Date.now() ? "knowledge.learningWaitingStartsAt" : "knowledge.learningWaitingPassed",
    { clock: waitingDate(new Date(due).toISOString()) },
  );
}

function FindingBlock(p: {
  finding: Finding;
  id?: string | undefined;
  class?: string | undefined;
  showIds?: boolean | undefined;
}) {
  return (
    <div id={p.id} tabindex={p.id ? -1 : undefined} class={p.class}>
      <p class={p.id ? undefined : "m-0"}>
        <strong>{p.finding.dimension}</strong> · {p.finding.cause}
      </p>
      <p class={WORK_NOTE_CLASS}>{p.finding.observation}</p>
      <Show when={p.showIds}>
        <p class={WORK_NOTE_CLASS}>
          {p.finding.evidenceIds.map((id) => (
            <code class="mr-2">{id}</code>
          ))}
        </p>
      </Show>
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
      footer={<Btn variant="primary" label={t("common.done")} onClick={p.onClose} />}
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
            <Btn
              label={t("common.cancel")}
              disabled={p.busy}
              onClick={() => setConfirming(false)}
            />
            <button
              type="button"
              class="primary-button"
              data-review-now-confirm
              disabled={p.busy || !p.view.runtimeReady || cases() === 0}
              onClick={() => {
                setConfirming(false);
                p.onReviewNow?.({ kind: "work", cases: cases() });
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

function LearningEditPreview(p: {
  proposal: Proposal;
  busy?: boolean | undefined;
  canRequest: boolean;
  onDecide?: ((input: LearningDecision) => void) | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <Show when={p.proposal.content.edit}>
      {(edit) => (
        <div class="work-edit-preview min-w-0">
          <Btn label={t("knowledge.learningReviewExactEdit")} onClick={() => setOpen(true)} />
          <SettingsDialog
            open={open()}
            title={p.proposal.content.title}
            subtitle={t("knowledge.learningReviewExactEdit")}
            wide
            onClose={() => setOpen(false)}
          >
            <p class={WORK_NOTE_CLASS}>
              {t("knowledge.learningEditMeta", {
                scope: t("knowledge.learningScopeExact"),
                kind: labelFor("targetKind", edit().target.kind),
                field: labelFor("targetField", edit().target.field),
                version: edit().target.version,
              })}
            </p>
            <p class={WORK_NOTE_CLASS}>
              {`${t("knowledge.learningResourceLabel")} `}
              <code>{edit().target.id}</code>
            </p>
            <div class={DIFF_CLS}>
              <section aria-label={t("knowledge.learningCurrentPassage")}>
                <h5>{t("knowledge.learningBefore")}</h5>
                <pre>{edit().before}</pre>
              </section>
              <section aria-label={t("knowledge.learningProposedPassage")}>
                <h5>{t("knowledge.learningAfter")}</h5>
                <pre>{edit().after}</pre>
              </section>
            </div>
            <p class={WORK_NOTE_CLASS}>
              {labelFor("editEffect", edit().target.kind, "knowledge.learningEditEffectInput")}
            </p>
            <Show when={p.canRequest}>
              <div class="control-actions">
                <Btn label={t("common.cancel")} onClick={() => setOpen(false)} />
                <Btn
                  variant="primary"
                  label={t("knowledge.learningRequestSettingsEditTicket")}
                  disabled={p.busy}
                  onClick={() => {
                    setOpen(false);
                    p.onDecide?.({ decision: "create-ticket", proposalIds: [p.proposal.id] });
                  }}
                />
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
                        <FindingBlock finding={f} class="text-xs leading-[var(--leading-body)]" />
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
            <Btn
              variant="text"
              label={t("knowledge.learningBundleClearSelection")}
              disabled={p.busy}
              onClick={() => setSelectedIds([])}
            />
          </div>
        </Show>
        <Show when={p.proposed.length > 0}>
          <ol class={LIST_CLS}>
            <For each={p.proposed}>
              {(proposal) => {
                const checked = () => active().includes(proposal.id);
                return (
                  <li
                    id={`work-proposal-${proposal.id}`}
                    tabindex="-1"
                    class={`work-proposal ${ITEM_CLS}`}
                  >
                    <div class="work-proposal-heading flex items-baseline justify-between gap-3 [&>span]:text-xs [&>span]:text-ink-muted">
                      <div class="flex items-start gap-2">
                        <Show
                          when={
                            p.view.canManage && !proposal.content.edit && bundleable().size >= 2
                          }
                        >
                          <Checkbox
                            class="mt-0.5"
                            aria-label={t("knowledge.learningSelectProposalAria", {
                              title: proposal.content.title,
                            })}
                            disabled={Boolean(p.busy) || (!checked() && active().length >= MAX)}
                            checked={checked()}
                            onCheckedChange={(v) => toggle(proposal.id, v === true)}
                          />
                        </Show>
                        <h4 class="m-0 mb-2 text-sm font-medium">{proposal.content.title}</h4>
                      </div>
                      <span class="work-proposal-target whitespace-nowrap rounded-pill bg-code px-2 py-0.5 text-xs font-medium text-ink-muted">
                        {labelFor("targetKind", proposal.content.target)}
                      </span>
                    </div>
                    <p>{proposal.content.change}</p>
                    <div class="work-proposal-actions flex flex-wrap items-center gap-3">
                      <LearningEditPreview
                        proposal={proposal}
                        busy={p.busy ?? false}
                        canRequest={p.view.canManage}
                        onDecide={p.onDecide}
                      />
                      <Btn
                        label={t("knowledge.learningWhyThisChange")}
                        onClick={() => p.onShowEvidence(proposal.id)}
                      />
                      <Show when={p.view.canManage}>
                        <Btn
                          label={t("knowledge.learningCreateTicket")}
                          disabled={p.busy}
                          onClick={() =>
                            p.onDecide?.({ decision: "create-ticket", proposalIds: [proposal.id] })
                          }
                        />
                        <Btn
                          variant="text"
                          label={t("knowledge.learningDismissProposal")}
                          disabled={p.busy}
                          onClick={() =>
                            p.onDecide?.({ decision: "dismiss", proposalId: proposal.id })
                          }
                        />
                      </Show>
                    </div>
                  </li>
                );
              }}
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
          <FindingBlock
            finding={f}
            id={`work-finding-${p.review.id}-${fi()}`}
            class="work-case-result my-3 focus:outline-2 focus:outline-offset-4 focus:outline-focus [&_p]:mb-2 [&_p]:leading-[var(--leading-body)]"
            showIds
          />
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
                <SettingsRow
                  id={`work-review-${r.id}`}
                  copy={
                    <>
                      <strong>{reviewTitle(r)}</strong>
                      <small>
                        {labelFor("reviewState", r.state)} · {r.modelId} ·{" "}
                        {formatDateTime(r.createdAt)}
                      </small>
                    </>
                  }
                  control={
                    <Btn
                      label={t(
                        focused()?.id === r.id
                          ? "knowledge.learningHideEvidence"
                          : "knowledge.learningInspect",
                      )}
                      onClick={() => setActiveId(focused()?.id === r.id ? undefined : r.id)}
                    />
                  }
                />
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
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  return (
    <Show when={p.view.proposals.some((i) => i.state === "ticket-created")}>
      <SettingsCard title={t("knowledge.learningImprovementTickets")}>
        <ul
          class="work-created-tickets m-0 list-none p-0 [&_li]:mb-3 [&_li]:grid [&_li]:justify-items-start [&_li]:gap-1 [&_li:last-child]:mb-0 [&_li>span]:text-xs [&_li>span]:text-ink-muted"
          aria-label={t("knowledge.learningCreatedTicketsAria")}
        >
          <For each={uniqueTickets(p.view.proposals)}>
            {({ proposal, count }) => (
              <li>
                <Btn
                  variant="text"
                  class="justify-self-start text-left"
                  label={
                    count > 1 ? `${proposal.content.title} (+${count - 1})` : proposal.content.title
                  }
                  onClick={() =>
                    proposal.ticketId &&
                    p.view.projectId &&
                    p.onOpenTicket?.(proposal.ticketId, p.view.projectId)
                  }
                />
                <span>{t("knowledge.learningTicketCreatedApproval")}</span>
              </li>
            )}
          </For>
        </ul>
      </SettingsCard>
    </Show>
  );
}
