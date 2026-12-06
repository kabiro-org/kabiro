import { diffWords } from "diff";
import { createMemo, For, Show } from "solid-js";
import { type ProjectAgentRevision, slugifyAgentName } from "#domain/project/agents";
import { formatTime, t } from "../i18n/client";
import { Input, Textarea } from "../ui/input";
import { AgentOrb } from "./agent-orb";

export function AgentRevisionHistoryPanel(props: {
  revisions: readonly ProjectAgentRevision[];
  draftInstructions: string;
  diffVersion: number | null;
  onDiffVersionChange: (version: number | null) => void;
  onRestore: (revision: ProjectAgentRevision) => void;
  onClose: () => void;
}) {
  return (
    <div class="grid gap-1 border-y border-line-subtle py-2.5">
      <div class="flex items-center justify-between pb-1">
        <span class="text-xs font-semibold text-ink">{t("desktop.agentsRevisionsHeading")}</span>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
          aria-label="Close prompt history"
          onClick={props.onClose}
        >
          ×
        </button>
      </div>
      <div class="divide-y divide-line-subtle">
        <For each={props.revisions.slice().reverse().slice(0, 6)}>
          {(rev) => {
            const prevRev = () => {
              const idx = props.revisions.findIndex((r) => r.version === rev.version);
              return idx > 0 ? props.revisions[idx - 1] : undefined;
            };
            const diffMeta = createMemo(() => {
              if (rev.instructions !== props.draftInstructions) {
                return {
                  label: t("desktop.agentsRevisionsDiffVsDraft", { version: rev.version }),
                  parts: diffWords(rev.instructions, props.draftInstructions),
                };
              }
              const prior = prevRev();
              if (prior && prior.instructions !== rev.instructions) {
                return {
                  label: t("desktop.agentsRevisionsDiffVsPrev", {
                    from: prior.version,
                    to: rev.version,
                  }),
                  parts: diffWords(prior.instructions, rev.instructions),
                };
              }
              return null;
            });
            const isShowingDiff = () => props.diffVersion === rev.version;

            return (
              <div class="grid gap-1.5 py-2 text-xs">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono text-[11px] font-semibold text-ink">
                    v{rev.version} · {formatTime(rev.savedAt)}
                    <Show when={rev.evalTotal && rev.evalTotal > 0}>
                      <span class="ml-1.5 font-normal text-ink-muted">
                        ({rev.evalPassed ?? 0}/{rev.evalTotal})
                      </span>
                    </Show>
                  </span>
                  <div class="flex items-center gap-2">
                    <Show when={Boolean(diffMeta())}>
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink"
                        onClick={() =>
                          props.onDiffVersionChange(isShowingDiff() ? null : rev.version)
                        }
                      >
                        {isShowingDiff()
                          ? t("desktop.agentsRevisionsDiffHide")
                          : t("desktop.agentsRevisionsDiffShow")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
                      onClick={() => props.onRestore(rev)}
                    >
                      {t("desktop.agentsRevisionsRestore")}
                    </button>
                  </div>
                </div>
                <Show when={isShowingDiff() && diffMeta()}>
                  {(meta) => (
                    <div class="grid gap-1 pt-0.5">
                      <span class="font-mono text-[10.5px] text-ink-faint">{meta().label}</span>
                      <div class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-2.5 py-2 font-sans text-xs leading-relaxed text-ink-soft">
                        <For each={meta().parts}>
                          {(part) => (
                            <Show
                              when={part.added || part.removed}
                              fallback={<span>{part.value}</span>}
                            >
                              <span
                                data-diff-kind={part.added ? "add" : "del"}
                                class="rounded-[2px] px-0.5 data-[diff-kind=add]:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] data-[diff-kind=add]:text-ink data-[diff-kind=del]:bg-[color-mix(in_srgb,var(--color-danger)_16%,transparent)] data-[diff-kind=del]:text-ink-muted data-[diff-kind=del]:line-through"
                              >
                                {part.value}
                              </span>
                            </Show>
                          )}
                        </For>
                      </div>
                    </div>
                  )}
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}

export function AgentIdentityPromptSection(props: {
  name: string;
  description: string;
  instructions: string;
  isPublished: boolean;
  revisions: readonly ProjectAgentRevision[];
  historyOpen: boolean;
  diffVersion: number | null;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onInstructionsChange: (value: string) => void;
  onSaveMilestone: () => void;
  onToggleHistory: () => void;
  onCloseHistory: () => void;
  onDiffVersionChange: (version: number | null) => void;
  onRestoreRevision: (rev: ProjectAgentRevision) => void;
}) {
  return (
    <>
      <div class="flex items-start gap-3.5">
        <AgentOrb
          seed={slugifyAgentName(props.name)}
          size={40}
          status={props.isPublished ? "published" : "draft"}
          class="mt-1"
        />
        <div class="grid min-w-0 flex-1 gap-0.5">
          <Input
            type="text"
            class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! font-sans text-2xl font-semibold tracking-tight text-ink shadow-none! focus:bg-card! focus:px-2! focus:outline-none focus:ring-1 focus:ring-line-accent"
            aria-label={t("desktop.agentsFieldName")}
            value={props.name}
            onValueChange={props.onNameChange}
          />
          <Input
            type="text"
            class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! text-sm text-ink-muted shadow-none! focus:bg-card! focus:px-2! focus:text-ink focus:outline-none focus:ring-1 focus:ring-line-accent"
            aria-label={t("desktop.agentsFieldDescription")}
            placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
            value={props.description}
            onValueChange={props.onDescriptionChange}
          />
        </div>
      </div>

      <section class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <label
            for="agent-instructions-input"
            class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
          >
            {t("desktop.agentsFieldInstructions")}
          </label>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-card hover:text-ink"
              onClick={props.onSaveMilestone}
            >
              {t("desktop.agentsSaveMilestone")}
            </button>
            <Show when={props.revisions.length > 0}>
              <button
                type="button"
                class="cursor-pointer rounded-sm border border-line-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-ink-soft hover:border-line-accent hover:text-ink"
                onClick={props.onToggleHistory}
              >
                v{props.revisions.at(-1)?.version ?? 1} · {t("desktop.agentsRevisionsHeading")}
              </button>
            </Show>
          </div>
        </div>

        <Textarea
          id="agent-instructions-input"
          rows={11}
          class="min-h-[240px] w-full resize-y rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none"
          placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
          value={props.instructions}
          onInput={(e) => props.onInstructionsChange(e.currentTarget.value)}
        />

        <Show when={props.historyOpen && props.revisions.length > 0}>
          <AgentRevisionHistoryPanel
            revisions={props.revisions}
            draftInstructions={props.instructions}
            diffVersion={props.diffVersion}
            onDiffVersionChange={props.onDiffVersionChange}
            onClose={props.onCloseHistory}
            onRestore={props.onRestoreRevision}
          />
        </Show>
      </section>
    </>
  );
}
