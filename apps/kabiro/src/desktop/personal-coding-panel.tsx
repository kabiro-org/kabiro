import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { plainErrorMessage } from "../command-error";
import { Icon } from "../icon";
import { serverCall } from "../server-functions/result";
import {
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  stopPersonalCoding,
} from "../server-functions/workspaces";
import type { PersonalCodingView } from "../workspace/contracts";
import { activeIDEFile } from "./ide-coding-bridge";

export function PersonalCodingPanel(props: { workspaceID: string }) {
  const [view, setView] = createSignal<PersonalCodingView | undefined>(undefined);
  const [mode, setMode] = createSignal<"build" | "plan">("build");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>(undefined);
  let textareaRef: HTMLTextAreaElement | undefined;
  let listRef: HTMLDivElement | undefined;

  const attachedFile = createMemo(() => {
    const file = activeIDEFile();
    if (!file?.path || file.workspaceID !== props.workspaceID || dismissedFile() === file.path)
      return undefined;
    return file;
  });

  const attachedFileName = () => {
    const path = attachedFile()?.path;
    return path ? (path.split("/").pop() ?? path) : "";
  };

  async function refresh() {
    try {
      const next = await serverCall(getPersonalCodingView({ data: [props.workspaceID] }));
      setView(next);
      setError("");
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  createEffect(
    () => props.workspaceID,
    () => {
      setView(undefined);
      setError("");
      void refresh();
    },
  );

  // Poll cleanly while the OpenCode session is actively working.
  createEffect(
    () => [props.workspaceID, view()?.state] as const,
    ([, state]) => {
      if (state !== "working") return;
      const timer = setInterval(() => void refresh(), 1_500);
      onCleanup(() => clearInterval(timer));
    },
  );

  createEffect(
    () => view()?.messages.length ?? 0,
    () => {
      queueMicrotask(() => {
        if (listRef) listRef.scrollTop = listRef.scrollHeight;
      });
    },
  );

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (busy() || view()?.state === "working") return;
    const raw = textareaRef?.value.trim() ?? "";
    if (!raw) return;
    const file = attachedFile();
    const text = file ? `[Active file: ${file.path}]\n${raw}` : raw;
    setBusy(true);
    setError("");
    try {
      const next = await serverCall(
        sendPersonalCodingPrompt({ data: [props.workspaceID, { text, mode: mode() }] }),
      );
      setView(next);
      if (textareaRef) {
        textareaRef.value = "";
        resizeComposer(textareaRef);
      }
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setBusy(false);
    }
  }

  async function handleStop() {
    setBusy(true);
    try {
      setView(await serverCall(stopPersonalCoding({ data: [props.workspaceID] })));
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setBusy(false);
    }
  }

  async function handleReset() {
    setBusy(true);
    setError("");
    try {
      setView(await serverCall(resetPersonalCoding({ data: [props.workspaceID] })));
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setBusy(false);
    }
  }

  const isWorking = () => view()?.state === "working";

  return (
    <div class="flex flex-1 flex-col min-w-0 min-h-0">
      <div
        ref={listRef}
        role="log"
        class="flex-1 min-h-0 overflow-y-auto px-3 py-3 flex flex-col gap-3"
        aria-label="Personal coding agent conversation"
      >
        <Show
          when={(view()?.messages.length ?? 0) > 0}
          fallback={
            <div class="my-auto py-8 px-3 text-center text-ink-muted text-sm flex flex-col items-center gap-2">
              <span class="text-river-deep [&_svg]:size-5" aria-hidden="true">
                <Icon name="agent" />
              </span>
              <p class="m-0 font-medium text-ink">Coding Agent ready</p>
              <p class="m-0 text-xs text-ink-muted max-w-[26rem]">
                Ask OpenCode to inspect, edit, or test files directly in your Personal Workspace.
                Changes show up live in Source Control.
              </p>
            </div>
          }
        >
          <For each={view()?.messages ?? []}>
            {(message) => (
              <div
                class={`flex flex-col gap-1.5 ${
                  message.role === "user" ? "items-end" : "items-start"
                }`}
              >
                <Show when={message.tools.length > 0}>
                  <div class="flex flex-wrap gap-1">
                    <For each={message.tools}>
                      {(tool) => (
                        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-pill border border-line-subtle bg-glass-subtle text-[11px] font-mono text-ink-muted">
                          <span>{tool.name}</span>
                          <Show when={tool.filePath}>
                            {(path) => (
                              <span class="text-river-deep">
                                {path().split("/").pop() ?? path()}
                              </span>
                            )}
                          </Show>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={message.text}>
                  <div
                    class={`max-w-[92%] rounded-md px-3 py-2 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] ${
                      message.role === "user"
                        ? "bg-river-soft border border-line-accent text-ink"
                        : "bg-glass-subtle border border-line-subtle text-ink"
                    }`}
                  >
                    {message.text}
                  </div>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <Show when={isWorking()}>
          <div
            class="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-sm bg-glass-subtle border border-line-subtle text-xs text-ink-muted self-start"
            role="status"
          >
            <span class="size-2 rounded-full bg-warning animate-pulse" aria-hidden="true" />
            <span>OpenCode is working in your workspace…</span>
          </div>
        </Show>

        <Show when={error() || view()?.lastError}>
          {(msg) => (
            <p class="inline-error m-0 text-xs" role="alert">
              {msg()}
            </p>
          )}
        </Show>
      </div>

      <form
        class="m-2 p-2.5 rounded-md border border-line-subtle bg-glass-subtle flex flex-col gap-2"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <Show when={attachedFile()}>
          {(file) => (
            <div class="flex items-center gap-1.5">
              <span
                class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-window text-ink-muted text-[11px] font-mono"
                title={file().path}
              >
                <span>@{attachedFileName()}</span>
                <button
                  type="button"
                  class="inline-grid place-items-center size-4 border-0 bg-transparent text-ink-faint hover:text-ink cursor-pointer"
                  aria-label={`Remove ${attachedFileName()} context`}
                  onClick={() => setDismissedFile(file().path)}
                >
                  ×
                </button>
              </span>
            </div>
          )}
        </Show>

        <textarea
          ref={textareaRef}
          name="personal-coding-message"
          rows={1}
          class="w-full min-h-[1.75rem] max-h-40 py-0.5 px-0 resize-none border-0 outline-0 bg-transparent text-ink text-sm placeholder:text-ink-muted"
          placeholder={
            mode() === "plan"
              ? "Ask about the codebase or plan a change…"
              : "Ask Coding Agent to edit or build something…"
          }
          onKeyDown={composerKeyDown}
          onInput={(event) => resizeComposer(event.currentTarget)}
          disabled={busy() || isWorking()}
        />

        <div class="flex items-center justify-between gap-2">
          <div class="inline-flex items-center gap-1">
            <button
              type="button"
              class={`h-7 px-2.5 rounded-pill border text-xs font-medium cursor-pointer transition-colors ${
                mode() === "build"
                  ? "border-line-accent bg-river-soft text-river-deep"
                  : "border-transparent bg-transparent text-ink-muted hover:text-ink"
              }`}
              onClick={() => setMode("build")}
            >
              Build
            </button>
            <button
              type="button"
              class={`h-7 px-2.5 rounded-pill border text-xs font-medium cursor-pointer transition-colors ${
                mode() === "plan"
                  ? "border-line-accent bg-river-soft text-river-deep"
                  : "border-transparent bg-transparent text-ink-muted hover:text-ink"
              }`}
              onClick={() => setMode("plan")}
            >
              Plan
            </button>
            <Show when={(view()?.messages.length ?? 0) > 0}>
              <button
                type="button"
                class="h-7 px-2 rounded-pill border border-transparent bg-transparent text-ink-faint hover:text-ink text-xs cursor-pointer"
                onClick={() => void handleReset()}
                disabled={busy() || isWorking()}
              >
                New chat
              </button>
            </Show>
          </div>

          <Show
            when={isWorking()}
            fallback={
              <button
                type="submit"
                class="agent-control primary inline-flex items-center justify-center size-8 rounded-pill border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep text-ink-inverse cursor-pointer disabled:opacity-45 [&>svg]:size-3.5"
                aria-label="Send coding prompt"
                disabled={busy()}
              >
                <Icon name="send" />
              </button>
            }
          >
            <button
              type="button"
              class="inline-flex items-center justify-center gap-1 h-8 px-2.5 rounded-pill border border-line-subtle bg-card-hover text-ink text-xs cursor-pointer [&>svg]:size-3"
              aria-label="Stop coding agent"
              disabled={busy()}
              onClick={() => void handleStop()}
            >
              <Icon name="stop" />
              <span>Stop</span>
            </button>
          </Show>
        </div>
      </form>
    </div>
  );
}
