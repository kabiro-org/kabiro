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
} from "../../platform/server-functions/learning";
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
        label: t("knowledge.learningAuthorityViewOnly"),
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
  const [notice, setNotice] = createSignal("");
  let epoch = 0;
  let retry: { key: string; commandId: string } | undefined;

  onCleanup(() => {
    epoch++;
  });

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
    onSuccess: () => setActionError(""),
  });
  const view = query.data;
  const error = () => actionError() || query.error();

  createChangeEffect(
    target,
    () => {
      epoch++;
      setActionError("");
      setNotice("");
      setBusy(false);
      retry = undefined;
    },
    { defer: true },
  );

  function reload() {
    setActionError("");
    void query.reload();
  }

  async function command(
    key: string,
    run: (id: string) => Promise<unknown>,
    focus?: (result: unknown) => string | undefined,
    saved = t("knowledge.learningSaved"),
  ) {
    if (busy()) return;
    if (retry?.key !== key) retry = { key, commandId: crypto.randomUUID() };
    const generation = epoch;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const value = await run(retry.commandId);
      if (generation === epoch) {
        retry = undefined;
        setNotice(saved);
        const focusId = focus?.(value);
        await query.reload();
        if (generation === epoch && focusId) {
          requestAnimationFrame(() => {
            if (generation === epoch) {
              const element = document.getElementById(focusId);
              element?.scrollIntoView({ block: "nearest", behavior: "instant" });
              element?.focus({ preventScroll: true });
            }
          });
        }
      }
    } catch (cause) {
      if (generation === epoch)
        setActionError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("knowledge.learningCommandUnconfirmed"),
        );
    } finally {
      if (generation === epoch) setBusy(false);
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
        <p class="work-error leading-[var(--leading-body)] text-danger" role="alert">
          {error()}{" "}
          <button type="button" class="text-button" onClick={reload}>
            {t("knowledge.learningRefreshObservations")}
          </button>
        </p>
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
          <Show when={!error()}>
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
            busy={busy() || Boolean(error())}
            refreshBusy={busy() || query.loading()}
            onRefresh={reload}
            onOpenTicket={props.onOpenTicket}
            onToggle={() => {
              const projectId = activeProjectID();
              if (!projectId) return;
              const value = current();
              void command(`policy:${target()}:${value.version}:${!value.enabled}`, (id) =>
                serverCall(
                  saveLearning({
                    data: [
                      {
                        commandId: id,
                        projectId,
                        scope: personal() ? "personal" : "project",
                        expectedVersion: value.version,
                        enabled: !value.enabled,
                        automaticSkills: value.automaticSkills,
                      },
                    ],
                  }),
                ),
              );
            }}
            onAutomaticToggle={() => {
              const projectId = activeProjectID();
              if (!projectId) return;
              const value = current();
              void command(
                `automatic:${target()}:${value.version}:${!value.automaticSkills}`,
                (id) =>
                  serverCall(
                    saveLearning({
                      data: [
                        {
                          commandId: id,
                          projectId,
                          scope: personal() ? "personal" : "project",
                          expectedVersion: value.version,
                          enabled: value.enabled,
                          automaticSkills: !value.automaticSkills,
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
                `review-now:${target()}:${developerOnly}:${cases}`,
                (commandId) =>
                  serverCall(
                    reviewLearningNow({
                      data: [{ commandId, projectId, scope, developerOnly, cases }],
                    }),
                  ),
                undefined,
                t("knowledge.learningReviewRequestedNotice"),
              );
            }}
            onDecide={(id, decision, releasePrivate, editDigest) =>
              void command(
                `${id}:${decision}:${releasePrivate}:${editDigest ?? ""}`,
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
                (result) =>
                  result &&
                  typeof result === "object" &&
                  "applicationId" in result &&
                  typeof result.applicationId === "string"
                    ? `work-application-${result.applicationId}`
                    : undefined,
              )
            }
            onRollback={(id, revisionId) =>
              void command(
                `undo:${id}:${revisionId}`,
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
                () => `work-application-${id}`,
              )
            }
          />
        )}
      </Show>
    </div>
  );
}
