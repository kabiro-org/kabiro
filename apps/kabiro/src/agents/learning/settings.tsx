import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { SETTINGS_BODY_CLASS, SettingsCard } from "../../app/ui/settings-controls";
import { runRepositoryAudit } from "../../platform/server-functions/agents";
import { createSettingsAction } from "../../shared/settings-action";

export function LearningSettings(props: {
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const action = createSettingsAction();

  async function startAudit() {
    const projectId = props.project?.id;
    if (!projectId) return;
    const result = await action.run(() => runRepositoryAudit({ data: projectId }), {
      notice: t("knowledge.learningRepoAuditRequestedNotice"),
    });
    if (result.ok) props.onOpenTicket?.(result.value.ticketId, projectId);
  }

  return (
    <section
      class={`${SETTINGS_BODY_CLASS} grid gap-4`}
      aria-label={t("knowledge.learningRepoAuditTitle")}
    >
      <SettingsCard
        title={t("knowledge.learningRepoAuditTitle")}
        description={t("knowledge.learningRepoAuditDesc")}
      >
        <Show
          when={props.project}
          fallback={
            <p class="text-sm text-ink-muted">{t("knowledge.learningRepoAuditSelectProject")}</p>
          }
        >
          <div class="flex flex-wrap items-center gap-3">
            <Button variant="primary" disabled={action.busy()} onClick={() => void startAudit()}>
              {t("knowledge.learningRepoAuditNow")}
            </Button>
          </div>
        </Show>
        <Show when={action.error()}>
          {(err) => (
            <p class="mt-2 text-xs text-danger" role="alert">
              {err()}
            </p>
          )}
        </Show>
        <Show when={action.notice()}>
          {(notice) => (
            <p class="mt-2 text-xs text-ink-muted" role="status">
              {notice()}
            </p>
          )}
        </Show>
      </SettingsCard>
    </section>
  );
}
