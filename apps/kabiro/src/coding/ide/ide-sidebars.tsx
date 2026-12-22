import type { JSX } from "@solidjs/web";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { createChangeEffect } from "../../shared/change-effect";
import { runBounded } from "../../shared/run-bounded";
import {
  baseName,
  parentDir,
  type SearchFileResult,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
} from "./ide-client";
import { GIT_GRAPH_COLORS, type GitGraphRow, layoutGitGraph } from "./ide-git-graph";

const COMMIT_MSG_MAX = 2000;

function renderHighlightedLine(lineText: string, characterOneBased: number, length: number) {
  const lead = lineText.length - lineText.trimStart().length;
  const trimmed = lineText.trim();
  const matchStart = Math.max(0, characterOneBased - 1 - lead);
  const matchLen = Math.max(1, length);
  if (matchStart >= trimmed.length || length <= 0) return trimmed;
  // Build a context window so matches deep inside long lines remain visible.
  const winStart = matchStart > 36 ? Math.max(0, matchStart - 18) : 0;
  const prefix = winStart > 0 ? "…" : "";
  const slice = trimmed.slice(winStart, winStart + 140);
  const relStart = matchStart - winStart;
  const relEnd = Math.min(slice.length, relStart + matchLen);
  return (
    <>
      {prefix}
      {slice.slice(0, relStart)}
      <mark class="rounded-[2px] bg-accent-strong px-px text-ink">
        {slice.slice(relStart, relEnd)}
      </mark>
      {slice.slice(relEnd)}
    </>
  );
}

function buildReplaceRegex(
  query: string,
  opts: { regex: boolean; matchCase: boolean; wholeWord: boolean },
) {
  let pattern = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (opts.wholeWord) pattern = `\\b(?:${pattern})\\b`;
  return new RegExp(pattern, opts.matchCase ? "g" : "gi");
}

export function IDESearchSidebar(props: {
  client: WorkspaceIDEClient;
  canWrite: boolean;
  dirtyPaths?: ReadonlySet<string> | undefined;
  focusNonce?: number | undefined;
  seedQuery?: string | undefined;
  onJump: (path: string, line: number, column: number) => void;
  onFilesReplaced?: ((paths: readonly string[]) => void) | undefined;
  onNotice: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [query, setQuery] = createSignal("");
  const [replaceText, setReplaceText] = createSignal("");
  const [showReplace, setShowReplace] = createSignal(false);
  const [matchCase, setMatchCase] = createSignal(false);
  const [wholeWord, setWholeWord] = createSignal(false);
  const [regex, setRegex] = createSignal(false);
  const [include, setInclude] = createSignal("");
  const [exclude, setExclude] = createSignal("");
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({});
  const [results, setResults] = createSignal<SearchFileResult[]>([]);
  const [truncated, setTruncated] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  const [replacing, setReplacing] = createSignal(false);
  const [confirmReplaceAll, setConfirmReplaceAll] = createSignal(false);
  const [hasSearched, setHasSearched] = createSignal(false);
  const [error, setError] = createSignal("");
  let inputEl: HTMLInputElement | undefined;
  let abort: AbortController | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    clearTimeout(debounceTimer);
    abort?.abort();
  });

  createChangeEffect(
    () => props.focusNonce,
    (nonce, prev) => {
      if (prev !== undefined && nonce !== prev && props.seedQuery?.trim()) {
        setQuery(props.seedQuery.trim());
        void runSearch();
      }
      queueMicrotask(() => {
        inputEl?.focus();
        inputEl?.select();
      });
    },
  );

  function scheduleSearch() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void runSearch(), 240);
  }

  async function runSearch() {
    clearTimeout(debounceTimer);
    setConfirmReplaceAll(false);
    const q = query().trim();
    abort?.abort();
    if (!q) {
      setResults([]);
      setTruncated(false);
      setHasSearched(false);
      setError("");
      return;
    }
    const ctrl = new AbortController();
    abort = ctrl;
    setSearching(true);
    setHasSearched(true);
    setError("");
    try {
      const parseList = (raw: string) =>
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      const inc = parseList(include());
      const exc = parseList(exclude());
      const res = await props.client.search(
        {
          query: q,
          matchCase: matchCase(),
          wholeWord: wholeWord(),
          regex: regex(),
          ...(inc.length ? { include: inc } : {}),
          ...(exc.length ? { exclude: exc } : {}),
          maxResults: 200,
        },
        ctrl.signal,
      );
      if (!ctrl.signal.aborted) {
        setResults(res.results ?? []);
        setTruncated(Boolean(res.truncated));
      }
    } catch (cause) {
      if (!ctrl.signal.aborted) setError(cause instanceof Error ? cause.message : "Search failed.");
    } finally {
      if (abort === ctrl) setSearching(false);
    }
  }

  function notifyReplaceSummary(updatedCount: number, replacements: number, skippedDirty: number) {
    if (updatedCount > 0) {
      props.onNotice(
        `Replaced ${replacements} match${replacements === 1 ? "" : "es"} across ${updatedCount} file${updatedCount === 1 ? "" : "s"}${skippedDirty > 0 ? ` (skipped ${skippedDirty} unsaved)` : ""}.`,
        "success",
      );
      void runSearch();
    } else if (skippedDirty > 0) {
      props.onNotice(`Skipped ${skippedDirty} file(s) with unsaved editor changes.`, "info");
    }
  }

  async function replaceInFiles(targetPaths: readonly string[]) {
    const q = query().trim();
    if (!q || !props.canWrite || replacing() || targetPaths.length === 0) return;
    let re: RegExp;
    try {
      re = buildReplaceRegex(q, { regex: regex(), matchCase: matchCase(), wholeWord: wholeWord() });
    } catch {
      props.onNotice("Invalid search regular expression.", "error");
      return;
    }
    const dirty = props.dirtyPaths;
    const cleanPaths = dirty ? targetPaths.filter((p) => !dirty.has(p)) : targetPaths;
    const skippedDirty = targetPaths.length - cleanPaths.length;
    if (cleanPaths.length === 0) {
      props.onNotice("Save open files before running workspace replace.", "info");
      return;
    }
    setReplacing(true);
    const updated: string[] = [];
    let replacements = 0;
    const replacement = replaceText();
    const useRegex = regex();
    try {
      await runBounded(cleanPaths, 4, async (path) => {
        const file = await props.client.readFile(path);
        if (file.binary) return;
        const count = Array.from(file.content.matchAll(re)).length;
        if (count === 0) return;
        const next = useRegex
          ? file.content.replace(re, replacement)
          : file.content.replace(re, () => replacement);
        if (next === file.content) return;
        await props.client.writeFile(path, next, file.version);
        replacements += count;
        updated.push(path);
      });
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "Replace failed.", "error");
    } finally {
      setReplacing(false);
      if (updated.length > 0) props.onFilesReplaced?.(updated);
      notifyReplaceSummary(updated.length, replacements, skippedDirty);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-9 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          {t("workspace.ideSearch")}
        </span>
        <div class="flex items-center gap-1">
          <Show when={results().length > 0}>
            <span class="font-mono text-[10px] tabular-nums text-ink-faint">
              {results().reduce((sum, f) => sum + f.matches.length, 0)} hits
            </span>
          </Show>
          <Show when={props.canWrite}>
            <Button
              variant="ghost"
              size="xs"
              data-tip="Toggle replace"
              data-tip-speed="quick"
              aria-pressed={showReplace() ? "true" : "false"}
              class={`h-5 min-h-0 px-1.5 font-mono text-[10px] ${showReplace() ? "bg-accent text-river-deep" : "text-ink-faint"}`}
              onClick={() => setShowReplace((v) => !v)}
            >
              Replace
            </Button>
          </Show>
        </div>
      </div>
      <form
        class="grid flex-none gap-1.5 border-b border-line-subtle p-2"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div class="flex items-center gap-0.5 rounded-sm border border-line-subtle bg-input px-2 focus-within:border-line-accent">
          <Input
            ref={(el: HTMLInputElement) => {
              inputEl = el;
              queueMicrotask(() => el.focus());
            }}
            type="text"
            aria-label="Search workspace"
            placeholder="Search in workspace…"
            class="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 font-sans text-xs text-ink outline-none"
            value={query()}
            onValueChange={(next) => {
              setQuery(next);
              scheduleSearch();
            }}
          />
          <Button
            variant="ghost"
            size="xs"
            data-tip="Match case"
            data-tip-speed="quick"
            aria-pressed={matchCase() ? "true" : "false"}
            class={`h-5 min-h-0 rounded-xs px-1 py-0 font-mono text-[10.5px] ${matchCase() ? "bg-accent text-river-deep" : "text-ink-faint"}`}
            onClick={() => {
              setMatchCase((v) => !v);
              void runSearch();
            }}
          >
            Aa
          </Button>
          <Button
            variant="ghost"
            size="xs"
            data-tip="Match whole word"
            data-tip-speed="quick"
            aria-pressed={wholeWord() ? "true" : "false"}
            class={`h-5 min-h-0 rounded-xs px-1 py-0 font-mono text-[10.5px] ${wholeWord() ? "bg-accent text-river-deep" : "text-ink-faint"}`}
            onClick={() => {
              setWholeWord((v) => !v);
              void runSearch();
            }}
          >
            ab
          </Button>
          <Button
            variant="ghost"
            size="xs"
            data-tip="Regular expression"
            data-tip-speed="quick"
            aria-pressed={regex() ? "true" : "false"}
            class={`h-5 min-h-0 rounded-xs px-1 py-0 font-mono text-[10.5px] ${regex() ? "bg-accent text-river-deep" : "text-ink-faint"}`}
            onClick={() => {
              setRegex((v) => !v);
              void runSearch();
            }}
          >
            .*
          </Button>
          <Button
            type="submit"
            variant="icon"
            size="xs"
            aria-label="Run search"
            data-tip="Run search"
            data-tip-speed="quick"
            class="size-5 min-h-0 [&_svg]:size-3"
          >
            <Icon name="search" />
          </Button>
        </div>
        <Show when={showReplace() && props.canWrite}>
          <div class="flex items-center gap-1">
            <Input
              type="text"
              aria-label="Replace with"
              placeholder="Replace with…"
              class="h-6 min-w-0 flex-1 rounded-sm border border-line-subtle bg-input px-2 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
              value={replaceText()}
              onValueChange={(next) => {
                setReplaceText(next);
                setConfirmReplaceAll(false);
              }}
            />
            <Show
              when={confirmReplaceAll()}
              fallback={
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={replacing() || results().length === 0}
                  data-tip="Replace across all matching files"
                  data-tip-speed="quick"
                  class="h-6 min-h-0 flex-none px-2 text-[11px]"
                  onClick={() => setConfirmReplaceAll(true)}
                >
                  All
                </Button>
              }
            >
              <Button
                variant="danger"
                size="xs"
                disabled={replacing() || results().length === 0}
                class="h-6 min-h-0 flex-none px-2 text-[10.5px]"
                onClick={() => {
                  setConfirmReplaceAll(false);
                  void replaceInFiles(results().map((r) => r.path));
                }}
              >
                Replace ({results().length})
              </Button>
              <Button
                variant="icon"
                size="xs"
                aria-label="Cancel replace all"
                class="size-6 min-h-0 flex-none [&_svg]:size-3"
                onClick={() => setConfirmReplaceAll(false)}
              >
                <Icon name="close" />
              </Button>
            </Show>
          </div>
        </Show>
        <div class="grid grid-cols-2 gap-1">
          <Input
            type="text"
            aria-label="Include glob filter"
            placeholder="Include (*.ts)"
            class="h-6 rounded-sm border border-line-subtle bg-input px-2 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
            value={include()}
            onValueChange={(next) => {
              setInclude(next);
              if (query().trim()) scheduleSearch();
            }}
          />
          <Input
            type="text"
            aria-label="Exclude glob filter"
            placeholder="Exclude (*.test.*)"
            class="h-6 rounded-sm border border-line-subtle bg-input px-2 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
            value={exclude()}
            onValueChange={(next) => {
              setExclude(next);
              if (query().trim()) scheduleSearch();
            }}
          />
        </div>
      </form>
      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        <Show when={searching()}>
          <p class="m-0 px-3 py-2 text-xs text-ink-faint">Searching…</p>
        </Show>
        <Show when={error()}>
          {(err) => <p class="m-0 px-3 py-2 text-xs text-danger">{err()}</p>}
        </Show>
        <Show
          when={
            !searching() && !error() && hasSearched() && query().trim() && results().length === 0
          }
        >
          <p class="m-0 px-3 py-2 text-xs text-ink-faint">No matches found.</p>
        </Show>
        <For each={results()} keyed={(f) => f.path}>
          {(file) => {
            const isCollapsed = () => Boolean(collapsed()[file().path]);
            return (
              <div class="border-b border-line-subtle/50 py-1 last:border-b-0">
                <div class="group/sfile flex items-center justify-between gap-1 px-2 py-0.5">
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-left"
                    data-tip={file().path}
                    onClick={() =>
                      setCollapsed((prev) => ({ ...prev, [file().path]: !prev[file().path] }))
                    }
                  >
                    <span
                      class={`inline-flex size-3.5 flex-none items-center justify-center text-ink-faint transition-transform [&_svg]:size-2.5 ${isCollapsed() ? "-rotate-90" : ""}`}
                    >
                      <Icon name="chevron" />
                    </span>
                    <span class="truncate font-mono text-[11px] font-medium text-ink">
                      {baseName(file().path)}
                    </span>
                    <span class="truncate font-mono text-[10px] text-ink-faint">
                      {parentDir(file().path)}
                    </span>
                  </button>
                  <Show when={showReplace() && props.canWrite}>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={replacing()}
                      data-tip={`Replace in ${baseName(file().path)}`}
                      data-tip-speed="quick"
                      class="hidden h-5 min-h-0 px-1 font-mono text-[10px] text-river-deep group-hover/sfile:inline-flex"
                      onClick={() => void replaceInFiles([file().path])}
                    >
                      Replace
                    </Button>
                  </Show>
                  <span class="flex-none font-mono text-[10px] tabular-nums text-ink-faint">
                    {file().matches.length}
                  </span>
                </div>
                <Show when={!isCollapsed()}>
                  <For
                    each={file().matches.map((m, i) => ({
                      ...m,
                      _k: `${i}:${m.line}:${m.character}`,
                    }))}
                    keyed={(m) => m._k}
                  >
                    {(match) => (
                      <Button
                        variant="ghost"
                        size="xs"
                        class="flex h-auto min-h-0 w-full justify-start gap-1.5 rounded-none px-3 py-0.5 text-left font-mono text-[11px] font-normal"
                        onClick={() => props.onJump(file().path, match().line, match().character)}
                      >
                        <span class="w-7 flex-none text-right text-[10px] tabular-nums text-ink-faint">
                          {match().line}
                        </span>
                        <span class="min-w-0 flex-1 truncate">
                          {renderHighlightedLine(
                            match().lineText,
                            match().character,
                            match().length,
                          )}
                        </span>
                      </Button>
                    )}
                  </For>
                </Show>
              </div>
            );
          }}
        </For>
        <Show when={truncated()}>
          <p class="m-0 px-3 py-2 text-[11px] text-ink-faint">Showing first 200 matches.</p>
        </Show>
      </div>
    </div>
  );
}

const LANE_STEP = 12;
const LANE_OFFSET = 7;
const ROW_H = 30;
const MID_Y = ROW_H / 2;

const laneX = (lane: number) => LANE_OFFSET + lane * LANE_STEP;
const laneColor = (colorIndex: number) =>
  GIT_GRAPH_COLORS[colorIndex % GIT_GRAPH_COLORS.length] ?? "var(--color-river-deep)";

function graphCurve(x1: number, y1: number, x2: number, y2: number): string {
  if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const cy = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;
}

function CommitGraphGlyph(props: { row: GitGraphRow }) {
  const width = () => Math.max(18, props.row.laneCount * LANE_STEP + 4);
  const cx = () => laneX(props.row.lane);
  const color = () => laneColor(props.row.colorIndex);
  return (
    <svg
      width={width()}
      height={ROW_H}
      viewBox={`0 0 ${width()} ${ROW_H}`}
      class="flex-none overflow-visible"
      aria-hidden="true"
    >
      <For each={props.row.incoming} keyed={(e) => `in:${e.fromLane}:${e.toLane}:${e.colorIndex}`}>
        {(edge) => (
          <path
            d={graphCurve(laneX(edge().fromLane), 0, laneX(edge().toLane), MID_Y)}
            fill="none"
            stroke={laneColor(edge().colorIndex)}
            stroke-width="1.6"
            stroke-linecap="round"
            opacity="0.82"
          />
        )}
      </For>
      <For each={props.row.outgoing} keyed={(e) => `out:${e.fromLane}:${e.toLane}:${e.colorIndex}`}>
        {(edge) => (
          <path
            d={graphCurve(laneX(edge().fromLane), MID_Y, laneX(edge().toLane), ROW_H)}
            fill="none"
            stroke={laneColor(edge().colorIndex)}
            stroke-width="1.6"
            stroke-linecap="round"
            opacity="0.82"
          />
        )}
      </For>
      <Show when={props.row.isHead}>
        <circle
          cx={cx()}
          cy={MID_Y}
          r="5.5"
          fill="none"
          stroke={color()}
          stroke-width="1.3"
          opacity="0.45"
        />
      </Show>
      <circle
        cx={cx()}
        cy={MID_Y}
        r={props.row.isMerge ? "3.6" : "3.2"}
        fill={props.row.isMerge ? "var(--color-paper)" : color()}
        stroke={color()}
        stroke-width="1.6"
      />
    </svg>
  );
}

const isConflictStatus = (st: string) =>
  st === "UU" ||
  st === "AA" ||
  st === "DD" ||
  st === "AU" ||
  st === "UA" ||
  st === "DU" ||
  st === "UD";

const FAST_GIT_ACTIONS = new Set(["stage", "unstage", "discard"]);

function GitFileRow(props: {
  path: string;
  badge: string;
  badgeClass: string;
  deleted: boolean;
  onPrimaryClick: () => void;
  onOpenFile: () => void;
  actions?: JSX.Element;
}) {
  return (
    <div class="group/git flex items-center gap-1 px-2.5 py-0.5 text-xs hover:bg-row-hover">
      <button
        type="button"
        class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent py-1 text-left font-mono text-[11.5px] text-ink"
        data-tip={props.path}
        onClick={() => props.onPrimaryClick()}
      >
        {baseName(props.path)}
        <Show when={parentDir(props.path)}>
          {(d) => <span class="ms-1 text-[10px] text-ink-faint">{d()}</span>}
        </Show>
      </button>
      <Show when={!props.deleted}>
        <Button
          variant="icon"
          size="xs"
          aria-label={`Open ${props.path}`}
          data-tip="Open file"
          data-tip-speed="quick"
          class="hidden size-5 min-h-0 group-hover/git:inline-grid [&_svg]:size-3"
          onClick={() => props.onOpenFile()}
        >
          <Icon name="file" />
        </Button>
      </Show>
      <span class={`font-mono text-[10px] font-semibold ${props.badgeClass}`}>{props.badge}</span>
      {props.actions}
    </div>
  );
}

export function IDEGitSidebar(props: {
  client: WorkspaceIDEClient;
  status: WorkspaceGitStatus | undefined;
  canWrite: boolean;
  unsavedCount: number;
  onStatusChange: (next: WorkspaceGitStatus, fast?: boolean) => void;
  onOpenDiff: (
    path: string,
    scope: "staged" | "unstaged" | "working" | "base",
    deleted?: boolean,
  ) => void;
  onOpenCommitFileDiff?:
    | ((
        path: string,
        parentSha: string,
        commitSha: string,
        status: string,
        oldPath?: string,
      ) => void)
    | undefined;
  onOpenFile: (path: string) => void;
  onNotice: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [commitMsg, setCommitMsg] = createSignal("");
  const [amendMode, setAmendMode] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [newBranch, setNewBranch] = createSignal("");
  const [showBranchInput, setShowBranchInput] = createSignal(false);
  const [confirmDiscard, setConfirmDiscard] = createSignal<string | null>(null);
  const [confirmDefaultPush, setConfirmDefaultPush] = createSignal(false);
  const [expandedCommit, setExpandedCommit] = createSignal<string | null>(null);
  const [commitFilesCache, setCommitFilesCache] = createSignal<
    Record<
      string,
      {
        readonly parent: string;
        readonly files: readonly {
          readonly path: string;
          readonly status: string;
          readonly oldPath?: string | undefined;
        }[];
      }
    >
  >({});
  const [loadingCommit, setLoadingCommit] = createSignal<string | null>(null);

  const graphRows = createMemo(() =>
    layoutGitGraph(props.status?.commits ?? [], props.status?.head),
  );

  async function toggleCommitInspect(sha: string) {
    if (expandedCommit() === sha) {
      setExpandedCommit(null);
      return;
    }
    setExpandedCommit(sha);
    if (commitFilesCache()[sha]) return;
    const wsID = props.client.workspaceID;
    setLoadingCommit(sha);
    try {
      const res = await props.client.gitCommitFiles(sha);
      if (props.client.workspaceID !== wsID) return;
      setCommitFilesCache((prev) => ({
        ...prev,
        [sha]: { parent: res.parent, files: res.files },
      }));
    } catch (cause) {
      if (props.client.workspaceID !== wsID) return;
      props.onNotice(
        cause instanceof Error ? cause.message : "Could not load commit files.",
        "error",
      );
    } finally {
      if (props.client.workspaceID === wsID && loadingCommit() === sha) setLoadingCommit(null);
    }
  }

  const conflicts = () => (props.status?.files ?? []).filter((f) => isConflictStatus(f.status));
  const staged = () =>
    (props.status?.files ?? []).filter(
      (f) =>
        !isConflictStatus(f.status) && f.status[0] && f.status[0] !== " " && f.status[0] !== "?",
    );
  const unstaged = () =>
    (props.status?.files ?? []).filter(
      (f) => !isConflictStatus(f.status) && f.status[1] && f.status[1] !== " ",
    );
  const isOnDefaultBranch = () =>
    Boolean(props.status?.defaultBranch && props.status.branch === props.status.defaultBranch);

  const refreshFullStatus = (wsID: string) => {
    void props.client
      .gitStatus(false)
      .then((st) => {
        if (props.client.workspaceID === wsID) props.onStatusChange(st, false);
      })
      .catch(() => {});
  };

  async function runGit(
    action: Parameters<WorkspaceIDEClient["gitMutate"]>[0],
    input?: Parameters<WorkspaceIDEClient["gitMutate"]>[1],
    notice?: string,
  ): Promise<boolean> {
    if (busy() || !props.canWrite) return false;
    const wsID = props.client.workspaceID;
    setBusy(true);
    try {
      const skipEnrich = FAST_GIT_ACTIONS.has(action);
      const next = await props.client.gitMutate(action, {
        ...(props.status?.head ? { expectedHead: props.status.head } : {}),
        ...(skipEnrich ? { skipEnrich: true } : {}),
        ...input,
      });
      if (props.client.workspaceID !== wsID) return false;
      props.onStatusChange(next, skipEnrich);
      if (notice) props.onNotice(notice, "success");
      return true;
    } catch (cause) {
      if (props.client.workspaceID !== wsID) return false;
      props.onNotice(cause instanceof Error ? cause.message : `Git ${action} failed.`, "error");
      if (action === "stash-pop") refreshFullStatus(wsID);
      return false;
    } finally {
      if (props.client.workspaceID === wsID) setBusy(false);
    }
  }

  async function submitCommit() {
    const msg = commitMsg().trim();
    if (!msg || busy() || !props.canWrite) return;
    if (!amendMode() && staged().length === 0 && unstaged().length === 0) return;
    const isAmend = amendMode();
    // Backend auto-stages all working changes when index has no staged changes — single Git roundtrip.
    const ok = await runGit(
      "commit",
      { message: msg, ...(isAmend ? { amend: true } : {}) },
      isAmend ? "Amended last commit." : "Committed changes.",
    );
    if (ok) {
      setCommitMsg("");
      setAmendMode(false);
    }
  }

  const canCommit = () =>
    Boolean(commitMsg().trim()) &&
    commitMsg().length <= COMMIT_MSG_MAX &&
    (amendMode() || staged().length > 0 || unstaged().length > 0);

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-9 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          {t("workspace.ideSourceControl")}
        </span>
        <div class="flex items-center gap-0.5">
          <Show when={props.status?.workspaceKind === "personal" && props.canWrite}>
            <Button
              variant="ghost"
              size="xs"
              data-tip="Fetch remote refs"
              data-tip-speed="quick"
              disabled={busy()}
              class="h-6 min-h-0 px-1.5 font-mono text-[10.5px]"
              onClick={() => void runGit("fetch", {}, "Fetched from origin.")}
            >
              Fetch
            </Button>
            <Button
              variant="ghost"
              size="xs"
              data-tip="Pull latest changes"
              data-tip-speed="quick"
              disabled={busy()}
              class="h-6 min-h-0 px-1.5 font-mono text-[10.5px] tabular-nums"
              onClick={() => void runGit("pull", {}, "Pulled latest changes.")}
            >
              Pull{(props.status?.behind ?? 0) > 0 ? ` ↓${props.status?.behind}` : ""}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              data-tip="Push to origin"
              data-tip-speed="quick"
              disabled={busy()}
              class="h-6 min-h-0 px-1.5 font-mono text-[10.5px] tabular-nums"
              onClick={() => {
                if (isOnDefaultBranch()) setConfirmDefaultPush(true);
                else void runGit("push", {}, "Pushed to origin.");
              }}
            >
              Push{(props.status?.ahead ?? 0) > 0 ? ` ↑${props.status?.ahead}` : ""}
            </Button>
          </Show>
          <Button
            variant="icon"
            size="xs"
            aria-label="Refresh Git status"
            data-tip="Refresh Git status"
            data-tip-speed="quick"
            onClick={() =>
              void props.client
                .gitStatus(false)
                .then(props.onStatusChange)
                .catch((cause) =>
                  props.onNotice(
                    cause instanceof Error ? cause.message : "Could not refresh Git status.",
                    "error",
                  ),
                )
            }
          >
            <Icon name="refresh" />
          </Button>
        </div>
      </div>

      <Show when={confirmDefaultPush()}>
        <div class="flex flex-none items-center justify-between gap-2 border-b border-line-danger/40 bg-danger-surface/50 px-2.5 py-1.5 text-[11px] text-ink">
          <span class="truncate">Push directly to {props.status?.branch}?</span>
          <div class="flex flex-none items-center gap-1">
            <Button
              variant="danger"
              size="xs"
              disabled={busy()}
              class="h-5 min-h-0 px-2 text-[10.5px]"
              onClick={() => {
                setConfirmDefaultPush(false);
                void runGit(
                  "push",
                  { allowDefaultBranch: true },
                  `Pushed ${props.status?.branch}.`,
                );
              }}
            >
              Push
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class="h-5 min-h-0 px-1.5 text-[10.5px]"
              onClick={() => setConfirmDefaultPush(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      </Show>

      <Show when={props.status}>
        {(st) => (
          <div class="flex flex-none items-center justify-between gap-1.5 border-b border-line-subtle px-2.5 py-1.5 text-xs">
            <span class="inline-flex min-w-0 flex-1 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-faint">
              <Icon name="git-branch" />
              <Show
                when={
                  st().workspaceKind === "personal" &&
                  props.canWrite &&
                  (st().branches?.length ?? 0) > 1
                }
                fallback={
                  <span class="truncate font-mono text-[11px] font-medium text-ink">
                    {st().branch || "HEAD (detached)"}
                  </span>
                }
              >
                <ChoiceSelect
                  variant="ghost"
                  size="compact"
                  class="min-w-0 flex-1 font-mono text-[11px]"
                  aria-label="Switch branch"
                  disabled={busy()}
                  value={st().branch}
                  options={(st().branches ?? []).map((b) => ({ value: b, label: b }))}
                  onChange={(target) => {
                    if (target && target !== st().branch) {
                      void runGit(
                        "branch-switch",
                        { targetBranch: target },
                        `Switched to ${target}`,
                      );
                    }
                  }}
                />
              </Show>
            </span>
            <Show when={st().workspaceKind === "personal" && props.canWrite}>
              <Button
                variant="ghost"
                size="xs"
                data-tip="Create new branch"
                data-tip-speed="quick"
                class="h-6 min-h-0 flex-none px-1.5 font-mono text-[10.5px]"
                onClick={() => setShowBranchInput((v) => !v)}
              >
                + Branch
              </Button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={showBranchInput()}>
        <form
          class="flex flex-none gap-1 border-b border-line-subtle p-2"
          onSubmit={(e) => {
            e.preventDefault();
            const b = newBranch().trim();
            if (!b) return;
            void runGit("branch-create", { targetBranch: b }, `Switched to new branch ${b}`).then(
              (ok) => {
                if (ok) {
                  setShowBranchInput(false);
                  setNewBranch("");
                }
              },
            );
          }}
        >
          <Input
            type="text"
            placeholder="feat/new-branch"
            class="h-6 min-w-0 flex-1 rounded-sm border border-line-subtle bg-input px-1.5 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
            value={newBranch()}
            onValueChange={setNewBranch}
          />
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={busy()}
            class="h-6 min-h-0 px-2.5 text-[11px]"
          >
            Create
          </Button>
        </form>
      </Show>

      <Show when={props.canWrite}>
        <form
          class="grid flex-none gap-1.5 border-b border-line-subtle p-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCommit();
          }}
        >
          <Textarea
            rows={3}
            maxlength={COMMIT_MSG_MAX}
            aria-label="Commit message"
            placeholder={`Commit message… (${formatShortcut("mod+enter")})`}
            class="resize-y rounded-sm border border-line-subtle bg-input p-1.5 font-sans text-xs text-ink outline-none focus:border-line-accent"
            value={commitMsg()}
            onValueChange={setCommitMsg}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submitCommit();
              }
            }}
          />
          <div class="flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-ink-faint">
            <div class="flex items-center gap-1">
              <Show when={props.status?.head}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-pressed={amendMode() ? "true" : "false"}
                  data-tip="Amend previous commit"
                  data-tip-speed="quick"
                  class={`h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10px] ${amendMode() ? "bg-accent text-river-deep" : "text-ink-muted"}`}
                  onClick={() => {
                    const next = !amendMode();
                    setAmendMode(next);
                    if (next && !commitMsg().trim()) {
                      const lastSubject = props.status?.commits?.[0]?.subject;
                      if (lastSubject) setCommitMsg(lastSubject);
                    }
                  }}
                >
                  Amend
                </Button>
              </Show>
              <Show when={(props.status?.files.length ?? 0) > 0}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy()}
                  data-tip="Stash working changes"
                  data-tip-speed="quick"
                  class="h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10px] text-ink-muted"
                  onClick={() => void runGit("stash-push", {}, "Stashed working tree changes.")}
                >
                  Stash
                </Button>
              </Show>
              <Show when={(props.status?.stashCount ?? 0) > 0}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy()}
                  data-tip="Pop latest stash"
                  data-tip-speed="quick"
                  class="h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10px] text-river-deep"
                  onClick={() => void runGit("stash-pop", {}, "Applied latest stash.")}
                >
                  Pop ({props.status?.stashCount})
                </Button>
              </Show>
            </div>
            <Show when={props.unsavedCount > 0}>
              <span class="text-warning">{props.unsavedCount} unsaved</span>
            </Show>
          </div>
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={busy() || !canCommit()}
            class="h-7 min-h-7 w-full justify-center text-xs"
          >
            {amendMode()
              ? "Amend Commit"
              : staged().length > 0
                ? `Commit (${staged().length} staged)`
                : unstaged().length > 0
                  ? t("workspace.ideStageAndCommit", { count: unstaged().length })
                  : "Commit (0 changes)"}
          </Button>
        </form>
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        <Show when={(props.status?.files.length ?? 0) === 0}>
          <p class="m-0 px-3 py-3 text-xs text-ink-faint">Working tree is clean.</p>
        </Show>

        <Show when={conflicts().length > 0}>
          <div class="px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-danger">
            Merge Conflicts ({conflicts().length})
          </div>
          <For each={conflicts()} keyed={(f) => `c:${f.path}`}>
            {(file) => (
              <div class="flex items-center gap-1 px-2.5 py-0.5 text-xs hover:bg-row-hover">
                <button
                  type="button"
                  class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent py-1 text-left font-mono text-[11.5px] text-danger"
                  data-tip={file().path}
                  onClick={() => props.onOpenFile(file().path)}
                >
                  {baseName(file().path)}
                </button>
                <span class="font-mono text-[10px] font-semibold text-danger">{file().status}</span>
                <Show when={props.canWrite}>
                  <Button
                    variant="icon"
                    size="xs"
                    aria-label={`Mark ${file().path} resolved`}
                    data-tip="Mark resolved (stage)"
                    data-tip-speed="quick"
                    class="size-5 min-h-0 [&_svg]:size-3"
                    onClick={() =>
                      void runGit(
                        "stage",
                        { path: file().path },
                        `Marked ${baseName(file().path)} resolved.`,
                      )
                    }
                  >
                    <Icon name="check" />
                  </Button>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <Show when={staged().length > 0}>
          <div class="flex items-center justify-between px-2.5 py-1">
            <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
              Staged ({staged().length})
            </span>
            <Show when={props.canWrite}>
              <Button
                variant="ghost"
                size="xs"
                class="h-5 min-h-0 px-1.5 font-mono text-[10px] text-ink-muted"
                onClick={() => void runGit("unstage", {}, "Unstaged all changes.")}
              >
                Unstage all
              </Button>
            </Show>
          </div>
          <For each={staged()} keyed={(f) => `s:${f.path}`}>
            {(file) => {
              const isDeleted = () => file().status[0] === "D";
              return (
                <GitFileRow
                  path={file().path}
                  badge={file().status[0] ?? ""}
                  badgeClass={isDeleted() ? "text-danger" : "text-success"}
                  deleted={isDeleted()}
                  onPrimaryClick={() => props.onOpenDiff(file().path, "staged", isDeleted())}
                  onOpenFile={() => props.onOpenFile(file().path)}
                  actions={
                    <Show when={props.canWrite}>
                      <Button
                        variant="icon"
                        size="xs"
                        aria-label={`Unstage ${file().path}`}
                        data-tip="Unstage"
                        data-tip-speed="quick"
                        class="size-5 min-h-0 [&_svg]:size-3"
                        onClick={() => void runGit("unstage", { path: file().path })}
                      >
                        <Icon name="minus" />
                      </Button>
                    </Show>
                  }
                />
              );
            }}
          </For>
        </Show>

        <Show when={unstaged().length > 0}>
          <div class="mt-1 flex items-center justify-between px-2.5 py-1">
            <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
              Changes ({unstaged().length})
            </span>
            <Show when={props.canWrite}>
              <Button
                variant="ghost"
                size="xs"
                class="h-5 min-h-0 px-1.5 font-mono text-[10px] text-river-deep"
                onClick={() =>
                  void runGit(
                    "stage",
                    { paths: unstaged().map((u) => u.path) },
                    "Staged all changes.",
                  )
                }
              >
                Stage all
              </Button>
            </Show>
          </div>
          <For each={unstaged()} keyed={(f) => `u:${f.path}`}>
            {(file) => {
              const isDeleted = () => file().status[1] === "D";
              return (
                <GitFileRow
                  path={file().path}
                  badge={file().status === "??" ? "U" : (file().status[1] ?? "")}
                  badgeClass={isDeleted() ? "text-danger" : "text-warning"}
                  deleted={isDeleted()}
                  onPrimaryClick={() =>
                    file().status === "??"
                      ? props.onOpenFile(file().path)
                      : props.onOpenDiff(file().path, "unstaged", isDeleted())
                  }
                  onOpenFile={() => props.onOpenFile(file().path)}
                  actions={
                    <Show when={props.canWrite}>
                      <Show
                        when={confirmDiscard() === file().path}
                        fallback={
                          <span class="inline-flex flex-none items-center gap-0.5">
                            <Button
                              variant="icon"
                              size="xs"
                              aria-label={`Stage ${file().path}`}
                              data-tip="Stage file"
                              data-tip-speed="quick"
                              class="size-5 min-h-0 [&_svg]:size-3"
                              onClick={() => void runGit("stage", { path: file().path })}
                            >
                              <Icon name="plus" />
                            </Button>
                            <Button
                              variant="icon"
                              size="xs"
                              aria-label={`Discard changes in ${file().path}`}
                              data-tip="Discard changes"
                              data-tip-speed="quick"
                              class="size-5 min-h-0 hover:bg-danger-surface hover:text-danger [&_svg]:size-3"
                              onClick={() => setConfirmDiscard(file().path)}
                            >
                              <Icon name="undo" />
                            </Button>
                          </span>
                        }
                      >
                        <span class="inline-flex flex-none items-center gap-0.5">
                          <Button
                            variant="danger"
                            size="xs"
                            class="h-5 min-h-0 px-1.5 text-[10px]"
                            onClick={() => {
                              const target = file().path;
                              setConfirmDiscard(null);
                              void runGit(
                                "discard",
                                { path: target },
                                `Discarded ${baseName(target)}`,
                              );
                            }}
                          >
                            Discard
                          </Button>
                          <Button
                            variant="icon"
                            size="xs"
                            aria-label="Cancel discard"
                            class="size-5 min-h-0 [&_svg]:size-3"
                            onClick={() => setConfirmDiscard(null)}
                          >
                            <Icon name="close" />
                          </Button>
                        </span>
                      </Show>
                    </Show>
                  }
                />
              );
            }}
          </For>
        </Show>

        <Show when={(props.status?.baseFiles?.length ?? 0) > 0}>
          <div class="mt-2 border-t border-line-subtle pt-1.5">
            <div class="px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
              Branch Changes ({props.status?.baseFiles?.length})
            </div>
            <For each={props.status?.baseFiles ?? []} keyed={(f) => `b:${f.path}`}>
              {(file) => (
                <div class="flex items-center gap-1 px-2.5 py-0.5 text-xs hover:bg-row-hover">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent py-1 text-left font-mono text-[11.5px] text-ink-soft hover:text-ink"
                    data-tip={file().path}
                    onClick={() =>
                      props.onOpenDiff(file().path, "base", file().status.trim() === "D")
                    }
                  >
                    {baseName(file().path)}
                  </button>
                  <span class="font-mono text-[10px] font-semibold text-river-deep">
                    {file().status.trim()}
                  </span>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show when={graphRows().length > 0}>
          <div class="mt-2 border-t border-line-subtle pt-1.5">
            <div class="flex items-center justify-between px-2.5 py-1">
              <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
                {t("workspace.ideGitGraph")}
              </span>
              <span class="font-mono text-[10px] tabular-nums text-ink-faint">
                {graphRows().length}
              </span>
            </div>
            <For each={graphRows()} keyed={(r) => r.commit.sha}>
              {(row) => {
                const sha = () => row().commit.sha;
                const isExpanded = () => expandedCommit() === sha();
                const detail = () => commitFilesCache()[sha()];
                const badges = () =>
                  (row().commit.refs ?? [])
                    .map((r) => r.replace(/^HEAD ->\s*/, ""))
                    .filter((r) => r !== "HEAD" && !r.endsWith("/HEAD"))
                    .slice(0, 2);
                return (
                  <div>
                    <button
                      type="button"
                      class={`flex w-full cursor-pointer items-center gap-1.5 border-0 px-2 text-left transition-colors ${isExpanded() ? "bg-accent/55" : "bg-transparent hover:bg-row-hover"}`}
                      data-tip={`${row().commit.subject} — ${row().commit.author} (${sha().slice(0, 7)})`}
                      onClick={() => void toggleCommitInspect(sha())}
                    >
                      <CommitGraphGlyph row={row()} />
                      <div class="flex min-w-0 flex-1 flex-col py-0.5">
                        <div class="flex min-w-0 items-center gap-1">
                          <span class="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink">
                            {row().commit.subject}
                          </span>
                        </div>
                        <div class="flex min-w-0 items-center gap-1 font-mono text-[10px] text-ink-faint">
                          <span>{sha().slice(0, 7)}</span>
                          <span>·</span>
                          <span class="truncate">{row().commit.relativeDate}</span>
                          <For each={badges()} keyed={(refName) => refName}>
                            {(refName) => (
                              <span class="max-w-[72px] flex-none truncate rounded-xs bg-accent px-1 py-px text-[9px] font-medium text-river-deep">
                                {refName()}
                              </span>
                            )}
                          </For>
                        </div>
                      </div>
                    </button>
                    <Show when={isExpanded()}>
                      <div class="border-y border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] py-1 ps-6 pe-2">
                        <Show when={loadingCommit() === sha()}>
                          <p class="m-0 py-1 font-mono text-[10.5px] text-ink-faint">
                            Loading commit files…
                          </p>
                        </Show>
                        <Show when={detail()}>
                          {(d) => (
                            <Show
                              when={d().files.length > 0}
                              fallback={
                                <p class="m-0 py-1 font-mono text-[10.5px] text-ink-faint">
                                  No file changes.
                                </p>
                              }
                            >
                              <For each={d().files} keyed={(f) => `${sha()}:${f.path}`}>
                                {(f) => (
                                  <button
                                    type="button"
                                    class="flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-left font-mono text-[11px] text-ink-soft hover:bg-row-hover hover:text-ink"
                                    data-tip={f().path}
                                    onClick={() =>
                                      props.onOpenCommitFileDiff?.(
                                        f().path,
                                        d().parent,
                                        sha(),
                                        f().status.trim(),
                                        f().oldPath,
                                      )
                                    }
                                  >
                                    <span class="min-w-0 flex-1 truncate">
                                      {baseName(f().path)}
                                    </span>
                                    <span
                                      class={`flex-none text-[10px] font-semibold ${f().status.trim() === "D" ? "text-danger" : f().status.trim() === "A" ? "text-success" : "text-warning"}`}
                                    >
                                      {f().status.trim()}
                                    </span>
                                  </button>
                                )}
                              </For>
                            </Show>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}
