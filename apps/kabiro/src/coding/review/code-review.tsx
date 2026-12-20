import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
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
import { classifyReviewPath, formatCodeCommentBody, type ReviewPathCategory } from "./panel-state";

type CodeCategoryFilter = "all" | "findings" | ReviewPathCategory;
type FilterOption = {
  readonly id: CodeCategoryFilter;
  readonly label: string;
  readonly count: number;
};
type FilterState = {
  searchQuery: string;
  filter: CodeCategoryFilter;
  options: readonly FilterOption[];
  onSearch(next: string): void;
  onFilter(next: CodeCategoryFilter): void;
};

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

const CodeFileFilters = (props: { filters: FilterState }) => (
  <>
    <div class="flex items-center rounded-md border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 py-1 transition-colors focus-within:border-line-subtle focus-within:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]">
      <Input
        type="text"
        class="h-5 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 font-sans text-xs text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
        aria-label={t("workspace.codeFilterPlaceholder")}
        placeholder={t("workspace.codeFilterPlaceholder")}
        value={props.filters.searchQuery}
        onValueChange={props.filters.onSearch}
        onKeyDown={(e) => {
          if (e.key === "Escape" && props.filters.searchQuery) {
            e.preventDefault();
            props.filters.onSearch("");
          }
        }}
      />
      <Show when={props.filters.searchQuery}>
        <button
          type="button"
          class="ms-1 inline-grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-3"
          aria-label={t("workspace.codeFilterClear")}
          data-tip={t("workspace.codeFilterClear")}
          onClick={() => props.filters.onSearch("")}
        >
          <Icon name="close" />
        </button>
      </Show>
    </div>
    <Show when={props.filters.options.length > 2}>
      <ToggleGroup
        class="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-0.5 py-0"
        aria-label={t("workspace.codeFilterAria")}
        deselectable={false}
        value={[props.filters.filter]}
        onValueChange={(v) => {
          if (v[0]) props.filters.onFilter(v[0] as CodeCategoryFilter);
        }}
      >
        <For each={props.filters.options} keyed={(opt) => opt.id}>
          {(opt) => (
            <Toggle
              value={opt().id}
              class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11.5px] font-medium text-ink-faint shadow-none transition-colors hover:text-ink-muted aria-pressed:text-ink"
            >
              {opt().label}
              <Show when={opt().id !== "all"}>
                <span class="ms-0.5 font-mono text-[10px] opacity-75 tabular-nums">
                  {opt().count}
                </span>
              </Show>
            </Toggle>
          )}
        </For>
      </ToggleGroup>
    </Show>
  </>
);

function CodeFileSidebar(props: {
  files: readonly ChangeCodeDiffFile[];
  findingsByPath: ReadonlyMap<string, ReviewFinding[]>;
  viewed: ReadonlySet<string>;
  activeFile?: string | undefined;
  filters: FilterState;
  onSelect(filename: string): void;
}) {
  const groups = createMemo(() => {
    const buckets: Record<ReviewPathCategory, ChangeCodeDiffFile[]> = {
      core: [],
      test: [],
      generated: [],
    };
    for (const file of props.files) buckets[classifyReviewPath(file.filename)].push(file);
    return (
      [
        ["core", "workspace.codeFilterCore"],
        ["test", "workspace.codeFilterTests"],
        ["generated", "workspace.codeFilterGenerated"],
      ] as const
    )
      .map(([id, key]) => ({ id, label: t(key), files: buckets[id] }))
      .filter((g) => g.files.length > 0);
  });

  return (
    <aside
      class="code-file-sidebar hidden min-w-0 self-start @min-[860px]/code-review:sticky @min-[860px]/code-review:top-4 @min-[860px]/code-review:grid @min-[860px]/code-review:max-h-[calc(100vh-9rem)] @min-[860px]/code-review:gap-3 @min-[860px]/code-review:overflow-y-auto @min-[860px]/code-review:pe-3"
      aria-label={t("workspace.codeSidebarAria")}
    >
      <div class="grid gap-2">
        <CodeFileFilters filters={props.filters} />
      </div>
      <Show
        when={groups().length > 0}
        fallback={
          <p class="m-0 px-1 text-xs text-ink-faint">{t("workspace.codeFilterNoMatches")}</p>
        }
      >
        <For each={groups()} keyed={(g) => g.id}>
          {(group) => (
            <div class="grid gap-0.5">
              <div class="flex items-center justify-between px-1.5 py-0.5 text-[10.5px] font-medium uppercase tracking-[0.04em] text-ink-faint">
                <span>{group().label}</span>
                <span class="font-mono tabular-nums">{group().files.length}</span>
              </div>
              <ul class="m-0 grid list-none gap-0.5 p-0">
                <For each={group().files} keyed={(f) => f.filename}>
                  {(file) => {
                    const isViewed = () => props.viewed.has(file().filename);
                    const badge = () => CODE_STATUS_BADGE[file().status];
                    const findingCount = () =>
                      props.findingsByPath.get(file().filename)?.length ?? 0;
                    return (
                      <li>
                        <button
                          type="button"
                          class={`group/nav flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 px-1.5 py-1 text-left font-sans text-xs shadow-none transition-colors ${props.activeFile === file().filename ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] text-ink" : "bg-transparent text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_4.5%,transparent)] hover:text-ink"} ${isViewed() ? "opacity-55" : ""}`}
                          title={file().filename}
                          onClick={() => props.onSelect(file().filename)}
                        >
                          <span
                            class={`w-3 flex-none text-center font-mono text-[10.5px] font-semibold ${isViewed() ? "text-success" : badge().cls}`}
                            aria-hidden="true"
                          >
                            {isViewed() ? "✓" : badge().short}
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
            </div>
          )}
        </For>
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
  activeChecksDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleChecksDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
  onOpenReview?: (() => void) | undefined;
  onFeedbackCreated?: (() => void) | undefined;
}) {
  const [filter, setFilter] = createSignal<CodeCategoryFilter>("all");
  const [searchQuery, setSearchQuery] = createSignal("");
  const [activeFile, setActiveFile] = createSignal<string | undefined>(undefined);

  const diffQuery = createAsyncRead<ChangeCodeDiff, { id: string; sha: string }>({
    scope: () =>
      props.changeID
        ? {
            id: props.changeID,
            sha: props.headSha ?? "",
          }
        : undefined,
    fetch: (s, signal) => getChangeDiff({ data: s.id, ...(signal ? { signal } : {}) }),
    fallbackError: t("workspace.codeDiffLoadFailed"),
  });
  const review = useReviewFeedback({
    changeID: () => props.changeID,
    projectID: () => props.projectID,
    active: () => props.active !== false,
    readOnly: () => props.readOnly,
  });

  const data = () => diffQuery.data();
  const diffKey = createMemo(() => `${props.changeID}:${data()?.headSha ?? ""}`);
  const openFilesKey = createMemo(() => `${diffKey()}:${Boolean(data()?.files.length)}`);
  const [viewedFiles, setViewedFiles] = createSignal<Set<string>>(() => {
    diffKey();
    return new Set<string>();
  });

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
      return new Set(
        files
          .filter(
            (f, idx) =>
              (byPath.get(f.filename)?.length ?? 0) > 0 ||
              (classifyReviewPath(f.filename) === "core" && idx < 8),
          )
          .map((f) => f.filename),
      );
    });
  });

  const filterOptions = createMemo<FilterOption[]>(() => {
    const files = data()?.files ?? [];
    const counts = { core: 0, test: 0, generated: 0, findings: 0 };
    const byPath = findingsByPath();
    for (const f of files) {
      counts[classifyReviewPath(f.filename)]++;
      if ((byPath.get(f.filename)?.length ?? 0) > 0) counts.findings++;
    }
    return (
      [
        { id: "all", label: t("common.all"), count: files.length },
        { id: "core", label: t("workspace.codeFilterCore"), count: counts.core },
        { id: "test", label: t("workspace.codeFilterTests"), count: counts.test },
        { id: "generated", label: t("workspace.codeFilterGenerated"), count: counts.generated },
        { id: "findings", label: t("workspace.codeFilterFindings"), count: counts.findings },
      ] as const
    ).filter((opt) => opt.id === "all" || opt.count > 0);
  });

  const visibleFiles = createMemo(() => {
    const cur = filter();
    const q = searchQuery().trim().toLowerCase();
    const byPath = findingsByPath();
    return (data()?.files ?? []).filter((f) => {
      if (cur === "findings" && !(byPath.get(f.filename)?.length ?? 0)) return false;
      if (cur !== "all" && cur !== "findings" && classifyReviewPath(f.filename) !== cur)
        return false;
      return !q || f.filename.toLowerCase().includes(q);
    });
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
  const hasActiveFilter = () => filter() !== "all" || searchQuery().trim().length > 0;
  const allExpanded = () =>
    visibleFiles().length > 0 && visibleFiles().every((f) => openFiles().has(f.filename));
  const viewedCount = () =>
    (data()?.files ?? []).filter((f) => viewedFiles().has(f.filename)).length;
  const filterState = (): FilterState => ({
    searchQuery: searchQuery(),
    filter: filter(),
    options: filterOptions(),
    onSearch: setSearchQuery,
    onFilter: setFilter,
  });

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
          <Show when={data()}>
            {(diff) => (
              <>
                <Show when={diff().files.length > 1}>
                  <div class={showSidebar() ? "@min-[860px]/code-review:hidden" : ""}>
                    <Popover>
                      <PopoverTrigger
                        class={`inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 px-2 py-0.5 font-sans text-xs font-medium shadow-none transition-colors ${hasActiveFilter() ? "bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] text-ink" : "bg-transparent text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"}`}
                      >
                        <span>{t("workspace.codeFilterTrigger")}</span>
                      </PopoverTrigger>
                      <PopoverContent class="grid w-64 gap-2.5 p-2.5">
                        <CodeFileFilters filters={filterState()} />
                      </PopoverContent>
                    </Popover>
                  </div>
                </Show>
                <Show when={diff().files.length > 0}>
                  <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                    {t("workspace.codeViewedProgress", {
                      viewed: viewedCount(),
                      total: diff().files.length,
                    })}
                  </span>
                </Show>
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
              </>
            )}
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
                viewed={viewedFiles()}
                activeFile={activeFile()}
                filters={filterState()}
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
                      viewed={viewedFiles().has(file().filename)}
                      findings={findingsByPath().get(file().filename) ?? []}
                      postedComments={commentsByPath().get(file().filename) ?? []}
                      readOnly={props.readOnly}
                      onToggleOpen={(open) => updateSet(setOpenFiles, file().filename, open)}
                      onToggleViewed={(name) => updateSet(setViewedFiles, name)}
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
