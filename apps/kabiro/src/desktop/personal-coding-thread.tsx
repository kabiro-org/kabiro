import { For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { PersonalCodingMessage, PersonalCodingSpace } from "../workspace/contracts";
import { spaceIconFor } from "./personal-coding-header";
import { StudioFocusChip } from "./studio-focus-chip";

const USER_BUBBLE_CLASS =
  "self-end max-w-[min(86%,38rem)] ml-auto px-3.5 py-2.5 rounded-[18px] rounded-br-[6px] bg-river-deep text-white text-sm leading-relaxed shadow-[0_1px_2px_rgba(0,0,0,0.08)]";

function emptyStateCopy(space: PersonalCodingSpace): { heading: string; description: string } {
  if (space === "system") {
    return {
      heading: "Live System Coding",
      description:
        "Edit infra/index.ts, wire OTel, and run checks directly in your workspace. Ship to Review in one click.",
    };
  }
  if (space === "agents") {
    return {
      heading: "Live Agents Coding",
      description:
        "Edit Mastra agents, tools, and workflows directly in your workspace and test them live.",
    };
  }
  return {
    heading: "Personal Coding",
    description: "Edit files, run checks, and iterate directly inside your workspace.",
  };
}

function AssistantMessageArticle(props: { message: PersonalCodingMessage }) {
  return (
    <article class="flex flex-col gap-1.5 text-sm leading-relaxed text-ink">
      <Show when={props.message.tools.length > 0}>
        <div class="flex flex-wrap gap-1">
          <For each={props.message.tools}>
            {(tool) => (
              <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-card-subtle border border-line-subtle font-mono text-[11px] text-ink-muted">
                <span
                  class={
                    tool.status === "error"
                      ? "text-danger"
                      : tool.status === "running" || tool.status === "pending"
                        ? "text-river-deep"
                        : "text-ink-faint"
                  }
                >
                  •
                </span>
                <span>{tool.title || tool.name}</span>
              </span>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.message.text}>
        <div
          class="prose-compact text-sm leading-relaxed text-ink [&_p]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-code [&_pre]:p-2.5 [&_code]:font-mono [&_code]:text-[12px]"
          innerHTML={markdownHTML(props.message.text)}
        />
      </Show>
    </article>
  );
}

export function PersonalCodingThread(props: {
  ref?: ((el: HTMLDivElement) => void) | undefined;
  space: PersonalCodingSpace;
  messages: readonly PersonalCodingMessage[];
  pendingWhileWaking: { text: string; focus?: StudioFocus | undefined } | null;
  shippedResult: { ticketId: string; branch: string } | null;
  isWorking: boolean;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
}) {
  const emptyCopy = () => emptyStateCopy(props.space);

  return (
    <div ref={props.ref} class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-3">
      <Show when={props.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-success-surface px-3 py-2 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <Show when={props.onOpenTicket}>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                onClick={() => props.onOpenTicket?.(shipped().ticketId)}
              >
                {t("desktop.systemOpenTicket")} →
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show
        when={props.messages.length > 0 || props.pendingWhileWaking}
        fallback={
          <div class="my-auto flex flex-col items-center justify-center gap-2 text-center px-4 py-8">
            <span class="inline-grid place-items-center size-10 rounded-full bg-accent text-river-deep [&_svg]:size-5">
              <Icon name={spaceIconFor(props.space)} />
            </span>
            <h3 class="m-0 text-sm font-semibold text-ink">{emptyCopy().heading}</h3>
            <p class="m-0 max-w-xs text-xs text-ink-muted leading-relaxed">
              {emptyCopy().description}
            </p>
          </div>
        }
      >
        <For each={props.messages}>
          {(msg) => (
            <Show when={msg.role === "user"} fallback={<AssistantMessageArticle message={msg} />}>
              <article class={USER_BUBBLE_CLASS}>
                <Show when={msg.studioFocus}>
                  {(focus) => <StudioFocusChip focus={focus()} inline />}
                </Show>
                <div class="whitespace-pre-wrap">{msg.text}</div>
              </article>
            </Show>
          )}
        </For>

        <Show when={props.pendingWhileWaking}>
          {(queued) => (
            <div class="flex flex-col items-end gap-1">
              <article class={`${USER_BUBBLE_CLASS} opacity-80`}>
                <Show when={queued().focus}>
                  {(focus) => <StudioFocusChip focus={focus()} inline />}
                </Show>
                <div class="whitespace-pre-wrap">{queued().text}</div>
              </article>
              <span class="font-mono text-[11px] text-ink-faint">
                {t("desktop.workspaceWaking")}
              </span>
            </div>
          )}
        </Show>

        <Show when={props.isWorking}>
          <div class="flex items-center gap-2 text-xs text-ink-muted">
            <span class="size-2 rounded-full bg-river-deep animate-pulse" />
            <span>Working in workspace…</span>
          </div>
        </Show>
      </Show>
    </div>
  );
}
