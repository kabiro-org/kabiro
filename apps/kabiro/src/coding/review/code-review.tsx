import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { rpc } from "../../platform/rpc/client";
import type { ChangeCodeDiff } from "../delivery/contracts";
import { type ChangeGuideDelivery, type CodeChecksDrawerTab, CodeChecksStrip } from "./code-checks";
import {
  CODE_STATUS_BADGE,
  CodeDiffFileBlock,
  codeFileAnchorId,
  type PostedCodeComment,
  pushGrouped,
  type ReviewFinding,
  splitCodePath,
} from "./code-diff-file";
import type { useReviewFeedback } from "./feedback-item";
import { formatCodeCommentBody, type ReviewCriterionItem } from "./panel-state";

const CODE_COMMENT_PREFIX = /^`([^`:]+?)(?::L(\d+))?`:\s*([\s\S]+)$/;
const STRIP_ACTION =
  "inline-flex cursor-pointer items-center rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink";

export function CodeReviewPanel(props: {
  review: ReturnType<typeof useReviewFeedback>;
  changeID: string;
  headSha?: string | null | undefined;
  chatSplitOpen?: boolean | undefined;
  readOnly: boolean;
  delivery?: ChangeGuideDelivery | undefined;
  requirement?: RequirementContent | undefined;
  criteria?: readonly ReviewCriterionItem[] | undefined;
  findings?: CandidateReviewResult["findings"] | undefined;
  activeChecksDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleChecksDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
  onOpenReview?: (() => void) | undefined;
}) {
  const review = props.review;
  const [searchQuery, setSearchQuery] = createSignal("");
  const diffQuery = createAsyncRead<ChangeCodeDiff, { id: string; sha: string; pr: number }>({
    scope: () =>
      props.changeID
        ? {
            id: props.changeID,
            sha: props.headSha ?? "",
            pr: props.delivery?.pullRequestNumber ?? 0,
          }
        : undefined,
    fetch: (s, signal) => rpc.getChangeDiff(s.id, signal),
    fallbackError: t("workspace.codeDiffLoadFailed"),
  });

  const data = diffQuery.data;
  const findingsByPath = createMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const f of props.findings ?? []) if (f.path) pushGrouped(map, f.path, f);
    return map;
  });
  const openFilesKey = createMemo(
    () => `${props.changeID}:${data()?.headSha ?? ""}:${Boolean(data()?.files.length)}`,
  );
  const [openFiles, setOpenFiles] = createSignal<Set<string>>(() => {
    void openFilesKey();
    return untrack(() => {
      const files = data()?.files ?? [];
      if (!files.length) return new Set<string>();
      const byPath = findingsByPath();
      const hasFindings = files.some((f) => (byPath.get(f.filename)?.length ?? 0) > 0);
      return new Set(
        files
          .filter((f, idx) => (hasFindings ? (byPath.get(f.filename)?.length ?? 0) > 0 : idx < 8))
          .map((f) => f.filename),
      );
    });
  });
  const toggleFile = (filename: string, open?: boolean) =>
    setOpenFiles((prev) => {
      const next = new Set(prev);
      if (open ?? !next.has(filename)) next.add(filename);
      else next.delete(filename);
      return next;
    });

  const visibleFiles = createMemo(() => {
    const q = searchQuery().trim().toLowerCase();
    return (data()?.files ?? []).filter((f) => !q || f.filename.toLowerCase().includes(q));
  });
  const commentsByPath = createMemo(() => {
    const map = new Map<string, PostedCodeComment[]>();
    for (const item of review.feedback()) {
      const m = CODE_COMMENT_PREFIX.exec(item.messages[0]?.body ?? "");
      if (m?.[1] && m[3])
        pushGrouped(map, m[1], {
          id: item.id,
          filename: m[1],
          line: m[2] ? Number(m[2]) : undefined,
          body: m[3],
          author: item.author || undefined,
          resolved: item.state === "resolved",
        });
    }
    return map;
  });

  const hasFiles = () => (data()?.files.length ?? 0) > 1;
  const showSidebar = () => !props.chatSplitOpen && !props.activeChecksDrawer && hasFiles();
  const allExpanded = () =>
    visibleFiles().length > 0 && visibleFiles().every((f) => openFiles().has(f.filename));
  const handleComment = (filename: string, text: string, line?: number) =>
    review.createFeedback({
      kind: "thread",
      body: formatCodeCommentBody(filename, text, line),
    });

  return (
    <section
      class="code-review-panel @container/code-review grid gap-4"
      aria-label={t("workspace.codeReviewAria")}
    >
      <CodeChecksStrip
        delivery={props.delivery}
        requirement={props.requirement}
        criteria={props.criteria}
        diffMeta={data()}
        activeDrawer={props.activeChecksDrawer}
        onToggleDrawer={props.onToggleChecksDrawer}
        leading={
          <Show when={props.activeChecksDrawer && hasFiles()}>
            <button
              type="button"
              class={STRIP_ACTION}
              onClick={() =>
                props.activeChecksDrawer && props.onToggleChecksDrawer?.(props.activeChecksDrawer)
              }
            >
              {t("workspace.codeToggleFiles")}
            </button>
          </Show>
        }
        trailing={
          <Show when={visibleFiles().length > 1}>
            <button
              type="button"
              class={STRIP_ACTION}
              onClick={() =>
                setOpenFiles(
                  allExpanded()
                    ? new Set<string>()
                    : new Set(visibleFiles().map((f) => f.filename)),
                )
              }
            >
              {t(allExpanded() ? "workspace.codeCollapseAll" : "workspace.codeExpandAll")}
            </button>
          </Show>
        }
      />
      <Show
        when={data()}
        fallback={
          <Show
            when={diffQuery.error()}
            fallback={
              <p class="m-0 py-4 text-xs text-ink-muted" role="status">
                {t("workspace.codeDiffLoading")}
              </p>
            }
          >
            {(err) => (
              <div class="flex flex-wrap items-center gap-3 py-4" role="alert">
                <p class="m-0 text-xs text-danger">{err()}</p>
                <Button
                  variant="quiet"
                  size="sm"
                  class="h-7 min-h-7 px-2.5 py-0 text-xs"
                  onClick={() => void diffQuery.reload()}
                >
                  {t("common.retry")}
                </Button>
              </div>
            )}
          </Show>
        }
      >
        {(diff) => (
          <div
            class={`grid min-w-0 items-start gap-6 ${showSidebar() ? "@min-[860px]/code-review:grid-cols-[14.5rem_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)]"}`}
          >
            <Show when={showSidebar()}>
              <aside
                class="code-file-sidebar hidden min-w-0 self-start @min-[860px]/code-review:sticky @min-[860px]/code-review:top-4 @min-[860px]/code-review:grid @min-[860px]/code-review:max-h-[calc(100vh-9rem)] @min-[860px]/code-review:gap-3 @min-[860px]/code-review:overflow-y-auto @min-[860px]/code-review:pe-3"
                aria-label={t("workspace.codeSidebarAria")}
              >
                <div class="flex items-center rounded-md border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 py-1 focus-within:border-line-subtle">
                  <Input
                    type="text"
                    class="h-5 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 font-sans text-xs text-ink shadow-none outline-none placeholder:text-ink-faint"
                    aria-label={t("workspace.codeFilterPlaceholder")}
                    placeholder={t("workspace.codeFilterPlaceholder")}
                    value={searchQuery()}
                    onValueChange={setSearchQuery}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && searchQuery()) {
                        e.preventDefault();
                        setSearchQuery("");
                      }
                    }}
                  />
                  <Show when={searchQuery()}>
                    <button
                      type="button"
                      class="ms-1 inline-grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-3"
                      aria-label={t("workspace.codeFilterClear")}
                      onClick={() => setSearchQuery("")}
                    >
                      <Icon name="close" />
                    </button>
                  </Show>
                </div>
                <Show
                  when={visibleFiles().length > 0}
                  fallback={
                    <p class="m-0 px-1 text-xs text-ink-faint">
                      {t("workspace.codeFilterNoMatches")}
                    </p>
                  }
                >
                  <ul class="m-0 grid list-none gap-0.5 p-0">
                    <For each={visibleFiles()} keyed={(f) => f.filename}>
                      {(file) => {
                        const badge = () => CODE_STATUS_BADGE[file().status];
                        const count = () => findingsByPath().get(file().filename)?.length ?? 0;
                        const parts = () => splitCodePath(file().filename);
                        return (
                          <li>
                            <button
                              type="button"
                              class="flex w-full cursor-pointer items-start gap-1.5 rounded-sm border-0 bg-transparent px-1.5 py-1 text-left font-sans text-xs text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_4.5%,transparent)] hover:text-ink"
                              title={file().filename}
                              onClick={() => {
                                toggleFile(file().filename, true);
                                queueMicrotask(() =>
                                  document
                                    .getElementById(codeFileAnchorId(file().filename))
                                    ?.scrollIntoView({ behavior: "smooth", block: "start" }),
                                );
                              }}
                            >
                              <span
                                class={`mt-0.5 w-3 flex-none text-center font-mono text-[10.5px] font-semibold ${badge().cls}`}
                                aria-hidden="true"
                              >
                                {badge().short}
                              </span>
                              <span class="grid min-w-0 flex-1">
                                <span class="truncate font-mono text-[11.5px] leading-tight">
                                  {parts().name}
                                </span>
                                {parts().dir && (
                                  <span class="truncate font-mono text-[10px] leading-tight text-ink-faint">
                                    {parts().dir}
                                  </span>
                                )}
                              </span>
                              {count() > 0 && (
                                <span class="mt-0.5 flex-none rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1.5 font-mono text-[10px] font-medium tabular-nums text-ink">
                                  {count()}
                                </span>
                              )}
                              <span class="mt-0.5 flex-none font-mono text-[10px] tabular-nums text-ink-faint">
                                {file().additions > 0 && `+${file().additions}`}
                                {file().deletions > 0 && ` -${file().deletions}`}
                              </span>
                            </button>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
              </aside>
            </Show>
            <Show
              when={visibleFiles().length > 0}
              fallback={
                <p class="m-0 py-4 text-xs text-ink-muted">
                  {t(
                    diff().files.length > 0
                      ? "workspace.codeFilterNoMatches"
                      : "workspace.codeDiffEmpty",
                  )}
                </p>
              }
            >
              <div class="grid min-w-0">
                <For each={visibleFiles()} keyed={(f) => f.filename}>
                  {(file) => (
                    <CodeDiffFileBlock
                      file={file()}
                      open={openFiles().has(file().filename)}
                      findings={findingsByPath().get(file().filename) ?? []}
                      postedComments={commentsByPath().get(file().filename) ?? []}
                      readOnly={props.readOnly}
                      onToggleOpen={(open) => toggleFile(file().filename, open)}
                      onOpenReview={props.onOpenReview}
                      onComment={handleComment}
                    />
                  )}
                </For>
              </div>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
