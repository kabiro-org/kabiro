import { createSignal, For, Show } from "solid-js";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createChangeEffect } from "../../shared/change-effect";
import {
  baseName,
  joinPath,
  normalizePath,
  parentDir,
  type SourceEntry,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
} from "./ide-client";
import { detectLanguage } from "./ide-languages";

const DRAG_MIME = "application/x-kabiro-ide-path";
const gitCodeColor = (code: string) =>
  code === "D" ? "text-danger" : code === "A" || code === "U" ? "text-success" : "text-warning";

type InlineEdit =
  | { kind: "new-file"; dir: string }
  | { kind: "new-folder"; dir: string }
  | { kind: "rename"; path: string; isDir: boolean };

export function IDEExplorer(props: {
  client: WorkspaceIDEClient;
  activePath: string | undefined;
  canWrite: boolean;
  gitStatus: WorkspaceGitStatus | undefined;
  refreshToken: number;
  onOpenFile: (path: string, beside?: boolean) => void;
  onFileMutated: (kind: "rename" | "delete" | "create", path: string, nextPath?: string) => void;
  onNotice: (msg: string) => void;
}) {
  const [dirs, setDirs] = createSignal<Record<string, SourceEntry[]>>({});
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({ "": true });
  const [loadingDirs, setLoadingDirs] = createSignal<Record<string, boolean>>({});
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);
  const [draggingPath, setDraggingPath] = createSignal<string | null>(null);
  const [inlineEdit, setInlineEdit] = createSignal<InlineEdit | null>(null);
  const [inlineValue, setInlineValue] = createSignal("");
  const [confirmDelete, setConfirmDelete] = createSignal<string | null>(null);
  const [rootError, setRootError] = createSignal<string | null>(null);

  const gitBadgeMap = () => {
    const map = new Map<string, string>();
    for (const f of props.gitStatus?.files ?? []) {
      const code = f.status.trim()[0] ?? f.status[1] ?? "M";
      map.set(normalizePath(f.path), code === "?" ? "U" : code);
    }
    return map;
  };

  async function loadDir(dir: string) {
    const key = normalizePath(dir);
    setLoadingDirs((prev) => ({ ...prev, [key]: true }));
    try {
      const entries = await props.client.list(key);
      setDirs((prev) => ({ ...prev, [key]: entries }));
      if (key === "") setRootError(null);
    } catch (cause) {
      if (key === "") {
        setRootError(cause instanceof Error ? cause.message : "Could not load workspace files.");
      }
    } finally {
      setLoadingDirs((prev) => ({ ...prev, [key]: false }));
    }
  }

  async function refreshAllExpanded() {
    const openKeys = Object.entries(expanded())
      .filter(([, isOpen]) => isOpen)
      .map(([k]) => k);
    await Promise.all(openKeys.map((k) => loadDir(k)));
  }

  createChangeEffect(
    () => props.client.workspaceID,
    () => {
      setDirs({});
      setExpanded({ "": true });
      setLoadingDirs({});
      setInlineEdit(null);
      setInlineValue("");
      setConfirmDelete(null);
      setRootError(null);
    },
  );

  createChangeEffect(
    () => `${props.client.workspaceID}:${props.refreshToken}`,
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
    if (edit.kind !== "rename" && edit.dir) {
      setExpanded((prev) => ({ ...prev, [edit.dir]: true }));
      if (!dirs()[edit.dir]) void loadDir(edit.dir);
    }
    setConfirmDelete(null);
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
          props.onNotice(`"${target}" already exists.`);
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
        await loadDir(parentDir(edit.path));
        props.onFileMutated("rename", edit.path, target);
      }
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "File operation failed.");
    }
  }

  async function deleteEntry(path: string) {
    setConfirmDelete(null);
    try {
      await props.client.remove(path, true);
      await loadDir(parentDir(path));
      props.onFileMutated("delete", path);
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "Could not delete entry.");
    }
  }

  async function moveDroppedEntry(fromRaw: string, cleanTarget: string) {
    const from = normalizePath(fromRaw);
    const dest = joinPath(cleanTarget, baseName(from));
    if (!from || dest === from || dest.startsWith(`${from}/`)) return;
    try {
      await props.client.rename(from, dest);
      await Promise.all([loadDir(parentDir(from)), loadDir(cleanTarget)]);
      setExpanded((prev) => ({ ...prev, [cleanTarget]: true }));
      props.onFileMutated("rename", from, dest);
      props.onNotice(`Moved ${baseName(from)} → ${cleanTarget || "/"}`);
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : "Move failed.");
    }
  }

  async function uploadDroppedFiles(files: FileList, cleanTarget: string) {
    const existing = new Set(
      (dirs()[cleanTarget] ?? (await props.client.list(cleanTarget).catch(() => []))).map(
        (entry) => entry.name,
      ),
    );
    let uploaded = 0;
    const skipped: string[] = [];
    for (const file of Array.from(files).slice(0, 20)) {
      if (existing.has(file.name)) {
        skipped.push(file.name);
        continue;
      }
      try {
        const dest = joinPath(cleanTarget, file.name);
        await props.client.writeFile(dest, new Uint8Array(await file.arrayBuffer()));
        existing.add(file.name);
        props.onFileMutated("create", dest);
        uploaded++;
      } catch (cause) {
        props.onNotice(cause instanceof Error ? cause.message : `Could not upload ${file.name}.`);
      }
    }
    if (skipped.length > 0) {
      props.onNotice(
        `Skipped existing ${skipped.length === 1 ? `file "${skipped[0]}"` : `${skipped.length} files`} to prevent overwrite.`,
      );
    }
    if (uploaded <= 0) return;
    setExpanded((prev) => ({ ...prev, [cleanTarget]: true }));
    await loadDir(cleanTarget);
    props.onNotice(
      uploaded === 1
        ? `Uploaded 1 file to ${cleanTarget || "/"}`
        : `Uploaded ${uploaded} files to ${cleanTarget || "/"}`,
    );
  }

  async function handleDropInto(targetDir: string, dt: DataTransfer | null) {
    setDropTarget(null);
    setDraggingPath(null);
    if (!props.canWrite || !dt) return;
    const cleanTarget = normalizePath(targetDir);
    const moved = dt.getData(DRAG_MIME);
    if (moved) return moveDroppedEntry(moved, cleanTarget);
    if (dt.files?.length) return uploadDroppedFiles(dt.files, cleanTarget);
  }

  const InlineInputRow = (p: { depth: number; placeholder: string }) => (
    <div
      class="flex items-center gap-1.5 py-0.5 pe-2"
      style={{ "padding-left": `${10 + p.depth * 14}px` }}
    >
      <Input
        type="text"
        ref={(el: HTMLInputElement) => queueMicrotask(() => el.focus())}
        class="h-6 min-w-0 flex-1 rounded-[4px] border border-line-accent bg-input px-1.5 font-mono text-[11.5px] text-ink outline-none"
        placeholder={p.placeholder}
        value={inlineValue()}
        onValueChange={setInlineValue}
        onBlur={() => void commitInline()}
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
    <Show when={props.canWrite}>
      <Show
        when={confirmDelete() === p.fullPath}
        fallback={
          <span class="hidden flex-none items-center gap-0.5 group-hover/row:inline-flex group-focus-within/row:inline-flex">
            <Show when={p.isDir}>
              <button
                type="button"
                title="New file here"
                aria-label={`New file in ${p.name}`}
                class="inline-grid size-5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3"
                onClick={(e) => {
                  e.stopPropagation();
                  startInline({ kind: "new-file", dir: p.fullPath });
                }}
              >
                <Icon name="plus" />
              </button>
            </Show>
            <Show when={!p.isDir}>
              <button
                type="button"
                title="Open in split editor"
                aria-label={`Open ${p.name} in split`}
                class="inline-grid size-5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onOpenFile(p.fullPath, true);
                }}
              >
                <Icon name="dock-window" />
              </button>
            </Show>
            <button
              type="button"
              title="Rename"
              aria-label={`Rename ${p.name}`}
              class="inline-grid size-5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-code hover:text-ink [&_svg]:size-3"
              onClick={(e) => {
                e.stopPropagation();
                startInline({ kind: "rename", path: p.fullPath, isDir: p.isDir }, p.name);
              }}
            >
              <Icon name="code" />
            </button>
            <button
              type="button"
              title="Delete"
              aria-label={`Delete ${p.name}`}
              class="inline-grid size-5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-danger-surface hover:text-danger [&_svg]:size-3"
              onClick={(e) => {
                e.stopPropagation();
                setConfirmDelete(p.fullPath);
              }}
            >
              <Icon name="trash" />
            </button>
          </span>
        }
      >
        <button
          type="button"
          class="flex-none cursor-pointer rounded-[4px] border-0 bg-danger px-1.5 py-0.5 text-[10px] font-semibold text-white"
          onClick={(e) => {
            e.stopPropagation();
            void deleteEntry(p.fullPath);
          }}
        >
          Delete
        </button>
      </Show>
    </Show>
  );

  const handleRowKey = (e: KeyboardEvent, isDir: boolean, fullPath: string) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    if (isDir) void toggleDir(fullPath);
    else props.onOpenFile(fullPath);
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

  const TreeItemRow = (p: { entry: SourceEntry; dirPath: string; depth: number }) => {
    const fullPath = () => joinPath(p.dirPath, p.entry.name);
    const isDir = () => p.entry.kind === "directory";
    const isOpen = () => Boolean(expanded()[fullPath()]);
    const isActive = () => props.activePath === fullPath();
    const isRenaming = () => {
      const e = inlineEdit();
      return e?.kind === "rename" && e.path === fullPath();
    };
    const dropDir = () => (isDir() ? fullPath() : p.dirPath);
    const gitCode = () => gitBadgeMap().get(fullPath());
    const lang = () => detectLanguage(p.entry.name);

    return (
      <div class="ide-tree-branch">
        <Show
          when={!isRenaming()}
          fallback={<InlineInputRow depth={p.depth} placeholder={p.entry.name} />}
        >
          <div
            role="treeitem"
            tabindex={0}
            aria-selected={isActive() ? "true" : "false"}
            aria-expanded={isDir() ? (isOpen() ? "true" : "false") : undefined}
            data-ide-path={fullPath()}
            data-ide-kind={p.entry.kind}
            draggable={props.canWrite ? "true" : "false"}
            class={[
              "group/row flex h-[26px] cursor-pointer select-none items-center gap-1.5 pe-1.5 text-[12px] transition-colors",
              isActive()
                ? "bg-accent/70 font-medium text-ink"
                : "text-ink-soft hover:bg-row-hover hover:text-ink",
              isDir() && dropTarget() === fullPath()
                ? "bg-river-soft/75 ring-1 ring-inset ring-river-deep/50"
                : "",
              draggingPath() === fullPath() ? "opacity-45" : "",
            ]}
            style={{ "padding-left": `${8 + p.depth * 14}px` }}
            onClick={() => (isDir() ? void toggleDir(fullPath()) : props.onOpenFile(fullPath()))}
            onKeyDown={(e) => handleRowKey(e, isDir(), fullPath())}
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
            <span class="min-w-0 flex-1 truncate font-mono text-[11.5px]">{p.entry.name}</span>
            <Show when={gitCode()}>
              {(code) => (
                <span
                  class={`flex-none font-mono text-[10px] font-semibold ${gitCodeColor(code())}`}
                >
                  {code()}
                </span>
              )}
            </Show>
            <RowActions fullPath={fullPath()} name={p.entry.name} isDir={isDir()} />
          </div>
        </Show>
        <Show when={isDir() && isOpen()}>{renderDir(fullPath(), p.depth + 1)}</Show>
      </div>
    );
  };

  const renderDir = (dirPath: string, depth: number) => {
    const entries = () => dirs()[dirPath] ?? [];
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
      <div class="flex h-8 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
          Explorer
        </span>
        <div class="flex items-center gap-0.5">
          <Show when={props.canWrite}>
            <button
              type="button"
              title="New file"
              aria-label="New file"
              class="inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
              onClick={() => startInline({ kind: "new-file", dir: "" })}
            >
              <Icon name="plus" />
            </button>
            <button
              type="button"
              title="New folder"
              aria-label="New folder"
              class="inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
              onClick={() => startInline({ kind: "new-folder", dir: "" })}
            >
              <Icon name="folder" />
            </button>
          </Show>
          <button
            type="button"
            title="Refresh files"
            aria-label="Refresh files"
            class="inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
            onClick={() => void refreshAllExpanded()}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </div>

      <div
        role="tree"
        aria-label="Workspace files"
        onDragOver={(e) => {
          if (!props.canWrite) return;
          e.preventDefault();
          if (dropTarget() !== "") setDropTarget("");
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDropTarget(null);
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
              <button
                type="button"
                class="w-fit cursor-pointer rounded-[5px] border border-line-subtle bg-transparent px-2.5 py-1 text-xs text-ink hover:bg-row-hover"
                onClick={() => void loadDir("")}
              >
                Retry
              </button>
            </div>
          )}
        </Show>
        <Show when={loadingDirs()[""] && !(dirs()[""]?.length ?? 0)}>
          <p class="m-0 px-3 py-2 text-xs text-ink-faint">Loading files…</p>
        </Show>
        {renderDir("", 0)}
      </div>

      <Show when={props.canWrite}>
        <div class="flex-none border-t border-line-subtle px-2.5 py-1.5 text-[10.5px] text-ink-faint">
          Drag files to move or drop from Finder to upload
        </div>
      </Show>
    </div>
  );
}
