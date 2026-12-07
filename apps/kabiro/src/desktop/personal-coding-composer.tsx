import { For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Textarea } from "../ui/input";
import type { PersonalCodingDirtyFile, PersonalCodingSpace } from "../workspace/contracts";
import { spaceLabelFor } from "./personal-coding-header";
import { StudioFocusChip } from "./studio-focus-chip";

function dirtyFileMarker(status: PersonalCodingDirtyFile["status"]): string {
  if (status === "untracked" || status === "added") return "+";
  if (status === "deleted") return "-";
  return "~";
}

function PersonalCodingDirtyBar(props: {
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  isWorking: boolean;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  return (
    <div class="overflow-hidden rounded-[8px] border border-line-subtle bg-card/90 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div class="flex items-center gap-2 font-mono text-[11px] text-ink-soft">
          <span class="size-1.5 rounded-full bg-river-deep" />
          <span>
            {t("desktop.workspaceFilesChanged", { count: String(props.dirtyFiles.length) })}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep hover:underline"
            onClick={() => props.onToggleDiff()}
          >
            {t("desktop.workspaceDiff")}
          </button>
        </div>
        <div class="flex items-center gap-2">
          <Show when={props.canUndoLast}>
            <button
              type="button"
              disabled={props.actionBusy || props.isWorking}
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45"
              onClick={() => props.onUndoLast()}
            >
              {t("desktop.workspaceUndoLast")}
            </button>
          </Show>
          <button
            type="button"
            disabled={props.actionBusy || props.isWorking}
            class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-faint hover:text-danger disabled:opacity-45"
            onClick={() => props.onDiscard()}
          >
            {t("desktop.workspaceDiscardAll")}
          </button>
          <button
            type="button"
            disabled={props.shipping || props.isWorking}
            class="inline-flex h-6 cursor-pointer items-center rounded-[5px] border-0 bg-river-deep px-2 text-[11px] font-medium text-white shadow-none hover:opacity-90 disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {props.shipping ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>

      <Show when={props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
          <For each={props.dirtyFiles}>
            {(file) => (
              <div class="grid gap-1">
                <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                    onClick={() => props.onOpenFileDiff(file.path)}
                  >
                    <span class="mr-1.5 text-ink-faint">{dirtyFileMarker(file.status)}</span>
                    {file.path}
                  </button>
                  <button
                    type="button"
                    disabled={props.actionBusy}
                    class="flex-none cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger"
                    onClick={() => props.onDiscard(file.path)}
                  >
                    Discard
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file.path}>
                  <pre class="m-0 max-h-40 overflow-auto rounded-[6px] bg-code p-2 font-mono text-[10.5px] leading-snug text-ink-soft">
                    {props.diffLoading ? "Loading diff…" : props.activeDiff?.diff || "No diff"}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function PersonalCodingComposer(props: {
  space: PersonalCodingSpace;
  mode: "build" | "plan";
  draft: string;
  error: string;
  isAvailable: boolean;
  isWorking: boolean;
  branch: string | null | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  textareaRef: (el: HTMLTextAreaElement) => void;
  onDraftInput: (value: string) => void;
  onSubmit: (event?: Event) => void;
  onStop: () => void;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  let composerElement: HTMLTextAreaElement | undefined;
  const statusLine = () => {
    if (!props.isAvailable) return t("desktop.workspaceWaking");
    if (props.branch) return `${props.mode === "plan" ? "Plan" : "Build"} · ${props.branch}`;
    return props.mode === "plan" ? "Plan · Read-only" : "Build · Live workspace";
  };

  return (
    <div class="flex flex-col gap-2 px-3 pb-3 pt-1">
      <Show when={props.error}>
        {(msg) => (
          <p class="m-0 px-3 py-2 rounded-[8px] border border-line-danger bg-danger-surface text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={props.dirtyFiles.length > 0}>
        <PersonalCodingDirtyBar
          dirtyFiles={props.dirtyFiles}
          canUndoLast={props.canUndoLast}
          diffOpen={props.diffOpen}
          activeDiff={props.activeDiff}
          diffLoading={props.diffLoading}
          actionBusy={props.actionBusy}
          shipping={props.shipping}
          isWorking={props.isWorking}
          onToggleDiff={props.onToggleDiff}
          onUndoLast={props.onUndoLast}
          onDiscard={props.onDiscard}
          onOpenFileDiff={props.onOpenFileDiff}
          onShipToReview={props.onShipToReview}
        />
      </Show>

      <form
        class="flex flex-col rounded-[14px] border border-line-subtle bg-card shadow-control focus-within:border-line-accent"
        onSubmit={(e) => props.onSubmit(e)}
      >
        <Show when={props.focus}>
          {(focus) => (
            <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
              <StudioFocusChip focus={focus()} onClear={props.onClearFocus} />
            </div>
          )}
        </Show>
        <Textarea
          ref={(el) => {
            composerElement = el;
            props.textareaRef(el);
          }}
          name="message"
          rows={1}
          class="w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-1 text-sm text-ink placeholder:text-ink-faint focus:outline-none max-h-40"
          placeholder={
            props.mode === "plan"
              ? `Plan ${spaceLabelFor(props.space).toLowerCase()} changes…`
              : `Edit ${spaceLabelFor(props.space).toLowerCase()} live…`
          }
          value={props.draft}
          onValueChange={(value) => {
            props.onDraftInput(value);
            if (composerElement) resizeComposer(composerElement);
          }}
          onKeyDown={(e) => composerKeyDown(e)}
        />
        <div class="flex items-center justify-between px-2.5 pb-2 pt-1">
          <span class="font-mono text-[10.5px] text-ink-faint">{statusLine()}</span>
          <Show
            when={props.isWorking}
            fallback={
              <button
                type="submit"
                class="inline-grid place-items-center size-7 rounded-full border-0 bg-river-deep text-white cursor-pointer disabled:opacity-35 [&_svg]:size-3.5"
                disabled={!props.draft.trim()}
                aria-label="Send"
              >
                <Icon name="send" />
              </button>
            }
          >
            <button
              type="button"
              class="inline-flex items-center gap-1 h-7 px-2.5 rounded-full border border-line-strong bg-card text-xs font-medium text-ink cursor-pointer hover:bg-chrome-hover"
              onClick={() => props.onStop()}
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
