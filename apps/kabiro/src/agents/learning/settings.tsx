import { createMemo, createSignal, Show, untrack } from "solid-js";
import type { LearningView } from "#domain/learning";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  SettingsAuthorityBadge,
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
import { LearningDashboard } from "./dashboard";
import { focusElementById, WORK_NOTE_CLASS } from "./learning-proposals";

type InsightsScope = "project" | "personal" | "system";
type LearningTarget = { readonly scope: InsightsScope; readonly projectId: string | null };

export function LearningSettings(props: {
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const scopes = createMemo((): SettingsScopeOption<InsightsScope>[] => [
    ...(effectiveProjectID()
      ? [
          { id: "project" as const, label: t("knowledge.learningScopeTabProject") },
          { id: "personal" as const, label: t("knowledge.learningScopeTabPersonal") },
        ]
      : []),
    ...(props.systemManager || !effectiveProjectID()
      ? [{ id: "system" as const, label: t("knowledge.learningScopeTabSystem") }]
      : []),
  ]);

  const [selectedScope, setSelectedScope] = createSignal<InsightsScope>(
    untrack(() => (effectiveProjectID() ? "project" : "system")),
  );
  createChangeEffect(
    () => scopes().map((item) => item.id),
    (available) => {
      if (!available.includes(untrack(selectedScope))) setSelectedScope(available[0] ?? "system");
    },
  );

  const personal = () => selectedScope() === "personal";
  const activeProjectID = () => (selectedScope() === "system" ? undefined : effectiveProjectID());
  const queryTarget = createMemo<LearningTarget>(() => ({
    scope: selectedScope(),
    projectId: activeProjectID() ?? null,
  }));

  const action = createSettingsAction({
    fallbackError: t("knowledge.learningCommandUnconfirmed"),
  });
  const [dismissedQueryError, setDismissedQueryError] = createSignal("");
  let scopeGen = 0;

  const query = createLiveQuery<LearningView, LearningTarget>({
    scope: queryTarget,
    readSource: () => null,
    staleCacheKey: (current) => `learning:${current.scope}:${current.projectId ?? "global"}`,
    fetch: (current, signal) =>
      getLearning({
        data: [current.projectId, current.scope === "personal"],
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
  const error = () =>
    action.error() ||
    (query.error() && query.error() !== dismissedQueryError() ? query.error() : "");

  const authorityBadge = () => {
    const current = view();
    if (selectedScope() === "system")
      return {
        label: t("knowledge.learningScopeTabSystem"),
        tone: "system" as const,
        detail: t("knowledge.learningAuthoritySystemDetail"),
      };
    if (personal())
      return {
        label: t("knowledge.learningAuthorityPrivateLabel"),
        tone: "personal" as const,
        detail: t("knowledge.learningAuthorityPrivateDetail"),
      };
    if (!current)
      return {
        label: t("common.loading"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityLoadingDetail"),
      };
    if (!current.canManage)
      return {
        label: t("common.viewOnly"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityViewOnlyDetail"),
      };
    return {
      label: t("knowledge.learningAuthorityManagingProject"),
      tone: "project" as const,
      detail: t("knowledge.learningAuthorityManagingDetail"),
    };
  };

  createChangeEffect(
    () => `${activeProjectID() ?? "kabiro"}:${personal()}`,
    () => {
      scopeGen += 1;
      action.reset();
      setDismissedQueryError("");
    },
    { defer: true },
  );

  function reload() {
    action.clearError();
    setDismissedQueryError("");
    void query.reload();
  }

  async function command(
    run: (commandId: string) => Promise<unknown>,
    options?: { focus?: (result: unknown) => string | undefined; saved?: string },
  ) {
    const gen = scopeGen;
    setDismissedQueryError("");
    const result = await action.run(
      async () => {
        const value = await run(crypto.randomUUID());
        if (gen !== scopeGen) return value;
        await query.reload();
        return value;
      },
      {
        notice: options?.saved ?? t("common.saved"),
        isCurrent: () => gen === scopeGen,
      },
    );
    if (result.ok && gen === scopeGen && !action.disposed()) {
      const focusId = options?.focus?.(result.value);
      if (focusId) focusElementById(focusId, "nearest");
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
            onChange={setSelectedScope}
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
            <Show when={Boolean(action.error()) || Boolean(view())}>
              <button
                type="button"
                class="text-button"
                onClick={() =>
                  action.error() ? action.clearError() : setDismissedQueryError(query.error())
                }
              >
                {t("common.dismiss")}
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={action.notice()}>
        <p class={WORK_NOTE_CLASS} role="status">
          {action.notice()}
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
        {(current) => (
          <LearningDashboard
            view={current()}
            busy={action.busy()}
            refreshBusy={action.busy() || query.loading()}
            onRefresh={reload}
            onOpenTicket={props.onOpenTicket}
            onToggle={() => {
              const projectId = activeProjectID();
              if (!projectId) return;
              const value = current();
              void command((commandId) =>
                saveLearning({
                  data: [
                    {
                      commandId,
                      projectId,
                      scope: personal() ? "personal" : "project",
                      expectedVersion: value.version,
                      enabled: !value.enabled,
                    },
                  ],
                }),
              );
            }}
            onReviewNow={({ developerOnly, cases }) => {
              const projectId = activeProjectID();
              if (!projectId) return;
              void command(
                (commandId) =>
                  reviewLearningNow({
                    data: [
                      {
                        commandId,
                        projectId,
                        scope: personal() ? "personal" : "project",
                        developerOnly,
                        cases,
                      },
                    ],
                  }),
                { saved: t("knowledge.learningReviewRequestedNotice") },
              );
            }}
            onDecide={(id, decision, releasePrivate, editDigest) =>
              void command(
                (commandId) =>
                  decideLearning({
                    data: [
                      {
                        commandId,
                        proposalId: id,
                        decision,
                        releasePrivate,
                        editDigest: editDigest ?? null,
                      },
                    ],
                  }),
                {
                  focus: (result) =>
                    result &&
                    typeof result === "object" &&
                    "applicationId" in result &&
                    typeof result.applicationId === "string"
                      ? `work-application-${result.applicationId}`
                      : undefined,
                },
              )
            }
            onRollback={(id, revisionId) =>
              void command(
                (commandId) =>
                  rollbackLearning({
                    data: [{ commandId, applicationId: id, expectedRevisionId: revisionId }],
                  }),
                { focus: () => `work-application-${id}` },
              )
            }
          />
        )}
      </Show>
    </div>
  );
}
