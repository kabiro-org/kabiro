import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../../app/ui/menu";
import { createChangeEffect } from "../../shared/change-effect";
import { runBounded } from "../../shared/run-bounded";
import {
  baseName,
  downloadWorkspaceFile,
  joinPath,
  normalizePath,
  parentDir,
  type SourceEntry,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
} from "./ide-client";
import { detectLanguage } from "./ide-languages";

const DRAG_MIME = "application/x-kabiro-ide-path";
const MAX_UPLOAD_FILES = 100;
const gitCodeColor = (code: string) =>
  code === "D" ? "text-danger" : code === "A" || code === "U" ? "text-success" : "text-warning";

type InlineEdit =
  | { kind: "new-file"; dir: string }
  | { kind: "new-folder"; dir: string }
  | { kind: "rename"; path: string; isDir: boolean };

type UploadItem = { readonly relPath: string; readonly file: File };

type WebKitEntry = {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebKitEntry[]) => void, err?: (e: unknown) => void) => void;
  };
};

async function collectEntries(
  entry: WebKitEntry,
  prefix: string,
  out: UploadItem[],
  dirsOut: Set<string>,
): Promise<void> {
  if (out.length >= MAX_UPLOAD_FILES + 1) return;
  const rel = joinPath(prefix, entry.name);
  if (entry.isFile && entry.file) {
    const file = await new Promise<File | null>((resolve) =>
      entry.file?.(resolve, () => resolve(null)),
    );
    if (file) out.push({ relPath: rel, file });
    return;
  }
  if (!entry.isDirectory || !entry.createReader) return;
  dirsOut.add(rel);
  const reader = entry.createReader();
  const readBatch = () =>
    new Promise<WebKitEntry[]>((resolve) => reader.readEntries(resolve, () => resolve([])));
  let batch = await readBatch();
  while (batch.length > 0 && out.length < MAX_UPLOAD_FILES + 1) {
    for (const child of batch) {
      if (out.length >= MAX_UPLOAD_FILES + 1) break;
      await collectEntries(child, rel, out, dirsOut);
    }
    batch = await readBatch();
  }
}

async function extractDropUploads(
  dt: DataTransfer,
): Promise<{ items: UploadItem[]; dirs: Set<string> }> {
  const items: UploadItem[] = [];
  const dirs = new Set<string>();
  const dtItems = Array.from(dt.items ?? []);
  const entries: WebKitEntry[] = [];
  for (const it of dtItems) {
    const entry = (
      it as DataTransferItem & { webkitGetAsEntry?: () => WebKitEntry | null }
    ).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (entries.length > 0) {
    for (const entry of entries) await collectEntries(entry, "", items, dirs);
    return { items, dirs };
  }
  for (const file of Array.from(dt.files ?? [])) {
    items.push({ relPath: file.name, file });
  }
  return { items, dirs };
}

function rewriteRecordKeys<V>(
  record: Readonly<Record<string, V>>,
  from: string,
  to: string,
): Record<string, V> {
  const prefix = `${from}/`;
  const next: Record<string, V> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === from) next[to] = v;
    else if (k.startsWith(prefix)) next[`${to}${k.slice(from.length)}`] = v;
    else next[k] = v;
  }
  return next;
}

export function IDEExplorer(props: {
  client: WorkspaceIDEClient;
  activePath: string | undefined;
  canWrite: boolean;
  gitStatus: WorkspaceGitStatus | undefined;
  refreshToken: number;
  onOpenFile: (path: string, beside?: boolean) => void;
  onFileMutated: (kind: "rename" | "delete" | "create", path: string, nextPath?: string) => void;
  onNotice: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [dirs, setDirs] = createSignal<Record<string, SourceEntry[]>>({});
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({ "": true });
  const [loadingDirs, setLoadingDirs] = createSignal<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = createSignal<string | undefined>(undefined);
  const [selectedIsDir, setSelectedIsDir] = createSignal(false);
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);
  const [draggingPath, setDraggingPath] = createSignal<string | null>(null);
  const [inlineEdit, setInlineEdit] = createSignal<InlineEdit | null>(null);
  const [inlineValue, setInlineValue] = createSignal("");
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);
  const [contextMenuPath, setContextMenuPath] = createSignal<string | null>(null);
  const [rootError, setRootError] = createSignal<string | null>(null);
  const [uploadProgress, setUploadProgress] = createSignal<{ done: number; total: number } | null>(
    null,
  );
  const [treeFilter, setTreeFilter] = createSignal("");
  const [showFilter, setShowFilter] = createSignal(false);
  let fileInputEl: HTMLInputElement | undefined;
  let treeEl: HTMLDivElement | undefined;
  let inlineOpenedAt = 0;

  const targetCreateDir = () => {
    const sel = selectedPath();
    if (sel) return selectedIsDir() ? sel : parentDir(sel);
    return props.activePath ? parentDir(props.activePath) : "";
  };

  const gitInfo = createMemo(() => {
    const fileMap = new Map<string, string>();
    const dirtyDirs = new Set<string>();
    for (const f of props.gitStatus?.files ?? []) {
      const clean = normalizePath(f.path);
      const code = f.status.trim()[0] ?? f.status[1] ?? "M";
      fileMap.set(clean, code === "?" ? "U" : code);
      let dir = parentDir(clean);
      while (dir) {
        dirtyDirs.add(dir);
        dir = parentDir(dir);
      }
    }
    return { fileMap, dirtyDirs };
  });

  async function loadDir(dir: string) {
    const key = normalizePath(dir);
    const wsID = props.client.workspaceID;
    setLoadingDirs((prev) => ({ ...prev, [key]: true }));
    try {
      const entries = await props.client.list(key);
      if (props.client.workspaceID !== wsID) return;
      setDirs((prev) => ({ ...prev, [key]: entries }));
      if (key === "") setRootError(null);
    } catch (cause) {
      if (props.client.workspaceID !== wsID) return;
      if (key === "") {
        setRootError(cause instanceof Error ? cause.message : "Could not load workspace files.");
      }
    } finally {
      if (props.client.workspaceID === wsID) {
        setLoadingDirs((prev) => ({ ...prev, [key]: false }));
      }
    }
  }

  async function refreshAllExpanded() {
    const openKeys = Object.entries(expanded())
      .filter(([, isOpen]) => isOpen)
      .map(([k]) => k);
    await Promise.all(openKeys.map((k) => loadDir(k)));
  }

  function collapseAll() {
    setExpanded({ "": true });
  }

  async function revealActiveFile() {
    const active = props.activePath ? normalizePath(props.activePath) : "";
    if (!active) return;
    const parts = active.split("/").slice(0, -1);
    let cur = "";
    const toLoad: string[] = [];
    const nextExpanded: Record<string, boolean> = { ...expanded(), "": true };
    for (const seg of parts) {
      cur = joinPath(cur, seg);
      nextExpanded[cur] = true;
      if (!dirs()[cur]) toLoad.push(cur);
    }
    setExpanded(nextExpanded);
    setSelectedPath(active);
    setSelectedIsDir(false);
    await Promise.all(toLoad.map((d) => loadDir(d)));
    queueMicrotask(() => {
      const el = treeEl?.querySelector<HTMLElement>(`[data-ide-path="${CSS.escape(active)}"]`);
      el?.scrollIntoView({ block: "nearest" });
      el?.focus();
    });
  }

  createChangeEffect(
    () => props.refreshToken,
    () => {
      void refreshAllExpanded();
    },
  );

  async function toggleDir(path: string) {
    const key = normalizePath(path);
    const next = !expanded()[key];
    setExpanded((prev) => ({ ...prev, [key]: next }));
    if (next && !dirs()[key]) await loadDir(key);
  }

  function startInline(edit: InlineEdit, initial = "") {
    if (!props.canWrite) return;
    setContextMenuPath(null);
    if (edit.kind !== "rename" && edit.dir) {
      setExpanded((prev) => ({ ...prev, [edit.dir]: true }));
      if (!dirs()[edit.dir]) void loadDir(edit.dir);
    }
    setConfirmDelete(null);
    inlineOpenedAt = performance.now();
    setInlineEdit(edit);
    setInlineValue(initial);
  }

  async function commitInline() {
    const edit = inlineEdit();
    const raw = inlineValue().trim();
    setInlineEdit(null);
    setInlineValue("");
    if (!edit || !raw) return;
    try {
      if (edit.kind === "new-file") {
        const target = joinPath(edit.dir, raw);
        const existing = dirs()[edit.dir] ?? (await props.client.list(edit.dir).catch(() => []));
        if (existing.some((entry) => entry.name === raw)) {
          props.onNotice(`"${target}" already exists.`, "error");
          return;
        }
        await props.client.writeFile(target, "");
        await loadDir(edit.dir);
        props.onFileMutated("create", target);
        props.onOpenFile(target);
      } else if (edit.kind === "new-folder") {
        const target = joinPath(edit.dir, raw);
        await props.client.mkdir(target);
        await loadDir(edit.dir);
        setExpanded((prev) => ({ ...prev, [target]: true }));
        await loadDir(target);
      } else {
        const target = joinPath(parentDir(edit.path), raw);
        if (target === edit.path) return;
        await props.client.rename(edit.path, target);
        if (edit.isDir) {
          setExpanded((prev) => rewriteRecordKeys(prev, edit.path, target));
          setDirs((prev) => rewriteRecordKeys(prev, edit.path, target));
        }
        await loadDir(parentDir(edit.path));
        props.onFileMutated("rename", edit.path, target);
      }
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "File operation failed.", "error");
    }
  }

  async function deleteEntry(path: string) {
    setConfirmDelete(null);
    try {
      await props.client.remove(path, true);
      await loadDir(parentDir(path));
      props.onFileMutated("delete", path);
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "Could not delete entry.", "error");
    }
  }

  async function downloadFile(path: string) {
    try {
      await downloadWorkspaceFile(props.client, path);
    } catch (cause) {
      props.onNotice(
        cause instanceof Error ? cause.message : `Could not download ${baseName(path)}.`,
        "error",
      );
    }
  }

  async function moveDroppedEntry(fromRaw: string, cleanTarget: string) {
    const from = normalizePath(fromRaw);
    const dest = joinPath(cleanTarget, baseName(from));
    if (!from || dest === from || dest.startsWith(`${from}/`)) return;
    try {
      await props.client.rename(from, dest);
      setExpanded((prev) => ({ ...rewriteRecordKeys(prev, from, dest), [cleanTarget]: true }));
      setDirs((prev) => rewriteRecordKeys(prev, from, dest));
      await Promise.all([loadDir(parentDir(from)), loadDir(cleanTarget)]);
      props.onFileMutated("rename", from, dest);
      props.onNotice(`Moved ${baseName(from)} → ${cleanTarget || "/"}`, "success");
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "Move failed.", "error");
    }
  }

  async function ensureUploadDirs(
    batch: readonly UploadItem[],
    extraDirs: Set<string>,
    cleanTarget: string,
  ): Promise<Set<string>> {
    const dirsToCreate = new Set<string>();
    for (const d of extraDirs) dirsToCreate.add(joinPath(cleanTarget, d));
    for (const it of batch) {
      const parent = parentDir(joinPath(cleanTarget, it.relPath));
      if (parent && parent !== cleanTarget) dirsToCreate.add(parent);
    }
    const sortedDirs = [...dirsToCreate].sort((a, b) => a.split("/").length - b.split("/").length);
    for (const dir of sortedDirs) await props.client.mkdir(dir).catch(() => {});
    return dirsToCreate;
  }

  function notifyUploadSummary(
    cleanTarget: string,
    summary: { uploaded: number; skipped: string[]; failed: string[]; truncated: boolean },
  ) {
    if (summary.truncated) {
      props.onNotice(`Uploaded first ${MAX_UPLOAD_FILES} files (batch limit reached).`, "info");
    }
    if (summary.skipped.length > 0) {
      props.onNotice(
        `Skipped existing ${summary.skipped.length === 1 ? `"${summary.skipped[0]}"` : `${summary.skipped.length} files`} to prevent overwrite.`,
        "info",
      );
    }
    if (summary.failed.length > 0) {
      props.onNotice(`Failed to upload ${summary.failed.length} file(s).`, "error");
    }
    if (summary.uploaded > 0) {
      props.onNotice(
        summary.uploaded === 1
          ? `Uploaded 1 file to ${cleanTarget || "/"}`
          : `Uploaded ${summary.uploaded} files to ${cleanTarget || "/"}`,
        "success",
      );
    }
  }

  async function uploadItems(
    items: readonly UploadItem[],
    extraDirs: Set<string>,
    cleanTarget: string,
  ) {
    const truncated = items.length > MAX_UPLOAD_FILES;
    const batch = items.slice(0, MAX_UPLOAD_FILES);
    if (batch.length === 0) return;

    const createdDirs = await ensureUploadDirs(batch, extraDirs, cleanTarget);
    // Bounded listing of destination directories prevents silent overwrites without unbounded Promise.all bursts.
    const targetDirs = [...new Set<string>([cleanTarget, ...createdDirs])];
    const existingByDir = new Map<string, Set<string>>();
    await runBounded(targetDirs, 4, async (dir) => {
      const list = await props.client.list(dir).catch(() => []);
      existingByDir.set(dir, new Set(list.map((entry) => entry.name)));
    });

    let uploaded = 0;
    let done = 0;
    const skipped: string[] = [];
    const failed: string[] = [];
    setUploadProgress({ done: 0, total: batch.length });

    try {
      await runBounded(batch, 4, async (item) => {
        const rel = normalizePath(item.relPath);
        const dest = joinPath(cleanTarget, rel);
        const destDir = parentDir(dest);
        const destName = baseName(dest);
        const existingSet = existingByDir.get(destDir);
        if (existingSet?.has(destName)) {
          skipped.push(rel);
          done++;
          setUploadProgress({ done, total: batch.length });
          return;
        }
        try {
          await props.client.writeFile(dest, await item.file.arrayBuffer());
          existingSet?.add(destName);
          uploaded++;
        } catch {
          failed.push(rel);
        } finally {
          done++;
          setUploadProgress({ done, total: batch.length });
        }
      });
    } finally {
      setUploadProgress(null);
    }

    if (uploaded > 0) {
      setExpanded((prev) => ({ ...prev, [cleanTarget]: true }));
      await loadDir(cleanTarget);
      // Emit one batch mutation instead of N per-file refreshes (prevents 100× listAllFiles + gitStatus storms).
      props.onFileMutated("create", cleanTarget);
    }
    notifyUploadSummary(cleanTarget, { uploaded, skipped, failed, truncated });
  }

  async function handleDropInto(targetDir: string, dt: DataTransfer | null) {
    setDropTarget(null);
    setDraggingPath(null);
    if (!props.canWrite || !dt) return;
    const cleanTarget = normalizePath(targetDir);
    const moved = dt.getData(DRAG_MIME);
    if (moved) return moveDroppedEntry(moved, cleanTarget);
    const { items, dirs: dropDirs } = await extractDropUploads(dt);
    if (items.length > 0) return uploadItems(items, dropDirs, cleanTarget);
  }

  const InlineInputRow = (p: { depth: number; placeholder: string }) => (
    <div
      class="flex items-center gap-1.5 py-0.5 pe-2"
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
        class="h-6 min-w-0 flex-1 rounded-xs border border-line-accent bg-input px-1.5 font-mono text-[11.5px] text-ink outline-none"
        placeholder={p.placeholder}
        value={inlineValue()}
        onValueChange={setInlineValue}
        onBlur={() => {
          // Guard against Menu closing restoring focus to its trigger on the opening frame.
          if (performance.now() - inlineOpenedAt < 120) return;
          void commitInline();
        }}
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

  const RowActions = (p: { fullPath: string; name: string; isDir: boolean }) => (
    <Show
      when={confirmDelete() === p.fullPath}
      fallback={
        <span
          class={[
            "flex-none items-center gap-0.5",
            contextMenuPath() === p.fullPath
              ? "inline-flex"
              : "hidden group-hover/row:inline-flex group-focus-within/row:inline-flex",
          ]}
        >
          <Show when={props.canWrite && p.isDir}>
            <Button
              variant="icon"
              size="xs"
              aria-label={`New file in ${p.name}`}
              data-tip={t("workspace.ideNewFile")}
              data-tip-speed="quick"
              class="size-5 min-h-0 [&_svg]:size-3"
              onClick={(e) => {
                e.stopPropagation();
                startInline({ kind: "new-file", dir: p.fullPath });
              }}
            >
              <Icon name="file-plus" />
            </Button>
          </Show>
          <Show when={props.canWrite}>
            <Button
              variant="icon"
              size="xs"
              aria-label={`Rename ${p.name}`}
              data-tip="Rename (F2)"
              data-tip-speed="quick"
              class="size-5 min-h-0 [&_svg]:size-3"
              onClick={(e) => {
                e.stopPropagation();
                startInline({ kind: "rename", path: p.fullPath, isDir: p.isDir }, p.name);
              }}
            >
              <Icon name="pencil" />
            </Button>
          </Show>
          <Menu
            open={contextMenuPath() === p.fullPath}
            onOpenChange={(open) => setContextMenuPath(open ? p.fullPath : null)}
          >
            <MenuTrigger
              aria-label={`More actions for ${p.name}`}
              class="inline-grid size-5 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3"
              onClick={(e) => e.stopPropagation()}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent align="end">
              <Show when={!p.isDir}>
                <MenuItem onSelect={() => props.onOpenFile(p.fullPath, true)}>
                  <Icon name="columns" />
                  <span>{t("workspace.ideOpenToSide")}</span>
                </MenuItem>
                <MenuItem onSelect={() => void downloadFile(p.fullPath)}>
                  <Icon name="download" />
                  <span>{t("workspace.ideDownloadFile")}</span>
                </MenuItem>
              </Show>
              <Show when={props.canWrite && p.isDir}>
                <MenuItem onSelect={() => startInline({ kind: "new-file", dir: p.fullPath })}>
                  <Icon name="file-plus" />
                  <span>{t("workspace.ideNewFile")}</span>
                </MenuItem>
                <MenuItem onSelect={() => startInline({ kind: "new-folder", dir: p.fullPath })}>
                  <Icon name="folder-plus" />
                  <span>{t("workspace.ideNewFolder")}</span>
                </MenuItem>
              </Show>
              <MenuItem
                onSelect={() => {
                  void navigator.clipboard
                    ?.writeText(p.fullPath)
                    .then(() => props.onNotice(`Copied "${p.fullPath}"`, "info"))
                    .catch(() => {});
                }}
              >
                <Icon name="copy" />
                <span>{t("workspace.ideCopyPath")}</span>
              </MenuItem>
              <Show when={props.canWrite}>
                <MenuSeparator />
                <MenuItem
                  onSelect={() =>
                    startInline({ kind: "rename", path: p.fullPath, isDir: p.isDir }, p.name)
                  }
                >
                  <Icon name="pencil" />
                  <span>Rename</span>
                </MenuItem>
                <MenuItem data-danger="true" onSelect={() => setConfirmDelete(p.fullPath)}>
                  <Icon name="trash" />
                  <span>Delete</span>
                </MenuItem>
              </Show>
            </MenuContent>
          </Menu>
        </span>
      }
    >
      <span class="inline-flex flex-none items-center gap-0.5">
        <Button
          variant="danger"
          size="xs"
          class="h-5 min-h-0 px-1.5 text-[10px]"
          onClick={(e) => {
            e.stopPropagation();
            void deleteEntry(p.fullPath);
          }}
        >
          Delete
        </Button>
        <Button
          variant="icon"
          size="xs"
          aria-label="Cancel delete"
          class="size-5 min-h-0 [&_svg]:size-3"
          onClick={(e) => {
            e.stopPropagation();
            setConfirmDelete(null);
          }}
        >
          <Icon name="close" />
        </Button>
      </span>
    </Show>
  );

  const focusTreePath = (path: string) => {
    const el = treeEl?.querySelector<HTMLElement>(`[data-ide-path="${CSS.escape(path)}"]`);
    el?.focus();
  };

  const moveTreeFocus = (current: HTMLElement, delta: number) => {
    if (!treeEl) return;
    const rows = Array.from(treeEl.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    const idx = rows.indexOf(current);
    const next = rows[idx + delta];
    if (next) {
      next.focus();
      const nextPath = next.getAttribute("data-ide-path") ?? undefined;
      setSelectedPath(nextPath);
      setSelectedIsDir(next.getAttribute("data-ide-kind") === "directory");
    }
  };

  const handleHorizontalArrow = (
    key: "ArrowLeft" | "ArrowRight",
    el: HTMLElement,
    isDir: boolean,
    isOpen: boolean,
    fullPath: string,
  ) => {
    if (key === "ArrowRight") {
      if (!isDir) return;
      if (!isOpen) void toggleDir(fullPath);
      else moveTreeFocus(el, 1);
      return;
    }
    if (isDir && isOpen) {
      void toggleDir(fullPath);
      return;
    }
    const parent = parentDir(fullPath);
    if (!parent) return;
    setSelectedPath(parent);
    setSelectedIsDir(true);
    focusTreePath(parent);
  };

  const handleRowKey = (
    e: KeyboardEvent,
    isDir: boolean,
    isOpen: boolean,
    fullPath: string,
    name: string,
  ) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelectedPath(fullPath);
      setSelectedIsDir(isDir);
      if (isDir) void toggleDir(fullPath);
      else props.onOpenFile(fullPath);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveTreeFocus(e.currentTarget as HTMLElement, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      handleHorizontalArrow(e.key, e.currentTarget as HTMLElement, isDir, isOpen, fullPath);
    } else if (e.key === "F2" && props.canWrite) {
      e.preventDefault();
      startInline({ kind: "rename", path: fullPath, isDir }, name);
    } else if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && props.canWrite) {
      e.preventDefault();
      setConfirmDelete(fullPath);
    }
  };

  const handleRowDragStart = (e: DragEvent, fullPath: string) => {
    if (!props.canWrite || !e.dataTransfer) return;
    e.dataTransfer.setData(DRAG_MIME, fullPath);
    e.dataTransfer.effectAllowed = "move";
    setDraggingPath(fullPath);
  };

  const handleRowDragOver = (e: DragEvent, target: string) => {
    if (!props.canWrite) return;
    e.preventDefault();
    e.stopPropagation();
    if (dropTarget() !== target) setDropTarget(target);
  };

  const tabStopPath = () => selectedPath() ?? props.activePath ?? dirs()[""]?.[0]?.name;

  const rowSurfaceClass = (
    active: boolean,
    selected: boolean,
    isDropDir: boolean,
    dragging: boolean,
  ) => [
    "group/row flex h-[26px] cursor-pointer select-none items-center gap-1.5 pe-1.5 text-[12px] transition-colors focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-focus",
    active
      ? "bg-accent/70 font-medium text-ink"
      : selected
        ? "bg-row-hover text-ink"
        : "text-ink-soft hover:bg-row-hover hover:text-ink",
    isDropDir ? "bg-river-soft/75 ring-1 ring-inset ring-river-deep/50" : "",
    dragging ? "opacity-45" : "",
  ];

  const TreeItemRow = (p: { entry: SourceEntry; dirPath: string; depth: number }) => {
    const fullPath = () => joinPath(p.dirPath, p.entry.name);
    const isDir = () => p.entry.kind === "directory";
    const isOpen = () => Boolean(expanded()[fullPath()]);
    const isActive = () => props.activePath === fullPath();
    const isSelected = () => selectedPath() === fullPath();
    const isRenaming = () => {
      const e = inlineEdit();
      return e?.kind === "rename" && e.path === fullPath();
    };
    const dropDir = () => (isDir() ? fullPath() : p.dirPath);
    const gitCode = () => gitInfo().fileMap.get(fullPath());
    const dirDirty = () => isDir() && gitInfo().dirtyDirs.has(fullPath());
    const lang = () => detectLanguage(p.entry.name);

    return (
      <div class="ide-tree-branch">
        <Show
          when={!isRenaming()}
          fallback={<InlineInputRow depth={p.depth} placeholder={p.entry.name} />}
        >
          <div
            role="treeitem"
            tabindex={tabStopPath() === fullPath() ? 0 : -1}
            aria-selected={isActive() || isSelected() ? "true" : "false"}
            aria-expanded={isDir() ? (isOpen() ? "true" : "false") : undefined}
            data-ide-path={fullPath()}
            data-ide-kind={p.entry.kind}
            draggable={props.canWrite ? "true" : "false"}
            class={rowSurfaceClass(
              isActive(),
              isSelected(),
              isDir() && dropTarget() === fullPath(),
              draggingPath() === fullPath(),
            )}
            style={{ "padding-left": `${8 + p.depth * 14}px` }}
            onClick={() => {
              setSelectedPath(fullPath());
              setSelectedIsDir(isDir());
              if (isDir()) void toggleDir(fullPath());
              else props.onOpenFile(fullPath());
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setSelectedPath(fullPath());
              setSelectedIsDir(isDir());
              setContextMenuPath(fullPath());
            }}
            onKeyDown={(e) => handleRowKey(e, isDir(), isOpen(), fullPath(), p.entry.name)}
            onDragStart={(e) => handleRowDragStart(e, fullPath())}
            onDragEnd={() => {
              setDraggingPath(null);
              setDropTarget(null);
            }}
            onDragOver={(e) => handleRowDragOver(e, dropDir())}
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
                  class={`w-4 flex-none text-center font-mono text-[9.5px] font-semibold tracking-tighter ${lang().badgeClass}`}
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
            <span class="min-w-0 flex-1 truncate font-mono text-[11.5px]">
              {p.entry.name}
              <Show when={p.entry.kind === "symlink"}>
                <span class="ms-1 text-[10px] text-ink-faint">↗</span>
              </Show>
            </span>
            <Show when={gitCode()}>
              {(code) => (
                <span
                  class={`flex-none font-mono text-[10px] font-semibold ${gitCodeColor(code())}`}
                >
                  {code()}
                </span>
              )}
            </Show>
            <Show when={dirDirty() && !isOpen()}>
              <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
            </Show>
            <RowActions fullPath={fullPath()} name={p.entry.name} isDir={isDir()} />
          </div>
        </Show>
        <Show when={isDir() && isOpen()}>{renderDir(fullPath(), p.depth + 1)}</Show>
      </div>
    );
  };

  const renderDir = (dirPath: string, depth: number) => {
    const entries = () => {
      const list = dirs()[dirPath] ?? [];
      const needle = treeFilter().trim().toLowerCase();
      if (!needle) return list;
      return list.filter((e) => e.kind === "directory" || e.name.toLowerCase().includes(needle));
    };
    const editHere = () => {
      const e = inlineEdit();
      return e && e.kind !== "rename" && e.dir === dirPath ? e : null;
    };

    return (
      <>
        <Show when={editHere()}>
          {(e) => (
            <InlineInputRow
              depth={depth}
              placeholder={e().kind === "new-folder" ? "folder-name" : "file-name.ts"}
            />
          )}
        </Show>
        <For each={entries()} keyed={(e) => `${dirPath}/${e.name}`}>
          {(entry) => <TreeItemRow entry={entry()} dirPath={dirPath} depth={depth} />}
        </For>
      </>
    );
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex h-9 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          {t("workspace.ideExplorer")}
        </span>
        <div class="flex items-center gap-0.5">
          <Show when={props.canWrite}>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideNewFile")}
              data-tip={t("workspace.ideNewFile")}
              data-tip-speed="quick"
              onClick={() => startInline({ kind: "new-file", dir: targetCreateDir() })}
            >
              <Icon name="file-plus" />
            </Button>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideNewFolder")}
              data-tip={t("workspace.ideNewFolder")}
              data-tip-speed="quick"
              onClick={() => startInline({ kind: "new-folder", dir: targetCreateDir() })}
            >
              <Icon name="folder-plus" />
            </Button>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideUploadFiles")}
              data-tip={t("workspace.ideUploadFiles")}
              data-tip-speed="quick"
              onClick={() => fileInputEl?.click()}
            >
              <Icon name="upload" />
            </Button>
            <input
              ref={fileInputEl}
              type="file"
              multiple
              class="hidden"
              onChange={(e) => {
                const list = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                if (list.length > 0) {
                  void uploadItems(
                    list.map((file) => ({ relPath: file.name, file })),
                    new Set(),
                    targetCreateDir(),
                  );
                }
              }}
            />
          </Show>
          <Show when={props.activePath}>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideRevealActiveFile")}
              data-tip={t("workspace.ideRevealActiveFile")}
              data-tip-speed="quick"
              onClick={() => void revealActiveFile()}
            >
              <Icon name="link" />
            </Button>
          </Show>
          <Button
            variant="icon"
            size="xs"
            aria-label="Filter files"
            data-tip="Filter files"
            data-tip-speed="quick"
            class={showFilter() ? "bg-accent text-river-deep" : undefined}
            onClick={() => {
              const next = !showFilter();
              setShowFilter(next);
              if (!next) setTreeFilter("");
            }}
          >
            <Icon name="search" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label={t("workspace.ideCollapseAll")}
            data-tip={t("workspace.ideCollapseAll")}
            data-tip-speed="quick"
            onClick={collapseAll}
          >
            <Icon name="collapse-all" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label="Refresh files"
            data-tip="Refresh files"
            data-tip-speed="quick"
            onClick={() => void refreshAllExpanded()}
          >
            <Icon name="refresh" />
          </Button>
        </div>
      </div>

      <Show when={showFilter()}>
        <div class="flex flex-none items-center gap-1 border-b border-line-subtle px-2 py-1">
          <Input
            ref={(el: HTMLInputElement) => requestAnimationFrame(() => el.focus())}
            type="text"
            aria-label="Filter explorer files"
            placeholder="Filter visible files…"
            class="h-6 min-w-0 flex-1 rounded-xs border border-line-subtle bg-input px-1.5 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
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
          <div class="flex flex-none items-center gap-2 border-b border-line-subtle bg-accent/40 px-2.5 py-1 text-[11px] tabular-nums text-ink">
            <span class="flex-none">
              Uploading {prog().done}/{prog().total}…
            </span>
            <div class="h-1 min-w-0 flex-1 overflow-hidden rounded-pill bg-line-subtle">
              <div
                class="h-full bg-river-deep transition-[width] duration-150"
                style={{
                  width: `${Math.round((prog().done / Math.max(1, prog().total)) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}
      </Show>

      <div
        ref={treeEl}
        role="tree"
        aria-label="Workspace files"
        onDragOver={(e) => {
          if (!props.canWrite) return;
          e.preventDefault();
          if (dropTarget() !== "") setDropTarget("");
        }}
        onDragLeave={(e) => {
          const related = e.relatedTarget as Node | null;
          if (!related || !e.currentTarget.contains(related)) setDropTarget(null);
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
            <div class="grid gap-2 p-3 text-xs text-ink-muted">
              <p class="m-0">{err()}</p>
              <Button variant="quiet" size="xs" class="w-fit" onClick={() => void loadDir("")}>
                {t("common.retry")}
              </Button>
            </div>
          )}
        </Show>
        <Show when={loadingDirs()[""] && !(dirs()[""]?.length ?? 0)}>
          <p class="m-0 px-3 py-2 text-xs text-ink-faint">Loading files…</p>
        </Show>
        {renderDir("", 0)}
      </div>
    </div>
  );
}
