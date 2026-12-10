import { createSignal, For, Show } from "solid-js";
import { type EpicProposal, epicProposalInput } from "#domain/conversation";
import { epicProposalProblem } from "../../agents/conversations/client";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { AcceptanceCriteriaList, OutOfScopeList } from "./requirement-criteria";

const PROPOSAL_LABEL_CLASS = "epic-proposal-label mt-4 mb-0 text-xs text-ink-muted";

function insertStringAt(
  items: readonly string[],
  afterIndex?: number,
): { next: string[]; insertedIndex: number } {
  if (afterIndex === undefined || afterIndex < 0 || afterIndex >= items.length) {
    return { next: [...items, ""], insertedIndex: items.length };
  }
  const insertedIndex = afterIndex + 1;
  return {
    next: [...items.slice(0, insertedIndex), "", ...items.slice(insertedIndex)],
    insertedIndex,
  };
}

function moveStringItem(items: readonly string[], index: number, direction: -1 | 1): string[] {
  const target = index + direction;
  if (index < 0 || target < 0 || target >= items.length) return [...items];
  const next = [...items];
  const current = next[index];
  const swap = next[target];
  if (current === undefined || swap === undefined) return next;
  next[index] = swap;
  next[target] = current;
  return next;
}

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
  let outcomeEditor: DocumentEditorHandle | undefined;
  const memberEditors = new Map<string, DocumentEditorHandle>();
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
          <DocumentTitle
            class="ticket-draft-title workspace-heading-title w-auto max-[520px]:basis-full"
            label={t("tickets.epicTitleLabel")}
            placeholder={t("tickets.epicTitleLabel")}
            value={proposal().epic.title}
            onEnter={() => outcomeEditor?.element.focus()}
            onChange={(title) =>
              update({
                ...proposal(),
                epic: { ...proposal().epic, title },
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
        <p class={PROPOSAL_LABEL_CLASS}>{t("tickets.outcomeLabel")}</p>
        <DocumentEditor
          label={t("tickets.epicOutcomeAria")}
          value={proposal().epic.description}
          onHandle={(handle) => {
            outcomeEditor = handle;
          }}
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
                <DocumentTitle
                  class="ticket-inline-title"
                  label={t("tickets.epicProposalMemberTitleAria", { number: index() + 1 })}
                  placeholder={t("tickets.ticketTitleLabel")}
                  editable={!item().existingTicketId}
                  value={item().title}
                  onEnter={() => memberEditors.get(item().key)?.element.focus()}
                  onChange={(title) => member(item().key, { title })}
                />
                <Show
                  when={!item().existingTicketId}
                  fallback={<p class="muted">{item().description}</p>}
                >
                  <p class={PROPOSAL_LABEL_CLASS}>{t("tickets.descriptionLabel")}</p>
                  <DocumentEditor
                    label={t("tickets.epicProposalMemberDescAria", { number: index() + 1 })}
                    value={item().description}
                    onHandle={(handle) => {
                      memberEditors.set(item().key, handle);
                    }}
                    onChange={(description) => member(item().key, { description })}
                  />
                  <p class={PROPOSAL_LABEL_CLASS}>{t("tickets.outcomeLabel")}</p>
                  <DocumentEditor
                    label={t("tickets.epicProposalMemberOutcomeAria", { number: index() + 1 })}
                    value={item().requirement.summary}
                    onChange={(summary) =>
                      member(item().key, { requirement: { ...item().requirement, summary } })
                    }
                  />
                  <AcceptanceCriteriaList
                    editable={true}
                    items={item().requirement.acceptanceCriteria.map((value, criterionIndex) => ({
                      id: `${item().key}:ac:${criterionIndex}`,
                      text: value,
                    }))}
                    placeholder={t("tickets.epicProposalCriterionPlaceholder")}
                    ariaLabel={(criterionIndex) =>
                      t("tickets.epicProposalMemberCriterionAria", {
                        member: index() + 1,
                        criterion: criterionIndex + 1,
                      })
                    }
                    onChange={(criterionIndex, nextValue) =>
                      member(item().key, {
                        requirement: {
                          ...item().requirement,
                          acceptanceCriteria: item().requirement.acceptanceCriteria.map(
                            (value, i) => (i === criterionIndex ? nextValue : value),
                          ),
                        },
                      })
                    }
                    onAdd={(afterIndex) => {
                      const { next, insertedIndex } = insertStringAt(
                        item().requirement.acceptanceCriteria,
                        afterIndex,
                      );
                      member(item().key, {
                        requirement: { ...item().requirement, acceptanceCriteria: next },
                      });
                      return `${item().key}:ac:${insertedIndex}`;
                    }}
                    onRemove={(criterionIndex) => {
                      const next = item().requirement.acceptanceCriteria.filter(
                        (_, i) => i !== criterionIndex,
                      );
                      member(item().key, {
                        requirement: { ...item().requirement, acceptanceCriteria: next },
                      });
                      return next.length > 0
                        ? `${item().key}:ac:${Math.max(0, criterionIndex - 1)}`
                        : undefined;
                    }}
                    onMove={(criterionIndex, direction) =>
                      member(item().key, {
                        requirement: {
                          ...item().requirement,
                          acceptanceCriteria: moveStringItem(
                            item().requirement.acceptanceCriteria,
                            criterionIndex,
                            direction,
                          ),
                        },
                      })
                    }
                  />
                  <OutOfScopeList
                    editable={true}
                    items={item().requirement.nonGoals.map((value, nonGoalIndex) => ({
                      id: `${item().key}:ng:${nonGoalIndex}`,
                      text: value,
                    }))}
                    emptyText={t("tickets.noneSpecified")}
                    placeholder={t("tickets.epicProposalNonGoalPlaceholder")}
                    ariaLabel={(nonGoalIndex) =>
                      t("tickets.epicProposalMemberNonGoalAria", {
                        member: index() + 1,
                        nonGoal: nonGoalIndex + 1,
                      })
                    }
                    onChange={(nonGoalIndex, nextValue) =>
                      member(item().key, {
                        requirement: {
                          ...item().requirement,
                          nonGoals: item().requirement.nonGoals.map((value, i) =>
                            i === nonGoalIndex ? nextValue : value,
                          ),
                        },
                      })
                    }
                    onAdd={(afterIndex) => {
                      const { next, insertedIndex } = insertStringAt(
                        item().requirement.nonGoals,
                        afterIndex,
                      );
                      member(item().key, {
                        requirement: { ...item().requirement, nonGoals: next },
                      });
                      return `${item().key}:ng:${insertedIndex}`;
                    }}
                    onRemove={(nonGoalIndex) => {
                      const next = item().requirement.nonGoals.filter((_, i) => i !== nonGoalIndex);
                      member(item().key, {
                        requirement: { ...item().requirement, nonGoals: next },
                      });
                      return next.length > 0
                        ? `${item().key}:ng:${Math.max(0, nonGoalIndex - 1)}`
                        : undefined;
                    }}
                    onMove={(nonGoalIndex, direction) =>
                      member(item().key, {
                        requirement: {
                          ...item().requirement,
                          nonGoals: moveStringItem(
                            item().requirement.nonGoals,
                            nonGoalIndex,
                            direction,
                          ),
                        },
                      })
                    }
                  />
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
