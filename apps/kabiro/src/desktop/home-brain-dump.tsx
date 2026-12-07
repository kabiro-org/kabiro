import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { TextareaAttachments } from "../attachments/ui";
import type { Change, Ticket } from "../change/contracts";
import { t } from "../i18n/client";
import { ticketReference } from "../projects/ticket-content";
import { Textarea } from "../ui/input";
import { insertDictatedText, VoiceInputButton } from "../ui/voice-input";
import { RunningTasksFooter } from "./orchestrator-chrome";

export interface HomeBrainDumpProps {
  projectID: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  tickets: readonly Ticket[];
  changes?: readonly Change[] | undefined;
  needsYouCount?: number | undefined;
  onOpenOrchestrator?: (() => void) | undefined;
  onOpenTicket: (ticketID: string, beside?: boolean) => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onAskOrchestrator: (message: string) => Promise<void>;
}

/**
 * Spatial-continuity Home Composer (bottom-center):
 * Rests calmly at the bottom of the Home Board when Chat is closed and hands off
 * directly into the Left Chat Side Panel's bottom composer on submit — zero double inputs.
 */
export function HomeBrainDump(props: HomeBrainDumpProps) {
  const [text, setText] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [multiline, setMultiline] = createSignal(false);
  const [listening, setListening] = createSignal(false);
  const [interimTranscript, setInterimTranscript] = createSignal("");
  let textareaRef: HTMLTextAreaElement | undefined;
  let textareaResizeObserver: ResizeObserver | undefined;

  function bindTextareaRef(element: HTMLTextAreaElement) {
    textareaRef = element;
    textareaResizeObserver?.disconnect();
    if (typeof ResizeObserver !== "undefined") {
      textareaResizeObserver = new ResizeObserver(() => {
        syncHeight(element);
      });
      textareaResizeObserver.observe(element);
    }
  }

  onCleanup(() => {
    textareaResizeObserver?.disconnect();
  });

  function syncHeight(el?: HTMLTextAreaElement) {
    const target = el ?? textareaRef;
    if (!target) return;
    if (!target.value) {
      target.style.height = "36px";
      target.style.overflowY = "hidden";
      setMultiline(false);
      return;
    }
    const maxHeight = 200;
    target.style.height = "auto";
    const measured = target.scrollHeight;
    const nextHeight = Math.min(maxHeight, Math.max(36, measured));
    target.style.height = `${nextHeight}px`;
    target.style.overflowY = measured > maxHeight ? "auto" : "hidden";
    setMultiline(nextHeight > 44 || target.value.includes("\n"));
  }

  function handleVoiceTranscript(transcript: string) {
    setInterimTranscript("");
    if (textareaRef) {
      const next = insertDictatedText(textareaRef, transcript);
      setText(next);
      syncHeight(textareaRef);
    } else {
      const base = text().trim();
      setText(base ? `${base} ${transcript}` : transcript);
    }
  }

  function resetInput() {
    setText("");
    setInterimTranscript("");
    setMultiline(false);
    if (textareaRef) {
      textareaRef.value = "";
      textareaRef.dispatchEvent(new Event("input", { bubbles: true }));
      textareaRef.form?.reset();
      textareaRef.style.height = "36px";
      textareaRef.style.overflowY = "hidden";
    }
  }

  async function submitToOrchestrator(event?: SubmitEvent) {
    event?.preventDefault();
    const message = (textareaRef?.value ?? text()).trim();
    if (!message || submitting() || props.busy || !props.projectID) return;
    setSubmitting(true);
    try {
      resetInput();
      await props.onAskOrchestrator(message);
    } finally {
      setSubmitting(false);
    }
  }

  const hasContent = () => Boolean(text().trim());
  const isBusy = () => submitting() || props.busy || !props.projectID;

  createEffect(
    () => [text(), hasContent(), listening()] as const,
    () => {
      if (typeof requestAnimationFrame === "undefined") {
        syncHeight();
        return;
      }
      const frame = requestAnimationFrame(() => syncHeight());
      return () => cancelAnimationFrame(frame);
    },
  );

  const spotlightMatches = createMemo(() => {
    const raw = text();
    if (raw.includes("\n")) return [];
    const query = raw.trim();
    if (query.length < 2 || query.length > 80) return [];
    const needle = query.toLowerCase();
    const ranked: Array<{ ticket: Ticket; score: number }> = [];
    for (const ticket of props.tickets) {
      const ref = ticketReference(ticket.id).toLowerCase();
      const title = ticket.title.toLowerCase();
      if (ref === needle) ranked.push({ ticket, score: 0 });
      else if (ref.includes(needle)) ranked.push({ ticket, score: 1 });
      else if (title.startsWith(needle)) ranked.push({ ticket, score: 2 });
      else if (title.includes(needle)) ranked.push({ ticket, score: 3 });
    }
    ranked.sort((a, b) => a.score - b.score);
    return ranked.slice(0, 4).map((entry) => entry.ticket);
  });

  function handleKeyDown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || !event.shiftKey) {
      event.preventDefault();
      void submitToOrchestrator();
    }
  }

  return (
    <div class="home-brain-dump-shell pointer-events-auto flex w-full min-w-0 flex-col items-center gap-2">
      {/* Upward-floating Spotlight Ticket match bar */}
      <Show when={spotlightMatches().length > 0}>
        <section
          class="home-dump-spotlight flex w-full items-center gap-2 overflow-x-auto rounded-md border border-glass-border bg-window px-2.5 py-1.5 shadow-float [backdrop-filter:var(--backdrop-window)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label={t("desktop.matchingTicketsAria")}
        >
          <span class="home-dump-spotlight-label flex-none font-sans text-xs font-semibold leading-none tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.jumpTo")}
          </span>
          <div class="home-dump-spotlight-list inline-flex min-w-0 items-center gap-1.5">
            <For each={spotlightMatches()} keyed={(ticket) => ticket.id}>
              {(ticket) => (
                <button
                  type="button"
                  class="home-dump-spotlight-chip inline-flex h-[26px] min-h-[26px] max-w-[240px] cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-glass-subtle px-2 text-xs text-ink shadow-none hover:border-line-accent hover:bg-river-soft"
                  title={t("desktop.openTicketWithTitle", {
                    ref: ticketReference(ticket().id),
                    title: ticket().title,
                  })}
                  onClick={(event) => {
                    resetInput();
                    props.onOpenTicket(ticket().id, event.altKey);
                  }}
                >
                  <span class="home-dump-spotlight-ref flex-none font-mono font-semibold text-river-deep">
                    {ticketReference(ticket().id)}
                  </span>
                  <span class="home-dump-spotlight-title overflow-hidden text-ellipsis whitespace-nowrap">
                    {ticket().title}
                  </span>
                </button>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show when={interimTranscript()}>
        {(live) => (
          <div
            class="home-dump-interim-pill glass-chrome max-w-full rounded-pill px-3 py-1 text-xs text-ink-muted"
            aria-live="polite"
          >
            <span class="home-dump-interim">{live()}</span>
          </div>
        )}
      </Show>

      <form
        class="home-brain-dump group/dump flex min-h-12 w-full flex-col rounded-xl border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] px-2 py-1.5 text-ink shadow-window [backdrop-filter:var(--backdrop-popover)] transition-[border-color,box-shadow,background-color,border-radius] duration-150 ease-standard focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-window),var(--shadow-selection-ring)] data-[listening=true]:border-danger data-[multiline=true]:rounded-lg data-[multiline=true]:px-2.5 data-[multiline=true]:py-2 has-[.attachment-file]:rounded-lg has-[.attachment-file]:px-2.5 has-[.attachment-file]:py-2 [&_.attachment-insert]:grid [&_.attachment-insert]:w-full [&_.attachment-insert]:min-w-0 [&_.attachment-insert]:grid-cols-[auto_minmax(0,1fr)] [&_.attachment-insert]:items-center [&_.attachment-insert]:gap-x-1.5 [&_.attachment-insert]:gap-y-0 [&_.attachment-insert]:py-0 data-[multiline=true]:[&_.attachment-insert]:items-end has-[.attachment-file]:[&_.attachment-insert]:items-end has-[.attachment-file]:[&_.attachment-insert]:gap-y-1.5 [&_.attachment-files]:col-span-full [&_.attachment-files:not(:has(.attachment-file))]:hidden [&_.attachment-toolbar]:col-start-1 [&_.attachment-toolbar]:row-start-2 [&_.attachment-toolbar]:inline-flex [&_.attachment-toolbar]:items-center [&_.attachment-toolbar]:gap-1 [&_.attachment-add]:inline-grid [&_.attachment-add]:size-8 [&_.attachment-add]:min-h-8 [&_.attachment-add]:min-w-8 [&_.attachment-add]:flex-none [&_.attachment-add]:place-items-center [&_.attachment-add]:rounded-full [&_.attachment-add]:border-0 [&_.attachment-add]:bg-transparent [&_.attachment-add]:p-0 [&_.attachment-add]:text-ink-muted [&_.attachment-add]:shadow-none [&_.attachment-add:hover:not(:disabled)]:bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] [&_.attachment-add:hover:not(:disabled)]:text-ink [&_.attachment-text-entry]:col-start-2 [&_.attachment-text-entry]:row-start-2 [&_.attachment-text-entry]:min-w-0"
        data-listening={listening() ? "true" : "false"}
        data-multiline={multiline() ? "true" : "false"}
        aria-label={t("desktop.askOrchestratorAria")}
        onSubmit={(event) => void submitToOrchestrator(event)}
      >
        <div class="home-brain-dump-main flex w-full min-w-0 items-center gap-1.5 group-data-[multiline=true]/dump:items-end group-has-[.attachment-file]/dump:items-end [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&>.attachment-composer]:flex-1">
          <TextareaAttachments
            disabled={isBusy()}
            scopeKey={`home-dump:${props.projectID ?? "none"}`}
          >
            <Textarea
              ref={bindTextareaRef}
              rows={1}
              name="brain-dump"
              class="block h-9 max-h-[200px] min-h-9 w-full resize-none overflow-hidden border-0 bg-transparent px-0 py-2 font-sans text-md leading-[1.45] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
              aria-label={t("desktop.askOrchestratorAria")}
              placeholder={
                props.projectName
                  ? t("desktop.askProjectPlaceholder", { project: props.projectName })
                  : t("desktop.askOrchestratorPlaceholder")
              }
              disabled={isBusy()}
              value={text()}
              onValueChange={(next) => {
                setText(next);
                if (textareaRef) syncHeight(textareaRef);
              }}
              onKeyDown={handleKeyDown}
            />
          </TextareaAttachments>

          <div class="home-brain-dump-actions inline-flex flex-none items-center gap-1">
            <VoiceInputButton
              compact
              disabled={isBusy()}
              contextHint={
                props.projectName
                  ? t("voice.contextHintProject", { project: props.projectName })
                  : t("voice.contextHintDefault")
              }
              onTranscript={handleVoiceTranscript}
              onInterim={(preview) => {
                setInterimTranscript(preview);
              }}
              onStateChange={(active) => {
                setListening(active);
              }}
            />

            <button
              type="submit"
              class="home-dump-send inline-grid size-[34px] min-h-[34px] min-w-[34px] flex-none cursor-pointer place-items-center rounded-full border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep [background-image:var(--material-primary-sheen)] p-0 text-ink-inverse shadow-primary hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] disabled:cursor-default disabled:opacity-35 [&_svg]:size-4 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:2]"
              aria-label={t("desktop.sendToOrchestratorAria")}
              title={t("desktop.sendEnterTitle")}
              disabled={isBusy() || !hasContent()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 19V5m0 0-6 6m6-6 6 6" />
              </svg>
            </button>
          </div>
        </div>
      </form>
      <Show when={props.changes && props.changes.length > 0}>
        <RunningTasksFooter
          projectID={props.projectID}
          changes={props.changes ?? []}
          tickets={props.tickets}
          variant="home"
          onOpenThread={(ticketID) => {
            if (props.onOpenThread) props.onOpenThread(ticketID);
            else props.onOpenTicket(ticketID);
          }}
        />
      </Show>
    </div>
  );
}
