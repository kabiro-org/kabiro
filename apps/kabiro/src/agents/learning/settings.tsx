import { createMemo, createSignal, For, Show } from "solid-js";
import { type LearningDay, type LearningView, learningBatchSize } from "#domain/learning";
import { formatCurrency, formatDateTime, formatNumber, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import {
  decideLearning,
  getLearning,
  reviewLearningNow,
  rollbackLearning,
  saveLearning,
} from "../../platform/server-functions/agents";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  focusElementById,
  formatCountPlural,
  type LearningDecision,
  LearningEvidenceDetails,
  LearningHistory,
  LearningInfoDialog,
  PendingProposalsCard,
  ProposalEvidenceDialog,
  WORK_NOTE_CLASS,
  waitingDate,
} from "./learning-proposals";

type InsightsScope = "project" | "system";
type LearningTarget = { readonly scope: InsightsScope; readonly projectId: string | null };
type MetricTile = { label: string; value: string; note?: string; class?: string };
type DayKey =
  | "operations"
  | "reviewed"
  | "supported"
  | "problems"
  | "avoidable"
  | "reworkKnown"
  | "selected"
  | "observed";

const FEW_CASES = 10;
const WORK_SUMMARY_GRID_CLASS =
  "work-summary m-0 grid grid-cols-4 gap-3 tabular-nums max-[760px]:grid-cols-2 [&>div]:rounded-sm [&>div]:border [&>div]:border-line-subtle [&>div]:bg-[color-mix(in_srgb,var(--material-panel)_48%,transparent)] [&>div]:p-3 [&_dt]:mb-1 [&_dt]:font-sans! [&_dt]:text-xs! [&_dt]:font-medium! [&_dt]:tracking-normal! [&_dt]:normal-case! [&_dt]:text-ink-muted! [&_dd]:m-0 [&_dd]:font-semibold [&_dd_small]:text-xs [&_dd_small]:font-normal";

const sum = (days: LearningDay[], key: DayKey) => days.reduce((total, day) => total + day[key], 0);
const money = (nano: string | number) =>
  formatCurrency(Number(nano) / 1e9, "USD", { maximumFractionDigits: Number(nano) < 1e9 ? 4 : 2 });

function SummaryMetricGrid(props: { class: string; items: readonly MetricTile[] }) {
  return (
    <dl class={`${WORK_SUMMARY_GRID_CLASS} ${props.class}`}>
      <For each={props.items}>
        {(item) => (
          <div class={item.class}>
            <dt>{item.label}</dt>
            <dd>
              {item.value}
              <Show when={item.note}>{(note) => <small> {note()}</small>}</Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

export function LearningSettings(props: {
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const effectiveProjectID = createMemo(() => props.project?.id ?? props.projectID);
  const scopes = createMemo((): SettingsScopeOption<InsightsScope>[] => [
    ...(effectiveProjectID()
      ? [{ id: "project" as const, label: t("knowledge.learningScopeTabProject") }]
      : []),
    ...(props.systemManager || !effectiveProjectID()
      ? [{ id: "system" as const, label: t("knowledge.learningScopeTabSystem") }]
      : []),
  ]);

  const [preferredScope, setPreferredScope] = createSignal<InsightsScope | undefined>();
  const selectedScope = createMemo<InsightsScope>(() => {
    const available = scopes();
    const preferred = preferredScope();
    return preferred && available.some((item) => item.id === preferred)
      ? preferred
      : (available[0]?.id ?? "system");
  });

  const activeProjectID = () => (selectedScope() === "system" ? undefined : effectiveProjectID());
  const scopeKey = createMemo(() => `${activeProjectID() ?? "kabiro"}:${selectedScope()}`);
  const queryTarget = createMemo<LearningTarget>(() => ({
    scope: selectedScope(),
    projectId: activeProjectID() ?? null,
  }));

  const action = createSettingsAction({
    fallbackError: t("knowledge.learningCommandUnconfirmed"),
  });
  const [dismissedQueryError, setDismissedQueryError] = createSignal(() => {
    scopeKey();
    return "";
  });
  const scopeToken = createMemo(() => {
    scopeKey();
    return Symbol();
  });
  const [actionToken, setActionToken] = createSignal<symbol | undefined>();
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [methodOpen, setMethodOpen] = createSignal(false);
  const [evidenceProposalId, setEvidenceProposalId] = createSignal<string | undefined>();
  const [focusedReviewId, setFocusedReviewId] = createSignal<string | undefined>();

  const query = createLiveQuery<LearningView, LearningTarget>({
    scope: queryTarget,
    readSource: () => null,
    staleCacheKey: (current) => `learning:${current.scope}:${current.projectId ?? "global"}`,
    fetch: (current, signal) =>
      getLearning({
        data: [current.projectId],
        ...(signal ? { signal } : {}),
      }),
    fallbackError: t("knowledge.learningLoadFailed"),
    formatError: (cause) =>
      cause instanceof APIRequestError
        ? plainErrorMessage(cause.message)
        : t("knowledge.learningLoadFailed"),
    onSuccess: () => {
      action.clearError();
      setDismissedQueryError("");
    },
  });
  const view = query.data;
  const actionError = () => (actionToken() === scopeToken() ? action.error() : "");
  const actionNotice = () => (actionToken() === scopeToken() ? action.notice() : "");
  const error = () =>
    actionError() ||
    (query.error() && query.error() !== dismissedQueryError() ? query.error() : "");

  const authorityBadge = () => {
    const current = view();
    if (selectedScope() === "system")
      return {
        label: t("knowledge.learningScopeTabSystem"),
        tone: "system" as const,
        detail: t("knowledge.learningAuthoritySystemDetail"),
      };
    if (!current)
      return {
        label: t("common.loading"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityLoadingDetail"),
      };
    return current.canManage
      ? {
          label: t("knowledge.learningAuthorityManagingProject"),
          tone: "project" as const,
          detail: t("knowledge.learningAuthorityManagingDetail"),
        }
      : {
          label: t("common.viewOnly"),
          tone: "readonly" as const,
          detail: t("knowledge.learningAuthorityViewOnlyDetail"),
        };
  };

  function reload() {
    action.clearError();
    setDismissedQueryError("");
    void query.reload();
  }

  async function command(
    run: (commandId: string) => Promise<unknown>,
    options?: { focus?: (result: unknown) => string | undefined; saved?: string },
  ) {
    const token = scopeToken();
    setActionToken(token);
    setDismissedQueryError("");
    const result = await action.run(
      async () => {
        const value = await run(crypto.randomUUID());
        if (scopeToken() === token) await query.reload();
        return value;
      },
      { notice: options?.saved ?? t("common.saved"), isCurrent: () => scopeToken() === token },
    );
    if (result.ok && scopeToken() === token && !action.disposed()) {
      const focusId = options?.focus?.(result.value);
      if (focusId) focusElementById(focusId, "nearest");
    }
  }

  function projectCommand(
    run: (base: { commandId: string; projectId: string }) => Promise<unknown>,
    saved?: string,
  ) {
    const projectId = activeProjectID();
    if (!projectId) return;
    void command((commandId) => run({ commandId, projectId }), saved ? { saved } : undefined);
  }

  function onDecide(decision: LearningDecision) {
    void command(
      (commandId) =>
        decideLearning({
          data: [
            decision.decision === "create-ticket"
              ? {
                  commandId,
                  decision: "create-ticket",
                  proposalIds: decision.proposalIds,
                  editDigest: decision.editDigest ?? null,
                }
              : decision.decision === "apply"
                ? {
                    commandId,
                    decision: "apply",
                    proposalId: decision.proposalId,
                    editDigest: decision.editDigest,
                  }
                : {
                    commandId,
                    decision: "dismiss",
                    proposalId: decision.proposalId,
                  },
          ],
        }),
      {
        focus: (res) =>
          res &&
          typeof res === "object" &&
          "applicationId" in res &&
          typeof res.applicationId === "string"
            ? `work-application-${res.applicationId}`
            : undefined,
      },
    );
  }

  const onRollback = (id: string, revisionId: string) =>
    void command(
      (commandId) =>
        rollbackLearning({
          data: [{ commandId, applicationId: id, expectedRevisionId: revisionId }],
        }),
      { focus: () => `work-application-${id}` },
    );

  const total = (current: LearningView, key: DayKey) => sum(current.days, key);

  function openHistory(reviewId?: string) {
    setFocusedReviewId(reviewId);
    setHistoryOpen(true);
  }

  function inspectSource(
    current: LearningView,
    reviewId: string,
    reference: string,
    kind: "case" | "evidence",
  ) {
    setEvidenceProposalId(undefined);
    openHistory(reviewId);
    const review = current.reviews.find((item) => item.id === reviewId);
    if (!review) return;
    let targetId: string | undefined;
    for (const [ci, item] of review.cases.entries()) {
      if (kind === "case" && item.id === reference) targetId = `work-case-${reviewId}-${ci}`;
      const ei = item.evidence.findIndex((source) => source.id === reference);
      if (kind === "evidence" && ei >= 0) targetId = `work-evidence-${reviewId}-${ci}-${ei}`;
    }
    if (targetId) {
      const id = targetId;
      requestAnimationFrame(() => focusElementById(id, "center"));
    }
  }

  return (
    <div class="work-settings grid min-w-0 gap-4">
      <div class="settings-scope-bar">
        <Show when={scopes().length > 1}>
          <SettingsScopeTabs
            label={t("knowledge.learningScopeTabsLabel")}
            options={scopes()}
            value={selectedScope()}
            onChange={(next) => {
              setPreferredScope(next);
              setHistoryOpen(false);
              setMethodOpen(false);
              setEvidenceProposalId(undefined);
              setFocusedReviewId(undefined);
              action.reset();
            }}
          />
        </Show>
        <div class="settings-scope-bar-controls">
          <SettingsAuthorityBadge
            label={authorityBadge().label}
            tone={authorityBadge().tone}
            detail={authorityBadge().detail}
          />
        </div>
      </div>
      <Show when={error()}>
        <div
          class="work-error flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle px-3 py-2 text-sm leading-[var(--leading-body)] text-danger"
          role="alert"
        >
          <span class="min-w-0 flex-1">{error()}</span>
          <div class="flex flex-wrap items-center gap-3">
            <button type="button" class="text-button" onClick={reload}>
              {t("knowledge.learningRefreshObservations")}
            </button>
            <Show when={Boolean(actionError()) || Boolean(view())}>
              <button
                type="button"
                class="text-button"
                onClick={() =>
                  actionError() ? action.clearError() : setDismissedQueryError(query.error())
                }
              >
                {t("common.dismiss")}
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={actionNotice()}>
        <p class={WORK_NOTE_CLASS} role="status">
          {actionNotice()}
        </p>
      </Show>
      <Show
        when={view()}
        fallback={
          <Show when={!query.error()}>
            <div class="grid gap-5">
              <SettingsCardSkeleton rows={3} label={t("knowledge.learningLoading")} />
              <SettingsCardSkeleton rows={2} />
            </div>
          </Show>
        }
      >
        {(current) => {
          const proposed = createMemo(() =>
            current().proposals.filter((p) => p.state === "proposed"),
          );
          const evidenceProposal = createMemo(() =>
            evidenceProposalId()
              ? current().proposals.find((p) => p.id === evidenceProposalId())
              : undefined,
          );
          const summaryTiles = createMemo<MetricTile[]>(() => {
            const c = current();
            const activeCount = c.applications.filter((i) => i.state === "applied").length;
            const queueStatus = !c.enabled
              ? t("knowledge.learningFlowPaused")
              : c.reviewRunning || c.auditRunning
                ? t("knowledge.learningFlowReviewRunning")
                : t("knowledge.learningFlowQueuedOf", {
                    count: formatNumber(c.waiting),
                    total: formatNumber(learningBatchSize),
                  });
            return [
              {
                class: "learning-flow-anchor",
                label: t("knowledge.learningFlowObservedWork"),
                value: formatNumber(total(c, "observed")),
                note: `· ${t("knowledge.learningFlowReviewedCount", { count: formatNumber(total(c, "reviewed")) })}`,
              },
              {
                class: "learning-flow-anchor",
                label: t("knowledge.learningFlowNextBatch"),
                value: queueStatus,
              },
              {
                label: t("knowledge.learningFlowPendingLabel"),
                value: formatCountPlural(
                  proposed().length,
                  "knowledge.learningFlowProposalCountOne",
                  "knowledge.learningFlowProposalCountOther",
                ),
              },
              {
                label: t("knowledge.learningFlowAdoptedChanges"),
                value:
                  activeCount > 0
                    ? t("common.chatActivityGroupActive", { count: formatNumber(activeCount) })
                    : t("knowledge.learningFlowNoneActive"),
              },
            ];
          });
          const qualityTiles = createMemo<MetricTile[]>(() => {
            const c = current();
            const reworkKnown = total(c, "reworkKnown");
            const knownCost = c.days.reduce((a, d) => a + BigInt(d.knownNanoUSD), 0n).toString();
            return [
              {
                label: t("knowledge.learningSettledOperations"),
                value: formatNumber(total(c, "operations")),
              },
              {
                label: t("knowledge.learningEvidenceReviewed"),
                value: formatNumber(total(c, "reviewed")),
                note: t("knowledge.learningOfSelected", {
                  count: formatNumber(total(c, "selected")),
                }),
              },
              {
                label: t("knowledge.learningAvoidableRework"),
                value: reworkKnown
                  ? `${formatNumber(total(c, "avoidable"))} / ${formatNumber(reworkKnown)}`
                  : t("common.unknown"),
                note: !reworkKnown
                  ? t("knowledge.learningUntilReviewed")
                  : reworkKnown < FEW_CASES
                    ? t("knowledge.learningTooFewForRate")
                    : t("knowledge.learningKnownCases"),
              },
              {
                label: t("knowledge.learningKnownModelCost"),
                value: money(knownCost),
                note: t(
                  c.days.some((d) => d.incomplete)
                    ? "knowledge.learningPlusUnknown"
                    : "knowledge.learningEstimated",
                ),
              },
            ];
          });

          return (
            <section
              class="learning-dashboard min-w-0 text-sm text-ink [&_code]:text-xs [&_code]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:[overflow-wrap:anywhere] [&_summary]:hover:text-river-deep pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-11 pointer-coarse:[&_summary]:py-3"
              aria-label={t("knowledge.learningDashboardAria")}
            >
              <Show when={current().projectId && !current().runtimeReady}>
                <p
                  class="work-runtime-warning rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-3 py-2 text-xs text-ink-muted"
                  role="status"
                  data-runtime-not-ready
                >
                  {t("knowledge.learningRuntimeNotReady")}
                </p>
              </Show>

              <Show when={current().projectId}>
                <SettingsCard class="work-hero-card">
                  <section
                    class="learning-summary grid gap-3"
                    aria-label={t("knowledge.learningFlowAria")}
                  >
                    <SummaryMetricGrid class="[&_dd]:text-base" items={summaryTiles()} />
                  </section>
                </SettingsCard>
              </Show>

              <PendingProposalsCard
                view={current()}
                proposed={proposed()}
                busy={action.busy()}
                onReviewNow={({ kind, cases }) =>
                  projectCommand(
                    (base) => reviewLearningNow({ data: [{ ...base, kind, cases }] }),
                    kind === "repo-audit"
                      ? t("knowledge.learningRepoAuditRequestedNotice")
                      : t("knowledge.learningReviewRequestedNotice"),
                  )
                }
                onDecide={onDecide}
                onShowEvidence={setEvidenceProposalId}
              />

              <Show when={current().projectId}>
                <SettingsCard
                  title={t("knowledge.learningRepoAuditTitle")}
                  description={t("knowledge.learningRepoAuditDesc")}
                  footerHint={<span>{t("knowledge.learningRepoAuditCadence")}</span>}
                >
                  <div class="settings-rows">
                    <div class="settings-row">
                      <div class="settings-row-copy">
                        <strong>
                          {t("knowledge.learningRepoAuditStatus", {
                            count: formatNumber(current().mergedSinceLastAudit),
                          })}
                        </strong>
                        <small>
                          {current().lastAuditAt && current().lastAuditCommitSha
                            ? t("knowledge.learningRepoAuditLast", {
                                date: formatDateTime(current().lastAuditAt ?? ""),
                                commit: (current().lastAuditCommitSha ?? "").slice(0, 8),
                              })
                            : t("knowledge.learningRepoAuditNever")}
                        </small>
                        <Show when={current().auditRunning || current().auditRequestedAt}>
                          <small role="status" data-repo-audit-state>
                            {current().auditRunning
                              ? t("knowledge.learningRepoAuditRunning")
                              : t("knowledge.learningRepoAuditRequestedStatus", {
                                  clock: waitingDate(current().auditRequestedAt ?? ""),
                                })}
                          </small>
                        </Show>
                      </div>
                      <Show
                        when={
                          current().canManage &&
                          current().enabled &&
                          !current().auditRunning &&
                          !current().auditRequestedAt
                        }
                      >
                        <div class="settings-row-control">
                          <button
                            type="button"
                            class="quiet-button"
                            data-repo-audit-now
                            disabled={action.busy() || !current().runtimeReady}
                            onClick={() =>
                              projectCommand(
                                (base) =>
                                  reviewLearningNow({
                                    data: [{ ...base, kind: "repo-audit" }],
                                  }),
                                t("knowledge.learningRepoAuditRequestedNotice"),
                              )
                            }
                          >
                            {t("knowledge.learningRepoAuditNow")}
                          </button>
                        </div>
                      </Show>
                    </div>
                  </div>
                </SettingsCard>

                <SettingsCard
                  title={t("knowledge.learningPolicyTitle")}
                  titleId="work-learning-title"
                  description={t("knowledge.learningPolicyDesc")}
                  footerHint={
                    <span>
                      {t("knowledge.learningPolicyCounts", {
                        observed: formatNumber(total(current(), "observed")),
                        selected: formatNumber(total(current(), "selected")),
                        reviewed: formatNumber(total(current(), "reviewed")),
                      })}
                    </span>
                  }
                  footer={
                    <>
                      <button
                        type="button"
                        class="quiet-button"
                        onClick={() => setMethodOpen(true)}
                      >
                        {t("knowledge.learningHowReviewsWork")}
                      </button>
                      <button type="button" class="quiet-button" onClick={() => openHistory()}>
                        {t("knowledge.learningHistoryEvidenceCount", {
                          count: formatNumber(current().reviews.length),
                        })}
                      </button>
                    </>
                  }
                >
                  <div class="settings-rows">
                    <div class="settings-row">
                      <div class="settings-row-copy">
                        <span class="work-learning-inline inline-flex items-center gap-2">
                          <span
                            class="work-state-dot size-[7px] rounded-pill bg-ink-faint data-[enabled=true]:bg-success"
                            data-enabled={current().enabled ? "true" : "false"}
                          />
                          <strong>
                            {t(
                              current().enabled
                                ? "knowledge.learningAutoReviewOn"
                                : "knowledge.learningPaused",
                            )}
                          </strong>
                        </span>
                        <small>{t("knowledge.learningBatchCadenceHint")}</small>
                      </div>
                      <Show when={current().canManage}>
                        <div class="settings-row-control">
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={action.busy()}
                            onClick={() => {
                              const value = current();
                              projectCommand((base) =>
                                saveLearning({
                                  data: [
                                    {
                                      ...base,
                                      expectedVersion: value.version,
                                      enabled: !value.enabled,
                                    },
                                  ],
                                }),
                              );
                            }}
                          >
                            {t(
                              current().enabled
                                ? "knowledge.learningPauseAction"
                                : "knowledge.learningResumeAction",
                            )}
                          </button>
                        </div>
                      </Show>
                    </div>
                  </div>
                </SettingsCard>
                <LearningHistory
                  view={current()}
                  busy={action.busy()}
                  onRollback={onRollback}
                  onOpenTicket={props.onOpenTicket}
                />
              </Show>

              <SettingsCard
                title={t("knowledge.learningWorkQualityCost")}
                description={t("knowledge.learningWorkSummaryShared")}
                actions={
                  <button
                    type="button"
                    class="quiet-button work-refresh justify-self-start"
                    disabled={action.busy() || query.loading()}
                    onClick={reload}
                  >
                    {t("knowledge.learningRefreshObservations")}
                  </button>
                }
              >
                <div class="grid gap-3">
                  <SummaryMetricGrid class="[&_dd]:text-lg" items={qualityTiles()} />
                  <Show
                    when={
                      total(current(), "reviewed") > 0 && total(current(), "reviewed") < FEW_CASES
                    }
                  >
                    <p class={WORK_NOTE_CLASS} data-few-cases>
                      {formatCountPlural(
                        total(current(), "reviewed"),
                        "knowledge.learningFewCasesOne",
                        "knowledge.learningFewCasesOther",
                      )}
                    </p>
                  </Show>
                  <Show
                    when={
                      total(current(), "operations") === 0 && total(current(), "observed") === 0
                    }
                  >
                    <p class={WORK_NOTE_CLASS} data-no-work>
                      {t("knowledge.learningNoWork28Days")}
                    </p>
                  </Show>
                </div>
              </SettingsCard>

              <Show when={current().projectId}>
                <LearningInfoDialog
                  open={methodOpen()}
                  title={t("knowledge.learningHowReviewsWork")}
                  subtitle={t("knowledge.learningMethodSubtitle")}
                  onClose={() => setMethodOpen(false)}
                >
                  <p class={WORK_NOTE_CLASS}>{t("knowledge.learningMethodCadence")}</p>
                  <p class={WORK_NOTE_CLASS}>{t("knowledge.learningMethodAuthorityProject")}</p>
                </LearningInfoDialog>

                <ProposalEvidenceDialog
                  proposal={evidenceProposal()}
                  onClose={() => setEvidenceProposalId(undefined)}
                  onInspectSource={(reviewId, ref, kind) =>
                    inspectSource(current(), reviewId, ref, kind)
                  }
                />

                <LearningInfoDialog
                  open={historyOpen()}
                  title={t("knowledge.learningReviewHistoryTitle")}
                  subtitle={t("knowledge.learningReviewHistorySubtitle")}
                  wide
                  onClose={() => setHistoryOpen(false)}
                >
                  <LearningEvidenceDetails view={current()} selectedReviewId={focusedReviewId()} />
                </LearningInfoDialog>
              </Show>
            </section>
          );
        }}
      </Show>
    </div>
  );
}
