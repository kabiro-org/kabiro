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
import {
  type DocumentEditor as DocumentEditorHandle,
  localizedDocumentBlocks,
} from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { readLocalDraft, removeLocalDraft, writeLocalDraft } from "../local-draft";
import { formatRequirementMarkdown, parseRequirementMarkdown } from "./ticket-workspace-draft";

const LABEL = "epic-proposal-label mt-4 mb-0 text-xs text-ink-muted";

type EpicProposalWorkspaceProps = {
  windowChrome?: StudioWindowChrome | undefined;
  initial: EpicProposal;
  storageKey: string;
  pending: boolean;
  onConfirm(proposal: EpicProposal): Promise<boolean>;
};

export const EpicProposalWorkspace = (props: EpicProposalWorkspaceProps) => (
  <Show when={props.storageKey} keyed>
    {(_key) => <EpicProposalBody {...props} />}
  </Show>
);

function wouldCycle(members: EpicProposal["members"], fromKey: string, candidateKey: string) {
  const byKey = new Map(members.map((m) => [m.key, m.dependsOn]));
  const [stack, seen] = [[candidateKey], new Set<string>()];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    if (cur === fromKey) return true;
    seen.add(cur);
    for (const dep of byKey.get(cur) ?? []) stack.push(dep);
  }
  return false;
}

function EpicProposalBody(props: EpicProposalWorkspaceProps) {
  const [proposal, setProposal] = createSignal<EpicProposal>(
    untrack(
      () =>
        readLocalDraft(props.storageKey, (raw) => {
          const saved = epicProposalInput.safeParse(raw);
          return saved.success ? saved.data : undefined;
        }) ?? props.initial,
    ),
  );
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [reqDrafts, setReqDrafts] = createSignal<Record<string, string>>(
    Object.fromEntries(
      untrack(proposal).members.map((i) => [i.key, formatRequirementMarkdown(i.requirement)]),
    ),
  );
  let outcomeEditor: DocumentEditorHandle | undefined;
  const memberEditors = new Map<string, DocumentEditorHandle>();
  const locked = () => props.pending || saving();
  const update = (next: EpicProposal) => {
    setProposal(next);
    writeLocalDraft(props.storageKey, next);
    setError("");
  };
  const member = (key: string, patch: Partial<EpicProposal["members"][number]>) =>
    update({
      ...proposal(),
      members: proposal().members.map((i) => (i.key === key ? { ...i, ...patch } : i)),
    });

  async function confirm() {
    if (locked()) return;
    const parsed = epicProposalInput.safeParse(proposal());
    if (!parsed.success)
      return setError(epicProposalProblem(proposal(), parsed.error.issues[0]?.message));
    setSaving(true);
    setError("");
    try {
      if (await props.onConfirm(parsed.data)) removeLocalDraft(props.storageKey);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      class="ticket-workspace epic-proposal-workspace col-span-full flex h-full min-h-0 min-w-0 flex-1 flex-col bg-transparent"
      aria-label={t("tickets.epicProposalAria")}
    >
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="epic" />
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
            disabled={locked()}
            onClick={() => void confirm()}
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
        <div class="ticket-document relative mx-auto block w-[min(var(--document-width),100%)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4">
          <h2 class="sr-only">{t("tickets.epicProposalHeading")}</h2>
          <header class="ticket-status-row mb-3 grid gap-1.5 border-b border-line-subtle pb-4">
            <DocumentTitle
              class="ticket-draft-title w-full"
              label={t("tickets.epicTitleLabel")}
              placeholder={t("tickets.epicTitleLabel")}
              editable={!locked()}
              value={proposal().epic.title}
              onEnter={() => outcomeEditor?.element.focus()}
              onChange={(title) => update({ ...proposal(), epic: { ...proposal().epic, title } })}
            />
            <span class="ticket-status-context text-xs text-ink-muted">
              {t("tickets.epicProposalHeading")}
            </span>
            <Show when={error()}>
              <p class="inline-error m-0" role="alert">
                {error()}
              </p>
            </Show>
          </header>
          <p class={LABEL}>{t("common.outcome")}</p>
          <DocumentEditor
            label={t("tickets.epicOutcomeAria")}
            editable={!locked()}
            value={proposal().epic.description}
            onHandle={(h) => {
              outcomeEditor = h;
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
                    <p class={LABEL}>{t("common.description")}</p>
                    <DocumentEditor
                      label={t("tickets.epicProposalMemberDescAria", { number: index() + 1 })}
                      editable={!locked()}
                      value={item().description}
                      onHandle={(h) => {
                        memberEditors.set(item().key, h);
                      }}
                      onChange={(description) => member(item().key, { description })}
                    />
                    <p class={LABEL}>{t("common.requirements")}</p>
                    <DocumentEditor
                      label={t("tickets.epicProposalMemberOutcomeAria", { number: index() + 1 })}
                      editable={!locked()}
                      value={
                        reqDrafts()[item().key] ?? formatRequirementMarkdown(item().requirement)
                      }
                      extraSlashItems={localizedDocumentBlocks("ticket")}
                      slashMenuAriaLabel={t("tickets.specBlocksAria")}
                      onChange={(md) => {
                        setReqDrafts((cur) => ({ ...cur, [item().key]: md }));
                        member(item().key, {
                          requirement: parseRequirementMarkdown(md, {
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
                            (k) => proposal().members.find((c) => c.key === k)?.title ?? k,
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
                        {(cand) => {
                          const selected = () => item().dependsOn.includes(cand().key);
                          const disabled = () =>
                            locked() ||
                            (!selected() && wouldCycle(proposal().members, item().key, cand().key));
                          return (
                            <label class="epic-dependency-choice flex items-center gap-2 p-1">
                              <Checkbox
                                checked={selected()}
                                disabled={disabled()}
                                onCheckedChange={(checked) =>
                                  member(item().key, {
                                    dependsOn:
                                      checked === true
                                        ? [...item().dependsOn, cand().key]
                                        : item().dependsOn.filter((k) => k !== cand().key),
                                  })
                                }
                              />
                              <span class={disabled() ? "text-ink-faint" : undefined}>
                                {cand().title}
                              </span>
                            </label>
                          );
                        }}
                      </For>
                    </CollapsiblePanel>
                  </Collapsible>
                </section>
              )}
            </For>
          </div>
        </div>
      </div>
    </section>
  );
}
