import { createMemo, createSignal, For, Show } from "solid-js";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { highlightedCode } from "../../planning/editor/client";
import { plainErrorMessage } from "../../shared/command-error";
import type { ChangeCodeDiffFile } from "../delivery/contracts";
import { ReviewComposer } from "./feedback-item";
import { codeLanguageForPath, type DiffLine, parseUnifiedPatch } from "./panel-state";

export type ReviewFinding = CandidateReviewResult["findings"][number];
export type PostedCodeComment = {
  readonly id: string;
  readonly filename: string;
  readonly line?: number | undefined;
  readonly body: string;
  readonly author?: string | undefined;
  readonly resolved?: boolean | undefined;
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

const LINE_STYLE: Record<DiffLine["kind"], { row: string; markerCls: string; marker: string }> = {
  add: {
    row: "bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] text-ink",
    markerCls: "text-success",
    marker: "+",
  },
  del: {
    row: "bg-[color-mix(in_srgb,var(--color-danger)_9%,transparent)] text-ink-soft",
    markerCls: "text-danger",
    marker: "-",
  },
  context: { row: "text-ink", markerCls: "text-ink-faint/50", marker: " " },
  meta: { row: "text-ink-faint italic", markerCls: "text-ink-faint", marker: "" },
};

const CARD_CLS =
  "grid gap-1 rounded-md bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-2 font-sans text-xs";
const LINE_ANNEX_CLS = "grid gap-1.5 border-y border-line-subtle/50 bg-transparent px-3 py-2";

export const splitCodePath = (filename: string) => {
  const idx = filename.lastIndexOf("/");
  return idx < 0
    ? { name: filename }
    : { name: filename.slice(idx + 1), dir: filename.slice(0, idx) };
};
export const codeFileAnchorId = (filename: string) =>
  `code-diff-${filename.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
export const pushGrouped = <K, V>(map: Map<K, V[]>, key: K, item: V) => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

function CodeFindingCard(props: {
  finding: ReviewFinding;
  filename: string;
  readOnly: boolean;
  onPromote(filename: string, text: string, line?: number): Promise<boolean>;
}) {
  const [promoting, setPromoting] = createSignal(false);
  const [promoted, setPromoted] = createSignal(false);
  const [promoteError, setPromoteError] = createSignal("");
  async function promote() {
    if (promoting() || promoted()) return;
    setPromoting(true);
    setPromoteError("");
    try {
      if (
        await props.onPromote(
          props.filename,
          `${props.finding.title} — ${props.finding.explanation}`,
          props.finding.line ?? undefined,
        )
      )
        setPromoted(true);
      else setPromoteError(t("workspace.reviewSaveFailedRetry"));
    } catch (cause) {
      setPromoteError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.reviewSaveFailedRetry"),
      );
    } finally {
      setPromoting(false);
    }
  }
  return (
    <div class={CARD_CLS}>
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
            {(line) => (
              <span class="font-mono text-[11px] tabular-nums text-ink-faint">L{line()}</span>
            )}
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
      <Show when={promoteError()}>
        {(err) => (
          <p class="m-0 text-xs text-danger" role="alert">
            {err()}
          </p>
        )}
      </Show>
    </div>
  );
}

const FindingList = (props: {
  items: readonly ReviewFinding[];
  filename: string;
  readOnly: boolean;
  class: string;
  onPromote(filename: string, text: string, line?: number): Promise<boolean>;
}) => (
  <Show when={props.items.length > 0}>
    <div class={props.class}>
      <For each={props.items} keyed={(f) => `${f.severity}:${f.title}:${f.line ?? ""}`}>
        {(finding) => (
          <CodeFindingCard
            finding={finding()}
            filename={props.filename}
            readOnly={props.readOnly}
            onPromote={props.onPromote}
          />
        )}
      </For>
    </div>
  </Show>
);

const CommentList = (props: {
  items: readonly PostedCodeComment[];
  class: string;
  onOpenReview?: (() => void) | undefined;
}) => (
  <Show when={props.items.length > 0}>
    <div class={props.class}>
      <For each={props.items} keyed={(c) => c.id}>
        {(comment) => (
          <div class={CARD_CLS}>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-muted">
                <span
                  class={`size-1.5 rounded-full ${comment().resolved ? "bg-success" : "bg-river-deep"}`}
                  aria-hidden="true"
                />
                <span>
                  {comment().author ||
                    t(comment().resolved ? "common.resolved" : "workspace.codeCommentSaved")}
                </span>
                <Show when={comment().resolved}>
                  <span class="rounded-pill bg-success-soft px-1.5 py-0 text-[10px] font-medium text-[var(--color-success)]">
                    {t("common.resolved")}
                  </span>
                </Show>
                <Show when={comment().line}>
                  {(line) => <span class="font-mono tabular-nums text-ink-faint">· L{line()}</span>}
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
            <p class="m-0 whitespace-pre-wrap leading-[1.5] text-ink">{comment().body}</p>
          </div>
        )}
      </For>
    </div>
  </Show>
);

function CodeCommentBox(props: {
  targetLabel: string;
  placeholder: string;
  onSubmit(text: string): Promise<boolean>;
  onCancel(): void;
}) {
  const [body, setBody] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const text = body().trim();
    if (!text || saving()) return;
    setSaving(true);
    setError("");
    try {
      if (await props.onSubmit(text)) {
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
    <ReviewComposer
      plain
      active
      body={body()}
      busy={saving()}
      source={props.targetLabel}
      hint={t("workspace.codeCommentHint")}
      error={error() || undefined}
      placeholder={props.placeholder}
      onBody={setBody}
      onSubmit={(e) => void submit(e)}
      onCancel={props.onCancel}
    />
  );
}

export function CodeDiffFileBlock(props: {
  file: ChangeCodeDiffFile;
  open: boolean;
  viewed: boolean;
  findings: readonly ReviewFinding[];
  postedComments: readonly PostedCodeComment[];
  readOnly: boolean;
  onToggleOpen?: ((open: boolean) => void) | undefined;
  onToggleViewed(filename: string): void;
  onOpenReview?: (() => void) | undefined;
  onComment(filename: string, body: string, line?: number): Promise<boolean>;
}) {
  const [fileCommentOpen, setFileCommentOpen] = createSignal(false);
  const [commentLineKey, setCommentLineKey] = createSignal<string | undefined>(undefined);
  const parts = () => splitCodePath(props.file.filename);
  const badge = () => CODE_STATUS_BADGE[props.file.status];
  const hunks = createMemo(() => {
    const lang = codeLanguageForPath(props.file.filename);
    return parseUnifiedPatch(props.file.patch).map((hunk, hi) => ({
      ...hunk,
      key: `${hi}:${hunk.oldStart}:${hunk.newStart}`,
      lines: hunk.lines.map((line, li) => ({
        ...line,
        key: `${li}:${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}`,
        html:
          lang && line.kind !== "meta" && line.content
            ? highlightedCode(line.content, lang)
            : undefined,
      })),
    }));
  });

  const anchoredFindings = createMemo(() => {
    const byLine = new Map<number, ReviewFinding[]>();
    const unanchored: ReviewFinding[] = [];
    const visibleNew = new Set(
      hunks().flatMap((h) => h.lines.flatMap((l) => (l.newLine !== undefined ? [l.newLine] : []))),
    );
    for (const f of props.findings) {
      if (f.line && visibleNew.has(f.line)) pushGrouped(byLine, f.line, f);
      else unanchored.push(f);
    }
    return { byLine, unanchored };
  });

  const anchoredComments = createMemo(() => {
    const byLine = new Map<number, PostedCodeComment[]>();
    const fileLevel: PostedCodeComment[] = [];
    for (const c of props.postedComments) {
      if (c.line !== undefined) pushGrouped(byLine, c.line, c);
      else fileLevel.push(c);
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
          aria-expanded={props.open ? "true" : "false"}
          data-open={props.open ? "" : undefined}
          onClick={() => props.onToggleOpen?.(!props.open)}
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
            class={`min-w-0 truncate font-mono text-xs font-medium ${props.viewed ? "text-ink-muted" : "text-ink"}`}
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
            class={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border-0 px-2 font-sans text-[11px] font-medium shadow-none transition-colors ${props.viewed ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] text-ink" : "bg-transparent text-ink-faint hover:bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] hover:text-ink-muted"}`}
            aria-pressed={props.viewed ? "true" : "false"}
            onClick={() => {
              const nextViewed = !props.viewed;
              props.onToggleViewed(props.file.filename);
              props.onToggleOpen?.(!nextViewed);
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
          <CodeCommentBox
            targetLabel={props.file.filename}
            placeholder={t("workspace.codeCommentPlaceholder", { file: parts().name })}
            onSubmit={(text) => props.onComment(props.file.filename, text)}
            onCancel={() => setFileCommentOpen(false)}
          />
        </div>
      </Show>

      <CommentList
        items={anchoredComments().fileLevel}
        class="mt-2 grid gap-1.5"
        onOpenReview={props.onOpenReview}
      />

      <Show when={props.open}>
        <FindingList
          items={anchoredFindings().unanchored}
          filename={props.file.filename}
          readOnly={props.readOnly}
          class="mt-2 grid gap-1.5"
          onPromote={props.onComment}
        />
        <Show
          when={hunks().length > 0}
          fallback={
            <p class="m-0 mt-2 font-mono text-xs text-ink-faint">
              {t("workspace.codeDiffNoPatch")}
            </p>
          }
        >
          <div class="code-viewer mt-2 overflow-x-auto rounded-md border border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] font-mono text-[11.5px] leading-[1.55]">
            <For each={hunks()} keyed={(h) => h.key}>
              {(hunk, hi) => (
                <div class={hi() > 0 ? "border-t border-line-subtle/60" : undefined}>
                  <Show when={hunk().context || hi() > 0}>
                    <div class="flex items-center gap-2 bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-1 text-[11px] text-ink-faint">
                      <span class="tabular-nums">L{hunk().newStart}</span>
                      <Show when={hunk().context}>
                        <span class="truncate">{hunk().context}</span>
                      </Show>
                    </div>
                  </Show>
                  <For each={hunk().lines} keyed={(l) => l.key}>
                    {(line) => {
                      const targetLine = () => line().newLine ?? line().oldLine;
                      const style = () => LINE_STYLE[line().kind];
                      const lineFindings = () =>
                        line().newLine !== undefined
                          ? (anchoredFindings().byLine.get(line().newLine as number) ?? [])
                          : [];
                      const lineComments = () =>
                        targetLine() !== undefined
                          ? (anchoredComments().byLine.get(targetLine() as number) ?? [])
                          : [];
                      return (
                        <>
                          <div
                            class={`group/line grid grid-cols-[2.25rem_2.25rem_1.25rem_minmax(0,1fr)] items-stretch ${style().row}`}
                          >
                            <span class="select-none px-1.5 text-end text-[10.5px] text-ink-faint/70 tabular-nums">
                              {line().oldLine ?? ""}
                            </span>
                            <span class="relative select-none border-e border-line-subtle/45 px-1.5 text-end text-[10.5px] text-ink-faint/70 tabular-nums">
                              <span>{line().newLine ?? ""}</span>
                              <Show when={!props.readOnly && targetLine() !== undefined}>
                                <button
                                  type="button"
                                  class="absolute inset-y-0 start-0.5 my-auto inline-grid size-4 cursor-pointer place-items-center rounded-pill border-0 bg-river-deep p-0 font-sans text-[11px] font-semibold leading-none text-ink-inverse opacity-0 shadow-none transition-opacity group-hover/line:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                                  aria-label={t("workspace.codeCommentLineAria", {
                                    line: targetLine() ?? 0,
                                  })}
                                  data-tip={t("workspace.codeCommentLineAria", {
                                    line: targetLine() ?? 0,
                                  })}
                                  onClick={() =>
                                    setCommentLineKey((p) =>
                                      p === line().key ? undefined : line().key,
                                    )
                                  }
                                >
                                  +
                                </button>
                              </Show>
                            </span>
                            <span
                              class={`select-none text-center font-semibold ${style().markerCls}`}
                              aria-hidden="true"
                            >
                              {style().marker}
                            </span>
                            <Show
                              when={line().html}
                              fallback={
                                <span class="whitespace-pre pe-3">{line().content || " "}</span>
                              }
                            >
                              {(markup) => (
                                <span class="whitespace-pre pe-3" innerHTML={markup()} />
                              )}
                            </Show>
                          </div>
                          <FindingList
                            items={lineFindings()}
                            filename={props.file.filename}
                            readOnly={props.readOnly}
                            class={LINE_ANNEX_CLS}
                            onPromote={props.onComment}
                          />
                          <CommentList
                            items={lineComments()}
                            class={LINE_ANNEX_CLS}
                            onOpenReview={props.onOpenReview}
                          />
                          <Show when={commentLineKey() === line().key}>
                            <div class="border-y border-line-subtle/50 bg-transparent px-3 py-2">
                              <CodeCommentBox
                                targetLabel={`${parts().name}:L${targetLine() ?? 0}`}
                                placeholder={t("workspace.codeCommentLinePlaceholder", {
                                  file: parts().name,
                                  line: targetLine() ?? 0,
                                })}
                                onSubmit={(text) =>
                                  props.onComment(props.file.filename, text, targetLine())
                                }
                                onCancel={() => setCommentLineKey(undefined)}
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
