import { createMemo, createSignal, For, Show } from "solid-js";
import type { RequirementContent } from "#domain/requirement";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { createReviewFeedback, getChangeDiff } from "../../platform/server-functions/coding";
import type { ChangeCodeDiff, ChangeCodeDiffFile } from "../delivery/contracts";
import type { ChangeGuideDelivery } from "./change-guide";
import { type CodeChecksDrawerTab, CodeChecksStrip } from "./code-checks";
import {
  CODE_STATUS_BADGE,
  CodeDiffFileBlock,
  codeFileAnchorId,
  type PostedCodeComment,
  type ReviewFinding,
  splitCodePath,
} from "./code-diff-file";
import { formatCodeCommentBody } from "./diff-parser";
import { classifyReviewPath, type ReviewPathCategory } from "./panel-state";

type CodeCategoryFilter = "all" | "findings" | ReviewPathCategory;
type FilterOption = {
  readonly id: CodeCategoryFilter;
  readonly label: string;
  readonly count: number;
};

function CodeFileSearchInput(props: { value: string; onChange(next: string): void }) {
  return (
    <div class="flex items-center rounded-md border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 py-1 transition-colors focus-within:border-line-subtle focus-within:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]">
      <Input
        type="text"
        class="h-5 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 font-sans text-xs text-ink shadow-none outline-none focus-visible:outline-none placeholder:text-ink-faint"
        aria-label={t("workspace.codeFilterPlaceholder")}
        placeholder={t("workspace.codeFilterPlaceholder")}
        value={props.value}
        onValueChange={props.onChange}
        onKeyDown={(e) => {
          if (e.key === "Escape" && props.value) {
            e.preventDefault();
            props.onChange("");
          }
        }}
      />
      <Show when={props.value}>
        <button
          type="button"
          class="ms-1 inline-grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-3"
          aria-label={t("workspace.codeFilterClear")}
          onClick={() => props.onChange("")}
        >
          <Icon name="close" />
        </button>
      </Show>
    </div>
  );
}

function CodeFilterTabs(props: {
  options: readonly FilterOption[];
  value: CodeCategoryFilter;
  onChange(next: CodeCategoryFilter): void;
}) {
  return (
    <ToggleGroup
      class="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-0.5 py-0"
      aria-label={t("workspace.codeFilterAria")}
      deselectable={false}
      value={[props.value]}
      onValueChange={(values) => {
        const next = values[0] as CodeCategoryFilter | undefined;
        if (next) props.onChange(next);
      }}
    >
      <For each={props.options} keyed={(opt) => opt.id}>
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
  );
}

function CodeFileSidebar(props: {
  files: readonly ChangeCodeDiffFile[];
  findingsByPath: ReadonlyMap<string, ReviewFinding[]>;
  viewed: ReadonlySet<string>;
  activeFile?: string | undefined;
  filter: CodeCategoryFilter;
  filterOptions: readonly FilterOption[];
  searchQuery: string;
  onFilter(next: CodeCategoryFilter): void;
  onSearch(next: string): void;
  onSelect(filename: string): void;
}) {
  const groups = createMemo(() => {
    const core: ChangeCodeDiffFile[] = [];
    const test: ChangeCodeDiffFile[] = [];
    const generated: ChangeCodeDiffFile[] = [];
    for (const file of props.files) {
      const cat = classifyReviewPath(file.filename);
      if (cat === "core") core.push(file);
      else if (cat === "test") test.push(file);
      else generated.push(file);
    }
    return [
      { id: "core", label: t("workspace.codeFilterCore"), files: core },
      { id: "test", label: t("workspace.codeFilterTests"), files: test },
      { id: "generated", label: t("workspace.codeFilterGenerated"), files: generated },
    ].filter((g) => g.files.length > 0);
  });

  return (
    <aside
      class="code-file-sidebar hidden min-w-0 self-start lg:sticky lg:top-4 lg:grid lg:max-h-[calc(100vh-9rem)] lg:gap-3 lg:overflow-y-auto lg:pe-3"
      aria-label={t("workspace.codeSidebarAria")}
    >
      <div class="grid gap-2">
        <CodeFileSearchInput value={props.searchQuery} onChange={props.onSearch} />
        <Show when={props.filterOptions.length > 2}>
          <CodeFilterTabs
            options={props.filterOptions}
            value={props.filter}
            onChange={props.onFilter}
          />
        </Show>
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
                    const parts = () => splitCodePath(file().filename);
                    const badge = () => CODE_STATUS_BADGE[file().status];
                    const isViewed = () => props.viewed.has(file().filename);
                    const findingCount = () =>
                      props.findingsByPath.get(file().filename)?.length ?? 0;
                    const selected = () => props.activeFile === file().filename;
                    return (
                      <li>
                        <button
                          type="button"
                          class={`group/nav flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 px-1.5 py-1 text-left font-sans text-xs shadow-none transition-colors ${
                            selected()
                              ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] text-ink"
                              : "bg-transparent text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_4.5%,transparent)] hover:text-ink"
                          } ${isViewed() ? "opacity-55" : ""}`}
                          title={file().filename}
                          onClick={() => props.onSelect(file().filename)}
                        >
                          <span
                            class={`w-3 flex-none text-center font-mono text-[10.5px] font-semibold ${
                              isViewed() ? "text-success" : badge().cls
                            }`}
                            aria-hidden="true"
                          >
                            {isViewed() ? "✓" : badge().short}
                          </span>
                          <span class="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                            {parts().name}
                          </span>
                          <Show when={findingCount() > 0}>
                            <span class="flex-none rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1.5 font-mono text-[10px] font-medium text-ink">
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
  const [bulkToggle, setBulkToggle] = createSignal<{ seq: number; open: boolean } | undefined>(
    undefined,
  );
  const [fileOverrides, setFileOverrides] = createSignal<
    Record<string, { seq: number; open: boolean }>
  >({});
  const [postedComments, setPostedComments] = createSignal<PostedCodeComment[]>(() => {
    props.changeID;
    return [];
  });

  const diffQuery = createLiveQuery<ChangeCodeDiff, string>({
    scope: () => (props.changeID ? props.changeID : undefined),
    staleCacheKey: (id) => `change-diff:${id}`,
    readSource: (id) =>
      props.projectID && props.active !== false
        ? { projectId: props.projectID, scope: "review", resourceId: id }
        : null,
    fetch: (id, signal) => getChangeDiff({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: t("workspace.codeDiffLoadFailed"),
  });

  const data = () => diffQuery.data();
  const [viewedFiles, setViewedFiles] = createSignal<Set<string>>(() => {
    props.changeID;
    data()?.headSha;
    return new Set<string>();
  });

  const findingsByPath = createMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const finding of props.findings ?? []) {
      if (!finding.path) continue;
      const list = map.get(finding.path);
      if (list) list.push(finding);
      else map.set(finding.path, [finding]);
    }
    return map;
  });

  const categoryCounts = createMemo(() => {
    const counts: Record<ReviewPathCategory, number> = { core: 0, test: 0, generated: 0 };
    let withFindings = 0;
    const byPath = findingsByPath();
    for (const file of data()?.files ?? []) {
      counts[classifyReviewPath(file.filename)]++;
      if ((byPath.get(file.filename)?.length ?? 0) > 0) withFindings++;
    }
    return { ...counts, findings: withFindings };
  });

  const filterOptions = createMemo<FilterOption[]>(() => {
    const total = data()?.files.length ?? 0;
    const counts = categoryCounts();
    return [
      { id: "all" as const, label: t("common.all"), count: total },
      { id: "core" as const, label: t("workspace.codeFilterCore"), count: counts.core },
      { id: "test" as const, label: t("workspace.codeFilterTests"), count: counts.test },
      {
        id: "generated" as const,
        label: t("workspace.codeFilterGenerated"),
        count: counts.generated,
      },
      { id: "findings" as const, label: t("workspace.codeFilterFindings"), count: counts.findings },
    ].filter((opt) => opt.id === "all" || opt.count > 0);
  });

  const visibleFiles = createMemo(() => {
    const files = data()?.files ?? [];
    const current = filter();
    const q = searchQuery().trim().toLowerCase();
    const byPath = findingsByPath();
    return files.filter((file) => {
      if (current === "findings" && (byPath.get(file.filename)?.length ?? 0) === 0) return false;
      if (
        current !== "all" &&
        current !== "findings" &&
        classifyReviewPath(file.filename) !== current
      )
        return false;
      if (q && !file.filename.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  const hasFiles = () => (data()?.files.length ?? 0) > 1;
  const showSidebar = () => !props.chatSplitOpen && !props.activeChecksDrawer && hasFiles();
  const hasActiveFilter = () => filter() !== "all" || searchQuery().trim().length > 0;
  const allExpanded = () => bulkToggle()?.open === true;
  const viewedCount = () => {
    const viewed = viewedFiles();
    return (data()?.files ?? []).filter((f) => viewed.has(f.filename)).length;
  };

  function toggleViewed(filename: string) {
    setViewedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      return next;
    });
  }

  function jumpToFile(filename: string) {
    setActiveFile(filename);
    const nextSeq = (bulkToggle()?.seq ?? 0) + 1;
    setFileOverrides((prev) => ({ ...prev, [filename]: { seq: nextSeq, open: true } }));
    queueMicrotask(() => {
      document
        .getElementById(codeFileAnchorId(filename))
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function handleComment(filename: string, text: string, line?: number): Promise<boolean> {
    const commandId = crypto.randomUUID();
    await createReviewFeedback({
      data: {
        id: props.changeID,
        input: {
          commandId,
          kind: "thread",
          body: formatCodeCommentBody(filename, text, line),
        },
      },
    });
    setPostedComments((prev) => [...prev, { id: commandId, filename, line, body: text }]);
    props.onFeedbackCreated?.();
    return true;
  }

  const postedByPath = createMemo(() => {
    const map = new Map<string, PostedCodeComment[]>();
    for (const item of postedComments()) {
      const list = map.get(item.filename);
      if (list) list.push(item);
      else map.set(item.filename, [item]);
    }
    return map;
  });

  return (
    <section class="code-review-panel grid gap-4" aria-label={t("workspace.codeReviewAria")}>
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
              class="inline-flex cursor-pointer items-center rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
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
                <Show when={!showSidebar() && diff().files.length > 1}>
                  <Popover>
                    <PopoverTrigger
                      class={`inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 px-2 py-0.5 font-sans text-xs font-medium shadow-none transition-colors ${
                        hasActiveFilter()
                          ? "bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] text-ink"
                          : "bg-transparent text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                      }`}
                    >
                      <span>{t("workspace.codeFilterTrigger")}</span>
                    </PopoverTrigger>
                    <PopoverContent class="grid w-64 gap-2.5 p-2.5">
                      <CodeFileSearchInput value={searchQuery()} onChange={setSearchQuery} />
                      <Show when={filterOptions().length > 2}>
                        <CodeFilterTabs
                          options={filterOptions()}
                          value={filter()}
                          onChange={setFilter}
                        />
                      </Show>
                    </PopoverContent>
                  </Popover>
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
                    class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                    onClick={() => {
                      setFileOverrides({});
                      setBulkToggle((prev) => ({
                        seq: (prev?.seq ?? 0) + 1,
                        open: !allExpanded(),
                      }));
                    }}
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
              <p class="m-0 py-4 text-xs text-danger" role="alert">
                {err()}
              </p>
            )}
          </Show>
        }
      >
        {(diff) => (
          <div
            class={`grid min-w-0 items-start gap-6 ${
              showSidebar() ? "lg:grid-cols-[14.5rem_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)]"
            }`}
          >
            <Show when={showSidebar()}>
              <CodeFileSidebar
                files={visibleFiles()}
                findingsByPath={findingsByPath()}
                viewed={viewedFiles()}
                activeFile={activeFile()}
                filter={filter()}
                filterOptions={filterOptions()}
                searchQuery={searchQuery()}
                onFilter={setFilter}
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
                  {(file, idx) => {
                    const cat = () => classifyReviewPath(file().filename);
                    const fileFindings = () => findingsByPath().get(file().filename) ?? [];
                    const defaultOpen = () =>
                      fileFindings().length > 0 || (cat() === "core" && idx() < 8);
                    const override = () => fileOverrides()[file().filename] ?? bulkToggle();
                    return (
                      <CodeDiffFileBlock
                        file={file()}
                        defaultOpen={defaultOpen()}
                        viewed={viewedFiles().has(file().filename)}
                        overrideOpen={override()}
                        findings={fileFindings()}
                        postedComments={postedByPath().get(file().filename) ?? []}
                        readOnly={props.readOnly}
                        onToggleViewed={toggleViewed}
                        onOpenReview={props.onOpenReview}
                        onComment={handleComment}
                      />
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
