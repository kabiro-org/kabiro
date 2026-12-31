import { createMemo, createSignal, For, Show } from "solid-js";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { highlightCodeLines } from "../../planning/editor/markdown";
import { plainErrorMessage } from "../../shared/command-error";
import type { ChangeCodeDiffFile } from "../delivery/contracts";
import { ReviewComposer } from "./feedback-item";
import { codeLanguageForPath, type DiffLine, parseUnifiedPatch } from "./panel-state";

export type ReviewFinding = CandidateReviewResult["findings"][number];
export type CodeCommentSide = "old" | "new";
export type PostedCodeComment = {
  readonly id: string;
  readonly filename: string;
  readonly line?: number | undefined;
  readonly side?: CodeCommentSide | undefined;
  readonly body: string;
  readonly author?: string | undefined;
  readonly resolved?: boolean | undefined;
};

const BADGE: Record<ChangeCodeDiffFile["status"], readonly [string, string]> = {
  added: ["A", "text-success"],
  modified: ["M", "text-ink-muted"],
  deleted: ["D", "text-danger"],
  renamed: ["R", "text-ink-muted"],
};
const LINE: Record<DiffLine["kind"], readonly [string, string, string]> = {
  add: [
    "bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] text-ink",
    "text-success",
    "+",
  ],
  del: [
    "bg-[color-mix(in_srgb,var(--color-danger)_9%,transparent)] text-ink-soft",
    "text-danger",
    "-",
  ],
  context: ["text-ink", "text-ink-faint/50", " "],
  meta: ["text-ink-faint italic", "text-ink-faint", ""],
};
const CARD =
  "grid gap-1 rounded-md bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-2 font-sans text-xs";
const ANNEX = "grid gap-1.5 border-y border-line-subtle/50 px-3 py-2";

export const pushGrouped = <K, V>(map: Map<K, V[]>, key: K, item: V) => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

function resolveCommentAnchor(
  comment: PostedCodeComment,
  visibleNew: ReadonlySet<number>,
  visibleOld: ReadonlySet<number>,
): string | null {
  const { line, side } = comment;
  if (line === undefined) return null;
  if (side === "old") return visibleOld.has(line) ? `old:${line}` : null;
  if (side === "new") return visibleNew.has(line) ? `new:${line}` : null;
  if (visibleNew.has(line)) return `new:${line}`;
  return visibleOld.has(line) ? `old:${line}` : null;
}

export function CodeDiffFileBlock(props: {
  file: ChangeCodeDiffFile;
  open: boolean;
  patchLoading?: boolean | undefined;
  findings: readonly ReviewFinding[];
  postedComments: readonly PostedCodeComment[];
  readOnly: boolean;
  onToggleOpen?: ((open: boolean) => void) | undefined;
  onOpenReview?: (() => void) | undefined;
  onComment(
    filename: string,
    body: string,
    line?: number,
    side?: CodeCommentSide,
  ): Promise<boolean>;
}) {
  const [target, setTarget] = createSignal<{
    key: string;
    line?: number;
    side?: CodeCommentSide;
  } | null>(null);
  const [draft, setDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [err, setErr] = createSignal("");
  const name = () => props.file.filename.slice(props.file.filename.lastIndexOf("/") + 1);
  const dir = () => {
    const i = props.file.filename.lastIndexOf("/");
    return i < 0 ? "" : props.file.filename.slice(0, i);
  };

  const hunks = createMemo(() => {
    if (!props.open) return [];
    const lang = codeLanguageForPath(props.file.filename);
    return parseUnifiedPatch(props.file.patch).map((hunk, hi) => {
      const code = hunk.lines.filter((line) => line.kind !== "meta");
      const highlighted = lang
        ? highlightCodeLines(
            code.map((line) => line.content),
            lang,
          )
        : [];
      let index = 0;
      return {
        ...hunk,
        key: `${hi}:${hunk.oldStart}:${hunk.newStart}`,
        lines: hunk.lines.map((line, li) => ({
          ...line,
          key: `${li}:${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}`,
          html: line.kind !== "meta" ? highlighted[index++] : undefined,
        })),
      };
    });
  });

  const anchored = createMemo(() => {
    const [findByLine, unanchored, commByAnchor, fileComments] = [
      new Map<number, ReviewFinding[]>(),
      [] as ReviewFinding[],
      new Map<string, PostedCodeComment[]>(),
      [] as PostedCodeComment[],
    ];
    const visibleNew = new Set<number>();
    const visibleOld = new Set<number>();
    for (const h of hunks()) {
      for (const l of h.lines) {
        if (l.newLine !== undefined) visibleNew.add(l.newLine);
        if (l.kind === "del" && l.oldLine !== undefined) visibleOld.add(l.oldLine);
      }
    }
    for (const f of props.findings)
      if (f.line && visibleNew.has(f.line)) pushGrouped(findByLine, f.line, f);
      else unanchored.push(f);
    for (const c of props.postedComments) {
      const anchor = resolveCommentAnchor(c, visibleNew, visibleOld);
      if (anchor) pushGrouped(commByAnchor, anchor, c);
      else fileComments.push(c);
    }
    return { findByLine, unanchored, commByAnchor, fileComments };
  });

  const submitComment = async (e: SubmitEvent, line?: number, side?: CodeCommentSide) => {
    e.preventDefault();
    const text = draft().trim();
    if (!text || saving()) return;
    setSaving(true);
    setErr("");
    try {
      if (await props.onComment(props.file.filename, text, line, side)) {
        setDraft("");
        setTarget(null);
      }
    } catch (cause) {
      setErr(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.reviewSaveFailedRetry"),
      );
    } finally {
      setSaving(false);
    }
  };

  const renderFindings = (items: readonly ReviewFinding[], cls: string) =>
    items.length > 0 && (
      <div class={cls}>
        <For each={items} keyed={(f) => `${f.severity}:${f.title}:${f.line ?? ""}`}>
          {(f) => (
            <div class={CARD}>
              <div class="flex flex-wrap items-center gap-1.5">
                <span class={f().severity === "blocking" ? "text-danger" : "text-ink-faint"}>
                  {t(
                    f().severity === "blocking"
                      ? "workspace.codeFindingNeedsFix"
                      : "workspace.codeFindingSuggestion",
                  )}
                </span>
                <strong class="font-medium text-ink">{f().title}</strong>
                {f().line && <span class="font-mono text-2xs text-ink-faint">L{f().line}</span>}
              </div>
              <p class="m-0 text-ink-muted">{f().explanation}</p>
            </div>
          )}
        </For>
      </div>
    );

  const renderComments = (items: readonly PostedCodeComment[], cls: string) =>
    items.length > 0 && (
      <div class={cls}>
        <For each={items} keyed={(c) => c.id}>
          {(c) => (
            <div class={CARD}>
              <div class="flex items-center justify-between gap-2 text-2xs text-ink-muted">
                <span>
                  {c().author || t(c().resolved ? "common.resolved" : "workspace.codeCommentSaved")}
                  {c().line ? ` · L${c().line}` : ""}
                </span>
                {props.onOpenReview && (
                  <button
                    type="button"
                    class="min-h-0 cursor-pointer border-0 bg-transparent p-0 text-2xs text-ink-muted hover:text-ink"
                    onClick={() => props.onOpenReview?.()}
                  >
                    {t("workspace.codeCommentViewInReview")}
                  </button>
                )}
              </div>
              <p class="m-0 whitespace-pre-wrap text-ink">{c().body}</p>
            </div>
          )}
        </For>
      </div>
    );

  return (
    <section class="code-diff-file border-b border-line-subtle py-3 first:pt-1">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          class="group/file flex min-h-0 min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
          aria-expanded={props.open ? "true" : "false"}
          data-open={props.open ? "" : undefined}
          onClick={() => props.onToggleOpen?.(!props.open)}
        >
          <span
            class="inline-flex size-3.5 text-ink-faint -rotate-90 group-data-[open]/file:rotate-0 [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
          <span class={`font-mono text-2xs font-semibold ${BADGE[props.file.status][1]}`}>
            {BADGE[props.file.status][0]}
          </span>
          <span class="truncate font-mono text-xs font-medium text-ink">{name()}</span>
          {dir() && <span class="truncate font-mono text-2xs text-ink-faint">{dir()}</span>}
          {props.findings.length > 0 && (
            <span class="rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] px-1.5 font-mono text-2xs text-ink-muted">
              {props.findings.length}
            </span>
          )}
        </button>
        <span class="font-mono text-2xs tabular-nums">
          {props.file.additions > 0 && <span class="text-success">+{props.file.additions}</span>}{" "}
          {props.file.deletions > 0 && <span class="text-danger">-{props.file.deletions}</span>}
        </span>
      </div>
      {renderComments(anchored().fileComments, "mt-2 grid gap-1.5")}
      {props.open && (
        <>
          {renderFindings(anchored().unanchored, "mt-2 grid gap-1.5")}
          <Show
            when={hunks().length > 0}
            fallback={
              <p class="m-0 mt-2 font-mono text-xs text-ink-faint">
                {props.patchLoading
                  ? t("workspace.codeDiffLoading")
                  : t("workspace.codeDiffNoPatch")}
              </p>
            }
          >
            <div class="mt-2 overflow-x-auto rounded-md border border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] font-mono text-2xs leading-[1.55]">
              <For each={hunks()} keyed={(h) => h.key}>
                {(hunk, hi) => (
                  <div class={hi() > 0 ? "border-t border-line-subtle/60" : undefined}>
                    {(hunk().context || hi() > 0) && (
                      <div class="flex gap-2 bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-1 text-2xs text-ink-faint">
                        <span>L{hunk().newStart}</span>
                        <span class="truncate">{hunk().context}</span>
                      </div>
                    )}
                    <For each={hunk().lines} keyed={(l) => l.key}>
                      {(line) => {
                        const side = (): CodeCommentSide => (line().kind === "del" ? "old" : "new");
                        const ln = () => (side() === "old" ? line().oldLine : line().newLine);
                        const style = () => LINE[line().kind];
                        return (
                          <>
                            <div
                              class={`group/line grid grid-cols-[2.25rem_2.25rem_1.25rem_minmax(0,1fr)] items-stretch ${style()[0]}`}
                            >
                              <span class="select-none px-1.5 text-end text-2xs tabular-nums text-ink-faint/70">
                                {line().oldLine ?? ""}
                              </span>
                              <span class="relative select-none border-e border-line-subtle/45 px-1.5 text-end text-2xs tabular-nums text-ink-faint/70">
                                {line().newLine ?? ""}
                                {!props.readOnly && ln() !== undefined && (
                                  <button
                                    type="button"
                                    class="absolute inset-y-0 start-0.5 my-auto inline-grid size-4 min-h-0 cursor-pointer place-items-center rounded-pill border-0 bg-river-deep p-0 font-sans text-2xs font-semibold text-ink-inverse opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100"
                                    aria-label={t("workspace.codeCommentLineAria", {
                                      line: ln() ?? 0,
                                    })}
                                    onClick={() =>
                                      setTarget((p) =>
                                        p?.key === line().key
                                          ? null
                                          : {
                                              key: line().key,
                                              side: side(),
                                              ...(ln() !== undefined
                                                ? { line: ln() as number }
                                                : {}),
                                            },
                                      )
                                    }
                                  >
                                    +
                                  </button>
                                )}
                              </span>
                              <span
                                class={`select-none text-center font-semibold ${style()[1]}`}
                                aria-hidden="true"
                              >
                                {style()[2]}
                              </span>
                              {line().html ? (
                                <span
                                  class="whitespace-pre pe-3"
                                  innerHTML={line().html as string}
                                />
                              ) : (
                                <span class="whitespace-pre pe-3">{line().content || " "}</span>
                              )}
                            </div>
                            {renderFindings(
                              line().newLine !== undefined
                                ? (anchored().findByLine.get(line().newLine as number) ?? [])
                                : [],
                              ANNEX,
                            )}
                            {renderComments(
                              ln() !== undefined
                                ? (anchored().commByAnchor.get(`${side()}:${ln()}`) ?? [])
                                : [],
                              ANNEX,
                            )}
                            {target()?.key === line().key && (
                              <div class={ANNEX}>
                                <ReviewComposer
                                  active
                                  body={draft()}
                                  busy={saving()}
                                  source={`${name()}:L${ln() ?? 0}`}
                                  error={err() || undefined}
                                  placeholder={t("workspace.codeCommentLinePlaceholder", {
                                    file: name(),
                                    line: ln() ?? 0,
                                  })}
                                  onBody={setDraft}
                                  onSubmit={(e) => void submitComment(e, ln(), side())}
                                  onClose={() => {
                                    setTarget(null);
                                    setErr("");
                                  }}
                                />
                              </div>
                            )}
                          </>
                        );
                      }}
                    </For>
                  </div>
                )}
              </For>
              {props.file.truncated && (
                <div class="border-t border-line-subtle/60 px-3 py-1.5 text-2xs text-ink-faint">
                  {t("workspace.codeDiffTruncated")}
                </div>
              )}
            </div>
          </Show>
        </>
      )}
    </section>
  );
}
