import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator } from "../../app/ui/menu";
import { createChangeEffect } from "../../shared/change-effect";
import { runBounded } from "../../shared/run-bounded";
import { IDEIconBtn, IDEPanelHeader, InlineConfirm, useIDE } from "./ide-chrome";
import {
  baseName,
  downloadWorkspaceFile,
  joinPath,
  isCompanionRepoPath,
  normalizePath,
  parentDir,
  type SourceEntry,
} from "./ide-client";
import { detectLanguage } from "./ide-languages";

const DRAG_MIME = "application/x-kabiro-ide-path";
const companionSectionClass = (path: string) =>
  path === "@repos" ? "mt-2 border-t border-line-subtle" : "";
const gitColor = (c: string) =>
  c === "D" ? "text-danger" : c === "A" || c === "U" ? "text-success" : "text-warning";

type InlineEdit =
  | { kind: "new-file" | "new-folder"; dir: string }
  | { kind: "rename"; path: string; isDir: boolean };
type VisibleRow = { entry: SourceEntry; dirPath: string; fullPath: string; depth: number };

const rewriteKeys = <V,>(rec: Readonly<Record<string, V>>, from: string, to: string) =>
  Object.fromEntries(
    Object.entries(rec).map(([k, v]) => [
      k === from ? to : k.startsWith(`${from}/`) ? `${to}${k.slice(from.length)}` : k,
      v,
    ]),
  );

export function IDEExplorer() {
  const ide = useIDE();
  const dirs = () => ide.state.directoryEntries;
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({ "": true });
  const [companions, setCompanions] = createSignal<SourceEntry[]>([]);
  let companionReqID = 0;
  onCleanup(() => companionReqID++);
  const loadCompanions = async () => {
    const id = ++companionReqID;
    const entries = ide.runtimeReady() ? await ide.client.listCompanionRepos() : [];
    if (id === companionReqID) setCompanions(entries);
  };
  createChangeEffect(
    () => ide.runtimeReady(),
    () => void loadCompanions(),
  );
  const [loadingRoot, setLoadingRoot] = createSignal(false);
  const [selected, setSelected] = createSignal<{ path: string; isDir: boolean } | undefined>();
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);
  const [draggingPath, setDraggingPath] = createSignal<string | null>(null);
  const [inlineEdit, setInlineEdit] = createSignal<InlineEdit | null>(null);
  const [inlineValue, setInlineValue] = createSignal("");
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);
  const [rowMenu, setRowMenu] = createSignal<{
    row: VisibleRow;
    anchor: HTMLElement | { x: number; y: number };
  } | null>(null);
  const [rootError, setRootError] = createSignal<string | null>(null);
  const [uploadProgress, setUploadProgress] = createSignal<{ done: number; total: number } | null>(
    null,
  );
  const [treeFilter, setTreeFilter] = createSignal("");
  const [showFilter, setShowFilter] = createSignal(false);
  let fileInputEl: HTMLInputElement | undefined;
  let inlineOpenedAt = 0;
  const rowRefs = new Map<string, HTMLElement>();
  const canWritePath = (path: string) => ide.canWrite() && !isCompanionRepoPath(path);

  const targetCreateDir = () => {
    const sel = selected();
    if (sel && isCompanionRepoPath(sel.path)) return "@repos";
    if (sel) return sel.isDir ? sel.path : parentDir(sel.path);
    const active = ide.activePath();
    return active ? (isCompanionRepoPath(active) ? "@repos" : parentDir(active)) : "";
  };

  const gitInfo = createMemo(() => {
    const fileMap = new Map<string, string>();
    const dirtyDirs = new Set<string>();
    for (const f of ide.gitStatus()?.files ?? []) {
      const clean = normalizePath(f.path);
      const code = f.status.trim()[0] ?? f.status[1] ?? "M";
      fileMap.set(clean, code === "?" ? "U" : code);
      for (let d = parentDir(clean); d; d = parentDir(d)) dirtyDirs.add(d);
    }
    return { fileMap, dirtyDirs };
  });

  const visibleRows = createMemo<VisibleRow[]>(() => {
    const [map, open, needle] = [dirs(), expanded(), treeFilter().trim().toLowerCase()];
    const out: VisibleRow[] = [];
    const walk = (dirPath: string, depth: number) => {
      for (const entry of (dirPath === "@repos" ? companions() : map[dirPath]) ?? []) {
        if (needle && entry.kind !== "directory" && !entry.name.toLowerCase().includes(needle))
          continue;
        const fullPath = joinPath(dirPath, entry.name);
        out.push({ entry, dirPath, fullPath, depth });
        if (entry.kind === "directory" && open[fullPath]) walk(fullPath, depth + 1);
      }
    };
    walk("", 0);
    if (companions().length) {
      out.push({
        entry: {
          name: t("workspace.ideCompanionRepos"),
          kind: "directory",
          size: 0,
          mtime: 0,
          ctime: 0,
        },
        dirPath: "",
        fullPath: "@repos",
        depth: 0,
      });
      if (open["@repos"]) walk("@repos", 0);
    }
    return out;
  });

  async function loadDir(dir: string) {
    const key = normalizePath(dir);
    if (key === "") setLoadingRoot(true);
    try {
      await ide.loadDirectory(key);
      if (key === "") setRootError(null);
    } catch (c) {
      if (key === "")
        setRootError(c instanceof Error ? c.message : "Could not load workspace files.");
    } finally {
      if (key === "") setLoadingRoot(false);
    }
  }

  const refreshAll = async () => {
    const openDirs = Object.entries(expanded())
      .filter(([, open]) => open)
      .map(([k]) => k);
    await Promise.all([loadCompanions(), runBounded(openDirs, 4, (k) => loadDir(k))]);
  };

  async function revealPath(rawTarget: string, isDirectory = false) {
    const target = normalizePath(rawTarget);
    if (!target) return;
    const parts = isDirectory ? target.split("/") : target.split("/").slice(0, -1);
    const toLoad: string[] = [];
    const nextExp: Record<string, boolean> = { ...expanded(), "": true };
    let cur = "";
    for (const seg of parts) {
      cur = joinPath(cur, seg);
      nextExp[cur] = true;
      if (!dirs()[cur]) toLoad.push(cur);
    }
    setExpanded(nextExp);
    setSelected({ path: target, isDir: isDirectory });
    await Promise.all(toLoad.map((d) => loadDir(d)));
    queueMicrotask(() => {
      const el = rowRefs.get(target);
      el?.scrollIntoView({ block: "nearest" });
      el?.focus();
    });
  }

  createChangeEffect(
    () => ide.state.refreshToken,
    () => void refreshAll(),
  );
  createChangeEffect(
    () => ide.state.dirtyDirs?.seq,
    () => {
      const targets = (ide.state.dirtyDirs?.dirs ?? []).filter((d) => expanded()[d]);
      if (targets.length) void runBounded(targets, 4, (k) => loadDir(k));
    },
    { defer: true },
  );
  createChangeEffect(
    () => ide.state.revealRequest?.seq,
    () => ide.state.revealRequest?.path && void revealPath(ide.state.revealRequest.path, false),
    { defer: true },
  );

  async function toggleDir(path: string) {
    const key = normalizePath(path);
    const next = !expanded()[key];
    setExpanded((p) => ({ ...p, [key]: next }));
    if (next && !dirs()[key]) await loadDir(key);
  }

  function startInline(edit: InlineEdit, initial = "") {
    if (!ide.canWrite() || isCompanionRepoPath(edit.kind === "rename" ? edit.path : edit.dir))
      return;
    setRowMenu(null);
    setConfirmDelete(null);
    if (edit.kind !== "rename" && edit.dir) {
      setExpanded((p) => ({ ...p, [edit.dir]: true }));
      if (!dirs()[edit.dir]) void loadDir(edit.dir);
    }
    inlineOpenedAt = performance.now();
    setInlineEdit(edit);
    setInlineValue(initial);
  }

  async function commitInline() {
    const [edit, raw] = [inlineEdit(), inlineValue().trim()];
    setInlineEdit(null);
    setInlineValue("");
    if (!edit || !raw) return;
    try {
      if (edit.kind === "rename") {
        const target = joinPath(parentDir(edit.path), raw);
        if (target === edit.path) return;
        await ide.client.rename(edit.path, target);
        if (edit.isDir) {
          setExpanded((p) => rewriteKeys(p, edit.path, target));
        }
        await loadDir(parentDir(edit.path));
        return ide.onFileMutated("rename", edit.path, target);
      }
      const target = joinPath(edit.dir, raw);
      if (edit.kind === "new-file") {
        const existing = dirs()[edit.dir] ?? (await ide.loadDirectory(edit.dir).catch(() => []));
        if (existing.some((e) => e.name === raw))
          return ide.showNotice(`"${target}" already exists.`, "error");
        await ide.client.writeFile(target, "");
        await loadDir(edit.dir);
        ide.onFileMutated("create", target);
        void ide.openFile(target);
      } else {
        await ide.client.mkdir(target);
        await loadDir(edit.dir);
        setExpanded((p) => ({ ...p, [target]: true }));
        await loadDir(target);
      }
    } catch (c) {
      ide.showNotice(c instanceof Error ? c.message : "File operation failed.", "error");
    }
  }

  async function uploadFiles(files: readonly File[], targetDir: string) {
    if (isCompanionRepoPath(normalizePath(targetDir))) return;
    const [cleanTarget, batch] = [normalizePath(targetDir), files.slice(0, 100)];
    if (!batch.length) return;
    const existing = new Set(
      (await ide.loadDirectory(cleanTarget).catch(() => [])).map((e) => e.name),
    );
    let [uploaded, done, skipped, failed] = [0, 0, 0, 0];
    setUploadProgress({ done: 0, total: batch.length });
    try {
      await runBounded(batch, 4, async (file) => {
        if (existing.has(file.name)) skipped++;
        else {
          try {
            await ide.client.writeFile(joinPath(cleanTarget, file.name), await file.arrayBuffer());
            existing.add(file.name);
            uploaded++;
          } catch {
            failed++;
          }
        }
        setUploadProgress({ done: ++done, total: batch.length });
      });
    } finally {
      setUploadProgress(null);
    }
    if (uploaded) {
      setExpanded((p) => ({ ...p, [cleanTarget]: true }));
      await loadDir(cleanTarget);
      ide.onFileMutated("create", cleanTarget);
      ide.showNotice(
        `Uploaded ${uploaded} file${uploaded === 1 ? "" : "s"} to ${cleanTarget || "/"}`,
        "success",
      );
    }
    if (skipped) ide.showNotice(`Skipped ${skipped} existing file(s).`, "info");
    if (failed) ide.showNotice(`Failed to upload ${failed} file(s).`, "error");
  }

  async function handleDropInto(targetDir: string, dt: DataTransfer | null) {
    setDropTarget(null);
    setDraggingPath(null);
    if (!ide.canWrite() || !dt) return;
    const [cleanTarget, moved] = [normalizePath(targetDir), dt.getData(DRAG_MIME)];
    if (isCompanionRepoPath(cleanTarget) || isCompanionRepoPath(normalizePath(moved))) return;
    if (moved) {
      const from = normalizePath(moved);
      const dest = joinPath(cleanTarget, baseName(from));
      if (!from || dest === from || dest.startsWith(`${from}/`)) return;
      try {
        await ide.client.rename(from, dest);
        setExpanded((p) => ({ ...rewriteKeys(p, from, dest), [cleanTarget]: true }));
        await Promise.all([loadDir(parentDir(from)), loadDir(cleanTarget)]);
        ide.onFileMutated("rename", from, dest);
        ide.showNotice(`Moved ${baseName(from)} → ${cleanTarget || "/"}`, "success");
      } catch (c) {
        ide.showNotice(c instanceof Error ? c.message : "Move failed.", "error");
      }
      return;
    }
    const dropped = Array.from(dt.files ?? []);
    if (dropped.length) await uploadFiles(dropped, cleanTarget);
  }

  function startDrag(path: string, event: DragEvent) {
    if (!ide.canWrite() || !event.dataTransfer || isCompanionRepoPath(path)) return;
    event.dataTransfer.setData(DRAG_MIME, path);
    event.dataTransfer.effectAllowed = "move";
    setDraggingPath(path);
  }

  const focusPath = (path: string, isDir: boolean) => {
    setSelected({ path, isDir });
    rowRefs.get(path)?.focus();
  };
  const moveFocus = (fullPath: string, delta: number) => {
    const rows = visibleRows();
    const next = rows[rows.findIndex((r) => r.fullPath === fullPath) + delta];
    if (next) focusPath(next.fullPath, next.entry.kind === "directory");
  };

  const handleArrowX = (key: "ArrowLeft" | "ArrowRight", row: VisibleRow, isDir: boolean) => {
    const open = Boolean(expanded()[row.fullPath]);
    if (key === "ArrowRight") {
      if (isDir) void (open ? moveFocus(row.fullPath, 1) : toggleDir(row.fullPath));
    } else if (isDir && open) void toggleDir(row.fullPath);
    else if (row.dirPath) focusPath(row.dirPath, true);
  };

  const handleRowKey = (e: KeyboardEvent, row: VisibleRow) => {
    const isDir = row.entry.kind === "directory";
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelected({ path: row.fullPath, isDir });
      void (isDir ? toggleDir(row.fullPath) : ide.openFile(row.fullPath));
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveFocus(row.fullPath, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      handleArrowX(e.key, row, isDir);
    } else if (e.key === "F2" && ide.canWrite() && !isCompanionRepoPath(row.fullPath)) {
      e.preventDefault();
      startInline({ kind: "rename", path: row.fullPath, isDir }, row.entry.name);
    } else if (
      (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) &&
      ide.canWrite() &&
      !isCompanionRepoPath(row.fullPath)
    ) {
      e.preventDefault();
      setConfirmDelete(row.fullPath);
    }
  };

  const InlineInputRow = (p: { depth: number; placeholder: string }) => (
    <div
      class="flex items-center gap-1.5 py-0.5 pe-2.5"
      style={{ "padding-left": `${10 + p.depth * 14}px` }}
    >
      <Input
        type="text"
        ref={(el: HTMLInputElement) =>
          requestAnimationFrame(() => {
            el.focus();
            el.select();
          })
        }
        class="h-6 min-h-0 min-w-0 flex-1 rounded-xs border border-line-accent bg-input px-1.5 py-0 font-mono text-2xs text-ink outline-none"
        placeholder={p.placeholder}
        value={inlineValue()}
        onValueChange={setInlineValue}
        onBlur={() => performance.now() - inlineOpenedAt >= 120 && void commitInline()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commitInline();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setInlineEdit(null);
          }
        }}
      />
    </div>
  );

  const renderRowActions = (row: VisibleRow, isDir: boolean) => (
    <Show
      when={confirmDelete() === row.fullPath}
      fallback={
        <span
          class={[
            "flex-none items-center gap-0.5",
            rowMenu()?.row.fullPath === row.fullPath
              ? "inline-flex"
              : "hidden group-hover/row:inline-flex group-focus-within/row:inline-flex",
          ]}
        >
          <Show when={ide.canWrite() && isDir && !isCompanionRepoPath(row.fullPath)}>
            <IDEIconBtn
              size="2xs"
              icon="file-plus"
              label={`New file in ${row.entry.name}`}
              tip={t("workspace.ideNewFile")}
              onClick={(e) => {
                e.stopPropagation();
                startInline({ kind: "new-file", dir: row.fullPath });
              }}
            />
          </Show>
          <button
            type="button"
            aria-label={`More actions for ${row.entry.name}`}
            aria-haspopup="menu"
            aria-expanded={rowMenu()?.row.fullPath === row.fullPath ? "true" : "false"}
            class="inline-grid size-5 min-h-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3"
            onPointerDown={(e) => {
              if (rowMenu()?.row.fullPath === row.fullPath) e.stopPropagation();
            }}
            onClick={(e) => {
              e.stopPropagation();
              const anchor = e.currentTarget;
              setRowMenu((cur) => (cur?.row.fullPath === row.fullPath ? null : { row, anchor }));
            }}
          >
            <Icon name="more" />
          </button>
        </span>
      }
    >
      <InlineConfirm
        confirmLabel="Delete"
        cancelLabel="Cancel delete"
        onConfirm={() => {
          setConfirmDelete(null);
          void ide.client
            .remove(row.fullPath, true)
            .then(() =>
              loadDir(parentDir(row.fullPath)).then(() =>
                ide.onFileMutated("delete", row.fullPath),
              ),
            )
            .catch((c) =>
              ide.showNotice(c instanceof Error ? c.message : "Could not delete entry.", "error"),
            );
        }}
        onCancel={() => setConfirmDelete(null)}
      />
    </Show>
  );

  const rootCreate = () => {
    const e = inlineEdit();
    return e && e.kind !== "rename" && e.dir === "" ? e : undefined;
  };
  const tabStopPath = () => selected()?.path ?? ide.activePath() ?? visibleRows()[0]?.fullPath;

  return (
    <div class="flex h-full min-h-0 flex-col">
      <IDEPanelHeader
        title={t("workspace.ideExplorer")}
        actions={
          <>
            <Show when={ide.canWrite() && !isCompanionRepoPath(targetCreateDir())}>
              <IDEIconBtn
                size="2xs"
                icon="file-plus"
                label={t("workspace.ideNewFile")}
                onClick={() => startInline({ kind: "new-file", dir: targetCreateDir() })}
              />
              <IDEIconBtn
                size="2xs"
                icon="folder-plus"
                label={t("workspace.ideNewFolder")}
                onClick={() => startInline({ kind: "new-folder", dir: targetCreateDir() })}
              />
              <IDEIconBtn
                size="2xs"
                icon="upload"
                label={t("workspace.ideUploadFiles")}
                onClick={() => fileInputEl?.click()}
              />
              <input
                ref={fileInputEl}
                type="file"
                multiple
                class="hidden"
                onChange={(e) => {
                  const list = Array.from(e.currentTarget.files ?? []);
                  e.currentTarget.value = "";
                  if (list.length) void uploadFiles(list, targetCreateDir());
                }}
              />
            </Show>
            <Show when={ide.activePath()}>
              {(p) => (
                <IDEIconBtn
                  size="2xs"
                  icon="link"
                  label={t("workspace.ideRevealActiveFile")}
                  onClick={() => void revealPath(p())}
                />
              )}
            </Show>
            <IDEIconBtn
              size="2xs"
              icon="search"
              label="Filter files"
              active={showFilter()}
              onClick={() => {
                const next = !showFilter();
                setShowFilter(next);
                if (!next) setTreeFilter("");
              }}
            />
            <IDEIconBtn
              size="2xs"
              icon="collapse-all"
              label={t("workspace.ideCollapseAll")}
              onClick={() => setExpanded({ "": true })}
            />
            <IDEIconBtn
              size="2xs"
              icon="refresh"
              label="Refresh files"
              onClick={() => void refreshAll()}
            />
          </>
        }
      />

      <Show when={showFilter()}>
        <div class="flex flex-none items-center gap-1 border-b border-line-subtle px-2.5 py-1.5">
          <Input
            ref={(el: HTMLInputElement) => requestAnimationFrame(() => el.focus())}
            type="text"
            aria-label="Filter explorer files"
            placeholder="Filter visible files…"
            class="h-6 min-h-0 min-w-0 flex-1 rounded-xs border border-line-subtle bg-input px-2 py-0 font-mono text-2xs text-ink outline-none focus:border-line-accent"
            value={treeFilter()}
            onValueChange={setTreeFilter}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setTreeFilter("");
                setShowFilter(false);
              }
            }}
          />
        </div>
      </Show>

      <Show when={uploadProgress()}>
        {(prog) => (
          <div class="flex flex-none items-center gap-2 border-b border-line-subtle bg-accent/40 px-2.5 py-1 text-2xs tabular-nums text-ink">
            <span class="flex-none">
              Uploading {prog().done}/{prog().total}…
            </span>
            <div class="h-1 min-w-0 flex-1 overflow-hidden rounded-pill bg-line-subtle">
              <div
                class="h-full bg-river-deep transition-[width] duration-[var(--duration-fast)]"
                style={{ width: `${Math.round((prog().done / Math.max(1, prog().total)) * 100)}%` }}
              />
            </div>
          </div>
        )}
      </Show>

      <div
        role="tree"
        aria-label="Workspace files"
        onDragOver={(e) => {
          if (!ide.canWrite()) return;
          e.preventDefault();
          if (dropTarget() !== "") setDropTarget("");
        }}
        onDragLeave={(e) => {
          const rel = e.relatedTarget as Node | null;
          if (!rel || !e.currentTarget.contains(rel)) setDropTarget(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          void handleDropInto("", e.dataTransfer);
        }}
        class={[
          "min-h-0 flex-1 overflow-y-auto py-1",
          dropTarget() === "" ? "bg-river-soft/35 ring-1 ring-inset ring-river-deep/40" : "",
        ]}
      >
        <Show when={rootError()}>
          {(err) => (
            <div class="grid gap-2 p-2.5 text-xs text-ink-muted">
              <p class="m-0">{err()}</p>
              <Button variant="quiet" size="xs" class="w-fit" onClick={() => void loadDir("")}>
                {t("common.retry")}
              </Button>
            </div>
          )}
        </Show>
        <Show when={loadingRoot() && !(dirs()[""]?.length ?? 0)}>
          <p class="m-0 px-2.5 py-2 text-xs text-ink-faint">{t("workspace.ideLoadingFiles")}</p>
        </Show>
        <Show when={rootCreate()}>
          {(e) => (
            <InlineInputRow
              depth={0}
              placeholder={e().kind === "new-folder" ? "folder-name" : "file-name.ts"}
            />
          )}
        </Show>
        <For each={visibleRows()} keyed={(r) => r.fullPath}>
          {(row) => {
            const rowKey = row().fullPath;
            onCleanup(() => rowRefs.delete(rowKey));
            const isDir = () => row().entry.kind === "directory";
            const canMutate = () => canWritePath(row().fullPath);
            const isOpen = () => Boolean(expanded()[row().fullPath]);
            const isActive = () => ide.activePath() === row().fullPath;
            const isSelected = () => selected()?.path === row().fullPath;
            const isRenaming = () => {
              const e = inlineEdit();
              return e?.kind === "rename" && e.path === row().fullPath;
            };
            const createHere = () => {
              const e = inlineEdit();
              return isDir() && isOpen() && e && e.kind !== "rename" && e.dir === row().fullPath
                ? e
                : undefined;
            };
            const dropDir = () => (isDir() ? row().fullPath : row().dirPath);
            const gitCode = () => gitInfo().fileMap.get(row().fullPath);
            const lang = () => detectLanguage(row().entry.name);
            return (
              <>
                <Show
                  when={!isRenaming()}
                  fallback={<InlineInputRow depth={row().depth} placeholder={row().entry.name} />}
                >
                  <div
                    ref={(el) => rowRefs.set(row().fullPath, el)}
                    role="treeitem"
                    tabindex={tabStopPath() === row().fullPath ? 0 : -1}
                    aria-selected={isActive() || isSelected() ? "true" : "false"}
                    aria-expanded={isDir() ? (isOpen() ? "true" : "false") : undefined}
                    data-ide-path={row().fullPath}
                    data-ide-kind={row().entry.kind}
                    draggable={canMutate() ? "true" : "false"}
                    class={[
                      "group/row flex h-[26px] cursor-pointer select-none items-center gap-1.5 pe-2 text-xs transition-colors focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-focus",
                      companionSectionClass(row().fullPath),
                      isActive()
                        ? "bg-accent/70 font-medium text-ink"
                        : isSelected()
                          ? "bg-row-hover text-ink"
                          : "text-ink-soft hover:bg-row-hover hover:text-ink",
                      isDir() && dropTarget() === row().fullPath
                        ? "bg-river-soft/75 ring-1 ring-inset ring-river-deep/50"
                        : "",
                      draggingPath() === row().fullPath ? "opacity-45" : "",
                    ]}
                    style={{ "padding-left": `${10 + row().depth * 14}px` }}
                    onClick={() => {
                      setSelected({ path: row().fullPath, isDir: isDir() });
                      void (isDir() ? toggleDir(row().fullPath) : ide.openFile(row().fullPath));
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelected({ path: row().fullPath, isDir: isDir() });
                      setRowMenu({ row: row(), anchor: { x: e.clientX, y: e.clientY } });
                    }}
                    onKeyDown={(e) => handleRowKey(e, row())}
                    onDragStart={(e) => startDrag(row().fullPath, e)}
                    onDragEnd={() => {
                      setDraggingPath(null);
                      setDropTarget(null);
                    }}
                    onDragOver={(e) => {
                      if (!canMutate()) {
                        e.stopPropagation();
                        setDropTarget(null);
                        return;
                      }
                      e.preventDefault();
                      e.stopPropagation();
                      if (dropTarget() !== dropDir()) setDropTarget(dropDir());
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleDropInto(dropDir(), e.dataTransfer);
                    }}
                  >
                    <Show
                      when={isDir()}
                      fallback={
                        <span
                          class={`w-4 flex-none text-center font-mono text-3xs font-semibold tracking-tighter ${lang().badgeClass}`}
                          aria-hidden="true"
                        >
                          {lang().badge}
                        </span>
                      }
                    >
                      <span
                        class={[
                          "inline-flex size-4 flex-none items-center justify-center text-ink-faint transition-transform [&_svg]:size-3",
                          isOpen() ? "rotate-0" : "-rotate-90",
                        ]}
                        aria-hidden="true"
                      >
                        <Icon name="chevron" />
                      </span>
                    </Show>
                    <span class="min-w-0 flex-1 truncate font-mono text-2xs">
                      {row().entry.name}
                      <Show when={row().entry.kind === "symlink"}>
                        <span class="ms-1 text-3xs text-ink-faint">↗</span>
                      </Show>
                    </span>
                    <Show when={row().fullPath === "@repos"}>
                      <span class="flex-none text-2xs text-ink-faint">
                        {t("workspace.ideReadOnlyBadge")}
                      </span>
                    </Show>
                    <Show when={gitCode()}>
                      {(code) => (
                        <span
                          class={`flex-none font-mono text-3xs font-semibold ${gitColor(code())}`}
                        >
                          {code()}
                        </span>
                      )}
                    </Show>
                    <Show when={isDir() && gitInfo().dirtyDirs.has(row().fullPath) && !isOpen()}>
                      <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
                    </Show>
                    <Show when={row().fullPath !== "@repos"}>
                      {renderRowActions(row(), isDir())}
                    </Show>
                  </div>
                </Show>
                <Show when={createHere()}>
                  {(e) => (
                    <InlineInputRow
                      depth={row().depth + 1}
                      placeholder={e().kind === "new-folder" ? "folder-name" : "file-name.ts"}
                    />
                  )}
                </Show>
              </>
            );
          }}
        </For>
      </div>
      <Menu
        open={Boolean(rowMenu())}
        onOpenChange={(open) => {
          if (!open) {
            const anchor = rowMenu()?.anchor;
            setRowMenu(null);
            if (anchor instanceof HTMLElement && anchor.isConnected) anchor.focus();
          }
        }}
      >
        <MenuContent align="end" anchor={rowMenu()?.anchor ?? null}>
          <Show when={rowMenu()?.row}>
            {(r) => {
              const isDir = () => r().entry.kind === "directory";
              return (
                <>
                  <Show when={!isDir()}>
                    <MenuItem onSelect={() => ide.addFileToChat(r().fullPath)}>
                      <Icon name="agent" />
                      <span>{t("workspace.ideAgentAddFileToChat")}</span>
                    </MenuItem>
                    <MenuItem onSelect={() => void ide.openFile(r().fullPath, true)}>
                      <Icon name="columns" />
                      <span>{t("workspace.ideOpenToSide")}</span>
                    </MenuItem>
                    <MenuItem
                      onSelect={() =>
                        void downloadWorkspaceFile(ide.client, r().fullPath).catch((c) =>
                          ide.showNotice(
                            c instanceof Error ? c.message : "Download failed.",
                            "error",
                          ),
                        )
                      }
                    >
                      <Icon name="download" />
                      <span>{t("workspace.ideDownloadFile")}</span>
                    </MenuItem>
                  </Show>
                  <Show when={ide.canWrite() && isDir() && !isCompanionRepoPath(r().fullPath)}>
                    <MenuItem onSelect={() => startInline({ kind: "new-file", dir: r().fullPath })}>
                      <Icon name="file-plus" />
                      <span>{t("workspace.ideNewFile")}</span>
                    </MenuItem>
                    <MenuItem
                      onSelect={() => startInline({ kind: "new-folder", dir: r().fullPath })}
                    >
                      <Icon name="folder-plus" />
                      <span>{t("workspace.ideNewFolder")}</span>
                    </MenuItem>
                  </Show>
                  <MenuItem onSelect={() => ide.copyPath(r().fullPath)}>
                    <Icon name="copy" />
                    <span>{t("workspace.ideCopyPath")}</span>
                  </MenuItem>
                  <Show when={ide.canWrite() && !isCompanionRepoPath(r().fullPath)}>
                    <MenuSeparator />
                    <MenuItem
                      onSelect={() =>
                        startInline(
                          { kind: "rename", path: r().fullPath, isDir: isDir() },
                          r().entry.name,
                        )
                      }
                    >
                      <Icon name="pencil" />
                      <span>Rename</span>
                    </MenuItem>
                    <MenuItem data-danger="true" onSelect={() => setConfirmDelete(r().fullPath)}>
                      <Icon name="trash" />
                      <span>Delete</span>
                    </MenuItem>
                  </Show>
                </>
              );
            }}
          </Show>
        </MenuContent>
      </Menu>
    </div>
  );
}
