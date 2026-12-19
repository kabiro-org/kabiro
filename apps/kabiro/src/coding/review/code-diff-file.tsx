import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { highlightedCode } from "../../planning/editor/client";
import { plainErrorMessage } from "../../shared/command-error";
import type { ChangeCodeDiffFile } from "../delivery/contracts";
import { codeLanguageForPath, type DiffLine, parseUnifiedPatch } from "./diff-parser";

export type ReviewFinding = CandidateReviewResult["findings"][number];

export type PostedCodeComment = {
  readonly id: string;
  readonly filename: string;
  readonly line?: number | undefined;
  readonly body: string;
};

export const CODE_STATUS_BADGE: Record<
  ChangeCodeDiffFile["status"],
  { short: string; cls: string }
> = {
  added: { short: "A", cls: "text-success" },
  modified: { short: "M", cls: "text-ink-muted" },
  deleted: { short: "D", cls: "text-danger" },
  renamed: { short: "R", cls: "text-ink-muted" },
};

const LINE_ROW_CLASS: Record<DiffLine["kind"], string> = {
  add: "bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] text-ink",
  del: "bg-[color-mix(in_srgb,var(--color-danger)_9%,transparent)] text-ink-soft",
  context: "text-ink",
  meta: "text-ink-faint italic",
};

const LINE_MARKER_CLASS: Record<DiffLine["kind"], string> = {
  add: "text-success",
  del: "text-danger",
  context: "text-ink-faint/50",
  meta: "text-ink-faint",
};

const LINE_MARKER: Record<DiffLine["kind"], string> = {
  add: "+",
  del: "-",
  context: " ",
  meta: "",
};

export function splitCodePath(filename: string): { name: string; dir?: string | undefined } {
  const idx = filename.lastIndexOf("/");
  if (idx < 0) return { name: filename };
  return { name: filename.slice(idx + 1), dir: filename.slice(0, idx) };
}

export function codeFileAnchorId(filename: string): string {
  return `code-diff-${filename.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function CodeFindingCard(props: {
  finding: ReviewFinding;
  filename: string;
  readOnly: boolean;
  onPromote(filename: string, text: string, line?: number): Promise<boolean>;
}) {
  const [promoting, setPromoting] = createSignal(false);
  const [promoted, setPromoted] = createSignal(false);

  async function promote() {
    if (promoting() || promoted()) return;
    setPromoting(true);
    try {
      const ok = await props.onPromote(
        props.filename,
        `${props.finding.title} — ${props.finding.explanation}`,
        props.finding.line ?? undefined,
      );
      if (ok) setPromoted(true);
    } finally {
      setPromoting(false);
    }
  }

  return (
    <div class="grid gap-1 rounded-md bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-2 font-sans text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <Show
            when={props.finding.severity === "blocking"}
            fallback={
              <span class="text-[11px] font-medium text-ink-faint">
                {t("workspace.codeFindingSuggestion")}
              </span>
            }
          >
            <span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-danger">
              <span class="size-1.5 rounded-full bg-danger" aria-hidden="true" />
              <span>{t("workspace.codeFindingNeedsFix")}</span>
            </span>
          </Show>
          <span class="text-ink-faint" aria-hidden="true">
            ·
          </span>
          <strong class="font-medium text-ink">{props.finding.title}</strong>
          <Show when={props.finding.line}>
            {(line) => <span class="font-mono text-[11px] text-ink-faint">L{line()}</span>}
          </Show>
        </div>
        <Show when={!props.readOnly}>
          <Show
            when={!promoted()}
            fallback={
              <span class="text-[11px] text-ink-faint">{t("workspace.codeCommentSaved")}</span>
            }
          >
            <button
              type="button"
              class="cursor-pointer rounded-pill border-0 bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] px-2 py-0.5 font-sans text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_12%,transparent)] hover:text-ink disabled:opacity-45"
              disabled={promoting()}
              onClick={() => void promote()}
            >
              {promoting() ? "…" : t("workspace.codeAddFindingToFeedback")}
            </button>
          </Show>
        </Show>
      </div>
      <p class="m-0 leading-[1.5] text-ink-muted">{props.finding.explanation}</p>
    </div>
  );
}

function PostedCommentCard(props: {
  comment: PostedCodeComment;
  onOpenReview?: (() => void) | undefined;
}) {
  return (
    <div class="grid gap-1 rounded-md bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-2 font-sans text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-muted">
          <span class="size-1.5 rounded-full bg-river-deep" aria-hidden="true" />
          <span>{t("workspace.codeCommentSaved")}</span>
          <Show when={props.comment.line}>
            {(line) => <span class="font-mono text-ink-faint">· L{line()}</span>}
          </Show>
        </span>
        <Show when={props.onOpenReview}>
          {(open) => (
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:text-ink"
              onClick={() => open()()}
            >
              {t("workspace.codeCommentViewInReview")}
            </button>
          )}
        </Show>
      </div>
      <p class="m-0 whitespace-pre-wrap leading-[1.5] text-ink">{props.comment.body}</p>
    </div>
  );
}

function InlineCommentComposer(props: {
  targetLabel: string;
  placeholder: string;
  onSubmit(text: string): Promise<boolean>;
  onCancel(): void;
}) {
  const [body, setBody] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  let field: HTMLTextAreaElement | undefined;

  onSettled(() => {
    field?.focus({ preventScroll: true });
  });

  function resize() {
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 140)}px`;
  }

  async function submit() {
    const text = body().trim();
    if (!text || saving()) return;
    setSaving(true);
    setError("");
    try {
      const ok = await props.onSubmit(text);
      if (ok) {
        setBody("");
        props.onCancel();
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.reviewSaveFailedRetry"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      class="grid gap-2 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)] px-3 py-2.5 font-sans transition-colors focus-within:border-line-default"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div class="flex items-center justify-between gap-2 text-[11px] text-ink-faint">
        <span class="truncate font-mono font-medium text-ink-muted">{props.targetLabel}</span>
        <span>{t("workspace.codeCommentHint")}</span>
      </div>
      <Textarea
        ref={(el) => {
          field = el;
        }}
        rows={1}
        class="block min-h-[2rem] w-full resize-none border-0 bg-transparent p-0 font-sans text-xs leading-[1.5] text-ink shadow-none outline-none focus-visible:outline-none placeholder:text-ink-faint"
        placeholder={props.placeholder}
        value={body()}
        disabled={saving()}
        onValueChange={(next) => {
          setBody(next);
          resize();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onCancel();
          } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && body().trim()) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <Show when={error()}>
        {(err) => (
          <p role="alert" class="m-0 text-xs text-danger">
            {err()}
          </p>
        )}
      </Show>
      <div class="flex items-center justify-end gap-1.5">
        <Button
          variant="ghost"
          size="xs"
          class="rounded-pill"
          disabled={saving()}
          onClick={() => props.onCancel()}
        >
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" size="xs" disabled={saving() || !body().trim()}>
          {saving() ? "…" : t("workspace.reviewComposerPost")}
        </Button>
      </div>
    </form>
  );
}

function HighlightedDiffContent(props: { line: DiffLine; language: string | undefined }) {
  const html = createMemo(() => {
    if (!props.language || props.line.kind === "meta" || !props.line.content) return undefined;
    return highlightedCode(props.line.content, props.language);
  });

  return (
    <Show
      when={html()}
      fallback={<span class="whitespace-pre pe-3">{props.line.content || " "}</span>}
    >
      {(markup) => <span class="whitespace-pre pe-3" innerHTML={markup()} />}
    </Show>
  );
}

export function CodeDiffFileBlock(props: {
  file: ChangeCodeDiffFile;
  defaultOpen: boolean;
  viewed: boolean;
  overrideOpen?: { readonly seq: number; readonly open: boolean } | undefined;
  findings: readonly ReviewFinding[];
  postedComments: readonly PostedCodeComment[];
  readOnly: boolean;
  onToggleViewed(filename: string): void;
  onOpenReview?: (() => void) | undefined;
  onComment(filename: string, body: string, line?: number): Promise<boolean>;
}) {
  const [manual, setManual] = createSignal<{ seq: number; open: boolean } | undefined>(undefined);
  const [fileCommentOpen, setFileCommentOpen] = createSignal(false);
  const [commentLine, setCommentLine] = createSignal<number | undefined>(undefined);

  const open = () => {
    const m = manual();
    const o = props.overrideOpen;
    if (m && (!o || m.seq >= o.seq)) return m.open;
    if (o) return o.open;
    return !props.viewed && props.defaultOpen;
  };
  const parts = () => splitCodePath(props.file.filename);
  const badge = () => CODE_STATUS_BADGE[props.file.status];
  const language = createMemo(() => codeLanguageForPath(props.file.filename));
  const hunks = createMemo(() => parseUnifiedPatch(props.file.patch));

  const anchoredFindings = createMemo(() => {
    const byLine = new Map<number, ReviewFinding[]>();
    const unanchored: ReviewFinding[] = [];
    const visibleNewLines = new Set<number>();
    for (const hunk of hunks()) {
      for (const line of hunk.lines) {
        if (line.newLine !== undefined) visibleNewLines.add(line.newLine);
      }
    }
    for (const finding of props.findings) {
      if (finding.line && visibleNewLines.has(finding.line)) {
        const list = byLine.get(finding.line);
        if (list) list.push(finding);
        else byLine.set(finding.line, [finding]);
      } else {
        unanchored.push(finding);
      }
    }
    return { byLine, unanchored };
  });

  const anchoredComments = createMemo(() => {
    const byLine = new Map<number, PostedCodeComment[]>();
    const fileLevel: PostedCodeComment[] = [];
    for (const item of props.postedComments) {
      if (item.line !== undefined) {
        const list = byLine.get(item.line);
        if (list) list.push(item);
        else byLine.set(item.line, [item]);
      } else {
        fileLevel.push(item);
      }
    }
    return { byLine, fileLevel };
  });

  return (
    <section
      id={codeFileAnchorId(props.file.filename)}
      class="code-diff-file scroll-mt-14 border-b border-line-subtle py-3 first:pt-1"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          class="group/file flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left shadow-none"
          aria-expanded={open() ? "true" : "false"}
          data-open={open() ? "" : undefined}
          onClick={() => setManual({ seq: (props.overrideOpen?.seq ?? 0) + 1, open: !open() })}
        >
          <span
            class="inline-flex size-3.5 flex-none items-center justify-center text-ink-faint transition-transform duration-[var(--duration-fast)] -rotate-90 group-data-[open]/file:rotate-0 [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
          <span class={`flex-none font-mono text-[11px] font-semibold ${badge().cls}`}>
            {badge().short}
          </span>
          <span
            class={`min-w-0 truncate font-mono text-xs font-medium ${
              props.viewed ? "text-ink-muted" : "text-ink"
            }`}
          >
            {parts().name}
          </span>
          <Show when={parts().dir}>
            {(dir) => (
              <span class="min-w-0 truncate font-mono text-[11px] text-ink-faint">{dir()}</span>
            )}
          </Show>
          <Show when={props.findings.length > 0}>
            <span class="inline-flex flex-none items-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] px-1.5 py-0 font-mono text-[10.5px] font-medium text-ink-muted">
              {props.findings.length}
            </span>
          </Show>
        </button>

        <div class="flex flex-none items-center gap-2 text-xs">
          <span class="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <Show when={props.file.additions > 0}>
              <span class="text-success">+{props.file.additions}</span>
            </Show>
            <Show when={props.file.deletions > 0}>
              <span class="text-danger">-{props.file.deletions}</span>
            </Show>
          </span>
          <Show when={!props.readOnly}>
            <button
              type="button"
              class="inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 font-sans text-xs font-medium text-ink-faint shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3"
              aria-expanded={fileCommentOpen() ? "true" : "false"}
              onClick={() => setFileCommentOpen((v) => !v)}
            >
              <Icon name="comment" />
              <span>{t("workspace.recordingComment")}</span>
            </button>
          </Show>
          <button
            type="button"
            class={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 px-2 font-sans text-[11px] font-medium shadow-none transition-colors ${
              props.viewed
                ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] text-ink"
                : "bg-transparent text-ink-faint hover:bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] hover:text-ink-muted"
            }`}
            aria-pressed={props.viewed ? "true" : "false"}
            onClick={() => {
              const nextViewed = !props.viewed;
              props.onToggleViewed(props.file.filename);
              setManual({ seq: (props.overrideOpen?.seq ?? 0) + 1, open: !nextViewed });
            }}
          >
            <span class={props.viewed ? "text-success" : undefined} aria-hidden="true">
              {props.viewed ? "✓" : "○"}
            </span>
            <span>{t("workspace.codeMarkViewed")}</span>
          </button>
        </div>
      </div>

      <Show when={fileCommentOpen()}>
        <div class="mt-2">
          <InlineCommentComposer
            targetLabel={props.file.filename}
            placeholder={t("workspace.codeCommentPlaceholder", { file: parts().name })}
            onSubmit={(text) => props.onComment(props.file.filename, text)}
            onCancel={() => setFileCommentOpen(false)}
          />
        </div>
      </Show>

      <Show when={anchoredComments().fileLevel.length > 0}>
        <div class="mt-2 grid gap-1.5">
          <For each={anchoredComments().fileLevel} keyed={(c) => c.id}>
            {(comment) => (
              <PostedCommentCard comment={comment()} onOpenReview={props.onOpenReview} />
            )}
          </For>
        </div>
      </Show>

      <Show when={open()}>
        <Show when={anchoredFindings().unanchored.length > 0}>
          <div class="mt-2 grid gap-1.5">
            <For each={anchoredFindings().unanchored}>
              {(finding) => (
                <CodeFindingCard
                  finding={finding}
                  filename={props.file.filename}
                  readOnly={props.readOnly}
                  onPromote={props.onComment}
                />
              )}
            </For>
          </div>
        </Show>

        <Show
          when={hunks().length > 0}
          fallback={
            <p class="m-0 mt-2 font-mono text-xs text-ink-faint">
              {t("workspace.codeDiffNoPatch")}
            </p>
          }
        >
          <div class="code-viewer mt-2 overflow-x-auto rounded-md border border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] font-mono text-[11.5px] leading-[1.55]">
            <For each={hunks()}>
              {(hunk, hunkIdx) => (
                <div class={hunkIdx() > 0 ? "border-t border-line-subtle/60" : undefined}>
                  <Show when={hunk.context || hunkIdx() > 0}>
                    <div class="flex items-center gap-2 bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-1 text-[11px] text-ink-faint">
                      <span class="tabular-nums">L{hunk.newStart}</span>
                      <Show when={hunk.context}>
                        <span class="truncate">{hunk.context}</span>
                      </Show>
                    </div>
                  </Show>
                  <For each={hunk.lines}>
                    {(line) => {
                      const targetLine = () => line.newLine ?? line.oldLine;
                      const lineFindings = () =>
                        line.newLine !== undefined
                          ? (anchoredFindings().byLine.get(line.newLine) ?? [])
                          : [];
                      const lineComments = () => {
                        const num = targetLine();
                        return num !== undefined ? (anchoredComments().byLine.get(num) ?? []) : [];
                      };
                      const isCommentingHere = () =>
                        commentLine() !== undefined && commentLine() === targetLine();
                      return (
                        <>
                          <div
                            class={`group/line grid grid-cols-[2.25rem_2.25rem_1.25rem_minmax(0,1fr)] items-stretch ${LINE_ROW_CLASS[line.kind]}`}
                          >
                            <span class="select-none px-1.5 text-end text-[10.5px] text-ink-faint/70 tabular-nums">
                              {line.oldLine ?? ""}
                            </span>
                            <span class="relative select-none border-e border-line-subtle/45 px-1.5 text-end text-[10.5px] text-ink-faint/70 tabular-nums">
                              <span>{line.newLine ?? ""}</span>
                              <Show when={!props.readOnly && targetLine() !== undefined}>
                                <button
                                  type="button"
                                  class="absolute inset-y-0 start-0.5 my-auto inline-grid size-4 cursor-pointer place-items-center rounded-pill border-0 bg-river-deep p-0 font-sans text-[11px] font-semibold leading-none text-ink-inverse opacity-0 shadow-none transition-opacity group-hover/line:opacity-100 focus-visible:opacity-100"
                                  aria-label={t("workspace.codeCommentLineAria", {
                                    line: targetLine() ?? 0,
                                  })}
                                  title={t("workspace.codeCommentLineAria", {
                                    line: targetLine() ?? 0,
                                  })}
                                  onClick={() => {
                                    const num = targetLine();
                                    setCommentLine((prev) => (prev === num ? undefined : num));
                                  }}
                                >
                                  +
                                </button>
                              </Show>
                            </span>
                            <span
                              class={`select-none text-center font-semibold ${LINE_MARKER_CLASS[line.kind]}`}
                              aria-hidden="true"
                            >
                              {LINE_MARKER[line.kind]}
                            </span>
                            <HighlightedDiffContent line={line} language={language()} />
                          </div>

                          <Show when={lineFindings().length > 0}>
                            <div class="grid gap-1.5 border-y border-line-subtle/50 bg-transparent px-3 py-2">
                              <For each={lineFindings()}>
                                {(finding) => (
                                  <CodeFindingCard
                                    finding={finding}
                                    filename={props.file.filename}
                                    readOnly={props.readOnly}
                                    onPromote={props.onComment}
                                  />
                                )}
                              </For>
                            </div>
                          </Show>

                          <Show when={lineComments().length > 0}>
                            <div class="grid gap-1.5 border-y border-line-subtle/50 bg-transparent px-3 py-2">
                              <For each={lineComments()} keyed={(c) => c.id}>
                                {(comment) => (
                                  <PostedCommentCard
                                    comment={comment()}
                                    onOpenReview={props.onOpenReview}
                                  />
                                )}
                              </For>
                            </div>
                          </Show>

                          <Show when={isCommentingHere()}>
                            <div class="border-y border-line-subtle/50 bg-transparent px-3 py-2">
                              <InlineCommentComposer
                                targetLabel={`${parts().name}:L${targetLine() ?? 0}`}
                                placeholder={t("workspace.codeCommentLinePlaceholder", {
                                  file: parts().name,
                                  line: targetLine() ?? 0,
                                })}
                                onSubmit={(text) =>
                                  props.onComment(props.file.filename, text, targetLine())
                                }
                                onCancel={() => setCommentLine(undefined)}
                              />
                            </div>
                          </Show>
                        </>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
            <Show when={props.file.truncated}>
              <div class="border-t border-line-subtle/60 px-3 py-1.5 text-[11px] text-ink-faint">
                {t("workspace.codeDiffTruncated")}
              </div>
            </Show>
          </div>
        </Show>
      </Show>
    </section>
  );
}
