import { createSignal, For, Show, untrack } from "solid-js";
import { type EpicProposal, epicProposalInput } from "#domain/conversation";
import { epicProposalProblem } from "../../agents/conversations/client";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { createVersionedDraft, removeLocalDraft } from "../document-draft";
import {
  type DocumentEditor as DocumentEditorHandle,
  localizedDocumentBlocks,
} from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { readLocalDraft, writeLocalDraft } from "../local-draft";
import { formatRequirementMarkdown, parseRequirementMarkdown } from "./ticket-workspace-draft";

const PROPOSAL_LABEL_CLASS = "epic-proposal-label mt-4 mb-0 text-xs text-ink-muted";

type EpicProposalWorkspaceProps = {
  windowChrome?: StudioWindowChrome | undefined;
  initial: EpicProposal;
  storageKey: string;
  pending: boolean;
  onConfirm(proposal: EpicProposal): Promise<boolean>;
};

export function EpicProposalWorkspace(props: EpicProposalWorkspaceProps) {
  return (
    <Show when={props.storageKey} keyed>
      {(_key) => <EpicProposalWorkspaceBody {...props} />}
    </Show>
  );
}

function EpicProposalWorkspaceBody(props: EpicProposalWorkspaceProps) {
  const initial = untrack(
    () =>
      readLocalDraft(props.storageKey, (raw) => {
        const saved = epicProposalInput.safeParse(raw);
        return saved.success ? saved.data : undefined;
      }) ?? props.initial,
  );
  const draftState = createVersionedDraft<EpicProposal, string, boolean>({
    activeKey: () => props.storageKey,
    initialValue: initial,
    initialBase: untrack(() => props.storageKey),
    persistLocal: (key, val) => writeLocalDraft(key, val),
    validate: (val) => {
      const parsed = epicProposalInput.safeParse(val);
      return parsed.success ? undefined : epicProposalProblem(val, parsed.error.issues[0]?.message);
    },
    save: (val) => props.onConfirm(epicProposalInput.parse(val)),
    onSaved: (ok, { key }) => {
      if (ok) removeLocalDraft(key);
    },
  });
  const proposal = draftState.value;
  const [requirementDrafts, setRequirementDrafts] = createSignal<Record<string, string>>(
    Object.fromEntries(
      initial.members.map((item) => [item.key, formatRequirementMarkdown(item.requirement)]),
    ),
  );
  let outcomeEditor: DocumentEditorHandle | undefined;
  const memberEditors = new Map<string, DocumentEditorHandle>();
  const update = (value: EpicProposal) => draftState.setValue(value);
  const member = (key: string, patch: Partial<EpicProposal["members"][number]>) =>
    update({
      ...proposal(),
      members: proposal().members.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    });

  return (
    <section
      class="ticket-workspace epic-proposal-workspace col-span-full flex h-full min-h-0 min-w-0 flex-1 flex-col bg-transparent [&_textarea]:min-h-8 [&_textarea]:w-full [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:shadow-none [&_textarea]:[field-sizing:content] pointer-coarse:[&_textarea]:min-h-[var(--touch-target)] [&_.document-floating-control]:absolute [&_.markdown-editor]:my-2 [&_.markdown-editor]:flex-none [&_.source-editor]:min-h-8 [&_.visual-editor]:min-h-8"
      aria-label={t("tickets.epicProposalAria")}
    >
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <span
              class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
              aria-hidden="true"
            >
              <Icon name="epic" />
            </span>
            <strong class="desktop-pane-title min-w-0 truncate text-sm font-semibold text-ink">
              {proposal().epic.title.trim() || t("tickets.epicProposalHeading")}
            </strong>
          </span>
        }
        actions={
          <Button
            variant="primary"
            size="xs"
            class="h-7 min-h-7 px-2.5 text-xs whitespace-nowrap"
            disabled={props.pending || draftState.saving()}
            onClick={() => void draftState.save()}
          >
            {t("tickets.epicProposalConfirm")}
          </Button>
        }
        windowControls={
          <WindowControlCluster
            hasActions
            onSwap={props.windowChrome?.onSwap}
            onClose={props.windowChrome?.onClose}
            closeLabel={props.windowChrome?.closeLabel}
          />
        }
      />
      <div class="min-h-0 flex-1 overflow-auto">
        <div class="ticket-document relative mx-auto block w-[min(var(--document-width),100%)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4">
          <h2 class="sr-only">{t("tickets.epicProposalHeading")}</h2>
          <header class="ticket-status-row mb-3 grid gap-1.5 border-b border-line-subtle pb-4">
            <DocumentTitle
              class="ticket-draft-title w-full"
              label={t("tickets.epicTitleLabel")}
              placeholder={t("tickets.epicTitleLabel")}
              editable={!props.pending && !draftState.saving()}
              value={proposal().epic.title}
              onEnter={() => outcomeEditor?.element.focus()}
              onChange={(title) => update({ ...proposal(), epic: { ...proposal().epic, title } })}
            />
            <span class="ticket-status-context text-xs leading-[var(--leading-label)] text-ink-muted">
              {t("tickets.epicProposalHeading")}
            </span>
            <Show when={draftState.error()}>
              <p class="inline-error m-0" role="alert">
                {draftState.error()}
              </p>
            </Show>
          </header>
          <p class={PROPOSAL_LABEL_CLASS}>{t("common.outcome")}</p>
          <DocumentEditor
            label={t("tickets.epicOutcomeAria")}
            editable={!props.pending && !draftState.saving()}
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
              {(item, index) => {
                const locked = () => props.pending || draftState.saving();
                const wouldCycle = (candidateKey: string) => {
                  const byKey = new Map(proposal().members.map((m) => [m.key, m.dependsOn]));
                  const stack = [candidateKey];
                  const seen = new Set<string>();
                  while (stack.length) {
                    const cur = stack.pop();
                    if (!cur || seen.has(cur)) continue;
                    if (cur === item().key) return true;
                    seen.add(cur);
                    for (const dep of byKey.get(cur) ?? []) stack.push(dep);
                  }
                  return false;
                };
                return (
                  <section class="epic-proposal-member border-t border-line-subtle pt-3">
                    <header class="flex gap-2 text-sm text-ink-muted">
                      <span class="tabular-nums">{index() + 1}</span>
                      <Show when={item().existingTicketId}>
                        <small>{t("tickets.epicProposalExistingTicket")}</small>
                      </Show>
                    </header>
                    <DocumentTitle
                      class="ticket-inline-title"
                      label={t("tickets.epicProposalMemberTitleAria", { number: index() + 1 })}
                      placeholder={t("tickets.ticketTitleLabel")}
                      editable={!item().existingTicketId && !locked()}
                      value={item().title}
                      onEnter={() => memberEditors.get(item().key)?.element.focus()}
                      onChange={(title) => member(item().key, { title })}
                    />
                    <Show
                      when={!item().existingTicketId}
                      fallback={<p class="muted">{item().description}</p>}
                    >
                      <p class={PROPOSAL_LABEL_CLASS}>{t("common.description")}</p>
                      <DocumentEditor
                        label={t("tickets.epicProposalMemberDescAria", { number: index() + 1 })}
                        editable={!locked()}
                        value={item().description}
                        onHandle={(handle) => {
                          memberEditors.set(item().key, handle);
                        }}
                        onChange={(description) => member(item().key, { description })}
                      />
                      <p class={PROPOSAL_LABEL_CLASS}>{t("common.requirements")}</p>
                      <DocumentEditor
                        label={t("tickets.epicProposalMemberOutcomeAria", { number: index() + 1 })}
                        editable={!locked()}
                        value={
                          requirementDrafts()[item().key] ??
                          formatRequirementMarkdown(item().requirement)
                        }
                        extraSlashItems={localizedDocumentBlocks("ticket")}
                        slashMenuAriaLabel={t("tickets.specBlocksAria")}
                        onChange={(markdown) => {
                          setRequirementDrafts((current) => ({
                            ...current,
                            [item().key]: markdown,
                          }));
                          member(item().key, {
                            requirement: parseRequirementMarkdown(markdown, {
                              includeStandaloneCheckboxes: false,
                            }),
                          });
                        }}
                      />
                    </Show>
                    <Show when={item().dependsOn.length}>
                      <p class="epic-dependencies text-sm text-ink-muted">
                        {t("tickets.epicProposalAfter", {
                          items: item()
                            .dependsOn.map(
                              (key) => proposal().members.find((c) => c.key === key)?.title ?? key,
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
                          each={proposal().members.filter((c) => c.key !== item().key)}
                          keyed={(c) => c.key}
                        >
                          {(candidate) => {
                            const selected = () => item().dependsOn.includes(candidate().key);
                            const disabled = () =>
                              locked() || (!selected() && wouldCycle(candidate().key));
                            return (
                              <label class="epic-dependency-choice flex items-center gap-2 p-1 pointer-coarse:min-h-[var(--touch-target)]">
                                <Checkbox
                                  checked={selected()}
                                  disabled={disabled()}
                                  onCheckedChange={(checked) =>
                                    member(item().key, {
                                      dependsOn:
                                        checked === true
                                          ? [...item().dependsOn, candidate().key]
                                          : item().dependsOn.filter(
                                              (key) => key !== candidate().key,
                                            ),
                                    })
                                  }
                                />
                                <span class={disabled() ? "text-ink-faint" : undefined}>
                                  {candidate().title}
                                </span>
                              </label>
                            );
                          }}
                        </For>
                      </CollapsiblePanel>
                    </Collapsible>
                  </section>
                );
              }}
            </For>
          </div>
        </div>
      </div>
    </section>
  );
}
