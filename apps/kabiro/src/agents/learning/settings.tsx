import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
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
import { serverCall } from "../../platform/server-functions/result";
import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { LearningDashboard } from "./dashboard";

type InsightsScope = "project" | "personal" | "system";
type LearningTarget = {
  readonly scope: InsightsScope;
  readonly projectId: string | null;
};

export function LearningSettings(props: {
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const scopes = createMemo((): SettingsScopeOption<InsightsScope>[] => {
    const items: SettingsScopeOption<InsightsScope>[] = [];
    if (effectiveProjectID()) {
      items.push({ id: "project", label: t("knowledge.learningScopeTabProject") });
      items.push({ id: "personal", label: t("knowledge.learningScopeTabPersonal") });
    }
    if (props.systemManager || !effectiveProjectID()) {
      items.push({ id: "system", label: t("knowledge.learningScopeTabSystem") });
    }
    return items;
  });

  const authorityBadge = () => {
    const current = view();
    if (selectedScope() === "system") {
      return {
        label: t("knowledge.learningScopeTabSystem"),
        tone: "system" as const,
        detail: t("knowledge.learningAuthoritySystemDetail"),
      };
    }
    if (personal()) {
      return {
        label: t("knowledge.learningAuthorityPrivateLabel"),
        tone: "personal" as const,
        detail: t("knowledge.learningAuthorityPrivateDetail"),
      };
    }
    if (!current) {
      return {
        label: t("common.loading"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityLoadingDetail"),
      };
    }
    if (!current.canManage) {
      return {
        label: t("common.viewOnly"),
        tone: "readonly" as const,
        detail: t("knowledge.learningAuthorityViewOnlyDetail"),
      };
    }
    return {
      label: t("knowledge.learningAuthorityManagingProject"),
      tone: "project" as const,
      detail: t("knowledge.learningAuthorityManagingDetail"),
    };
  };

  const [selectedScope, setSelectedScope] = createSignal<InsightsScope>(
    untrack(() => (effectiveProjectID() ? "project" : "system")),
  );
  createChangeEffect(
    () => scopes().map((item) => item.id),
    (available) => {
      if (!available.includes(untrack(selectedScope))) {
        setSelectedScope(available[0] ?? "system");
      }
    },
  );

  const personal = () => selectedScope() === "personal";
  const activeProjectID = () => (selectedScope() === "system" ? undefined : effectiveProjectID());
  const target = () => `${activeProjectID() ?? "kabiro"}:${personal()}`;
  const queryTarget = createMemo<LearningTarget>(() => ({
    scope: selectedScope(),
    projectId: activeProjectID() ?? null,
  }));

  const [busy, setBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [dismissedQueryError, setDismissedQueryError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  let scopeAbort = new AbortController();

  onCleanup(() => scopeAbort.abort());

  const query = createLiveQuery<LearningView, LearningTarget>({
    scope: queryTarget,
    readSource: () => null,
    staleCacheKey: (current) => `learning:${current.scope}:${current.projectId ?? "global"}`,
    fetch: (current, signal) =>
      serverCall(
        getLearning({
          data: [current.projectId, current.scope === "personal"],
          ...(signal ? { signal } : {}),
        }),
      ),
    fallbackError: t("knowledge.learningLoadFailed"),
    formatError: (cause) =>
      cause instanceof APIRequestError
        ? plainErrorMessage(cause.message)
        : t("knowledge.learningLoadFailed"),
    onSuccess: () => {
      setActionError("");
      setDismissedQueryError("");
    },
  });
  const view = query.data;
  const visibleQueryError = () => {
    const current = query.error();
    return current && current !== dismissedQueryError() ? current : "";
  };
  const error = () => actionError() || visibleQueryError();

  createChangeEffect(
    target,
    () => {
      scopeAbort.abort();
      scopeAbort = new AbortController();
      setActionError("");
      setDismissedQueryError("");
      setNotice("");
      setBusy(false);
    },
    { defer: true },
  );

  function reload() {
    setActionError("");
    setDismissedQueryError("");
    void query.reload();
  }

  function dismissError() {
    if (actionError()) setActionError("");
    else if (query.error()) setDismissedQueryError(query.error());
  }

  async function command(
    run: (commandId: string) => Promise<unknown>,
    options?: { focus?: (result: unknown) => string | undefined; saved?: string },
  ) {
    if (busy()) return;
    const { signal } = scopeAbort;
    setBusy(true);
    setActionError("");
    setDismissedQueryError("");
    setNotice("");
    try {
      const value = await run(crypto.randomUUID());
      if (signal.aborted) return;
      setNotice(options?.saved ?? t("common.saved"));
      const focusId = options?.focus?.(value);
      await query.reload();
      if (signal.aborted || !focusId) return;
      const element = document.getElementById(focusId);
      element?.scrollIntoView({ block: "nearest", behavior: "instant" });
      element?.focus({ preventScroll: true });
    } catch (cause) {
      if (!signal.aborted)
        setActionError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("knowledge.learningCommandUnconfirmed"),
        );
    } finally {
      if (!signal.aborted) setBusy(false);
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
            onChange={(next) => setSelectedScope(next)}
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
              <button type="button" class="text-button" onClick={dismissError}>
                {t("common.dismiss")}
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={notice()}>
        <p
          class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
          role="status"
        >
          {notice()}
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
            busy={busy()}
            refreshBusy={busy() || query.loading()}
            onRefresh={reload}
            onOpenTicket={props.onOpenTicket}
            onToggle={() => {
              const projectId = activeProjectID();
              if (!projectId) return;
              const value = current();
              void command((commandId) =>
                serverCall(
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
                ),
              );
            }}
            onReviewNow={({ developerOnly, cases }) => {
              const projectId = activeProjectID();
              if (!projectId) return;
              const scope = personal() ? "personal" : "project";
              void command(
                (commandId) =>
                  serverCall(
                    reviewLearningNow({
                      data: [{ commandId, projectId, scope, developerOnly, cases }],
                    }),
                  ),
                { saved: t("knowledge.learningReviewRequestedNotice") },
              );
            }}
            onDecide={(id, decision, releasePrivate, editDigest) =>
              void command(
                (commandId) =>
                  serverCall(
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
                  ),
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
                  serverCall(
                    rollbackLearning({
                      data: [
                        {
                          commandId,
                          applicationId: id,
                          expectedRevisionId: revisionId,
                        },
                      ],
                    }),
                  ),
                { focus: () => `work-application-${id}` },
              )
            }
          />
        )}
      </Show>
    </div>
  );
}
