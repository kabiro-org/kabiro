import { createSignal, Show } from "solid-js";
import type { LearningView } from "#conversation-domain/learning";
import { t } from "../i18n/client";
import { SettingsDialog } from "../ui/settings-dialog";

export type LearningDecision = (
  id: string,
  decision: "dismiss" | "create-ticket" | "apply",
  releasePrivate: boolean,
  editDigest?: string | null,
) => void;

export function LearningEditPreview(props: {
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
        <div class="work-edit-preview min-w-0 [&>button]:my-3">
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
                scope:
                  props.proposal.targetScope === "system"
                    ? t("knowledge.learningScopeFactoryWide")
                    : props.proposal.targetScope === "personal"
                      ? t("knowledge.learningScopePersonal")
                      : props.proposal.targetScope === "project"
                        ? t("knowledge.learningScopeProject")
                        : t("knowledge.learningScopeExact"),
                kind: edit().target.kind,
                field: edit().target.field,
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
              {props.proposal.comparisonState === "not-demonstrated"
                ? t("knowledge.learningComparisonNotDemonstrated")
                : props.proposal.comparisonState === "running"
                  ? t("knowledge.learningComparisonRunning")
                  : props.proposal.comparisonState === "unconfirmed"
                    ? t("knowledge.learningComparisonUnconfirmed")
                    : t("knowledge.learningComparisonNotBenchmarked")}
            </p>
            <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
              {edit().target.kind === "skill"
                ? t("knowledge.learningEditEffectSkill")
                : edit().target.kind === "knowledge"
                  ? t("knowledge.learningEditEffectKnowledge")
                  : t("knowledge.learningEditEffectInput")}
            </p>
            <Show when={needsRelease()}>
              <label class="work-edit-release my-3 flex items-start gap-2 font-sans text-sm font-normal leading-[var(--leading-body)] tracking-normal normal-case">
                <input
                  type="checkbox"
                  class="mt-1 size-4 min-h-0 flex-[0_0_1rem] p-0 accent-river-deep"
                  checked={release()}
                  onChange={(event) => setRelease(event.currentTarget.checked)}
                />
                {t("knowledge.learningShareExactEditCheckbox")}
              </label>
            </Show>
            <Show
              when={props.proposal.canApply}
              fallback={
                <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
                  {props.proposal.applyBlockedReason ?? t("knowledge.learningApplyBlockedDefault")}
                </p>
              }
            >
              <div class="control-actions">
                <button type="button" class="quiet-button" onClick={() => setOpen(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  class="primary-button"
                  type="button"
                  disabled={
                    props.busy || !props.proposal.editDigest || (needsRelease() && !release())
                  }
                  onClick={() => {
                    setOpen(false);
                    props.onDecide?.(
                      props.proposal.id,
                      "apply",
                      release(),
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
                <button type="button" class="quiet-button" onClick={() => setOpen(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  class="primary-button"
                  type="button"
                  disabled={
                    props.busy || !props.proposal.editDigest || (needsRelease() && !release())
                  }
                  onClick={() => {
                    setOpen(false);
                    props.onDecide?.(
                      props.proposal.id,
                      "create-ticket",
                      release(),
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
          </SettingsDialog>
        </div>
      )}
    </Show>
  );
}
