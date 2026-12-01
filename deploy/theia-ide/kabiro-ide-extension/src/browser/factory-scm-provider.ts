import {
  codicon,
  DiffUris,
  type FrontendApplicationContribution,
  OpenerService,
  QuickInputService,
} from "@theia/core/lib/browser";
import {
  type CommandContribution,
  type CommandRegistry,
  DisposableCollection,
  Emitter,
  type MenuContribution,
  type MenuModelRegistry,
  MessageService,
  type Resource,
  type ResourceResolver,
} from "@theia/core/lib/common";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import type { EditorWidget } from "@theia/editor/lib/browser/editor-widget";
import { ContentLines } from "@theia/scm/lib/browser/dirty-diff/content-lines";
import { DiffComputer } from "@theia/scm/lib/browser/dirty-diff/diff-computer";
import { DirtyDiffDecorator } from "@theia/scm/lib/browser/dirty-diff/dirty-diff-decorator";
import type {
  ScmActionButton,
  ScmCommand,
  ScmHistoryItem,
  ScmHistoryItemChange,
  ScmHistoryItemRef,
  ScmHistoryProvider,
  ScmProvider,
  ScmResource,
  ScmResourceDecorations,
  ScmResourceGroup,
} from "@theia/scm/lib/browser/scm-provider";
import type { ScmRepository } from "@theia/scm/lib/browser/scm-repository";
import { ScmService } from "@theia/scm/lib/browser/scm-service";
import { ScmTreeWidget } from "@theia/scm/lib/browser/scm-tree-widget";
import {
  FactoryGitClient,
  type FactoryGitFile,
  type FactoryGitStatus,
  factoryGitStatus,
} from "./factory-git-client";
import { authorizedFactoryOrigin } from "./factory-parent-context";
import {
  type FactoryRuntimeState,
  factoryRuntimeContext,
  readyRuntime,
} from "./factory-runtime-context";
import { workspaceScheme } from "./factory-workspace-files";
import { factoryWriteContext } from "./factory-write-context";

export const factoryGitScheme = "factory-git";

export const KABIRO_SCM_COMMANDS = {
  REFRESH: {
    id: "factory.scm.refresh",
    label: "Refresh Git Status",
    iconClass: codicon("refresh"),
  },
  COMMIT: { id: "factory.scm.commit", label: "Commit", iconClass: codicon("check") },
  STAGE: { id: "factory.scm.stage", label: "Stage Changes", iconClass: codicon("add") },
  STAGE_ALL: { id: "factory.scm.stageAll", label: "Stage All Changes", iconClass: codicon("add") },
  UNSTAGE: { id: "factory.scm.unstage", label: "Unstage Changes", iconClass: codicon("remove") },
  UNSTAGE_ALL: {
    id: "factory.scm.unstageAll",
    label: "Unstage All Changes",
    iconClass: codicon("remove"),
  },
  DISCARD: { id: "factory.scm.discard", label: "Discard Changes", iconClass: codicon("discard") },
  OPEN_FILE: { id: "factory.scm.openFile", label: "Open File", iconClass: codicon("go-to-file") },
  FETCH: { id: "factory.scm.fetch", label: "Fetch", iconClass: codicon("cloud-download") },
  PULL: { id: "factory.scm.pull", label: "Pull", iconClass: codicon("repo-pull") },
  PUSH: { id: "factory.scm.push", label: "Push", iconClass: codicon("cloud-upload") },
  SWITCH_BRANCH: {
    id: "factory.scm.switchBranch",
    label: "Switch Branch…",
    iconClass: codicon("git-branch"),
  },
  CREATE_BRANCH: {
    id: "factory.scm.createBranch",
    label: "New Branch…",
    iconClass: codicon("git-branch-create"),
  },
  STASH_PUSH: {
    id: "factory.scm.stashPush",
    label: "Stash Changes",
    iconClass: codicon("archive"),
  },
  STASH_POP: { id: "factory.scm.stashPop", label: "Pop Stash", iconClass: codicon("inbox") },
  SUBMIT_TICKET: {
    id: "factory.scm.submitTicket",
    label: "Submit & Verify",
    iconClass: codicon("rocket"),
  },
} as const;

function decorationForCode(code: string): ScmResourceDecorations {
  const ch = code.trim()[0] ?? "M";
  switch (ch) {
    case "A":
      return {
        letter: "A",
        tooltip: "Added",
        color: "var(--theia-gitDecoration-addedResourceForeground)",
      };
    case "D":
      return {
        letter: "D",
        tooltip: "Deleted",
        strikeThrough: true,
        color: "var(--theia-gitDecoration-deletedResourceForeground)",
      };
    case "R":
      return {
        letter: "R",
        tooltip: "Renamed",
        color: "var(--theia-gitDecoration-renamedResourceForeground)",
      };
    case "?":
      return {
        letter: "U",
        tooltip: "Untracked",
        color: "var(--theia-gitDecoration-untrackedResourceForeground)",
      };
    default:
      return {
        letter: "M",
        tooltip: "Modified",
        color: "var(--theia-gitDecoration-modifiedResourceForeground)",
      };
  }
}

function buildGitUri(workspaceID: string, path: string, ref: string): URI {
  return new URI(`${factoryGitScheme}://${workspaceID}/`)
    .resolve(path)
    .withQuery(`ref=${encodeURIComponent(ref)}`);
}

function buildWorkspaceUri(workspaceID: string, path: string): URI {
  return new URI(`${workspaceScheme}://${workspaceID}/`).resolve(path);
}

@injectable()
export class FactoryGitResourceResolver implements ResourceResolver {
  readonly #client = new FactoryGitClient();
  readonly #cache = new Map<string, string>();

  clearWorkspace(workspaceID: string) {
    const prefix = `${factoryGitScheme}://${workspaceID}/`;
    for (const key of this.#cache.keys()) {
      if (key.startsWith(prefix)) this.#cache.delete(key);
    }
  }

  async resolve(uri: URI): Promise<Resource> {
    if (uri.scheme !== factoryGitScheme) throw new Error("Not a Factory Git resource");
    const workspaceID = uri.authority;
    const path = uri.path.toString().replace(/^\/+/, "");
    const params = new URLSearchParams(uri.query);
    const ref = params.get("ref") || "HEAD";
    const key = uri.toString();
    const read = async () => {
      if (ref === "EMPTY") return "";
      const cached = this.#cache.get(key);
      if (cached !== undefined) return cached;
      const result = await this.#client.show(workspaceID, path, ref);
      const text = result.exists ? result.content : "";
      this.#cache.set(key, text);
      return text;
    };
    return {
      uri,
      dispose() {},
      readContents: read,
      readStream: async () => {
        const text = await read();
        const bytes = new TextEncoder().encode(text);
        return {
          on: (event: string, listener: (arg?: unknown) => void) => {
            if (event === "data") queueMicrotask(() => listener(bytes));
            if (event === "end") queueMicrotask(() => listener());
          },
          pause() {},
          resume() {},
          destroy() {},
        } as never;
      },
    };
  }
}

class FactoryScmResourceGroup implements ScmResourceGroup {
  readonly #toDispose = new DisposableCollection();
  resources: ScmResource[] = [];

  constructor(
    readonly id: string,
    readonly label: string,
    readonly contextValue: string,
    readonly provider: ScmProvider,
    readonly hideWhenEmpty = false,
  ) {}

  dispose(): void {
    this.#toDispose.dispose();
  }
}

class FactoryScmHistoryProvider implements ScmHistoryProvider {
  readonly #onDidChangeCurrentHistoryItemRefs = new Emitter<void>();
  readonly onDidChangeCurrentHistoryItemRefs = this.#onDidChangeCurrentHistoryItemRefs.event;
  readonly #onDidChangeHistoryItemRefs = new Emitter<{
    readonly added: readonly ScmHistoryItemRef[];
    readonly removed: readonly ScmHistoryItemRef[];
    readonly modified: readonly ScmHistoryItemRef[];
  }>();
  readonly onDidChangeHistoryItemRefs = this.#onDidChangeHistoryItemRefs.event;

  #status: FactoryGitStatus | undefined;

  update(status: FactoryGitStatus | undefined) {
    this.#status = status;
    this.#onDidChangeCurrentHistoryItemRefs.fire();
  }

  get currentHistoryItemRef(): ScmHistoryItemRef | undefined {
    if (!this.#status?.branch) return undefined;
    return {
      id: `refs/heads/${this.#status.branch}`,
      name: this.#status.branch,
      revision: this.#status.head,
      icon: codicon("git-branch"),
    };
  }

  async provideHistoryItemRefs(): Promise<ScmHistoryItemRef[]> {
    const branches = this.#status?.branches ?? [];
    return branches.map((name) => ({
      id: `refs/heads/${name}`,
      name,
      icon: codicon("git-branch"),
    }));
  }

  async provideHistoryItems(): Promise<ScmHistoryItem[]> {
    const commits = this.#status?.commits ?? [];
    return commits.map((commit, index) => {
      const next = commits[index + 1];
      return {
        id: commit.sha,
        displayId: commit.sha.slice(0, 7),
        parentIds: next ? [next.sha] : [],
        subject: commit.subject,
        author: commit.author,
        tooltip: `${commit.subject}\n${commit.author} · ${commit.relativeDate}`,
      };
    });
  }

  async provideHistoryItemChanges(): Promise<ScmHistoryItemChange[]> {
    return [];
  }

  async resolveHistoryItem(historyItemId: string): Promise<ScmHistoryItem | undefined> {
    const items = await this.provideHistoryItems();
    return items.find((item) => item.id === historyItemId);
  }

  async resolveHistoryItemRefsCommonAncestor(): Promise<string | undefined> {
    return this.#status?.baseSha;
  }

  dispose() {
    this.#onDidChangeCurrentHistoryItemRefs.dispose();
    this.#onDidChangeHistoryItemRefs.dispose();
  }
}

export class FactoryScmProvider implements ScmProvider {
  readonly id = "factory-git";
  readonly #onDidChange = new Emitter<void>();
  readonly onDidChange = this.#onDidChange.event;
  readonly #onDidChangeResources = new Emitter<void>();
  readonly onDidChangeResources = this.#onDidChangeResources.event;
  readonly #onDidChangeStatusBarCommands = new Emitter<ScmCommand[] | undefined>();
  readonly onDidChangeStatusBarCommands = this.#onDidChangeStatusBarCommands.event;
  readonly #onDidChangeCommitTemplate = new Emitter<string>();
  readonly onDidChangeCommitTemplate = this.#onDidChangeCommitTemplate.event;
  readonly #onDidChangeActionButton = new Emitter<ScmActionButton | undefined>();
  readonly onDidChangeActionButton = this.#onDidChangeActionButton.event;

  readonly #stagedGroup: FactoryScmResourceGroup;
  readonly #workingGroup: FactoryScmResourceGroup;
  readonly #baseGroup: FactoryScmResourceGroup;
  readonly historyProvider = new FactoryScmHistoryProvider();

  #status: FactoryGitStatus | undefined;
  #kind: "personal" | "ticket";

  constructor(
    readonly workspaceID: string,
    kind: "personal" | "ticket",
    private readonly openDiff: (
      file: FactoryGitFile,
      group: "staged" | "working" | "ticket-base",
    ) => Promise<void>,
  ) {
    this.#kind = kind;
    this.#stagedGroup = new FactoryScmResourceGroup(
      "staged",
      "Staged Changes",
      "staged",
      this,
      true,
    );
    this.#workingGroup = new FactoryScmResourceGroup("working", "Changes", "working", this, false);
    this.#baseGroup = new FactoryScmResourceGroup(
      "ticket-base",
      "Ticket Changes vs. Base",
      "ticket-base",
      this,
      true,
    );
  }

  get label(): string {
    return this.#kind === "ticket" ? "Ticket Git" : "Git";
  }

  get rootUri(): string {
    return `${workspaceScheme}://${this.workspaceID}/`;
  }

  get providerContextValue(): string {
    return this.#kind;
  }

  get acceptInputCommand(): ScmCommand {
    return {
      command: KABIRO_SCM_COMMANDS.COMMIT.id,
      title: "Commit",
    };
  }

  get groups(): ScmResourceGroup[] {
    if (this.#kind === "ticket") {
      return [this.#stagedGroup, this.#workingGroup, this.#baseGroup];
    }
    return [this.#stagedGroup, this.#workingGroup];
  }

  get statusBarCommands(): ScmCommand[] {
    const branch = this.#status?.branch || "Detached HEAD";
    const dirtyCount = this.#status?.files.length ?? 0;
    const suffix = dirtyCount > 0 ? `* (${dirtyCount})` : "";
    if (this.#kind === "personal") {
      return [
        {
          title: `$(git-branch) ${branch}${suffix}`,
          tooltip: "Switch or create a branch",
          command: KABIRO_SCM_COMMANDS.SWITCH_BRANCH.id,
        },
      ];
    }
    return [
      {
        title: `$(git-branch) ${branch}${suffix}`,
        tooltip: "Ticket branch (managed by Kabiro)",
        command: KABIRO_SCM_COMMANDS.REFRESH.id,
      },
    ];
  }

  get actionButton(): ScmActionButton | undefined {
    const dirty = (this.#status?.files.length ?? 0) > 0;
    const hasStashes = (this.#status?.stashes?.length ?? 0) > 0;
    if (this.#kind === "ticket") {
      return {
        enabled: Boolean(this.#status),
        command: {
          command: KABIRO_SCM_COMMANDS.SUBMIT_TICKET.id,
          title: dirty ? "$(rocket) Commit & Submit" : "$(rocket) Submit & Verify",
          tooltip: "Submit ticket changes for verification and review",
        },
        secondaryCommands: [
          [
            { command: KABIRO_SCM_COMMANDS.COMMIT.id, title: "Commit Locally" },
            { command: KABIRO_SCM_COMMANDS.STAGE_ALL.id, title: "Stage All Changes" },
            { command: KABIRO_SCM_COMMANDS.UNSTAGE_ALL.id, title: "Unstage All Changes" },
          ],
          [
            { command: KABIRO_SCM_COMMANDS.STASH_PUSH.id, title: "Stash Changes" },
            ...(hasStashes
              ? [{ command: KABIRO_SCM_COMMANDS.STASH_POP.id, title: "Pop Stash" }]
              : []),
            { command: KABIRO_SCM_COMMANDS.REFRESH.id, title: "Refresh" },
          ],
        ],
      };
    }
    return {
      enabled: Boolean(this.#status),
      command: dirty
        ? {
            command: KABIRO_SCM_COMMANDS.COMMIT.id,
            title: "$(check) Commit",
            tooltip: "Commit staged (or all) changes",
          }
        : {
            command: KABIRO_SCM_COMMANDS.PUSH.id,
            title: "$(cloud-upload) Push",
            tooltip: `Push ${this.#status?.branch ?? "branch"} to remote`,
          },
      secondaryCommands: [
        [
          { command: KABIRO_SCM_COMMANDS.COMMIT.id, title: "Commit" },
          { command: KABIRO_SCM_COMMANDS.PUSH.id, title: "Push" },
          { command: KABIRO_SCM_COMMANDS.PULL.id, title: "Pull" },
          { command: KABIRO_SCM_COMMANDS.FETCH.id, title: "Fetch" },
        ],
        [
          { command: KABIRO_SCM_COMMANDS.CREATE_BRANCH.id, title: "New Branch…" },
          { command: KABIRO_SCM_COMMANDS.SWITCH_BRANCH.id, title: "Switch Branch…" },
        ],
        [
          { command: KABIRO_SCM_COMMANDS.STASH_PUSH.id, title: "Stash Changes" },
          ...(hasStashes
            ? [{ command: KABIRO_SCM_COMMANDS.STASH_POP.id, title: "Pop Stash" }]
            : []),
          { command: KABIRO_SCM_COMMANDS.REFRESH.id, title: "Refresh" },
        ],
      ],
    };
  }

  get status(): FactoryGitStatus | undefined {
    return this.#status;
  }

  update(status: FactoryGitStatus | undefined, kind: "personal" | "ticket") {
    this.#status = status;
    this.#kind = kind;
    const files = status?.files ?? [];

    const staged: ScmResource[] = [];
    const working: ScmResource[] = [];
    for (const file of files) {
      const x = file.status[0] ?? " ";
      const y = file.status[1] ?? " ";
      if (x !== " " && x !== "?") {
        staged.push({
          sourceUri: buildWorkspaceUri(this.workspaceID, file.path),
          group: this.#stagedGroup,
          decorations: decorationForCode(x),
          open: () => this.openDiff(file, "staged"),
        });
      }
      if (y !== " " || file.status === "??") {
        working.push({
          sourceUri: buildWorkspaceUri(this.workspaceID, file.path),
          group: this.#workingGroup,
          decorations: decorationForCode(file.status === "??" ? "?" : y),
          open: () => this.openDiff(file, "working"),
        });
      }
    }

    const baseFiles = status?.baseFiles ?? [];
    const baseResources: ScmResource[] = baseFiles.map((file) => ({
      sourceUri: buildWorkspaceUri(this.workspaceID, file.path),
      group: this.#baseGroup,
      decorations: decorationForCode(file.status),
      open: () => this.openDiff(file, "ticket-base"),
    }));

    this.#stagedGroup.resources = staged;
    this.#workingGroup.resources = working;
    this.#baseGroup.resources = baseResources;
    this.historyProvider.update(status);

    this.#onDidChangeResources.fire();
    this.#onDidChangeStatusBarCommands.fire(this.statusBarCommands);
    this.#onDidChangeActionButton.fire(this.actionButton);
    this.#onDidChange.fire();
  }

  dispose(): void {
    this.#stagedGroup.dispose();
    this.#workingGroup.dispose();
    this.#baseGroup.dispose();
    this.historyProvider.dispose();
    this.#onDidChange.dispose();
    this.#onDidChangeResources.dispose();
    this.#onDidChangeStatusBarCommands.dispose();
    this.#onDidChangeCommitTemplate.dispose();
    this.#onDidChangeActionButton.dispose();
  }
}

@injectable()
export class FactoryScmContribution
  implements FrontendApplicationContribution, CommandContribution, MenuContribution
{
  readonly #client = new FactoryGitClient();
  readonly #diffComputer = new DiffComputer();
  readonly #toDispose = new DisposableCollection();
  #runtime: FactoryRuntimeState | undefined;
  #provider: FactoryScmProvider | undefined;
  #repository: ScmRepository | undefined;
  #origin: string | undefined;
  #busy = false;
  #serial = 0;
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #headContentCache = new Map<string, string>();

  constructor(
    @inject(ScmService) private readonly scmService: ScmService,
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(OpenerService) private readonly openerService: OpenerService,
    @inject(QuickInputService) private readonly quickInput: QuickInputService,
    @inject(MessageService) private readonly messages: MessageService,
    @inject(DirtyDiffDecorator) private readonly dirtyDiffDecorator: DirtyDiffDecorator,
    @inject(FactoryGitResourceResolver)
    private readonly gitResourceResolver: FactoryGitResourceResolver,
  ) {}

  async onDidInitializeLayout(): Promise<void> {
    this.#origin = await authorizedFactoryOrigin(window.location.href, document.referrer);

    this.#toDispose.push(
      factoryRuntimeContext.subscribe((state) => {
        const prevID = this.#runtime?.workspaceID;
        this.#runtime = state;
        if (state?.workspaceID !== prevID) {
          this.#serial++;
          this.#headContentCache.clear();
          if (prevID) this.gitResourceResolver.clearWorkspace(prevID);
          this.#detachProvider();
        }
        if (state?.state === "ready" && state.workspaceID) {
          if (!this.#provider || this.#provider.workspaceID !== state.workspaceID) {
            this.#attachProvider(
              state.workspaceID,
              state.kind === "ticket" ? "ticket" : "personal",
            );
          }
          void this.#refresh();
        }
      }),
    );

    // Observe editors for gutter diffs, auto-refresh on save, and active file sync to Kabiro shell.
    for (const widget of this.editors.all) this.#watchEditor(widget);
    this.#toDispose.push(this.editors.onCreated((widget) => this.#watchEditor(widget)));
    this.#toDispose.push(
      this.editors.onActiveEditorChanged((widget) => {
        this.#postActiveFile(widget);
        if (widget) void this.#updateGutterDiff(widget);
      }),
    );
    window.addEventListener("focus", this.#onFocus);
  }

  onStop(): void {
    window.removeEventListener("focus", this.#onFocus);
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#detachProvider();
    this.#toDispose.dispose();
  }

  readonly #onFocus = () => {
    if (this.#provider) this.#scheduleRefresh(150);
  };

  #postActiveFile(widget: EditorWidget | undefined) {
    if (!this.#origin || window.parent === window) return;
    const uri = widget?.editor.uri;
    const isWorkspaceFile = uri?.scheme === workspaceScheme;
    const workspaceID = isWorkspaceFile ? uri.authority : this.#runtime?.workspaceID;
    const path = isWorkspaceFile ? uri.path.toString().replace(/^\/+/, "") : undefined;
    window.parent.postMessage(
      {
        type: "factory:active-file",
        workspaceID,
        path: path || undefined,
      },
      this.#origin,
    );
  }

  #watchEditor(widget: EditorWidget) {
    const uri = widget.editor.uri;
    if (uri.scheme !== workspaceScheme) return;
    let gutterTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleGutter = () => {
      if (gutterTimer) clearTimeout(gutterTimer);
      gutterTimer = setTimeout(() => void this.#updateGutterDiff(widget), 250);
    };
    const contentSub = widget.editor.onDocumentContentChanged(scheduleGutter);
    const dirtySub = widget.saveable.onDirtyChanged(() => {
      if (!widget.saveable.dirty) {
        this.#scheduleRefresh(200);
        scheduleGutter();
      }
    });
    widget.onDispose(() => {
      if (gutterTimer) clearTimeout(gutterTimer);
      contentSub.dispose();
      dirtySub.dispose();
    });
    void this.#updateGutterDiff(widget);
  }

  async #updateGutterDiff(widget: EditorWidget) {
    const uri = widget.editor.uri;
    if (uri.scheme !== workspaceScheme) return;
    const workspaceID = uri.authority;
    const path = uri.path.toString().replace(/^\/+/, "");
    if (!path || this.#runtime?.workspaceID !== workspaceID || this.#runtime.state !== "ready")
      return;
    const cacheKey = `${workspaceID}:${path}`;
    try {
      let headContent = this.#headContentCache.get(cacheKey);
      if (headContent === undefined) {
        const result = await this.#client.show(workspaceID, path, "HEAD");
        headContent = result.exists ? result.content : "";
        this.#headContentCache.set(cacheKey, headContent);
      }
      const dirtyDiff = this.#diffComputer.computeDirtyDiff(
        ContentLines.arrayLike(ContentLines.fromString(headContent)),
        ContentLines.arrayLike(ContentLines.fromTextEditorDocument(widget.editor.document)),
      );
      this.dirtyDiffDecorator.applyDecorations({
        editor: widget.editor,
        changes: dirtyDiff.changes,
        previousRevisionUri: buildGitUri(workspaceID, path, "HEAD"),
      });
    } catch {
      // Non-fatal: gutter decorations wait until Git status is ready.
    }
  }

  #attachProvider(workspaceID: string, kind: "personal" | "ticket") {
    this.#detachProvider();
    const provider = new FactoryScmProvider(workspaceID, kind, (file, group) =>
      this.#openResourceDiff(workspaceID, file, group),
    );
    this.#provider = provider;
    this.#repository = this.scmService.registerScmProvider(provider, {
      input: {
        placeholder:
          kind === "ticket"
            ? "Commit message (optional checkpoint on ticket branch)"
            : "Message (⌘Enter to commit)",
      },
    });
    this.scmService.selectedRepository = this.#repository;
  }

  #detachProvider() {
    this.#repository?.dispose();
    this.#repository = undefined;
    this.#provider?.dispose();
    this.#provider = undefined;
  }

  #scheduleRefresh(delayMs = 250) {
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = setTimeout(() => void this.#refresh(), delayMs);
  }

  async #openResourceDiff(
    workspaceID: string,
    file: FactoryGitFile,
    group: "staged" | "working" | "ticket-base",
  ) {
    const fileUri = buildWorkspaceUri(workspaceID, file.path);
    if (group === "working" && file.status === "??") {
      await this.editors.open(fileUri, { mode: "activate" });
      return;
    }
    let leftUri: URI;
    let rightUri: URI;
    let label: string;
    if (group === "ticket-base") {
      leftUri = buildGitUri(workspaceID, file.path, "BASE");
      rightUri = buildGitUri(workspaceID, file.path, "HEAD");
      label = `${file.path} (Ticket vs. Base)`;
    } else if (group === "staged") {
      leftUri = buildGitUri(workspaceID, file.path, "HEAD");
      rightUri = buildGitUri(workspaceID, file.path, ":0:");
      label = `${file.path} (Staged)`;
    } else {
      leftUri = buildGitUri(workspaceID, file.path, "HEAD");
      rightUri = fileUri;
      label = `${file.path} (Working Tree)`;
    }
    const diffUri = DiffUris.encode(leftUri, rightUri, label);
    try {
      const opener = await this.openerService.getOpener(diffUri);
      await opener.open(diffUri);
    } catch {
      await this.editors.open(fileUri, { mode: "activate" });
    }
  }

  async #saveWorkspaceBuffers(workspaceID: string) {
    const dirty = this.editors.all.filter(
      (widget) =>
        widget.editor.uri.scheme === workspaceScheme &&
        widget.editor.uri.authority === workspaceID &&
        widget.saveable.dirty,
    );
    await Promise.all(dirty.map((widget) => widget.saveable.save()));
  }

  async #ensureWriteAccess(workspaceID: string): Promise<boolean> {
    if (factoryWriteContext.allows(workspaceID)) return true;
    if (factoryWriteContext.agentActiveFor(workspaceID)) {
      void this.messages.warn("The coding agent is currently editing. Pause the agent first.");
      return false;
    }
    // Trigger silent idle handover and wait briefly for confirmation.
    window.dispatchEvent(
      new CustomEvent("factory:request-idle-takeover", { detail: { workspaceID } }),
    );
    for (let i = 0; i < 20; i++) {
      if (factoryWriteContext.allows(workspaceID)) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    void this.messages.warn("Editing access is required for Git changes.");
    return false;
  }

  async #refresh() {
    const runtime = readyRuntime(this.#runtime);
    if (!runtime || !this.#provider || this.#busy) return;
    const serial = this.#serial;
    try {
      const raw = await this.#client.request(runtime.workspaceID, "status");
      if (serial !== this.#serial || !this.#provider) return;
      const status = factoryGitStatus(raw);
      this.gitResourceResolver.clearWorkspace(runtime.workspaceID);
      this.#headContentCache.clear();
      this.#provider.update(status, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
      for (const widget of this.editors.all) void this.#updateGutterDiff(widget);
    } catch {
      // Transient reconnects will re-sync on next runtime update or manual refresh.
    }
  }

  async #mutate(
    action:
      | "stage"
      | "unstage"
      | "discard"
      | "commit"
      | "fetch"
      | "pull"
      | "push"
      | "branch-create"
      | "branch-switch"
      | "stash-push"
      | "stash-pop",
    extra: Record<string, unknown> = {},
    options: { saveBuffers?: boolean } = {},
  ): Promise<FactoryGitStatus | undefined> {
    const runtime = readyRuntime(this.#runtime);
    const status = this.#provider?.status;
    if (!runtime || !status || this.#busy) return undefined;
    if (!(await this.#ensureWriteAccess(runtime.workspaceID))) return undefined;
    if (options.saveBuffers) await this.#saveWorkspaceBuffers(runtime.workspaceID);
    const serial = this.#serial;
    this.#busy = true;
    try {
      const raw = await this.#client.request(runtime.workspaceID, action, {
        commandID: crypto.randomUUID(),
        expectedHead: status.head,
        ...extra,
      });
      if (serial !== this.#serial || !this.#provider) return undefined;
      const next = factoryGitStatus(raw);
      this.gitResourceResolver.clearWorkspace(runtime.workspaceID);
      this.#headContentCache.clear();
      this.#provider.update(next, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
      for (const widget of this.editors.all) void this.#updateGutterDiff(widget);
      return next;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Git operation failed.";
      void this.messages.error(message);
      return undefined;
    } finally {
      this.#busy = false;
    }
  }

  #resourcePath(arg: unknown): string | undefined {
    const uri =
      arg && typeof arg === "object" && "sourceUri" in arg && arg.sourceUri instanceof URI
        ? arg.sourceUri
        : arg instanceof URI
          ? arg
          : undefined;
    if (!uri || uri.scheme !== workspaceScheme) return undefined;
    return uri.path.toString().replace(/^\/+/, "");
  }

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(KABIRO_SCM_COMMANDS.REFRESH, {
      execute: () => void this.#refresh(),
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.STAGE, {
      execute: (arg: unknown) => {
        const path = this.#resourcePath(arg);
        if (path) void this.#mutate("stage", { path });
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.STAGE_ALL, {
      execute: () => void this.#mutate("stage"),
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.UNSTAGE, {
      execute: (arg: unknown) => {
        const path = this.#resourcePath(arg);
        if (path) void this.#mutate("unstage", { path });
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.UNSTAGE_ALL, {
      execute: () => void this.#mutate("unstage"),
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.DISCARD, {
      execute: async (arg: unknown) => {
        const path = this.#resourcePath(arg);
        if (!path) return;
        const confirmed = window.confirm(`Discard all uncommitted changes in ${path}?`);
        if (!confirmed) return;
        await this.#mutate("discard", { path });
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.OPEN_FILE, {
      execute: async (arg: unknown) => {
        const path = this.#resourcePath(arg);
        const workspaceID = this.#provider?.workspaceID;
        if (!path || !workspaceID) return;
        await this.editors.open(buildWorkspaceUri(workspaceID, path), { mode: "activate" });
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.COMMIT, {
      execute: async () => {
        const input = this.#repository?.input;
        let message = input?.value.trim() ?? "";
        if (!message) {
          const prompted = await this.quickInput.input({
            prompt: "Enter a commit message",
            placeHolder: "Describe your changes",
          });
          if (!prompted?.trim()) return;
          message = prompted.trim();
        }
        const next = await this.#mutate("commit", { message }, { saveBuffers: true });
        if (next && input) input.value = "";
        if (next) void this.messages.info(`Committed ${next.head.slice(0, 7)}`);
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.FETCH, {
      execute: async () => {
        const next = await this.#mutate("fetch");
        if (next) void this.messages.info("Fetched latest remote changes.");
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.PULL, {
      execute: async () => {
        const next = await this.#mutate("pull", {}, { saveBuffers: true });
        if (next) void this.messages.info(`Pulled ${next.branch} (${next.head.slice(0, 7)}).`);
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.PUSH, {
      execute: async () => {
        const status = this.#provider?.status;
        if (!status) return;
        const isDefault = status.defaultBranch && status.branch === status.defaultBranch;
        if (isDefault) {
          const choice = await this.quickInput.showQuickPick(
            [
              {
                label: "$(git-branch-create) Create a new branch & push (Recommended)",
                id: "new-branch",
              },
              {
                label: `$(warning) Push directly to ${status.branch}`,
                id: "direct",
              },
            ],
            {
              placeholder: `You are on the default branch (${status.branch}). How would you like to push?`,
            },
          );
          if (!choice) return;
          if (choice.id === "new-branch") {
            const branchName = await this.quickInput.input({
              prompt: "New branch name",
              placeHolder: "feat/my-change",
            });
            if (!branchName?.trim()) return;
            const created = await this.#mutate("branch-create", {
              targetBranch: branchName.trim(),
            });
            if (!created) return;
            const pushed = await this.#mutate("push");
            if (pushed) void this.messages.info(`Pushed ${pushed.branch} to remote.`);
            return;
          }
          const pushed = await this.#mutate("push", { allowDefaultBranch: true });
          if (pushed) void this.messages.info(`Pushed ${pushed.branch} to remote.`);
          return;
        }
        const pushed = await this.#mutate("push");
        if (pushed) void this.messages.info(`Pushed ${pushed.branch} to remote.`);
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.CREATE_BRANCH, {
      execute: async () => {
        const branchName = await this.quickInput.input({
          prompt: "Create new branch from current HEAD",
          placeHolder: "feat/quick-experiment",
        });
        if (!branchName?.trim()) return;
        const next = await this.#mutate("branch-create", { targetBranch: branchName.trim() });
        if (next) void this.messages.info(`Switched to new branch ${next.branch}.`);
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.SWITCH_BRANCH, {
      execute: async () => {
        const status = this.#provider?.status;
        if (!status) return;
        const items = [
          { label: "$(git-branch-create) Create new branch…", id: "__create__" },
          ...(status.branches ?? []).map((name) => ({
            label: `${name === status.branch ? "$(check) " : "$(git-branch) "}${name}`,
            id: name,
          })),
        ];
        const picked = await this.quickInput.showQuickPick(items, {
          placeholder: `Current branch: ${status.branch}`,
        });
        if (!picked) return;
        if (picked.id === "__create__") {
          const branchName = await this.quickInput.input({
            prompt: "New branch name",
            placeHolder: "feat/quick-experiment",
          });
          if (!branchName?.trim()) return;
          const next = await this.#mutate("branch-create", { targetBranch: branchName.trim() });
          if (next) void this.messages.info(`Switched to new branch ${next.branch}.`);
          return;
        }
        if (picked.id === status.branch) return;
        const next = await this.#mutate(
          "branch-switch",
          { targetBranch: picked.id },
          { saveBuffers: true },
        );
        if (next) void this.messages.info(`Switched to branch ${next.branch}.`);
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.STASH_PUSH, {
      execute: async () => {
        const message = await this.quickInput.input({
          prompt: "Stash message (optional)",
          placeHolder: "Work in progress",
        });
        if (message === undefined) return;
        const next = await this.#mutate(
          "stash-push",
          { message: message.trim() || "Workspace stash" },
          { saveBuffers: true },
        );
        if (next) void this.messages.info("Changes stashed.");
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.STASH_POP, {
      execute: async () => {
        const next = await this.#mutate("stash-pop");
        if (next) void this.messages.info("Stash applied.");
      },
    });

    commands.registerCommand(KABIRO_SCM_COMMANDS.SUBMIT_TICKET, {
      execute: async () => {
        const runtime = readyRuntime(this.#runtime);
        const status = this.#provider?.status;
        if (!runtime || !status) return;
        await this.#saveWorkspaceBuffers(runtime.workspaceID);
        // If working tree has uncommitted edits, commit them cleanly first so submit is seamless.
        if (status.files.length > 0) {
          const inputMsg = this.#repository?.input.value.trim();
          const message =
            inputMsg ||
            (await this.quickInput.input({
              prompt: "Commit message before submitting for verification",
              value: "Update ticket changes",
            }));
          if (!message?.trim()) return;
          const committed = await this.#mutate("commit", { message: message.trim() });
          if (!committed) return;
          if (this.#repository?.input) this.#repository.input.value = "";
        }
        if (this.#origin && window.parent !== window) {
          window.parent.postMessage(
            {
              type: "factory:submit-ticket",
              workspaceID: runtime.workspaceID,
            },
            this.#origin,
          );
          void this.messages.info("Submitting ticket changes for verification…");
        }
      },
    });
  }

  registerMenus(menus: MenuModelRegistry): void {
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.OPEN_FILE.id,
      when: "scmProvider == factory-git",
      order: "1",
    });
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.DISCARD.id,
      when: "scmProvider == factory-git && scmResourceGroup == working",
      order: "2",
    });
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.STAGE.id,
      when: "scmProvider == factory-git && scmResourceGroup == working",
      order: "3",
    });
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.UNSTAGE.id,
      when: "scmProvider == factory-git && scmResourceGroup == staged",
      order: "3",
    });
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_GROUP_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.STAGE_ALL.id,
      when: "scmProvider == factory-git && scmResourceGroup == working",
      order: "1",
    });
    menus.registerMenuAction(ScmTreeWidget.RESOURCE_GROUP_INLINE_MENU, {
      commandId: KABIRO_SCM_COMMANDS.UNSTAGE_ALL.id,
      when: "scmProvider == factory-git && scmResourceGroup == staged",
      order: "1",
    });
  }
}
