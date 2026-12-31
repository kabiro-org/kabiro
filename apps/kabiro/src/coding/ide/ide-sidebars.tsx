import type { JSX } from "@solidjs/web";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { createChangeEffect } from "../../shared/change-effect";
import { runBounded } from "../../shared/run-bounded";
import { IDEIconBtn, IDEPanelHeader, IDETinyBtn, InlineConfirm, useIDE } from "./ide-chrome";
import { baseName, parentDir, type WorkspaceGitFile, type WorkspaceIDEClient } from "./ide-client";

const COMMIT_MSG_MAX = 2000;
const CONFLICTS = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);

function renderHighlight(lineText: string, charOneBased: number, length: number) {
  const trimmed = lineText.trim();
  const start = Math.max(0, charOneBased - 1 - (lineText.length - lineText.trimStart().length));
  if (start >= trimmed.length || length <= 0) return trimmed;
  const win = start > 36 ? Math.max(0, start - 18) : 0;
  const slice = trimmed.slice(win, win + 140);
  const rel = start - win;
  const end = Math.min(slice.length, rel + Math.max(1, length));
  return (
    <>
      {win > 0 ? "…" : ""}
      {slice.slice(0, rel)}
      <mark class="rounded-[2px] bg-accent-strong px-px text-ink">{slice.slice(rel, end)}</mark>
      {slice.slice(end)}
    </>
  );
}

export function IDESearchSidebar() {
  const ide = useIDE();
  const [query, setQuery] = createSignal("");
  const [replaceText, setReplaceText] = createSignal("");
  const [showReplace, setShowReplace] = createSignal(false);
  const [matchCase, setMatchCase] = createSignal(false);
  const [wholeWord, setWholeWord] = createSignal(false);
  const [regex, setRegex] = createSignal(false);
  const [include, setInclude] = createSignal("");
  const [exclude, setExclude] = createSignal("");
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({});
  const [replacing, setReplacing] = createSignal(false);
  const [confirmReplaceAll, setConfirmReplaceAll] = createSignal(false);
  const [searchRequest, setSearchRequest] = createSignal<{
    input: Parameters<WorkspaceIDEClient["search"]>[0];
    seq: number;
  }>();
  let searchSeq = 0;
  const searchRead = createAsyncRead({
    scope: searchRequest,
    fetch: ({ input }, signal) => ide.client.search(input, signal),
    fallbackError: "Search failed.",
  });
  const results = () => searchRead.data()?.results ?? [];
  const truncated = () => searchRead.data()?.truncated ?? false;
  const searching = searchRead.loading;
  const error = searchRead.error;
  let inputEl: HTMLInputElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    clearTimeout(timer);
  });

  createChangeEffect(
    () => ide.state.searchFocusNonce,
    (nonce, prev) => {
      if (nonce <= 0) return;
      if (prev !== undefined && nonce !== prev && ide.state.searchSeed.trim()) {
        setQuery(ide.state.searchSeed.trim());
        void runSearch();
      }
      queueMicrotask(() => {
        inputEl?.focus();
        inputEl?.select();
      });
    },
    { defer: true },
  );

  const scheduleSearch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void runSearch(), 240);
  };

  function runSearch() {
    clearTimeout(timer);
    setConfirmReplaceAll(false);
    const q = query().trim();
    if (!q) {
      setSearchRequest(undefined);
      return;
    }
    const split = (s: string) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
    const [inc, exc] = [split(include()), split(exclude())];
    setSearchRequest({
      seq: ++searchSeq,
      input: {
        query: q,
        matchCase: matchCase(),
        wholeWord: wholeWord(),
        regex: regex(),
        ...(inc.length ? { include: inc } : {}),
        ...(exc.length ? { exclude: exc } : {}),
        maxResults: 200,
      },
    });
  }

  const buildReplaceRegex = (q: string) => {
    try {
      const base = regex() ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(wholeWord() ? `\\b(?:${base})\\b` : base, matchCase() ? "gm" : "gim");
    } catch {
      ide.showNotice("Invalid search regular expression.", "error");
      return undefined;
    }
  };

  async function replaceOne(
    path: string,
    re: RegExp,
    rep: string,
    useRegex: boolean,
  ): Promise<number | "skipped"> {
    if (ide.dirtyPaths().has(path)) return "skipped";
    const file = await ide.client.readFile(path);
    if (ide.dirtyPaths().has(path)) return "skipped";
    if (file.binary) return 0;
    const count = Array.from(file.content.matchAll(re)).length;
    if (!count) return 0;
    const next = useRegex ? file.content.replace(re, rep) : file.content.replace(re, () => rep);
    if (next === file.content) return 0;
    if (ide.dirtyPaths().has(path)) return "skipped";
    await ide.client.writeFile(path, next, file.version);
    return count;
  }

  async function replaceInFiles(targetPaths: readonly string[]) {
    const q = query().trim();
    if (!q || !ide.canWrite() || replacing() || !targetPaths.length) return;
    const re = buildReplaceRegex(q);
    if (!re) return;
    const clean = targetPaths.filter((p) => !ide.dirtyPaths().has(p));
    let skipped = targetPaths.length - clean.length;
    if (!clean.length)
      return ide.showNotice("Save open files before running workspace replace.", "info");
    setReplacing(true);
    const updated: string[] = [];
    let replacements = 0;
    let failed = 0;
    let firstError = "";
    const [rep, useRegex] = [replaceText(), regex()];
    try {
      await runBounded(clean, 4, async (path) => {
        try {
          const result = await replaceOne(path, re, rep, useRegex);
          if (result === "skipped") skipped += 1;
          else if (result > 0) {
            replacements += result;
            updated.push(path);
          }
        } catch (cause) {
          failed += 1;
          if (!firstError) firstError = cause instanceof Error ? cause.message : "Replace failed.";
        }
      });
    } finally {
      setReplacing(false);
      if (updated.length) {
        ide.onFilesReplaced(updated);
        void runSearch();
      }
      if (failed > 0) {
        ide.showNotice(
          updated.length
            ? `Replaced ${replacements} match(es) across ${updated.length} file(s), but ${failed} file(s) failed: ${firstError}`
            : firstError || "Replace failed.",
          "error",
        );
      } else if (updated.length) {
        ide.showNotice(
          `Replaced ${replacements} match(es) across ${updated.length} file(s)${skipped ? ` (skipped ${skipped} unsaved)` : ""}.`,
          "success",
        );
      } else if (skipped) {
        ide.showNotice(`Skipped ${skipped} file(s) with unsaved editor changes.`, "info");
      }
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      <IDEPanelHeader
        title={t("workspace.ideSearch")}
        actions={
          <>
            <Show when={results().length > 0}>
              <span class="me-1 font-mono text-3xs tabular-nums text-ink-faint">
                {t("workspace.ideSearchHits", {
                  count: results().reduce((s, f) => s + f.matches.length, 0),
                })}
              </span>
            </Show>
            <Show when={ide.canWrite()}>
              <IDETinyBtn
                tip={t("workspace.ideToggleReplace")}
                active={showReplace()}
                pressed={showReplace()}
                class={showReplace() ? undefined : "text-ink-faint"}
                onClick={() => setShowReplace((v) => !v)}
              >
                Replace
              </IDETinyBtn>
            </Show>
          </>
        }
      />
      <form
        class="grid flex-none gap-1.5 border-b border-line-subtle p-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div class="flex items-center gap-0.5 rounded-sm border border-line-subtle bg-input px-2 focus-within:border-line-accent">
          <Input
            ref={(el: HTMLInputElement) => {
              inputEl = el;
            }}
            type="text"
            aria-label="Search workspace"
            placeholder="Search in workspace…"
            class="h-7 min-h-0 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 font-sans text-xs text-ink shadow-none outline-none"
            value={query()}
            onValueChange={(next) => {
              setQuery(next);
              scheduleSearch();
            }}
          />
          {(
            [
              ["Aa", "Match case", matchCase, setMatchCase],
              ["ab", "Match whole word", wholeWord, setWholeWord],
              [".*", "Regular expression", regex, setRegex],
            ] as const
          ).map(([lbl, tip, get, set]) => (
            <IDETinyBtn
              tip={tip}
              active={get()}
              pressed={get()}
              class={`px-1 py-0 text-2xs ${get() ? "" : "text-ink-faint"}`}
              onClick={() => {
                set((v) => !v);
                void runSearch();
              }}
            >
              {lbl}
            </IDETinyBtn>
          ))}
          <IDEIconBtn type="submit" size="2xs" icon="search" label="Run search" />
        </div>
        <Show when={showReplace() && ide.canWrite()}>
          <div class="flex items-center gap-1.5">
            <Input
              type="text"
              aria-label="Replace with"
              placeholder="Replace with…"
              class="h-6 min-h-0 min-w-0 flex-1 rounded-sm border border-line-subtle bg-input px-2 py-0 font-mono text-2xs text-ink outline-none focus:border-line-accent"
              value={replaceText()}
              onValueChange={(n) => {
                setReplaceText(n);
                setConfirmReplaceAll(false);
              }}
            />
            <Show
              when={confirmReplaceAll()}
              fallback={
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={replacing() || !results().length || truncated()}
                  data-tip={
                    truncated()
                      ? "Narrow search below 200 matches before replacing across all files"
                      : "Replace across all matching files"
                  }
                  data-tip-speed="quick"
                  class="h-6 min-h-0 flex-none px-2 text-2xs"
                  onClick={() => setConfirmReplaceAll(true)}
                >
                  All
                </Button>
              }
            >
              <InlineConfirm
                confirmLabel={`Replace (${results().length})`}
                cancelLabel="Cancel replace all"
                disabled={replacing() || !results().length}
                onConfirm={() => {
                  setConfirmReplaceAll(false);
                  void replaceInFiles(results().map((r) => r.path));
                }}
                onCancel={() => setConfirmReplaceAll(false)}
              />
            </Show>
          </div>
        </Show>
        <div class="grid grid-cols-2 gap-1.5">
          {(
            [
              ["Include glob filter", "Include (*.ts)", include, setInclude],
              ["Exclude glob filter", "Exclude (*.test.*)", exclude, setExclude],
            ] as const
          ).map(([aria, ph, get, set]) => (
            <Input
              type="text"
              aria-label={aria}
              placeholder={ph}
              class="h-6 min-h-0 rounded-sm border border-line-subtle bg-input px-2 py-0 font-mono text-2xs text-ink outline-none focus:border-line-accent"
              value={get()}
              onValueChange={(n) => {
                set(n);
                if (query().trim()) scheduleSearch();
              }}
            />
          ))}
        </div>
      </form>
      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        <Show when={searching()}>
          <p class="m-0 px-2.5 py-2 text-xs text-ink-faint">Searching…</p>
        </Show>
        <Show when={error()}>
          {(err) => <p class="m-0 px-2.5 py-2 text-xs text-danger">{err()}</p>}
        </Show>
        <Show
          when={!searching() && !error() && searchRequest() && query().trim() && !results().length}
        >
          <p class="m-0 px-2.5 py-2 text-xs text-ink-faint">No matches found.</p>
        </Show>
        <For each={results()} keyed={(f) => f.path}>
          {(file) => {
            const isCollapsed = () => Boolean(collapsed()[file().path]);
            return (
              <div class="border-b border-line-subtle/50 py-1 last:border-b-0">
                <div class="group/sfile flex items-center justify-between gap-1 px-2.5 py-0.5">
                  <button
                    type="button"
                    class="flex min-h-0 min-w-0 flex-1 cursor-pointer items-center gap-1 border-0 bg-transparent py-0.5 text-left"
                    data-tip={file().path}
                    onClick={() => setCollapsed((p) => ({ ...p, [file().path]: !p[file().path] }))}
                  >
                    <span
                      class={`inline-flex size-3.5 flex-none items-center justify-center text-ink-faint transition-transform [&_svg]:size-2.5 ${isCollapsed() ? "-rotate-90" : ""}`}
                    >
                      <Icon name="chevron" />
                    </span>
                    <span class="truncate font-mono text-2xs font-medium text-ink">
                      {baseName(file().path)}
                    </span>
                    <span class="truncate font-mono text-3xs text-ink-faint">
                      {parentDir(file().path)}
                    </span>
                  </button>
                  <Show when={showReplace() && ide.canWrite()}>
                    <IDETinyBtn
                      tip={`Replace in ${baseName(file().path)}`}
                      disabled={replacing()}
                      class="inline-flex px-1 text-river-deep opacity-0 transition-opacity focus-visible:opacity-100 group-hover/sfile:opacity-100 group-focus-within/sfile:opacity-100"
                      onClick={() => void replaceInFiles([file().path])}
                    >
                      Replace
                    </IDETinyBtn>
                  </Show>
                  <span class="flex-none font-mono text-3xs tabular-nums text-ink-faint">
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
                    {(m) => (
                      <Button
                        variant="ghost"
                        size="xs"
                        class="flex h-auto min-h-0 w-full justify-start gap-1.5 rounded-none px-2.5 py-0.5 text-left font-mono text-2xs font-normal"
                        onClick={() =>
                          void ide.openFile(file().path, undefined, {
                            line: m().line,
                            column: m().character,
                          })
                        }
                      >
                        <span class="w-7 flex-none text-right text-3xs tabular-nums text-ink-faint">
                          {m().line}
                        </span>
                        <span class="min-w-0 flex-1 truncate">
                          {renderHighlight(m().lineText, m().character, m().length)}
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
          <p class="m-0 px-2.5 py-2 text-2xs text-ink-faint">Showing first 200 matches.</p>
        </Show>
      </div>
    </div>
  );
}

function GitSection(props: {
  title: string;
  titleClass?: string | undefined;
  borderTop?: boolean | undefined;
  action?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <div class={props.borderTop ? "mt-1.5 border-t border-line-subtle pt-1.5" : undefined}>
      <div class="flex items-center justify-between gap-2 px-2.5 py-1">
        <span
          class={`min-w-0 truncate font-mono text-3xs font-semibold uppercase tracking-[var(--tracking-wide)] ${props.titleClass ?? "text-ink-faint"}`}
        >
          {props.title}
        </span>
        {props.action}
      </div>
      {props.children}
    </div>
  );
}

function GitFileRow(props: {
  path: string;
  badge: string;
  badgeClass: string;
  nameClass?: string | undefined;
  showParent?: boolean | undefined;
  onPrimaryClick: () => void;
  onOpenFile?: (() => void) | undefined;
  actions?: JSX.Element;
}) {
  return (
    <div class="group/git flex min-h-[26px] items-center gap-1 px-2.5 py-0.5 text-xs hover:bg-row-hover">
      <button
        type="button"
        class={`min-h-0 min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent py-0.5 text-left font-mono text-2xs ${props.nameClass ?? "text-ink"}`}
        data-tip={props.path}
        onClick={() => props.onPrimaryClick()}
      >
        {baseName(props.path)}
        <Show when={props.showParent !== false && parentDir(props.path)}>
          {(d) => <span class="ms-1 text-3xs text-ink-faint">{d()}</span>}
        </Show>
      </button>
      <Show when={props.onOpenFile}>
        {(open) => (
          <IDEIconBtn
            size="2xs"
            icon="file"
            label={`Open ${props.path}`}
            tip="Open file"
            class="inline-grid opacity-0 transition-opacity focus-visible:opacity-100 group-hover/git:opacity-100 group-focus-within/git:opacity-100"
            onClick={() => open()()}
          />
        )}
      </Show>
      <span class={`font-mono text-3xs font-semibold ${props.badgeClass}`}>{props.badge}</span>
      {props.actions}
    </div>
  );
}

export function IDEGitSidebar() {
  const ide = useIDE();
  const status = ide.gitStatus;
  const [commitMsg, setCommitMsg] = createSignal("");
  const [amendMode, setAmendMode] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [newBranch, setNewBranch] = createSignal("");
  const [showBranchInput, setShowBranchInput] = createSignal(false);
  const [confirmDiscard, setConfirmDiscard] = createSignal<string | null>(null);
  const [confirmDefaultPush, setConfirmDefaultPush] = createSignal(false);
  const [expandedCommit, setExpandedCommit] = createSignal<string | null>(null);
  const [commitFiles, setCommitFiles] = createSignal<
    Record<string, { readonly parent: string; readonly files: readonly WorkspaceGitFile[] }>
  >({});
  const [loadingCommit, setLoadingCommit] = createSignal<string | null>(null);

  const files = () => status()?.files ?? [];
  const conflicts = () => files().filter((f) => CONFLICTS.has(f.status));
  const staged = () =>
    files().filter(
      (f) => !CONFLICTS.has(f.status) && f.status[0] && f.status[0] !== " " && f.status[0] !== "?",
    );
  const unstaged = () =>
    files().filter((f) => !CONFLICTS.has(f.status) && f.status[1] && f.status[1] !== " ");
  const commits = () => status()?.commits ?? [];

  async function toggleCommit(sha: string) {
    if (expandedCommit() === sha) return setExpandedCommit(null);
    setExpandedCommit(sha);
    if (commitFiles()[sha]) return;
    setLoadingCommit(sha);
    try {
      const res = await ide.client.gitCommitFiles(sha);
      setCommitFiles((p) => ({ ...p, [sha]: { parent: res.parent, files: res.files } }));
    } catch (c) {
      ide.showNotice(c instanceof Error ? c.message : "Could not load commit files.", "error");
    } finally {
      if (loadingCommit() === sha) setLoadingCommit(null);
    }
  }

  async function runGit(
    action: Parameters<WorkspaceIDEClient["gitMutate"]>[0],
    input?: Parameters<WorkspaceIDEClient["gitMutate"]>[1],
    notice?: string,
  ): Promise<boolean> {
    if (busy() || !ide.canWrite()) return false;
    setBusy(true);
    try {
      await ide.mutateGit(action, input);
      if (notice) ide.showNotice(notice, "success");
      return true;
    } catch (c) {
      ide.showNotice(c instanceof Error ? c.message : `Git ${action} failed.`, "error");
      if (action === "stash-pop") void ide.refreshGit();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submitCommit() {
    const msg = commitMsg().trim();
    if (
      !msg ||
      busy() ||
      !ide.canWrite() ||
      (!amendMode() && !staged().length && !unstaged().length)
    )
      return;
    if (
      await runGit(
        "commit",
        { message: msg, ...(amendMode() ? { amend: true } : {}) },
        amendMode() ? "Amended last commit." : "Committed changes.",
      )
    ) {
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
      <IDEPanelHeader
        title={t("workspace.ideSourceControl")}
        actions={
          <IDEIconBtn
            icon="refresh"
            label="Refresh Git status"
            onClick={() => void ide.refreshGit()}
          />
        }
      />

      <Show when={confirmDefaultPush()}>
        <div class="flex flex-none items-center justify-between gap-2 border-b border-line-danger/40 bg-danger-surface/50 px-2.5 py-1.5 text-2xs text-ink">
          <span class="truncate">Push directly to {status()?.branch}?</span>
          <InlineConfirm
            confirmLabel="Push"
            disabled={busy()}
            onConfirm={() => {
              setConfirmDefaultPush(false);
              void runGit("push", { allowDefaultBranch: true }, `Pushed ${status()?.branch}.`);
            }}
            onCancel={() => setConfirmDefaultPush(false)}
          />
        </div>
      </Show>

      <Show when={status()}>
        {(st) => (
          <>
            <div class="flex flex-none items-center justify-between gap-1.5 border-b border-line-subtle px-2.5 py-1.5 text-xs">
              <span class="inline-flex min-w-0 flex-1 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-faint">
                <Icon name="git-branch" />
                <Show
                  when={
                    st().workspaceKind === "personal" &&
                    ide.canWrite() &&
                    (st().branches?.length ?? 0) > 1
                  }
                  fallback={
                    <span class="truncate font-mono text-2xs font-medium text-ink">
                      {st().branch || "HEAD (detached)"}
                    </span>
                  }
                >
                  <ChoiceSelect
                    variant="ghost"
                    size="compact"
                    class="min-w-0 flex-1 font-mono text-2xs"
                    aria-label="Switch branch"
                    disabled={busy()}
                    value={st().branch}
                    options={(st().branches ?? []).map((b) => ({ value: b, label: b }))}
                    onChange={(target) =>
                      target &&
                      target !== st().branch &&
                      void runGit(
                        "branch-switch",
                        { targetBranch: target },
                        `Switched to ${target}`,
                      )
                    }
                  />
                </Show>
              </span>
              <Show when={st().workspaceKind === "personal" && ide.canWrite()}>
                <IDETinyBtn
                  tip="Create new branch"
                  class="h-6 flex-none px-1.5 text-2xs"
                  onClick={() => setShowBranchInput((v) => !v)}
                >
                  + Branch
                </IDETinyBtn>
              </Show>
            </div>
            <Show when={st().workspaceKind === "personal" && ide.canWrite()}>
              <div class="grid flex-none grid-cols-3 gap-1 border-b border-line-subtle px-2.5 py-1.5">
                {(
                  [
                    [
                      "Fetch",
                      "Fetch remote refs",
                      () => void runGit("fetch", {}, "Fetched from origin."),
                    ],
                    [
                      () => `Pull${(st().behind ?? 0) > 0 ? ` ↓${st().behind}` : ""}`,
                      "Pull latest changes",
                      () => void runGit("pull", {}, "Pulled latest changes."),
                    ],
                    [
                      () => `Push${(st().ahead ?? 0) > 0 ? ` ↑${st().ahead}` : ""}`,
                      "Push to origin",
                      () =>
                        st().defaultBranch && st().branch === st().defaultBranch
                          ? setConfirmDefaultPush(true)
                          : void runGit("push", {}, "Pushed to origin."),
                    ],
                  ] as const
                ).map(([lbl, tip, onClick]) => (
                  <IDETinyBtn
                    tip={tip}
                    disabled={busy()}
                    class="h-6 w-full justify-center border border-line-subtle/80 text-2xs tabular-nums text-ink-muted hover:border-line-default hover:text-ink"
                    onClick={onClick}
                  >
                    {typeof lbl === "function" ? lbl() : lbl}
                  </IDETinyBtn>
                ))}
              </div>
            </Show>
          </>
        )}
      </Show>

      <Show when={showBranchInput()}>
        <form
          class="flex flex-none gap-1.5 border-b border-line-subtle p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            const b = newBranch().trim();
            if (b)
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
            class="h-6 min-h-0 min-w-0 flex-1 rounded-sm border border-line-subtle bg-input px-2 py-0 font-mono text-2xs text-ink outline-none focus:border-line-accent"
            value={newBranch()}
            onValueChange={setNewBranch}
          />
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={busy()}
            class="h-6 min-h-0 px-2.5 text-2xs"
          >
            Create
          </Button>
        </form>
      </Show>

      <Show when={ide.canWrite()}>
        <form
          class="grid flex-none gap-2 border-b border-line-subtle p-2.5"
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
            class="min-h-[64px] resize-y rounded-sm border border-line-subtle bg-input px-2 py-1.5 font-sans text-xs leading-snug text-ink outline-none focus:border-line-accent"
            value={commitMsg()}
            onValueChange={setCommitMsg}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submitCommit();
              }
            }}
          />
          <div class="flex flex-wrap items-center justify-between gap-1 font-mono text-3xs text-ink-faint">
            <div class="flex items-center gap-1">
              <Show when={status()?.head}>
                <IDETinyBtn
                  tip="Amend previous commit"
                  active={amendMode()}
                  pressed={amendMode()}
                  class={amendMode() ? "h-6" : "h-6 text-ink-muted"}
                  onClick={() => {
                    const next = !amendMode();
                    setAmendMode(next);
                    if (next && !commitMsg().trim() && commits()[0]?.subject)
                      setCommitMsg(commits()[0]?.subject ?? "");
                  }}
                >
                  Amend
                </IDETinyBtn>
              </Show>
              <Show when={files().length > 0}>
                <IDETinyBtn
                  tip="Stash working changes"
                  disabled={busy()}
                  class="h-6 text-ink-muted"
                  onClick={() => void runGit("stash-push", {}, "Stashed working tree changes.")}
                >
                  Stash
                </IDETinyBtn>
              </Show>
              <Show when={(status()?.stashCount ?? 0) > 0}>
                <IDETinyBtn
                  tip="Pop latest stash"
                  disabled={busy()}
                  class="h-6 text-river-deep"
                  onClick={() => void runGit("stash-pop", {}, "Applied latest stash.")}
                >
                  Pop ({status()?.stashCount})
                </IDETinyBtn>
              </Show>
            </div>
            <Show when={ide.dirtyPaths().size > 0}>
              <span class="text-warning">{ide.dirtyPaths().size} unsaved</span>
            </Show>
          </div>
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={busy() || !canCommit()}
            class="h-7 min-h-0 w-full justify-center text-xs"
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
        <Show when={!files().length}>
          <p class="m-0 px-2.5 py-3 text-xs text-ink-faint">Working tree is clean.</p>
        </Show>

        <Show when={conflicts().length > 0}>
          <GitSection title={`Merge Conflicts (${conflicts().length})`} titleClass="text-danger">
            <For each={conflicts()} keyed={(f) => `c:${f.path}`}>
              {(file) => (
                <GitFileRow
                  path={file().path}
                  badge={file().status}
                  badgeClass="text-danger"
                  nameClass="text-danger"
                  showParent={false}
                  onPrimaryClick={() => void ide.openFile(file().path)}
                  actions={
                    <Show when={ide.canWrite()}>
                      <IDEIconBtn
                        size="2xs"
                        icon="check"
                        label={`Mark ${file().path} resolved`}
                        tip="Mark resolved (stage)"
                        onClick={() =>
                          void runGit(
                            "stage",
                            { path: file().path },
                            `Marked ${baseName(file().path)} resolved.`,
                          )
                        }
                      />
                    </Show>
                  }
                />
              )}
            </For>
          </GitSection>
        </Show>

        <Show when={staged().length > 0}>
          <GitSection
            title={`Staged (${staged().length})`}
            action={
              <Show when={ide.canWrite()}>
                <IDETinyBtn
                  class="text-ink-muted"
                  onClick={() => void runGit("unstage", {}, "Unstaged all changes.")}
                >
                  Unstage all
                </IDETinyBtn>
              </Show>
            }
          >
            <For each={staged()} keyed={(f) => `s:${f.path}`}>
              {(file) => {
                const del = () => file().status[0] === "D";
                return (
                  <GitFileRow
                    path={file().path}
                    badge={file().status[0] ?? ""}
                    badgeClass={del() ? "text-danger" : "text-success"}
                    onPrimaryClick={() =>
                      void ide.openFile(file().path, undefined, {
                        openDiff: true,
                        diffScope: "staged",
                        ...(del() ? { deleted: true } : {}),
                      })
                    }
                    onOpenFile={del() ? undefined : () => void ide.openFile(file().path)}
                    actions={
                      <Show when={ide.canWrite()}>
                        <IDEIconBtn
                          size="2xs"
                          icon="minus"
                          label={`Unstage ${file().path}`}
                          tip="Unstage"
                          onClick={() => void runGit("unstage", { path: file().path })}
                        />
                      </Show>
                    }
                  />
                );
              }}
            </For>
          </GitSection>
        </Show>

        <Show when={unstaged().length > 0}>
          <GitSection
            title={`Changes (${unstaged().length})`}
            action={
              <Show when={ide.canWrite()}>
                <IDETinyBtn
                  class="text-river-deep"
                  onClick={() =>
                    void runGit(
                      "stage",
                      { paths: unstaged().map((u) => u.path) },
                      "Staged all changes.",
                    )
                  }
                >
                  Stage all
                </IDETinyBtn>
              </Show>
            }
          >
            <For each={unstaged()} keyed={(f) => `u:${f.path}`}>
              {(file) => {
                const del = () => file().status[1] === "D";
                return (
                  <GitFileRow
                    path={file().path}
                    badge={file().status === "??" ? "U" : (file().status[1] ?? "")}
                    badgeClass={del() ? "text-danger" : "text-warning"}
                    onPrimaryClick={() =>
                      file().status === "??"
                        ? void ide.openFile(file().path)
                        : void ide.openFile(file().path, undefined, {
                            openDiff: true,
                            diffScope: "unstaged",
                            ...(del() ? { deleted: true } : {}),
                          })
                    }
                    onOpenFile={del() ? undefined : () => void ide.openFile(file().path)}
                    actions={
                      <Show when={ide.canWrite()}>
                        <Show
                          when={confirmDiscard() === file().path}
                          fallback={
                            <span class="inline-flex flex-none items-center gap-0.5">
                              <IDEIconBtn
                                size="2xs"
                                icon="plus"
                                label={`Stage ${file().path}`}
                                tip="Stage file"
                                onClick={() => void runGit("stage", { path: file().path })}
                              />
                              <IDEIconBtn
                                size="2xs"
                                icon="undo"
                                label={`Discard changes in ${file().path}`}
                                tip="Discard changes"
                                class="hover:bg-danger-surface hover:text-danger"
                                onClick={() => setConfirmDiscard(file().path)}
                              />
                            </span>
                          }
                        >
                          <InlineConfirm
                            confirmLabel="Discard"
                            cancelLabel="Cancel discard"
                            onConfirm={() => {
                              const p = file().path;
                              setConfirmDiscard(null);
                              void runGit("discard", { path: p }, `Discarded ${baseName(p)}`);
                            }}
                            onCancel={() => setConfirmDiscard(null)}
                          />
                        </Show>
                      </Show>
                    }
                  />
                );
              }}
            </For>
          </GitSection>
        </Show>

        <Show when={(status()?.baseFiles?.length ?? 0) > 0}>
          <GitSection title={`Branch Changes (${status()?.baseFiles?.length})`} borderTop>
            <For each={status()?.baseFiles ?? []} keyed={(f) => `b:${f.path}`}>
              {(file) => (
                <GitFileRow
                  path={file().path}
                  badge={file().status.trim()}
                  badgeClass="text-river-deep"
                  nameClass="text-ink-soft hover:text-ink"
                  showParent={false}
                  onPrimaryClick={() =>
                    void ide.openFile(file().path, undefined, {
                      openDiff: true,
                      diffScope: "base",
                      ...(file().status.trim() === "D" ? { deleted: true } : {}),
                    })
                  }
                />
              )}
            </For>
          </GitSection>
        </Show>

        <Show when={commits().length > 0}>
          <GitSection
            title={t("workspace.ideGitGraph")}
            borderTop
            action={
              <span class="font-mono text-3xs tabular-nums text-ink-faint">{commits().length}</span>
            }
          >
            <For each={commits()} keyed={(c) => c.sha}>
              {(commit) => {
                const sha = () => commit().sha;
                const isExpanded = () => expandedCommit() === sha();
                const detail = () => commitFiles()[sha()];
                const badges = () =>
                  (commit().refs ?? [])
                    .map((r) => r.replace(/^HEAD ->\s*/, ""))
                    .filter((r) => r !== "HEAD" && !r.endsWith("/HEAD"))
                    .slice(0, 2);
                return (
                  <div>
                    <button
                      type="button"
                      class={`flex min-h-0 w-full cursor-pointer items-center gap-1.5 border-0 px-2.5 py-1.5 text-left transition-colors ${isExpanded() ? "bg-accent/55" : "bg-transparent hover:bg-row-hover"}`}
                      data-tip={`${commit().subject} — ${commit().author} (${sha().slice(0, 7)})`}
                      onClick={() => void toggleCommit(sha())}
                    >
                      <span
                        class={`size-1.5 flex-none rounded-full ${status()?.head === sha() ? "bg-river-deep" : "bg-ink-faint/60"}`}
                        aria-hidden="true"
                      />
                      <div class="flex min-w-0 flex-1 flex-col">
                        <span class="truncate text-2xs font-medium text-ink">
                          {commit().subject}
                        </span>
                        <div class="flex min-w-0 items-center gap-1 font-mono text-3xs text-ink-faint">
                          <span>{sha().slice(0, 7)}</span>
                          <span>·</span>
                          <span class="truncate">{commit().relativeDate}</span>
                          <For each={badges()} keyed={(r) => r}>
                            {(r) => (
                              <span class="max-w-[72px] flex-none truncate rounded-xs bg-accent px-1 py-px text-[9px] font-medium text-river-deep">
                                {r()}
                              </span>
                            )}
                          </For>
                        </div>
                      </div>
                    </button>
                    <Show when={isExpanded()}>
                      <div class="border-y border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] py-1 ps-5 pe-2.5">
                        <Show when={loadingCommit() === sha()}>
                          <p class="m-0 py-1 font-mono text-2xs text-ink-faint">
                            Loading commit files…
                          </p>
                        </Show>
                        <Show when={detail()}>
                          {(d) => (
                            <Show
                              when={d().files.length > 0}
                              fallback={
                                <p class="m-0 py-1 font-mono text-2xs text-ink-faint">
                                  No file changes.
                                </p>
                              }
                            >
                              <For each={d().files} keyed={(f) => `${sha()}:${f.path}`}>
                                {(f) => (
                                  <button
                                    type="button"
                                    class="flex min-h-0 w-full cursor-pointer items-center justify-between gap-1.5 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-left font-mono text-2xs text-ink-soft hover:bg-row-hover hover:text-ink"
                                    data-tip={f().path}
                                    onClick={() =>
                                      void ide.openCommitFileDiff(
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
                                      class={`flex-none text-3xs font-semibold ${f().status.trim() === "D" ? "text-danger" : f().status.trim() === "A" ? "text-success" : "text-warning"}`}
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
          </GitSection>
        </Show>
      </div>
    </div>
  );
}
