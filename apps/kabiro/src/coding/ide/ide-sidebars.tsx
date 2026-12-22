import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { createChangeEffect } from "../../shared/change-effect";
import {
  baseName,
  parentDir,
  type SearchFileResult,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
} from "./ide-client";
import type { IDESymbol } from "./ide-lsp";

export function IDESearchSidebar(props: {
  client: WorkspaceIDEClient;
  onJump: (path: string, line: number, column: number) => void;
}) {
  const [query, setQuery] = createSignal("");
  const [matchCase, setMatchCase] = createSignal(false);
  const [regex, setRegex] = createSignal(false);
  const [include, setInclude] = createSignal("");
  const [results, setResults] = createSignal<SearchFileResult[]>([]);
  const [truncated, setTruncated] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  const [hasSearched, setHasSearched] = createSignal(false);
  const [error, setError] = createSignal("");
  let abort: AbortController | undefined;

  onCleanup(() => abort?.abort());

  createChangeEffect(
    () => props.client.workspaceID,
    () => {
      abort?.abort();
      abort = undefined;
      setResults([]);
      setTruncated(false);
      setSearching(false);
      setHasSearched(false);
      setError("");
    },
  );

  async function runSearch() {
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
      const inc = include()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await props.client.search(
        {
          query: q,
          matchCase: matchCase(),
          regex: regex(),
          ...(inc.length ? { include: inc } : {}),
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

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-8 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          Search
        </span>
        <Show when={results().length > 0}>
          <span class="font-mono text-[10px] tabular-nums text-ink-faint">
            {results().reduce((sum, f) => sum + f.matches.length, 0)} hits
          </span>
        </Show>
      </div>
      <form
        class="grid flex-none gap-1.5 border-b border-line-subtle p-2"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div class="flex items-center gap-1 rounded-[5px] border border-line-subtle bg-input px-2 focus-within:border-line-accent">
          <Input
            type="text"
            aria-label="Search workspace"
            placeholder="Search in workspace…"
            class="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 font-sans text-xs text-ink outline-none"
            value={query()}
            onValueChange={setQuery}
          />
          <button
            type="button"
            title="Match case"
            aria-pressed={matchCase() ? "true" : "false"}
            class={[
              "cursor-pointer rounded-[3px] border-0 px-1 py-0.5 font-mono text-[10.5px]",
              matchCase()
                ? "bg-accent text-river-deep"
                : "bg-transparent text-ink-faint hover:text-ink",
            ]}
            onClick={() => {
              setMatchCase((v) => !v);
              void runSearch();
            }}
          >
            Aa
          </button>
          <button
            type="button"
            title="Regular expression"
            aria-pressed={regex() ? "true" : "false"}
            class={[
              "cursor-pointer rounded-[3px] border-0 px-1 py-0.5 font-mono text-[10.5px]",
              regex()
                ? "bg-accent text-river-deep"
                : "bg-transparent text-ink-faint hover:text-ink",
            ]}
            onClick={() => {
              setRegex((v) => !v);
              void runSearch();
            }}
          >
            .*
          </button>
          <button
            type="submit"
            title="Run search"
            aria-label="Run search"
            class="inline-grid size-5 cursor-pointer place-items-center rounded-[3px] border-0 bg-transparent p-0 text-ink-faint hover:bg-row-hover hover:text-ink [&_svg]:size-3"
          >
            <Icon name="search" />
          </button>
        </div>
        <Input
          type="text"
          aria-label="Include glob filter"
          placeholder="Files to include (e.g. src/**/*.ts)"
          class="h-6 rounded-[5px] border border-line-subtle bg-input px-2 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
          value={include()}
          onValueChange={setInclude}
        />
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
          {(file) => (
            <div class="border-b border-line-subtle/50 py-1 last:border-b-0">
              <div class="flex items-baseline justify-between gap-1 px-2.5 py-0.5">
                <span
                  class="truncate font-mono text-[11px] font-medium text-ink"
                  title={file().path}
                >
                  {baseName(file().path)}
                </span>
                <span class="truncate font-mono text-[10px] text-ink-faint">
                  {parentDir(file().path)}
                </span>
              </div>
              <For
                each={file().matches.map((m, i) => ({ ...m, _k: `${i}:${m.line}:${m.character}` }))}
                keyed={(m) => m._k}
              >
                {(match) => (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-baseline gap-1.5 border-0 bg-transparent px-3 py-0.5 text-left font-mono text-[11px] text-ink-muted hover:bg-row-hover hover:text-ink"
                    onClick={() => props.onJump(file().path, match().line, match().character + 1)}
                  >
                    <span class="w-7 flex-none text-right text-[10px] tabular-nums text-ink-faint">
                      {match().line}
                    </span>
                    <span class="min-w-0 flex-1 truncate">{match().lineText.trim()}</span>
                  </button>
                )}
              </For>
            </div>
          )}
        </For>
        <Show when={truncated()}>
          <p class="m-0 px-3 py-2 text-[11px] text-ink-faint">Showing first 200 matches.</p>
        </Show>
      </div>
    </div>
  );
}

export function IDEGitSidebar(props: {
  client: WorkspaceIDEClient;
  status: WorkspaceGitStatus | undefined;
  canWrite: boolean;
  onStatusChange: (next: WorkspaceGitStatus) => void;
  onOpenDiff: (path: string, scope: "staged" | "unstaged" | "working") => void;
  onOpenFile: (path: string) => void;
  onNotice: (msg: string) => void;
}) {
  const [commitMsg, setCommitMsg] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [newBranch, setNewBranch] = createSignal("");
  const [showBranchInput, setShowBranchInput] = createSignal(false);
  const [confirmDiscard, setConfirmDiscard] = createSignal<string | null>(null);

  const staged = () =>
    (props.status?.files ?? []).filter(
      (f) => f.status[0] && f.status[0] !== " " && f.status[0] !== "?",
    );
  const unstaged = () =>
    (props.status?.files ?? []).filter((f) => f.status[1] && f.status[1] !== " ");

  async function runGit(
    action: Parameters<WorkspaceIDEClient["gitMutate"]>[0],
    input?: Parameters<WorkspaceIDEClient["gitMutate"]>[1],
    notice?: string,
  ): Promise<boolean> {
    if (busy() || !props.canWrite) return false;
    setBusy(true);
    try {
      const next = await props.client.gitMutate(action, {
        ...(props.status?.head ? { expectedHead: props.status.head } : {}),
        ...input,
      });
      props.onStatusChange(next);
      if (notice) props.onNotice(notice);
      return true;
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : `Git ${action} failed.`);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-8 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          Source Control
        </span>
        <div class="flex items-center gap-0.5">
          <Show when={props.status?.workspaceKind === "personal" && props.canWrite}>
            <button
              type="button"
              title="Pull"
              disabled={busy()}
              class="cursor-pointer rounded-[4px] border-0 bg-transparent px-1.5 py-0.5 font-mono text-[10px] text-ink-muted hover:bg-row-hover hover:text-ink disabled:opacity-45"
              onClick={() => void runGit("pull", {}, "Pulled latest changes.")}
            >
              Pull
            </button>
            <button
              type="button"
              title="Push"
              disabled={busy()}
              class="cursor-pointer rounded-[4px] border-0 bg-transparent px-1.5 py-0.5 font-mono text-[10px] text-ink-muted hover:bg-row-hover hover:text-ink disabled:opacity-45"
              onClick={() => void runGit("push", {}, "Pushed to origin.")}
            >
              Push
            </button>
          </Show>
          <button
            type="button"
            title="Refresh Git status"
            aria-label="Refresh Git status"
            class="inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
            onClick={() =>
              void props.client
                .gitStatus(false)
                .then(props.onStatusChange)
                .catch(() => {})
            }
          >
            <Icon name="refresh" />
          </button>
        </div>
      </div>

      <Show when={props.status}>
        {(st) => (
          <div class="flex flex-none items-center justify-between gap-1.5 border-b border-line-subtle px-2.5 py-1.5 text-xs">
            <Show
              when={
                st().workspaceKind === "personal" &&
                props.canWrite &&
                (st().branches?.length ?? 0) > 1
              }
              fallback={
                <span class="truncate font-mono text-[11px] font-medium text-ink">
                  {st().branch}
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
                    void runGit("branch-switch", { targetBranch: target }, `Switched to ${target}`);
                  }
                }}
              />
            </Show>
            <Show when={st().workspaceKind === "personal" && props.canWrite}>
              <button
                type="button"
                class="flex-none cursor-pointer rounded-[4px] border border-line-subtle bg-transparent px-1.5 py-0.5 font-mono text-[10px] text-ink-muted hover:text-ink"
                onClick={() => setShowBranchInput((v) => !v)}
              >
                + Branch
              </button>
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
            class="h-6 min-w-0 flex-1 rounded-[4px] border border-line-subtle bg-input px-1.5 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
            value={newBranch()}
            onValueChange={setNewBranch}
          />
          <button
            type="submit"
            disabled={busy()}
            class="cursor-pointer rounded-[4px] border-0 bg-river-deep px-2 font-sans text-[11px] font-medium text-ink-inverse disabled:opacity-45"
          >
            Create
          </button>
        </form>
      </Show>

      <Show when={props.canWrite}>
        <form
          class="grid flex-none gap-1.5 border-b border-line-subtle p-2"
          onSubmit={(e) => {
            e.preventDefault();
            const msg = commitMsg().trim();
            if (!msg) return;
            const onDefault = Boolean(
              props.status?.defaultBranch && props.status.branch === props.status.defaultBranch,
            );
            void runGit(
              "commit",
              { message: msg, ...(onDefault ? { allowDefaultBranch: true } : {}) },
              "Committed changes.",
            ).then((ok) => {
              if (ok) setCommitMsg("");
            });
          }}
        >
          <Textarea
            rows={2}
            aria-label="Commit message"
            placeholder="Commit message…"
            class="resize-none rounded-[5px] border border-line-subtle bg-input p-1.5 font-sans text-xs text-ink outline-none focus:border-line-accent"
            value={commitMsg()}
            onValueChange={setCommitMsg}
          />
          <button
            type="submit"
            disabled={busy() || !commitMsg().trim() || staged().length === 0}
            class="h-7 cursor-pointer rounded-[5px] border-0 bg-river-deep px-2.5 text-xs font-medium text-ink-inverse disabled:cursor-not-allowed disabled:opacity-45"
          >
            Commit ({staged().length} staged)
          </button>
        </form>
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        <Show when={(props.status?.files.length ?? 0) === 0}>
          <p class="m-0 px-3 py-3 text-xs text-ink-faint">Working tree is clean.</p>
        </Show>

        <Show when={staged().length > 0}>
          <div class="px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
            Staged ({staged().length})
          </div>
          <For each={staged()} keyed={(f) => `s:${f.path}`}>
            {(file) => (
              <div class="group/git flex items-center gap-1.5 px-2.5 py-1 text-xs hover:bg-row-hover">
                <button
                  type="button"
                  class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-mono text-[11.5px] text-ink"
                  title={file().path}
                  onClick={() => props.onOpenDiff(file().path, "staged")}
                >
                  {baseName(file().path)}
                  <Show when={parentDir(file().path)}>
                    {(d) => <span class="ms-1 text-[10px] text-ink-faint">{d()}</span>}
                  </Show>
                </button>
                <span class="font-mono text-[10px] font-semibold text-success">
                  {file().status[0]}
                </span>
                <Show when={props.canWrite}>
                  <button
                    type="button"
                    title="Unstage"
                    class="cursor-pointer rounded-[3px] border-0 bg-transparent px-1 font-mono text-[11px] text-ink-muted hover:bg-code hover:text-ink"
                    onClick={() => void runGit("unstage", { path: file().path })}
                  >
                    −
                  </button>
                </Show>
              </div>
            )}
          </For>
        </Show>

        <Show when={unstaged().length > 0}>
          <div class="mt-1 flex items-center justify-between px-2.5 py-1">
            <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
              Changes ({unstaged().length})
            </span>
            <Show when={props.canWrite}>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10px] text-river-deep hover:underline"
                onClick={() =>
                  void runGit(
                    "stage",
                    { paths: unstaged().map((u) => u.path) },
                    "Staged all changes.",
                  )
                }
              >
                Stage all
              </button>
            </Show>
          </div>
          <For each={unstaged()} keyed={(f) => `u:${f.path}`}>
            {(file) => (
              <div class="group/git flex items-center gap-1.5 px-2.5 py-1 text-xs hover:bg-row-hover">
                <button
                  type="button"
                  class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-mono text-[11.5px] text-ink"
                  title={file().path}
                  onClick={() =>
                    file().status === "??"
                      ? props.onOpenFile(file().path)
                      : props.onOpenDiff(file().path, "unstaged")
                  }
                >
                  {baseName(file().path)}
                  <Show when={parentDir(file().path)}>
                    {(d) => <span class="ms-1 text-[10px] text-ink-faint">{d()}</span>}
                  </Show>
                </button>
                <span class="font-mono text-[10px] font-semibold text-warning">
                  {file().status === "??" ? "U" : file().status[1]}
                </span>
                <Show when={props.canWrite}>
                  <Show
                    when={confirmDiscard() === file().path}
                    fallback={
                      <>
                        <button
                          type="button"
                          title="Stage file"
                          aria-label={`Stage ${file().path}`}
                          class="cursor-pointer rounded-[3px] border-0 bg-transparent px-1 font-mono text-[11px] text-ink-muted hover:bg-code hover:text-ink"
                          onClick={() => void runGit("stage", { path: file().path })}
                        >
                          +
                        </button>
                        <button
                          type="button"
                          title="Discard changes"
                          aria-label={`Discard changes in ${file().path}`}
                          class="cursor-pointer rounded-[3px] border-0 bg-transparent px-1 font-mono text-[10.5px] text-ink-muted hover:bg-danger-surface hover:text-danger"
                          onClick={() => setConfirmDiscard(file().path)}
                        >
                          ↺
                        </button>
                      </>
                    }
                  >
                    <span class="inline-flex flex-none items-center gap-0.5">
                      <button
                        type="button"
                        class="cursor-pointer rounded-[3px] border-0 bg-danger px-1.5 py-0.5 text-[10px] font-medium text-ink-inverse"
                        onClick={() => {
                          const target = file().path;
                          setConfirmDiscard(null);
                          void runGit("discard", { path: target }, `Discarded ${baseName(target)}`);
                        }}
                      >
                        Discard
                      </button>
                      <button
                        type="button"
                        class="cursor-pointer rounded-[3px] border-0 bg-code px-1 py-0.5 text-[10px] text-ink-muted hover:text-ink"
                        onClick={() => setConfirmDiscard(null)}
                      >
                        ×
                      </button>
                    </span>
                  </Show>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}

export function IDEOutlineSidebar(props: {
  path: string | undefined;
  symbols: readonly IDESymbol[];
  onJump: (line: number) => void;
}) {
  const keyedSymbols = createMemo(() =>
    props.symbols.map((s, i) => ({ ...s, _key: `${i}:${s.line}:${s.name}` })),
  );
  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-8 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          Outline
        </span>
        <Show when={props.symbols.length > 0}>
          <span class="font-mono text-[10px] tabular-nums text-ink-faint">
            {props.symbols.length}
          </span>
        </Show>
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        <Show
          when={props.path && props.symbols.length > 0}
          fallback={
            <p class="m-0 px-3 py-3 text-xs text-ink-faint">
              {props.path ? "No symbols in this file." : "Open a file to inspect symbols."}
            </p>
          }
        >
          <For each={keyedSymbols()} keyed={(s) => s._key}>
            {(sym) => (
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-2.5 py-1 text-left text-xs text-ink-soft hover:bg-row-hover hover:text-ink"
                onClick={() => props.onJump(sym().line)}
              >
                <span class="w-10 flex-none truncate font-mono text-[9.5px] uppercase text-ink-faint">
                  {sym().kind.slice(0, 4)}
                </span>
                <span class="min-w-0 flex-1 truncate font-mono text-[11.5px]">{sym().name}</span>
                <span class="flex-none font-mono text-[10px] tabular-nums text-ink-faint">
                  :{sym().line}
                </span>
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
