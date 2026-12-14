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
  KabiroGitClient,
  type KabiroGitFile,
  type KabiroGitStatus,
  kabiroGitStatus,
} from "./kabiro-git-client";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import {
  type KabiroRuntimeState,
  kabiroRuntimeContext,
  readyRuntime,
} from "./kabiro-runtime-context";
import { workspaceScheme } from "./kabiro-workspace-files";
import { kabiroWriteContext } from "./kabiro-write-context";

export const kabiroGitScheme = "kabiro-git";

const scmCommand = (id: string, label: string, icon: string) => ({
  id: `kabiro.scm.${id}`,
  label,
  iconClass: codicon(icon),
});

export const KABIRO_SCM_COMMANDS = {
  REFRESH: scmCommand("refresh", "Refresh Git Status", "refresh"),
  COMMIT: scmCommand("commit", "Commit", "check"),
  STAGE: scmCommand("stage", "Stage Changes", "add"),
  STAGE_ALL: scmCommand("stageAll", "Stage All Changes", "add"),
  UNSTAGE: scmCommand("unstage", "Unstage Changes", "remove"),
  UNSTAGE_ALL: scmCommand("unstageAll", "Unstage All Changes", "remove"),
  DISCARD: scmCommand("discard", "Discard Changes", "discard"),
  OPEN_FILE: scmCommand("openFile", "Open File", "go-to-file"),
  FETCH: scmCommand("fetch", "Fetch", "cloud-download"),
  PULL: scmCommand("pull", "Pull", "repo-pull"),
  PUSH: scmCommand("push", "Push", "cloud-upload"),
  SWITCH_BRANCH: scmCommand("switchBranch", "Switch Branch…", "git-branch"),
  CREATE_BRANCH: scmCommand("createBranch", "New Branch…", "git-branch-create"),
  STASH_PUSH: scmCommand("stashPush", "Stash Changes", "archive"),
  STASH_POP: scmCommand("stashPop", "Pop Stash", "inbox"),
  SUBMIT_TICKET: scmCommand("submitTicket", "Submit & Verify", "rocket"),
} as const;

const dec = (
  letter: string,
  tooltip: string,
  token: string,
  strikeThrough?: boolean,
): ScmResourceDecorations => ({
  letter,
  tooltip,
  ...(strikeThrough ? { strikeThrough } : {}),
  color: `var(--theia-gitDecoration-${token}ResourceForeground)`,
});

const GIT_DECORATIONS: Record<string, ScmResourceDecorations> = {
  A: dec("A", "Added", "added"),
  D: dec("D", "Deleted", "deleted", true),
  R: dec("R", "Renamed", "renamed"),
  "?": dec("U", "Untracked", "untracked"),
  M: dec("M", "Modified", "modified"),
};

const buildGitUri = (workspaceID: string, path: string, ref: string): URI =>
  new URI(`${kabiroGitScheme}://${workspaceID}/`)
    .resolve(path)
    .withQuery(`ref=${encodeURIComponent(ref)}`);

const buildWorkspaceUri = (workspaceID: string, path: string): URI =>
  new URI(`${workspaceScheme}://${workspaceID}/`).resolve(path);

@injectable()
export class KabiroGitResourceResolver implements ResourceResolver {
  readonly #client = new KabiroGitClient();
  readonly #cache = new Map<string, string>();

  clearWorkspace(workspaceID: string) {
    const prefix = `${kabiroGitScheme}://${workspaceID}/`;
    for (const key of this.#cache.keys()) if (key.startsWith(prefix)) this.#cache.delete(key);
  }

  async readContent(workspaceID: string, path: string, ref: string): Promise<string> {
    if (ref === "EMPTY") return "";
    const key = buildGitUri(workspaceID, path, ref).toString();
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    const result = await this.#client.show(workspaceID, path, ref);
    const text = result.exists ? result.content : "";
    this.#cache.set(key, text);
    return text;
  }

  async resolve(uri: URI): Promise<Resource> {
    if (uri.scheme !== kabiroGitScheme) throw new Error("Not a Kabiro Git resource");
    const path = uri.path.toString().replace(/^\/+/, "");
    const ref = new URLSearchParams(uri.query).get("ref") || "HEAD";
    const read = () => this.readContent(uri.authority, path, ref);
    return {
      uri,
      dispose() {},
      readContents: read,
      readStream: async () => {
        const bytes = new TextEncoder().encode(await read());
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

class KabiroScmResourceGroup implements ScmResourceGroup {
  resources: ScmResource[] = [];
  constructor(
    readonly id: string,
    readonly label: string,
    readonly contextValue: string,
    readonly provider: ScmProvider,
    readonly hideWhenEmpty = false,
  ) {}
  dispose(): void {}
}

class KabiroScmHistoryProvider implements ScmHistoryProvider {
  readonly #onDidChangeCurrent = new Emitter<void>();
  readonly onDidChangeCurrentHistoryItemRefs = this.#onDidChangeCurrent.event;
  readonly #onDidChangeRefs = new Emitter<{
    readonly added: readonly ScmHistoryItemRef[];
    readonly removed: readonly ScmHistoryItemRef[];
    readonly modified: readonly ScmHistoryItemRef[];
  }>();
  readonly onDidChangeHistoryItemRefs = this.#onDidChangeRefs.event;
  #status: KabiroGitStatus | undefined;

  update(status: KabiroGitStatus | undefined) {
    this.#status = status;
    this.#onDidChangeCurrent.fire();
  }
  get currentHistoryItemRef(): ScmHistoryItemRef | undefined {
    return this.#status?.branch
      ? {
          id: `refs/heads/${this.#status.branch}`,
          name: this.#status.branch,
          revision: this.#status.head,
          icon: codicon("git-branch"),
        }
      : undefined;
  }
  async provideHistoryItemRefs(): Promise<ScmHistoryItemRef[]> {
    return (this.#status?.branches ?? []).map((name) => ({
      id: `refs/heads/${name}`,
      name,
      icon: codicon("git-branch"),
    }));
  }
  async provideHistoryItems(): Promise<ScmHistoryItem[]> {
    const commits = this.#status?.commits ?? [];
    return commits.map((c, i) => ({
      id: c.sha,
      displayId: c.sha.slice(0, 7),
      parentIds: commits[i + 1] ? [commits[i + 1].sha] : [],
      subject: c.subject,
      author: c.author,
      tooltip: `${c.subject}\n${c.author} · ${c.relativeDate}`,
    }));
  }
  async provideHistoryItemChanges(): Promise<ScmHistoryItemChange[]> {
    return [];
  }
  async resolveHistoryItem(id: string): Promise<ScmHistoryItem | undefined> {
    return (await this.provideHistoryItems()).find((item) => item.id === id);
  }
  async resolveHistoryItemRefsCommonAncestor(): Promise<string | undefined> {
    return this.#status?.baseSha;
  }
  dispose() {
    this.#onDidChangeCurrent.dispose();
    this.#onDidChangeRefs.dispose();
  }
}

export class KabiroScmProvider implements ScmProvider {
  readonly id = "kabiro-git";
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

  readonly #stagedGroup = new KabiroScmResourceGroup(
    "staged",
    "Staged Changes",
    "staged",
    this,
    true,
  );
  readonly #workingGroup = new KabiroScmResourceGroup("working", "Changes", "working", this, false);
  readonly #baseGroup = new KabiroScmResourceGroup(
    "ticket-base",
    "Ticket Changes vs. Base",
    "ticket-base",
    this,
    true,
  );
  readonly historyProvider = new KabiroScmHistoryProvider();
  #status: KabiroGitStatus | undefined;
  #kind: "personal" | "ticket";

  constructor(
    readonly workspaceID: string,
    kind: "personal" | "ticket",
    private readonly openDiff: (
      file: KabiroGitFile,
      group: "staged" | "working" | "ticket-base",
    ) => Promise<void>,
  ) {
    this.#kind = kind;
  }

  get label() {
    return this.#kind === "ticket" ? "Ticket Git" : "Git";
  }
  get rootUri() {
    return `${workspaceScheme}://${this.workspaceID}/`;
  }
  get providerContextValue() {
    return this.#kind;
  }
  get acceptInputCommand(): ScmCommand {
    return { command: KABIRO_SCM_COMMANDS.COMMIT.id, title: "Commit" };
  }
  get groups(): ScmResourceGroup[] {
    return this.#kind === "ticket"
      ? [this.#stagedGroup, this.#workingGroup, this.#baseGroup]
      : [this.#stagedGroup, this.#workingGroup];
  }
  get status() {
    return this.#status;
  }
  get statusBarCommands(): ScmCommand[] {
    const branch = this.#status?.branch || "Detached HEAD";
    const dirtyCount = this.#status?.files.length ?? 0;
    const personal = this.#kind === "personal";
    return [
      {
        title: `$(git-branch) ${branch}${dirtyCount > 0 ? `* (${dirtyCount})` : ""}`,
        tooltip: personal ? "Switch or create a branch" : "Ticket branch (managed by Kabiro)",
        command: (personal ? KABIRO_SCM_COMMANDS.SWITCH_BRANCH : KABIRO_SCM_COMMANDS.REFRESH).id,
      },
    ];
  }

  get actionButton(): ScmActionButton | undefined {
    const dirty = (this.#status?.files.length ?? 0) > 0;
    const C = KABIRO_SCM_COMMANDS;
    const btn = (cmd: { id: string }, title: string): ScmCommand => ({ command: cmd.id, title });
    const stashGroup = [
      btn(C.STASH_PUSH, "Stash Changes"),
      ...((this.#status?.stashes?.length ?? 0) > 0 ? [btn(C.STASH_POP, "Pop Stash")] : []),
      btn(C.REFRESH, "Refresh"),
    ];
    if (this.#kind === "ticket") {
      return {
        enabled: Boolean(this.#status),
        command: {
          command: C.SUBMIT_TICKET.id,
          title: dirty ? "$(rocket) Commit & Submit" : "$(rocket) Submit & Verify",
          tooltip: "Submit ticket changes for verification and review",
        },
        secondaryCommands: [
          [
            btn(C.COMMIT, "Commit Locally"),
            btn(C.STAGE_ALL, "Stage All Changes"),
            btn(C.UNSTAGE_ALL, "Unstage All Changes"),
          ],
          stashGroup,
        ],
      };
    }
    return {
      enabled: Boolean(this.#status),
      command: dirty
        ? {
            command: C.COMMIT.id,
            title: "$(check) Commit",
            tooltip: "Commit staged (or all) changes",
          }
        : {
            command: C.PUSH.id,
            title: "$(cloud-upload) Push",
            tooltip: `Push ${this.#status?.branch ?? "branch"} to remote`,
          },
      secondaryCommands: [
        [btn(C.COMMIT, "Commit"), btn(C.PUSH, "Push"), btn(C.PULL, "Pull"), btn(C.FETCH, "Fetch")],
        [btn(C.CREATE_BRANCH, "New Branch…"), btn(C.SWITCH_BRANCH, "Switch Branch…")],
        stashGroup,
      ],
    };
  }

  update(status: KabiroGitStatus | undefined, kind: "personal" | "ticket") {
    this.#status = status;
    this.#kind = kind;
    const makeResource = (
      file: KabiroGitFile,
      group: KabiroScmResourceGroup,
      code: string,
      diffKind: "staged" | "working" | "ticket-base",
    ): ScmResource => ({
      sourceUri: buildWorkspaceUri(this.workspaceID, file.path),
      group,
      decorations: GIT_DECORATIONS[code.trim()[0] ?? "M"] ?? GIT_DECORATIONS.M,
      open: () => this.openDiff(file, diffKind),
    });

    const staged: ScmResource[] = [];
    const working: ScmResource[] = [];
    for (const file of status?.files ?? []) {
      const [x = " ", y = " "] = file.status;
      if (x !== " " && x !== "?") staged.push(makeResource(file, this.#stagedGroup, x, "staged"));
      if (y !== " " || file.status === "??")
        working.push(
          makeResource(file, this.#workingGroup, file.status === "??" ? "?" : y, "working"),
        );
    }

    this.#stagedGroup.resources = staged;
    this.#workingGroup.resources = working;
    this.#baseGroup.resources = (status?.baseFiles ?? []).map((f) =>
      makeResource(f, this.#baseGroup, f.status, "ticket-base"),
    );
    this.historyProvider.update(status);
    this.#onDidChangeResources.fire();
    this.#onDidChangeStatusBarCommands.fire(this.statusBarCommands);
    this.#onDidChangeActionButton.fire(this.actionButton);
    this.#onDidChange.fire();
  }

  dispose(): void {
    for (const d of [
      this.historyProvider,
      this.#onDidChange,
      this.#onDidChangeResources,
      this.#onDidChangeStatusBarCommands,
      this.#onDidChangeCommitTemplate,
      this.#onDidChangeActionButton,
    ])
      d.dispose();
  }
}

type GitAction =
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
  | "stash-pop";

@injectable()
export class KabiroScmContribution
  implements FrontendApplicationContribution, CommandContribution, MenuContribution
{
  readonly #client = new KabiroGitClient();
  readonly #diffComputer = new DiffComputer();
  readonly #toDispose = new DisposableCollection();
  #runtime: KabiroRuntimeState | undefined;
  #provider: KabiroScmProvider | undefined;
  #repository: ScmRepository | undefined;
  #origin: string | undefined;
  #busy = false;
  #serial = 0;
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    @inject(ScmService) private readonly scmService: ScmService,
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(OpenerService) private readonly openerService: OpenerService,
    @inject(QuickInputService) private readonly quickInput: QuickInputService,
    @inject(MessageService) private readonly messages: MessageService,
    @inject(DirtyDiffDecorator) private readonly dirtyDiffDecorator: DirtyDiffDecorator,
    @inject(KabiroGitResourceResolver)
    private readonly gitResourceResolver: KabiroGitResourceResolver,
  ) {}

  async onDidInitializeLayout(): Promise<void> {
    this.#origin = await authorizedKabiroOrigin(window.location.href, document.referrer);
    this.#toDispose.push(
      kabiroRuntimeContext.subscribe((state) => {
        const prevID = this.#runtime?.workspaceID;
        this.#runtime = state;
        if (state?.workspaceID !== prevID) {
          this.#serial++;
          if (prevID) this.gitResourceResolver.clearWorkspace(prevID);
          this.#detachProvider();
        }
        if (state?.state === "ready" && state.workspaceID) {
          if (this.#provider?.workspaceID !== state.workspaceID)
            this.#attachProvider(
              state.workspaceID,
              state.kind === "ticket" ? "ticket" : "personal",
            );
          void this.#refresh();
        }
      }),
    );
    for (const widget of this.editors.all) this.#watchEditor(widget);
    this.#toDispose.pushAll([
      this.editors.onCreated((widget) => this.#watchEditor(widget)),
      this.editors.onActiveEditorChanged((widget) => {
        this.#postActiveFile(widget);
        if (widget) void this.#updateGutterDiff(widget);
      }),
    ]);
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
    const isWs = uri?.scheme === workspaceScheme;
    window.parent.postMessage(
      {
        type: "kabiro:active-file",
        workspaceID: isWs ? uri.authority : this.#runtime?.workspaceID,
        path: (isWs ? uri.path.toString().replace(/^\/+/, "") : undefined) || undefined,
      },
      this.#origin,
    );
  }

  #watchEditor(widget: EditorWidget) {
    if (widget.editor.uri.scheme !== workspaceScheme) return;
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
    const path = uri.path.toString().replace(/^\/+/, "");
    if (!path || this.#runtime?.workspaceID !== uri.authority || this.#runtime.state !== "ready")
      return;
    try {
      const head = await this.gitResourceResolver.readContent(uri.authority, path, "HEAD");
      const diff = this.#diffComputer.computeDirtyDiff(
        ContentLines.arrayLike(ContentLines.fromString(head)),
        ContentLines.arrayLike(ContentLines.fromTextEditorDocument(widget.editor.document)),
      );
      this.dirtyDiffDecorator.applyDecorations({
        editor: widget.editor,
        changes: diff.changes,
        previousRevisionUri: buildGitUri(uri.authority, path, "HEAD"),
      });
    } catch {
      /* Non-fatal until Git status is ready. */
    }
  }

  #attachProvider(workspaceID: string, kind: "personal" | "ticket") {
    this.#detachProvider();
    this.#provider = new KabiroScmProvider(workspaceID, kind, (file, group) =>
      this.#openResourceDiff(workspaceID, file, group),
    );
    this.#repository = this.scmService.registerScmProvider(this.#provider, {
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
    file: KabiroGitFile,
    group: "staged" | "working" | "ticket-base",
  ) {
    const fileUri = buildWorkspaceUri(workspaceID, file.path);
    if (group === "working" && file.status === "??") {
      await this.editors.open(fileUri, { mode: "activate" });
      return;
    }
    const [leftRef, rightUri, suffix]: [string, URI, string] =
      group === "ticket-base"
        ? ["BASE", buildGitUri(workspaceID, file.path, "HEAD"), "Ticket vs. Base"]
        : group === "staged"
          ? ["HEAD", buildGitUri(workspaceID, file.path, ":0:"), "Staged"]
          : ["HEAD", fileUri, "Working Tree"];
    const diffUri = DiffUris.encode(
      buildGitUri(workspaceID, file.path, leftRef),
      rightUri,
      `${file.path} (${suffix})`,
    );
    try {
      await (await this.openerService.getOpener(diffUri)).open(diffUri);
    } catch {
      await this.editors.open(fileUri, { mode: "activate" });
    }
  }

  async #saveWorkspaceBuffers(workspaceID: string) {
    await Promise.all(
      this.editors.all
        .filter(
          (w) =>
            w.editor.uri.scheme === workspaceScheme &&
            w.editor.uri.authority === workspaceID &&
            w.saveable.dirty,
        )
        .map((w) => w.saveable.save()),
    );
  }

  #applyStatus(workspaceID: string, raw: unknown): KabiroGitStatus {
    const next = kabiroGitStatus(raw);
    this.gitResourceResolver.clearWorkspace(workspaceID);
    this.#provider?.update(next, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
    for (const widget of this.editors.all) void this.#updateGutterDiff(widget);
    return next;
  }

  async #refresh() {
    const runtime = readyRuntime(this.#runtime);
    if (!runtime || !this.#provider || this.#busy) return;
    const serial = this.#serial;
    try {
      const raw = await this.#client.request(runtime.workspaceID, "status");
      if (serial === this.#serial && this.#provider) this.#applyStatus(runtime.workspaceID, raw);
    } catch {
      /* Transient reconnects will re-sync on next runtime update or manual refresh. */
    }
  }

  async #mutate(
    action: GitAction,
    extra: Record<string, unknown> = {},
    options: { saveBuffers?: boolean } = {},
  ): Promise<KabiroGitStatus | undefined> {
    const runtime = readyRuntime(this.#runtime);
    const status = this.#provider?.status;
    if (!runtime || !status || this.#busy) return undefined;
    if (!kabiroWriteContext.allows(runtime.workspaceID)) {
      void this.messages.warn(
        kabiroWriteContext.agentActiveFor(runtime.workspaceID)
          ? "The coding agent is currently editing. Wait for it to finish before making Git changes."
          : "Editing access is required for Git changes.",
      );
      return undefined;
    }
    if (options.saveBuffers) await this.#saveWorkspaceBuffers(runtime.workspaceID);
    const serial = this.#serial;
    this.#busy = true;
    try {
      const raw = await this.#client.request(runtime.workspaceID, action, {
        commandID: crypto.randomUUID(),
        expectedHead: status.head,
        ...extra,
      });
      return serial === this.#serial && this.#provider
        ? this.#applyStatus(runtime.workspaceID, raw)
        : undefined;
    } catch (cause) {
      void this.messages.error(cause instanceof Error ? cause.message : "Git operation failed.");
      return undefined;
    } finally {
      this.#busy = false;
    }
  }

  async #promptCreateBranch(prompt: string, placeHolder: string) {
    const name = (await this.quickInput.input({ prompt, placeHolder }))?.trim();
    return name ? this.#mutate("branch-create", { targetBranch: name }) : undefined;
  }

  async #pushAndNotify(extra: Record<string, unknown> = {}) {
    const pushed = await this.#mutate("push", extra);
    if (pushed) void this.messages.info(`Pushed ${pushed.branch} to remote.`);
  }

  #resourcePath(arg: unknown): string | undefined {
    const uri =
      arg && typeof arg === "object" && "sourceUri" in arg && arg.sourceUri instanceof URI
        ? arg.sourceUri
        : arg instanceof URI
          ? arg
          : undefined;
    return uri?.scheme === workspaceScheme ? uri.path.toString().replace(/^\/+/, "") : undefined;
  }

  registerCommands(commands: CommandRegistry): void {
    const C = KABIRO_SCM_COMMANDS;
    const reg = (cmd: (typeof C)[keyof typeof C], execute: (...args: unknown[]) => unknown) =>
      commands.registerCommand(cmd, { execute });
    const regPath = (cmd: (typeof C)[keyof typeof C], fn: (path: string) => unknown) =>
      reg(cmd, (arg) => {
        const path = this.#resourcePath(arg);
        return path ? fn(path) : undefined;
      });
    const notify = async (
      action: GitAction,
      msg: (s: KabiroGitStatus) => string,
      opts?: { saveBuffers?: boolean },
    ) => {
      const next = await this.#mutate(action, {}, opts);
      if (next) void this.messages.info(msg(next));
    };

    reg(C.REFRESH, () => void this.#refresh());
    regPath(C.STAGE, (path) => void this.#mutate("stage", { path }));
    reg(C.STAGE_ALL, () => void this.#mutate("stage"));
    regPath(C.UNSTAGE, (path) => void this.#mutate("unstage", { path }));
    reg(C.UNSTAGE_ALL, () => void this.#mutate("unstage"));
    regPath(C.DISCARD, async (path) => {
      if (window.confirm(`Discard all uncommitted changes in ${path}?`))
        await this.#mutate("discard", { path });
    });
    regPath(C.OPEN_FILE, async (path) => {
      if (this.#provider?.workspaceID)
        await this.editors.open(buildWorkspaceUri(this.#provider.workspaceID, path), {
          mode: "activate",
        });
    });
    reg(C.COMMIT, async () => {
      const input = this.#repository?.input;
      const message =
        input?.value.trim() ||
        (
          await this.quickInput.input({
            prompt: "Enter a commit message",
            placeHolder: "Describe your changes",
          })
        )?.trim();
      if (!message) return;
      const next = await this.#mutate("commit", { message }, { saveBuffers: true });
      if (next) {
        if (input) input.value = "";
        void this.messages.info(`Committed ${next.head.slice(0, 7)}`);
      }
    });
    reg(C.FETCH, () => notify("fetch", () => "Fetched latest remote changes."));
    reg(C.PULL, () =>
      notify("pull", (s) => `Pulled ${s.branch} (${s.head.slice(0, 7)}).`, { saveBuffers: true }),
    );
    reg(C.STASH_POP, () => notify("stash-pop", () => "Stash applied."));
    reg(C.PUSH, async () => {
      const status = this.#provider?.status;
      if (!status) return;
      if (status.defaultBranch && status.branch === status.defaultBranch) {
        const choice = await this.quickInput.showQuickPick(
          [
            {
              label: "$(git-branch-create) Create a new branch & push (Recommended)",
              id: "new-branch",
            },
            { label: `$(warning) Push directly to ${status.branch}`, id: "direct" },
          ],
          {
            placeholder: `You are on the default branch (${status.branch}). How would you like to push?`,
          },
        );
        if (!choice) return;
        if (choice.id === "new-branch") {
          if (await this.#promptCreateBranch("New branch name", "feat/my-change"))
            await this.#pushAndNotify();
          return;
        }
        return this.#pushAndNotify({ allowDefaultBranch: true });
      }
      await this.#pushAndNotify();
    });
    reg(C.CREATE_BRANCH, async () => {
      const next = await this.#promptCreateBranch(
        "Create new branch from current HEAD",
        "feat/quick-experiment",
      );
      if (next) void this.messages.info(`Switched to new branch ${next.branch}.`);
    });
    reg(C.SWITCH_BRANCH, async () => {
      const status = this.#provider?.status;
      if (!status) return;
      const picked = await this.quickInput.showQuickPick(
        [
          { label: "$(git-branch-create) Create new branch…", id: "__create__" },
          ...(status.branches ?? []).map((name) => ({
            label: `${name === status.branch ? "$(check) " : "$(git-branch) "}${name}`,
            id: name,
          })),
        ],
        { placeholder: `Current branch: ${status.branch}` },
      );
      if (!picked || picked.id === status.branch) return;
      const creating = picked.id === "__create__";
      const next = creating
        ? await this.#promptCreateBranch("New branch name", "feat/quick-experiment")
        : await this.#mutate("branch-switch", { targetBranch: picked.id }, { saveBuffers: true });
      if (next)
        void this.messages.info(`Switched to ${creating ? "new " : ""}branch ${next.branch}.`);
    });
    reg(C.STASH_PUSH, async () => {
      const message = await this.quickInput.input({
        prompt: "Stash message (optional)",
        placeHolder: "Work in progress",
      });
      if (message === undefined) return;
      if (
        await this.#mutate(
          "stash-push",
          { message: message.trim() || "Workspace stash" },
          { saveBuffers: true },
        )
      )
        void this.messages.info("Changes stashed.");
    });
    reg(C.SUBMIT_TICKET, async () => {
      const runtime = readyRuntime(this.#runtime);
      const status = this.#provider?.status;
      if (!runtime || !status) return;
      await this.#saveWorkspaceBuffers(runtime.workspaceID);
      if (status.files.length > 0) {
        const message =
          this.#repository?.input.value.trim() ||
          (
            await this.quickInput.input({
              prompt: "Commit message before submitting for verification",
              value: "Update ticket changes",
            })
          )?.trim();
        if (!message || !(await this.#mutate("commit", { message }))) return;
        if (this.#repository?.input) this.#repository.input.value = "";
      }
      if (this.#origin && window.parent !== window) {
        window.parent.postMessage(
          { type: "kabiro:submit-ticket", workspaceID: runtime.workspaceID },
          this.#origin,
        );
        void this.messages.info("Submitting ticket changes for verification…");
      }
    });
  }

  registerMenus(menus: MenuModelRegistry): void {
    const C = KABIRO_SCM_COMMANDS;
    const inline = ScmTreeWidget.RESOURCE_INLINE_MENU;
    const group = ScmTreeWidget.RESOURCE_GROUP_INLINE_MENU;
    const p = "scmProvider == kabiro-git";
    for (const [path, commandId, when, order] of [
      [inline, C.OPEN_FILE.id, p, "1"],
      [inline, C.DISCARD.id, `${p} && scmResourceGroup == working`, "2"],
      [inline, C.STAGE.id, `${p} && scmResourceGroup == working`, "3"],
      [inline, C.UNSTAGE.id, `${p} && scmResourceGroup == staged`, "3"],
      [group, C.STAGE_ALL.id, `${p} && scmResourceGroup == working`, "1"],
      [group, C.UNSTAGE_ALL.id, `${p} && scmResourceGroup == staged`, "1"],
    ] as const)
      menus.registerMenuAction(path, { commandId, when, order });
  }
}
