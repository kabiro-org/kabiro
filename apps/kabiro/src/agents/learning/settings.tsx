import { createMemo, createStore, For, Show } from "solid-js";
import { type LearningDay, type LearningView, learningBatchSize } from "#domain/learning";
import { formatCurrency, formatDateTime, formatNumber, t } from "../../app/i18n/client";
import { createLiveQuery, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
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

type Scope = "project" | "system";
type Target = { readonly scope: Scope; readonly projectId: string | null };
type Tile = { label: string; value: string; note?: string; class?: string };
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
const GRID_CLS =
  "work-summary m-0 grid grid-cols-4 gap-3 tabular-nums max-[760px]:grid-cols-2 [&>div]:rounded-sm [&>div]:border [&>div]:border-line-subtle [&>div]:bg-[color-mix(in_srgb,var(--material-panel)_48%,transparent)] [&>div]:p-3 [&_dt]:mb-1 [&_dt]:font-sans! [&_dt]:text-xs! [&_dt]:font-medium! [&_dt]:tracking-normal! [&_dt]:normal-case! [&_dt]:text-ink-muted! [&_dd]:m-0 [&_dd]:font-semibold [&_dd_small]:text-xs [&_dd_small]:font-normal";
const DASH_CLS =
  "learning-dashboard min-w-0 text-sm text-ink [&_code]:text-xs [&_code]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:[overflow-wrap:anywhere] [&_summary]:hover:text-river-deep pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-11 pointer-coarse:[&_summary]:py-3";

const sum = (days: LearningDay[], key: DayKey) => days.reduce((total, d) => total + d[key], 0);
const money = (nano: string | number) =>
  formatCurrency(Number(nano) / 1e9, "USD", { maximumFractionDigits: Number(nano) < 1e9 ? 4 : 2 });

function MetricGrid(p: { class: string; items: readonly Tile[] }) {
  return (
    <dl class={`${GRID_CLS} ${p.class}`}>
      <For each={p.items}>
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

function summaryTilesFor(c: LearningView, proposedCount: number): Tile[] {
  const active = c.applications.filter((i) => i.state === "applied").length;
  const queue = !c.enabled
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
      value: formatNumber(sum(c.days, "observed")),
      note: `· ${t("knowledge.learningFlowReviewedCount", { count: formatNumber(sum(c.days, "reviewed")) })}`,
    },
    { class: "learning-flow-anchor", label: t("knowledge.learningFlowNextBatch"), value: queue },
    {
      label: t("knowledge.learningFlowPendingLabel"),
      value: formatCountPlural(
        proposedCount,
        "knowledge.learningFlowProposalCountOne",
        "knowledge.learningFlowProposalCountOther",
      ),
    },
    {
      label: t("knowledge.learningFlowAdoptedChanges"),
      value:
        active > 0
          ? t("common.chatActivityGroupActive", { count: formatNumber(active) })
          : t("knowledge.learningFlowNoneActive"),
    },
  ];
}

function qualityTilesFor(c: LearningView): Tile[] {
  const rk = sum(c.days, "reworkKnown");
  const cost = c.days.reduce((a, d) => a + BigInt(d.knownNanoUSD), 0n).toString();
  return [
    {
      label: t("knowledge.learningSettledOperations"),
      value: formatNumber(sum(c.days, "operations")),
    },
    {
      label: t("knowledge.learningEvidenceReviewed"),
      value: formatNumber(sum(c.days, "reviewed")),
      note: t("knowledge.learningOfSelected", { count: formatNumber(sum(c.days, "selected")) }),
    },
    {
      label: t("knowledge.learningAvoidableRework"),
      value: rk
        ? `${formatNumber(sum(c.days, "avoidable"))} / ${formatNumber(rk)}`
        : t("common.unknown"),
      note: t(
        !rk
          ? "knowledge.learningUntilReviewed"
          : rk < FEW_CASES
            ? "knowledge.learningTooFewForRate"
            : "knowledge.learningKnownCases",
      ),
    },
    {
      label: t("knowledge.learningKnownModelCost"),
      value: money(cost),
      note: t(
        c.days.some((d) => d.incomplete)
          ? "knowledge.learningPlusUnknown"
          : "knowledge.learningEstimated",
      ),
    },
  ];
}

function resolveInspectTargetId(
  cur: LearningView,
  reviewId: string,
  ref: string,
  kind: "case" | "evidence",
) {
  const review = cur.reviews.find((r) => r.id === reviewId);
  if (!review) return undefined;
  if (review.kind === "repo-audit") {
    const fi = (review.result?.findings ?? []).findIndex((f) => f.evidenceIds.includes(ref));
    return fi >= 0 ? `work-finding-${reviewId}-${fi}` : `work-review-${reviewId}`;
  }
  for (const [ci, item] of review.cases.entries()) {
    if (kind === "case" && item.id === ref) return `work-case-${reviewId}-${ci}`;
    const ei = item.evidence.findIndex((s) => s.id === ref);
    if (kind === "evidence" && ei >= 0) return `work-evidence-${reviewId}-${ci}-${ei}`;
  }
  return undefined;
}

function RepoAuditCard(p: { view: LearningView; busy: boolean; onAuditNow: () => void }) {
  const lastLabel = () =>
    p.view.lastAuditAt && p.view.lastAuditCommitSha
      ? t("knowledge.learningRepoAuditLast", {
          date: formatDateTime(p.view.lastAuditAt),
          commit: p.view.lastAuditCommitSha.slice(0, 8),
        })
      : t("knowledge.learningRepoAuditNever");
  return (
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
                count: formatNumber(p.view.mergedSinceLastAudit),
              })}
            </strong>
            <small>{lastLabel()}</small>
            <Show when={p.view.auditRunning || p.view.auditRequestedAt}>
              <small role="status" data-repo-audit-state>
                {p.view.auditRunning
                  ? t("knowledge.learningRepoAuditRunning")
                  : t("knowledge.learningRepoAuditRequestedStatus", {
                      clock: waitingDate(p.view.auditRequestedAt ?? ""),
                    })}
              </small>
            </Show>
          </div>
          <Show
            when={
              p.view.canManage && p.view.enabled && !p.view.auditRunning && !p.view.auditRequestedAt
            }
          >
            <div class="settings-row-control">
              <button
                type="button"
                class="quiet-button"
                data-repo-audit-now
                disabled={p.busy || !p.view.runtimeReady}
                onClick={p.onAuditNow}
              >
                {t("knowledge.learningRepoAuditNow")}
              </button>
            </div>
          </Show>
        </div>
      </div>
    </SettingsCard>
  );
}

function PolicyCard(p: {
  view: LearningView;
  busy: boolean;
  onToggle: () => void;
  onMethod: () => void;
  onHistory: () => void;
}) {
  const counts = () =>
    t("knowledge.learningPolicyCounts", {
      observed: formatNumber(sum(p.view.days, "observed")),
      selected: formatNumber(sum(p.view.days, "selected")),
      reviewed: formatNumber(sum(p.view.days, "reviewed")),
    });
  return (
    <SettingsCard
      title={t("knowledge.learningPolicyTitle")}
      titleId="work-learning-title"
      description={t("knowledge.learningPolicyDesc")}
      footerHint={<span>{counts()}</span>}
      footer={
        <>
          <button type="button" class="quiet-button" onClick={p.onMethod}>
            {t("knowledge.learningHowReviewsWork")}
          </button>
          <button type="button" class="quiet-button" onClick={p.onHistory}>
            {t("knowledge.learningHistoryEvidenceCount", {
              count: formatNumber(p.view.reviews.length),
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
                data-enabled={p.view.enabled ? "true" : "false"}
              />
              <strong>
                {t(p.view.enabled ? "knowledge.learningAutoReviewOn" : "knowledge.learningPaused")}
              </strong>
            </span>
            <small>{t("knowledge.learningBatchCadenceHint")}</small>
          </div>
          <Show when={p.view.canManage}>
            <div class="settings-row-control">
              <button type="button" class="quiet-button" disabled={p.busy} onClick={p.onToggle}>
                {t(
                  p.view.enabled
                    ? "knowledge.learningPauseAction"
                    : "knowledge.learningResumeAction",
                )}
              </button>
            </div>
          </Show>
        </div>
      </div>
    </SettingsCard>
  );
}

export function LearningSettings(props: {
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const effectiveProjectID = createMemo(() => props.project?.id ?? props.projectID);
  const scopes = createMemo((): SettingsScopeOption<Scope>[] => [
    ...(effectiveProjectID()
      ? [{ id: "project" as const, label: t("knowledge.learningScopeTabProject") }]
      : []),
    ...(props.systemManager || !effectiveProjectID()
      ? [{ id: "system" as const, label: t("knowledge.learningScopeTabSystem") }]
      : []),
  ]);
  const [ui, setUi] = createStore({
    preferredScope: undefined as Scope | undefined,
    dismissedErrorKey: "",
    dismissedQueryError: "",
    actionToken: undefined as symbol | undefined,
    historyOpen: false,
    methodOpen: false,
    evidenceProposalId: undefined as string | undefined,
    focusedReviewId: undefined as string | undefined,
  });
  const setField = <K extends keyof typeof ui>(key: K, value: (typeof ui)[K]) =>
    setUi((s) => {
      s[key] = value;
    });

  const selectedScope = createMemo<Scope>(() => {
    const avail = scopes();
    return ui.preferredScope && avail.some((i) => i.id === ui.preferredScope)
      ? ui.preferredScope
      : (avail[0]?.id ?? "system");
  });
  const activeProjectID = () => (selectedScope() === "system" ? undefined : effectiveProjectID());
  const scopeKey = createMemo(() => `${activeProjectID() ?? "kabiro"}:${selectedScope()}`);
  const queryTarget = createMemo<Target>(() => ({
    scope: selectedScope(),
    projectId: activeProjectID() ?? null,
  }));
  const scopeToken = createMemo(() => {
    scopeKey();
    return Symbol();
  });

  const action = createSettingsAction({ fallbackError: t("knowledge.learningCommandUnconfirmed") });
  const query = createLiveQuery<LearningView, Target>({
    scope: queryTarget,
    readSource: (cur) =>
      cur.projectId
        ? { projectId: cur.projectId, scope: "agents" as const, resourceId: cur.projectId }
        : {
            projectId: SYSTEM_SCOPE_PROJECT_ID,
            scope: "usage" as const,
            resourceId: SYSTEM_SCOPE_PROJECT_ID,
          },
    staleCacheKey: (cur) => `learning:${cur.scope}:${cur.projectId ?? "global"}`,
    fetch: (cur, signal) => getLearning({ data: [cur.projectId], ...(signal ? { signal } : {}) }),
    fallbackError: t("knowledge.learningLoadFailed"),
    formatError: (cause) =>
      cause instanceof APIRequestError
        ? plainErrorMessage(cause.message)
        : t("knowledge.learningLoadFailed"),
    onSuccess: () => {
      action.clearError();
      setField("dismissedQueryError", "");
    },
  });

  const view = query.data;
  const actionError = () => (ui.actionToken === scopeToken() ? action.error() : "");
  const actionNotice = () => (ui.actionToken === scopeToken() ? action.notice() : "");
  const error = () =>
    actionError() ||
    (query.error() &&
    !(ui.dismissedErrorKey === scopeKey() && query.error() === ui.dismissedQueryError)
      ? query.error()
      : "");

  const badge = () => {
    const cur = view();
    if (selectedScope() === "system")
      return {
        label: t("knowledge.learningScopeTabSystem"),
        tone: "system" as const,
        detail: t("knowledge.learningAuthoritySystemDetail"),
      };
    if (!cur)
      return {
        label: t("common.loading"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityLoadingDetail"),
      };
    return cur.canManage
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

  const reload = () => {
    action.clearError();
    setField("dismissedQueryError", "");
    void query.reload();
  };

  async function command(
    run: (commandId: string) => Promise<unknown>,
    opts?: { focus?: (res: unknown) => string | undefined; saved?: string },
  ) {
    const token = scopeToken();
    setUi((s) => {
      s.actionToken = token;
      s.dismissedQueryError = "";
    });
    const res = await action.run(
      async () => {
        const value = await run(crypto.randomUUID());
        if (scopeToken() === token) await query.reload();
        return value;
      },
      { notice: opts?.saved ?? t("common.saved"), isCurrent: () => scopeToken() === token },
    );
    if (res.ok && scopeToken() === token && !action.disposed()) {
      const id = opts?.focus?.(res.value);
      if (id) focusElementById(id, "nearest");
    }
  }

  const projectCmd = (
    run: (base: { commandId: string; projectId: string }) => Promise<unknown>,
    saved?: string,
  ) => {
    const projectId = activeProjectID();
    if (projectId)
      void command((commandId) => run({ commandId, projectId }), saved ? { saved } : undefined);
  };

  const onDecide = (d: LearningDecision) =>
    void command(
      (commandId) =>
        decideLearning({
          data: [
            d.decision === "create-ticket"
              ? {
                  commandId,
                  decision: "create-ticket",
                  proposalIds: d.proposalIds,
                  editDigest: d.editDigest ?? null,
                }
              : d.decision === "apply"
                ? {
                    commandId,
                    decision: "apply",
                    proposalId: d.proposalId,
                    editDigest: d.editDigest,
                  }
                : { commandId, decision: "dismiss", proposalId: d.proposalId },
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

  const onRollback = (applicationId: string, expectedRevisionId: string) =>
    void command(
      (commandId) => rollbackLearning({ data: [{ commandId, applicationId, expectedRevisionId }] }),
      { focus: () => `work-application-${applicationId}` },
    );

  const dismissError = () => {
    if (actionError()) action.clearError();
    else
      setUi((s) => {
        s.dismissedErrorKey = scopeKey();
        s.dismissedQueryError = query.error();
      });
  };

  return (
    <div class="work-settings grid min-w-0 gap-4">
      <div class="settings-scope-bar">
        <Show when={scopes().length > 1}>
          <SettingsScopeTabs
            label={t("knowledge.learningScopeTabsLabel")}
            options={scopes()}
            value={selectedScope()}
            onChange={(next) => {
              setUi((s) => {
                s.preferredScope = next;
                s.historyOpen = false;
                s.methodOpen = false;
                s.evidenceProposalId = undefined;
                s.focusedReviewId = undefined;
              });
              action.reset();
            }}
          />
        </Show>
        <div class="settings-scope-bar-controls">
          <SettingsAuthorityBadge
            label={badge().label}
            tone={badge().tone}
            detail={badge().detail}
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
              <button type="button" class="text-button" onClick={dismissError}>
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
            ui.evidenceProposalId
              ? current().proposals.find((p) => p.id === ui.evidenceProposalId)
              : undefined,
          );
          const evidenceReview = createMemo(() => {
            const p = evidenceProposal();
            return p ? current().reviews.find((r) => r.id === p.reviewId) : undefined;
          });
          const reviewed = () => sum(current().days, "reviewed");

          return (
            <section class={DASH_CLS} aria-label={t("knowledge.learningDashboardAria")}>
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
                    <MetricGrid
                      class="[&_dd]:text-base"
                      items={summaryTilesFor(current(), proposed().length)}
                    />
                  </section>
                </SettingsCard>
              </Show>
              <PendingProposalsCard
                view={current()}
                proposed={proposed()}
                busy={action.busy()}
                onReviewNow={({ kind, cases }) =>
                  projectCmd(
                    (base) => reviewLearningNow({ data: [{ ...base, kind, cases }] }),
                    t(
                      kind === "repo-audit"
                        ? "knowledge.learningRepoAuditRequestedNotice"
                        : "knowledge.learningReviewRequestedNotice",
                    ),
                  )
                }
                onDecide={onDecide}
                onShowEvidence={(id) => setField("evidenceProposalId", id)}
              />
              <Show when={current().projectId}>
                <RepoAuditCard
                  view={current()}
                  busy={action.busy()}
                  onAuditNow={() =>
                    projectCmd(
                      (base) => reviewLearningNow({ data: [{ ...base, kind: "repo-audit" }] }),
                      t("knowledge.learningRepoAuditRequestedNotice"),
                    )
                  }
                />
                <PolicyCard
                  view={current()}
                  busy={action.busy()}
                  onToggle={() => {
                    const v = current();
                    projectCmd((base) =>
                      saveLearning({
                        data: [{ ...base, expectedVersion: v.version, enabled: !v.enabled }],
                      }),
                    );
                  }}
                  onMethod={() => setField("methodOpen", true)}
                  onHistory={() =>
                    setUi((s) => {
                      s.focusedReviewId = undefined;
                      s.historyOpen = true;
                    })
                  }
                />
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
                  <MetricGrid class="[&_dd]:text-lg" items={qualityTilesFor(current())} />
                  <Show when={reviewed() > 0 && reviewed() < FEW_CASES}>
                    <p class={WORK_NOTE_CLASS} data-few-cases>
                      {formatCountPlural(
                        reviewed(),
                        "knowledge.learningFewCasesOne",
                        "knowledge.learningFewCasesOther",
                      )}
                    </p>
                  </Show>
                  <Show
                    when={
                      sum(current().days, "operations") === 0 &&
                      sum(current().days, "observed") === 0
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
                  open={ui.methodOpen}
                  title={t("knowledge.learningHowReviewsWork")}
                  subtitle={t("knowledge.learningMethodSubtitle")}
                  onClose={() => setField("methodOpen", false)}
                >
                  <p class={WORK_NOTE_CLASS}>{t("knowledge.learningMethodCadence")}</p>
                  <p class={WORK_NOTE_CLASS}>{t("knowledge.learningMethodAuthorityProject")}</p>
                </LearningInfoDialog>
                <ProposalEvidenceDialog
                  proposal={evidenceProposal()}
                  review={evidenceReview()}
                  onClose={() => setField("evidenceProposalId", undefined)}
                  onInspectSource={(reviewId, ref, kind) => {
                    setUi((s) => {
                      s.evidenceProposalId = undefined;
                      s.focusedReviewId = reviewId;
                      s.historyOpen = true;
                    });
                    const targetId = resolveInspectTargetId(current(), reviewId, ref, kind);
                    if (targetId) requestAnimationFrame(() => focusElementById(targetId, "center"));
                  }}
                />
                <LearningInfoDialog
                  open={ui.historyOpen}
                  title={t("knowledge.learningReviewHistoryTitle")}
                  subtitle={t("knowledge.learningReviewHistorySubtitle")}
                  wide
                  onClose={() => setField("historyOpen", false)}
                >
                  <LearningEvidenceDetails view={current()} selectedReviewId={ui.focusedReviewId} />
                </LearningInfoDialog>
              </Show>
            </section>
          );
        }}
      </Show>
    </div>
  );
}
