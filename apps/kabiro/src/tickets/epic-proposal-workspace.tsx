import { createSignal, For, Show } from "solid-js";
import { type EpicProposal, epicProposalInput } from "#domain/conversation/epic-proposal";
import { MarkdownEditor } from "../editor/markdown-editor";
import { t } from "../i18n/client";
import { epicProposalProblem } from "../proposal-problems";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { WorkspaceActionBar } from "../ui/workspace-actions";

export function EpicProposalWorkspace(props: {
  initial: EpicProposal;
  storageKey: string;
  pending: boolean;
  onConfirm(proposal: EpicProposal): Promise<boolean>;
}) {
  let initial = props.initial;
  try {
    const saved = epicProposalInput.safeParse(
      JSON.parse(localStorage.getItem(props.storageKey) ?? "null"),
    );
    if (saved.success) initial = saved.data;
  } catch {
    /* Keep the server proposal. */
  }
  const [proposal, setProposal] = createSignal(initial);
  const [error, setError] = createSignal("");
  function update(value: EpicProposal) {
    setProposal(value);
    try {
      localStorage.setItem(props.storageKey, JSON.stringify(value));
    } catch {
      /* The open draft remains editable. */
    }
  }
  function member(key: string, patch: Partial<EpicProposal["members"][number]>) {
    update({
      ...proposal(),
      members: proposal().members.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    });
  }
  async function confirm() {
    const parsed = epicProposalInput.safeParse(proposal());
    if (!parsed.success) {
      setError(epicProposalProblem(proposal(), parsed.error.issues[0]?.message));
      return;
    }
    setError("");
    if (await props.onConfirm(parsed.data)) {
      try {
        localStorage.removeItem(props.storageKey);
      } catch {
        /* Confirmation is already persisted. */
      }
    }
  }
  return (
    <section
      class="ticket-workspace epic-proposal-workspace col-span-full flex min-h-0 min-w-0 flex-1 flex-col overflow-auto [&_textarea]:min-h-8 [&_textarea]:w-full [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:shadow-none [&_textarea]:[field-sizing:content] pointer-coarse:[&_textarea]:min-h-[var(--touch-target)] [&_.document-floating-control]:absolute [&_.markdown-editor]:my-2 [&_.markdown-editor]:flex-none [&_.source-editor]:min-h-8 [&_.visual-editor]:min-h-8"
      aria-label={t("tickets.epicProposalAria")}
    >
      <div class="ticket-document relative mx-auto block w-[min(var(--document-width),100%)] px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4">
        <h2 class="sr-only">{t("tickets.epicProposalHeading")}</h2>
        <header class="ticket-status-row workspace-heading min-h-[var(--control-height)] [&>.ticket-document-notice]:mt-2">
          <textarea
            class="ticket-draft-title workspace-heading-title m-0 block min-h-[var(--control-height)] w-auto resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-1 font-sans text-xl font-medium leading-[var(--leading-label)] text-ink [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:basis-full"
            rows={1}
            aria-label={t("tickets.epicTitleLabel")}
            placeholder={t("tickets.epicTitleLabel")}
            value={proposal().epic.title}
            onInput={(event) =>
              update({
                ...proposal(),
                epic: { ...proposal().epic, title: event.currentTarget.value },
              })
            }
          />
          <WorkspaceActionBar label={t("tickets.epicActionsAria")} class="ticket-header-actions">
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              disabled={props.pending}
              onClick={() => void confirm()}
            >
              {t("tickets.epicProposalConfirm")}
            </button>
          </WorkspaceActionBar>
          <span class="ticket-status-context workspace-heading-meta mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-[var(--leading-label)] text-ink-muted">
            {t("tickets.epicProposalHeading")}
          </span>
          <Show when={error()}>
            <p class="inline-error workspace-heading-meta" role="alert">
              {error()}
            </p>
          </Show>
        </header>
        <p class="epic-proposal-label mt-4 mb-0 text-xs text-ink-muted">
          {t("tickets.outcomeLabel")}
        </p>
        <MarkdownEditor
          label={t("tickets.epicOutcomeAria")}
          value={proposal().epic.description}
          onChange={(description) =>
            update({ ...proposal(), epic: { ...proposal().epic, description } })
          }
        />
        <div class="epic-proposal-members mt-4 grid gap-4">
          <For each={proposal().members} keyed={(item) => item.key}>
            {(item, index) => (
              <section class="epic-proposal-member border-t border-line-subtle pt-3">
                <header class="flex gap-2 text-sm text-ink-muted">
                  <span>{index() + 1}</span>
                  <Show when={item().existingTicketId}>
                    <small>{t("tickets.epicProposalExistingTicket")}</small>
                  </Show>
                </header>
                <textarea
                  class="ticket-inline-title -mx-1 block min-h-8 min-w-0 px-1 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]"
                  rows={1}
                  aria-label={t("tickets.epicProposalMemberTitleAria", { number: index() + 1 })}
                  placeholder={t("tickets.ticketTitleLabel")}
                  readonly={Boolean(item().existingTicketId)}
                  value={item().title}
                  onInput={(event) => member(item().key, { title: event.currentTarget.value })}
                />
                <Show
                  when={!item().existingTicketId}
                  fallback={<p class="muted">{item().description}</p>}
                >
                  <p class="epic-proposal-label mt-4 mb-0 text-xs text-ink-muted">
                    {t("tickets.descriptionLabel")}
                  </p>
                  <MarkdownEditor
                    label={t("tickets.epicProposalMemberDescAria", { number: index() + 1 })}
                    value={item().description}
                    onChange={(description) => member(item().key, { description })}
                  />
                  <p class="epic-proposal-label mt-4 mb-0 text-xs text-ink-muted">
                    {t("tickets.outcomeLabel")}
                  </p>
                  <MarkdownEditor
                    label={t("tickets.epicProposalMemberOutcomeAria", { number: index() + 1 })}
                    value={item().requirement.summary}
                    onChange={(summary) =>
                      member(item().key, { requirement: { ...item().requirement, summary } })
                    }
                  />
                  <h3 class="mt-4 mb-2 font-sans text-sm font-medium leading-[var(--leading-label)]">
                    {t("tickets.acceptanceCriteria")}
                  </h3>
                  <For each={item().requirement.acceptanceCriteria.map((_, i) => i)}>
                    {(criterionIndex) => (
                      <div class="specification-list-item grid min-w-0 grid-cols-[var(--space-5)_minmax(0,1fr)] items-start gap-2 [.specification-list-item+&]:border-t [.specification-list-item+&]:border-line-subtle [.specification-list-item+&]:pt-1.5">
                        <span class="requirement-marker py-1 text-center text-xs leading-[calc(var(--text-md)*var(--leading-body))] text-ink-muted">
                          ·
                        </span>
                        <textarea
                          class="specification-rich-text -mx-1.5 min-h-6 px-1.5 py-1 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                          rows={1}
                          aria-label={t("tickets.epicProposalMemberCriterionAria", {
                            member: index() + 1,
                            criterion: criterionIndex + 1,
                          })}
                          placeholder={t("tickets.epicProposalCriterionPlaceholder")}
                          value={item().requirement.acceptanceCriteria[criterionIndex] ?? ""}
                          onInput={(event) =>
                            member(item().key, {
                              requirement: {
                                ...item().requirement,
                                acceptanceCriteria: item().requirement.acceptanceCriteria.map(
                                  (value, i) =>
                                    i === criterionIndex ? event.currentTarget.value : value,
                                ),
                              },
                            })
                          }
                        />
                      </div>
                    )}
                  </For>
                  <h3 class="mt-4 mb-2 font-sans text-sm font-medium leading-[var(--leading-label)]">
                    {t("tickets.outOfScope")}
                  </h3>
                  <For
                    each={item().requirement.nonGoals.map((_, i) => i)}
                    fallback={<p class="muted">{t("tickets.noneSpecified")}</p>}
                  >
                    {(nonGoalIndex) => (
                      <div class="specification-list-item grid min-w-0 grid-cols-[var(--space-5)_minmax(0,1fr)] items-start gap-2 [.specification-list-item+&]:border-t [.specification-list-item+&]:border-line-subtle [.specification-list-item+&]:pt-1.5">
                        <span
                          class="requirement-marker py-1 text-center text-xs leading-[calc(var(--text-md)*var(--leading-body))] text-ink-muted"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <textarea
                          class="specification-rich-text -mx-1.5 min-h-6 px-1.5 py-1 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                          rows={1}
                          aria-label={t("tickets.epicProposalMemberNonGoalAria", {
                            member: index() + 1,
                            nonGoal: nonGoalIndex + 1,
                          })}
                          placeholder={t("tickets.epicProposalNonGoalPlaceholder")}
                          value={item().requirement.nonGoals[nonGoalIndex] ?? ""}
                          onInput={(event) =>
                            member(item().key, {
                              requirement: {
                                ...item().requirement,
                                nonGoals: item().requirement.nonGoals.map((value, i) =>
                                  i === nonGoalIndex ? event.currentTarget.value : value,
                                ),
                              },
                            })
                          }
                        />
                      </div>
                    )}
                  </For>
                </Show>
                <Show when={item().dependsOn.length}>
                  <p class="epic-dependencies text-sm text-ink-muted">
                    {t("tickets.epicProposalAfter", {
                      items: item()
                        .dependsOn.map(
                          (key) =>
                            proposal().members.find((candidate) => candidate.key === key)?.title ??
                            key,
                        )
                        .join(", "),
                    })}
                  </p>
                </Show>
                <Collapsible>
                  <CollapsibleTrigger class="text-sm text-ink-muted">
                    {t("tickets.epicProposalDependsOn")}
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <For
                      each={proposal().members.filter((candidate) => candidate.key !== item().key)}
                      keyed={(candidate) => candidate.key}
                    >
                      {(candidate) => (
                        <label class="epic-dependency-choice flex items-center gap-2 p-1 pointer-coarse:min-h-[var(--touch-target)]">
                          <Checkbox
                            checked={item().dependsOn.includes(candidate().key)}
                            onCheckedChange={(checked) =>
                              member(item().key, {
                                dependsOn:
                                  checked === true
                                    ? [...item().dependsOn, candidate().key]
                                    : item().dependsOn.filter((key) => key !== candidate().key),
                              })
                            }
                          />
                          {candidate().title}
                        </label>
                      )}
                    </For>
                  </CollapsiblePanel>
                </Collapsible>
              </section>
            )}
          </For>
        </div>
      </div>
    </section>
  );
}
