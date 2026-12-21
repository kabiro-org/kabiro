import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult, ReviewFeedback } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { getChangeDiff } from "../../platform/server-functions/coding";
import type { ChangeCodeDiff, ChangeCodeDiffFile } from "../delivery/contracts";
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
import { useReviewFeedback } from "./feedback-item";
import { formatCodeCommentBody } from "./panel-state";

const CODE_COMMENT_PREFIX = /^`([^`:]+?)(?::L(\d+))?`:\s*([\s\S]+)$/;
const STRIP_ACTION =
  "inline-flex cursor-pointer items-center rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink";

const updateSet = (
  setter: (fn: (prev: Set<string>) => Set<string>) => void,
  key: string,
  add?: boolean,
) =>
  setter((prev) => {
    const next = new Set(prev);
    if (add ?? !next.has(key)) next.add(key);
    else next.delete(key);
    return next;
  });

function CodeFileSidebar(props: {
  files: readonly ChangeCodeDiffFile[];
  findingsByPath: ReadonlyMap<string, ReviewFinding[]>;
  activeFile?: string | undefined;
  searchQuery: string;
  onSearch(next: string): void;
  onSelect(filename: string): void;
}) {
  return (
    <aside
      class="code-file-sidebar hidden min-w-0 self-start @min-[860px]/code-review:sticky @min-[860px]/code-review:top-4 @min-[860px]/code-review:grid @min-[860px]/code-review:max-h-[calc(100vh-9rem)] @min-[860px]/code-review:gap-3 @min-[860px]/code-review:overflow-y-auto @min-[860px]/code-review:pe-3"
      aria-label={t("workspace.codeSidebarAria")}
    >
      <div class="flex items-center rounded-md border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 py-1 transition-colors focus-within:border-line-subtle focus-within:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]">
        <Input
          type="text"
          class="h-5 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 font-sans text-xs text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
          aria-label={t("workspace.codeFilterPlaceholder")}
          placeholder={t("workspace.codeFilterPlaceholder")}
          value={props.searchQuery}
          onValueChange={props.onSearch}
          onKeyDown={(e) => {
            if (e.key === "Escape" && props.searchQuery) {
              e.preventDefault();
              props.onSearch("");
            }
          }}
        />
        <Show when={props.searchQuery}>
          <button
            type="button"
            class="ms-1 inline-grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-3"
            aria-label={t("workspace.codeFilterClear")}
            data-tip={t("workspace.codeFilterClear")}
            onClick={() => props.onSearch("")}
          >
            <Icon name="close" />
          </button>
        </Show>
      </div>
      <Show
        when={props.files.length > 0}
        fallback={
          <p class="m-0 px-1 text-xs text-ink-faint">{t("workspace.codeFilterNoMatches")}</p>
        }
      >
        <ul class="m-0 grid list-none gap-0.5 p-0">
          <For each={props.files} keyed={(f) => f.filename}>
            {(file) => {
              const badge = () => CODE_STATUS_BADGE[file().status];
              const findingCount = () => props.findingsByPath.get(file().filename)?.length ?? 0;
              return (
                <li>
                  <button
                    type="button"
                    class={`group/nav flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 px-1.5 py-1 text-left font-sans text-xs shadow-none transition-colors ${props.activeFile === file().filename ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] text-ink" : "bg-transparent text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_4.5%,transparent)] hover:text-ink"}`}
                    title={file().filename}
                    onClick={() => props.onSelect(file().filename)}
                  >
                    <span
                      class={`w-3 flex-none text-center font-mono text-[10.5px] font-semibold ${badge().cls}`}
                      aria-hidden="true"
                    >
                      {badge().short}
                    </span>
                    <span class="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                      {splitCodePath(file().filename).name}
                    </span>
                    <Show when={findingCount() > 0}>
                      <span class="flex-none rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1.5 font-mono text-[10px] font-medium tabular-nums text-ink">
                        {findingCount()}
                      </span>
                    </Show>
                    <span class="flex-none font-mono text-[10px] tabular-nums text-ink-faint">
                      <Show when={file().additions > 0}>+{file().additions}</Show>
                      <Show when={file().deletions > 0}> -{file().deletions}</Show>
                    </span>
                  </button>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </aside>
  );
}

export function CodeReviewPanel(props: {
  projectID?: string | undefined;
  changeID: string;
  headSha?: string | null | undefined;
  active?: boolean | undefined;
  chatSplitOpen?: boolean | undefined;
  readOnly: boolean;
  delivery?: ChangeGuideDelivery | undefined;
  requirement?: RequirementContent | undefined;
  findings?: CandidateReviewResult["findings"] | undefined;
  feedback?: readonly ReviewFeedback[] | undefined;
  activeChecksDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleChecksDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
  onOpenReview?: (() => void) | undefined;
  onFeedbackCreated?: (() => void) | undefined;
}) {
  const [searchQuery, setSearchQuery] = createSignal("");
  const [activeFile, setActiveFile] = createSignal<string | undefined>(undefined);

  const diffQuery = createAsyncRead<ChangeCodeDiff, { id: string; sha: string; pr: number }>({
    scope: () =>
      props.changeID
        ? {
            id: props.changeID,
            sha: props.headSha ?? "",
            pr: props.delivery?.pullRequestNumber ?? 0,
          }
        : undefined,
    fetch: (s, signal) => getChangeDiff({ data: s.id, ...(signal ? { signal } : {}) }),
    fallbackError: t("workspace.codeDiffLoadFailed"),
  });
  const review = useReviewFeedback({
    changeID: () => (props.feedback ? "" : props.changeID),
    projectID: () => props.projectID,
    active: () => false,
    readOnly: () => props.readOnly,
  });

  const data = () => diffQuery.data();
  const openFilesKey = createMemo(
    () => `${props.changeID}:${data()?.headSha ?? ""}:${Boolean(data()?.files.length)}`,
  );

  const findingsByPath = createMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const f of props.findings ?? []) if (f.path) pushGrouped(map, f.path, f);
    return map;
  });

  const [openFiles, setOpenFiles] = createSignal<Set<string>>(() => {
    openFilesKey();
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

  const visibleFiles = createMemo(() => {
    const q = searchQuery().trim().toLowerCase();
    return (data()?.files ?? []).filter((f) => !q || f.filename.toLowerCase().includes(q));
  });

  const commentsByPath = createMemo(() => {
    const map = new Map<string, PostedCodeComment[]>();
    for (const item of props.feedback ?? review.feedback()) {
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

  const jumpToFile = (filename: string) => {
    setActiveFile(filename);
    updateSet(setOpenFiles, filename, true);
    queueMicrotask(() =>
      document
        .getElementById(codeFileAnchorId(filename))
        ?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  };
  const handleComment = async (filename: string, text: string, line?: number) => {
    const ok = await review.createFeedback({
      kind: "thread",
      body: formatCodeCommentBody(filename, text, line),
    });
    if (ok) props.onFeedbackCreated?.();
    return ok;
  };

  return (
    <section
      class="code-review-panel @container/code-review grid gap-4"
      aria-label={t("workspace.codeReviewAria")}
    >
      <CodeChecksStrip
        delivery={props.delivery}
        requirement={props.requirement}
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
              {allExpanded() ? t("workspace.codeCollapseAll") : t("workspace.codeExpandAll")}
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
                <button
                  type="button"
                  class="quiet-button h-7 min-h-7 px-2.5 py-0 text-xs"
                  onClick={() => void diffQuery.reload()}
                >
                  {t("common.retry")}
                </button>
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
              <CodeFileSidebar
                files={visibleFiles()}
                findingsByPath={findingsByPath()}
                activeFile={activeFile()}
                searchQuery={searchQuery()}
                onSearch={setSearchQuery}
                onSelect={jumpToFile}
              />
            </Show>
            <Show
              when={visibleFiles().length > 0}
              fallback={
                <p class="m-0 py-4 text-xs text-ink-muted">
                  {diff().files.length > 0
                    ? t("workspace.codeFilterNoMatches")
                    : t("workspace.codeDiffEmpty")}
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
                      onToggleOpen={(open) => updateSet(setOpenFiles, file().filename, open)}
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
