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
  Event,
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

const scmCmd = (id: string, label: string, icon: string) => ({
  id: `kabiro.scm.${id}`,
  label,
  iconClass: codicon(icon),
});

const SCM = {
  REFRESH: scmCmd("refresh", "Refresh Git Status", "refresh"),
  COMMIT: scmCmd("commit", "Commit", "check"),
  STAGE: scmCmd("stage", "Stage Changes", "add"),
  STAGE_ALL: scmCmd("stageAll", "Stage All Changes", "add"),
  UNSTAGE: scmCmd("unstage", "Unstage Changes", "remove"),
  UNSTAGE_ALL: scmCmd("unstageAll", "Unstage All Changes", "remove"),
  DISCARD: scmCmd("discard", "Discard Changes", "discard"),
  OPEN_FILE: scmCmd("openFile", "Open File", "go-to-file"),
  FETCH: scmCmd("fetch", "Fetch", "cloud-download"),
  PULL: scmCmd("pull", "Pull", "repo-pull"),
  PUSH: scmCmd("push", "Push", "cloud-upload"),
  SWITCH_BRANCH: scmCmd("switchBranch", "Switch Branch…", "git-branch"),
  CREATE_BRANCH: scmCmd("createBranch", "New Branch…", "git-branch-create"),
  STASH_PUSH: scmCmd("stashPush", "Stash Changes", "archive"),
  STASH_POP: scmCmd("stashPop", "Pop Stash", "inbox"),
  SUBMIT_TICKET: scmCmd("submitTicket", "Submit & Verify", "rocket"),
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

const gitUri = (ws: string, path: string, ref: string) =>
  new URI(`${kabiroGitScheme}://${ws}/`).resolve(path).withQuery(`ref=${encodeURIComponent(ref)}`);
const wsUri = (ws: string, path: string) => new URI(`${workspaceScheme}://${ws}/`).resolve(path);
const stripSlash = (uri: URI) => uri.path.toString().replace(/^\/+/, "");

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
    const key = gitUri(workspaceID, path, ref).toString();
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    const res = await this.#client.show(workspaceID, path, ref);
    const text = res.exists ? res.content : "";
    this.#cache.set(key, text);
    return text;
  }

  async resolve(uri: URI): Promise<Resource> {
    if (uri.scheme !== kabiroGitScheme) throw new Error("Not a Kabiro Git resource");
    const read = () =>
      this.readContent(
        uri.authority,
        stripSlash(uri),
        new URLSearchParams(uri.query).get("ref") || "HEAD",
      );
    return {
      uri,
      dispose() {},
      readContents: read,
      readStream: async () => {
        const bytes = new TextEncoder().encode(await read());
        return {
          on: (event: string, fn: (arg?: unknown) => void) => {
            if (event === "data") queueMicrotask(() => fn(bytes));
            if (event === "end") queueMicrotask(() => fn());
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
  readonly #onCurrent = new Emitter<void>();
  readonly onDidChangeCurrentHistoryItemRefs = this.#onCurrent.event;
  readonly onDidChangeHistoryItemRefs = Event.None;
  #status: KabiroGitStatus | undefined;

  update(status: KabiroGitStatus | undefined) {
    this.#status = status;
    this.#onCurrent.fire();
  }
  get currentHistoryItemRef(): ScmHistoryItemRef | undefined {
    const s = this.#status;
    return s?.branch
      ? {
          id: `refs/heads/${s.branch}`,
          name: s.branch,
          revision: s.head,
          icon: codicon("git-branch"),
        }
      : undefined;
  }
  provideHistoryItemRefs = async (): Promise<ScmHistoryItemRef[]> =>
    (this.#status?.branches ?? []).map((name) => ({
      id: `refs/heads/${name}`,
      name,
      icon: codicon("git-branch"),
    }));
  provideHistoryItems = async (): Promise<ScmHistoryItem[]> => {
    const commits = this.#status?.commits ?? [];
    return commits.map((c, i) => ({
      id: c.sha,
      displayId: c.sha.slice(0, 7),
      parentIds: commits[i + 1] ? [commits[i + 1].sha] : [],
      subject: c.subject,
      author: c.author,
      tooltip: `${c.subject}\n${c.author} · ${c.relativeDate}`,
    }));
  };
  provideHistoryItemChanges = async (): Promise<ScmHistoryItemChange[]> => [];
  resolveHistoryItem = async (id: string) =>
    (await this.provideHistoryItems()).find((i) => i.id === id);
  resolveHistoryItemRefsCommonAncestor = async () => this.#status?.baseSha;
  dispose() {
    this.#onCurrent.dispose();
  }
}

class KabiroScmProvider implements ScmProvider {
  readonly id = "kabiro-git";
  readonly #onDidChange = new Emitter<void>();
  readonly onDidChange = this.#onDidChange.event;
  readonly #onDidChangeResources = new Emitter<void>();
  readonly onDidChangeResources = this.#onDidChangeResources.event;
  readonly #onDidChangeStatusBar = new Emitter<ScmCommand[] | undefined>();
  readonly onDidChangeStatusBarCommands = this.#onDidChangeStatusBar.event;
  readonly onDidChangeCommitTemplate = Event.None;
  readonly #onDidChangeAction = new Emitter<ScmActionButton | undefined>();
  readonly onDidChangeActionButton = this.#onDidChangeAction.event;

  readonly #staged = new KabiroScmResourceGroup("staged", "Staged Changes", "staged", this, true);
  readonly #working = new KabiroScmResourceGroup("working", "Changes", "working", this, false);
  readonly #base = new KabiroScmResourceGroup(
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
    return { command: SCM.COMMIT.id, title: "Commit" };
  }
  get groups(): ScmResourceGroup[] {
    return this.#kind === "ticket"
      ? [this.#staged, this.#working, this.#base]
      : [this.#staged, this.#working];
  }
  get status() {
    return this.#status;
  }
  get statusBarCommands(): ScmCommand[] {
    const branch = this.#status?.branch || "Detached HEAD";
    const dirty = this.#status?.files.length ?? 0;
    const personal = this.#kind === "personal";
    return [
      {
        title: `$(git-branch) ${branch}${dirty > 0 ? `* (${dirty})` : ""}`,
        tooltip: personal ? "Switch or create a branch" : "Ticket branch (managed by Kabiro)",
        command: (personal ? SCM.SWITCH_BRANCH : SCM.REFRESH).id,
      },
    ];
  }
  get actionButton(): ScmActionButton | undefined {
    const dirty = (this.#status?.files.length ?? 0) > 0;
    const btn = (cmd: { id: string }, title: string): ScmCommand => ({ command: cmd.id, title });
    const stash = [
      btn(SCM.STASH_PUSH, "Stash Changes"),
      ...((this.#status?.stashes?.length ?? 0) > 0 ? [btn(SCM.STASH_POP, "Pop Stash")] : []),
      btn(SCM.REFRESH, "Refresh"),
    ];
    return this.#kind === "ticket"
      ? {
          enabled: Boolean(this.#status),
          command: {
            command: SCM.SUBMIT_TICKET.id,
            title: dirty ? "$(rocket) Commit & Submit" : "$(rocket) Submit & Verify",
            tooltip: "Submit ticket changes for verification and review",
          },
          secondaryCommands: [
            [
              btn(SCM.COMMIT, "Commit Locally"),
              btn(SCM.STAGE_ALL, "Stage All Changes"),
              btn(SCM.UNSTAGE_ALL, "Unstage All Changes"),
            ],
            stash,
          ],
        }
      : {
          enabled: Boolean(this.#status),
          command: dirty
            ? {
                command: SCM.COMMIT.id,
                title: "$(check) Commit",
                tooltip: "Commit staged (or all) changes",
              }
            : {
                command: SCM.PUSH.id,
                title: "$(cloud-upload) Push",
                tooltip: `Push ${this.#status?.branch ?? "branch"} to remote`,
              },
          secondaryCommands: [
            [
              btn(SCM.COMMIT, "Commit"),
              btn(SCM.PUSH, "Push"),
              btn(SCM.PULL, "Pull"),
              btn(SCM.FETCH, "Fetch"),
            ],
            [btn(SCM.CREATE_BRANCH, "New Branch…"), btn(SCM.SWITCH_BRANCH, "Switch Branch…")],
            stash,
          ],
        };
  }

  update(status: KabiroGitStatus | undefined, kind: "personal" | "ticket") {
    this.#status = status;
    this.#kind = kind;
    const res = (
      file: KabiroGitFile,
      group: KabiroScmResourceGroup,
      code: string,
      diff: "staged" | "working" | "ticket-base",
    ): ScmResource => ({
      sourceUri: wsUri(this.workspaceID, file.path),
      group,
      decorations: GIT_DECORATIONS[code.trim()[0] ?? "M"] ?? GIT_DECORATIONS.M,
      open: () => this.openDiff(file, diff),
    });
    const staged: ScmResource[] = [];
    const working: ScmResource[] = [];
    for (const f of status?.files ?? []) {
      const [x = " ", y = " "] = f.status;
      if (x !== " " && x !== "?") staged.push(res(f, this.#staged, x, "staged"));
      if (y !== " " || f.status === "??")
        working.push(res(f, this.#working, f.status === "??" ? "?" : y, "working"));
    }
    this.#staged.resources = staged;
    this.#working.resources = working;
    this.#base.resources = (status?.baseFiles ?? []).map((f) =>
      res(f, this.#base, f.status, "ticket-base"),
    );
    this.historyProvider.update(status);
    this.#onDidChangeResources.fire();
    this.#onDidChangeStatusBar.fire(this.statusBarCommands);
    this.#onDidChangeAction.fire(this.actionButton);
    this.#onDidChange.fire();
  }

  dispose(): void {
    for (const d of [
      this.historyProvider,
      this.#onDidChange,
      this.#onDidChangeResources,
      this.#onDidChangeStatusBar,
      this.#onDidChangeAction,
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
        const prev = this.#runtime?.workspaceID;
        this.#runtime = state;
        if (state?.workspaceID !== prev) {
          this.#serial++;
          if (prev) this.gitResourceResolver.clearWorkspace(prev);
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
    for (const w of this.editors.all) this.#watchEditor(w);
    this.#toDispose.pushAll([
      this.editors.onCreated((w) => this.#watchEditor(w)),
      this.editors.onActiveEditorChanged((w) => {
        this.#postActiveFile(w);
        if (w) void this.#updateGutterDiff(w);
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

  #postActiveFile(w: EditorWidget | undefined) {
    if (!this.#origin || window.parent === window) return;
    const uri = w?.editor.uri;
    const isWs = uri?.scheme === workspaceScheme;
    window.parent.postMessage(
      {
        type: "kabiro:active-file",
        workspaceID: isWs ? uri.authority : this.#runtime?.workspaceID,
        path: (isWs ? stripSlash(uri) : undefined) || undefined,
      },
      this.#origin,
    );
  }

  #watchEditor(w: EditorWidget) {
    if (w.editor.uri.scheme !== workspaceScheme) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void this.#updateGutterDiff(w), 250);
    };
    const cSub = w.editor.onDocumentContentChanged(schedule);
    const dSub = w.saveable.onDirtyChanged(() => {
      if (!w.saveable.dirty) {
        this.#scheduleRefresh(200);
        schedule();
      }
    });
    w.onDispose(() => {
      if (timer) clearTimeout(timer);
      cSub.dispose();
      dSub.dispose();
    });
    void this.#updateGutterDiff(w);
  }

  async #updateGutterDiff(w: EditorWidget) {
    const uri = w.editor.uri;
    if (uri.scheme !== workspaceScheme) return;
    const path = stripSlash(uri);
    if (!path || this.#runtime?.workspaceID !== uri.authority || this.#runtime.state !== "ready")
      return;
    try {
      const head = await this.gitResourceResolver.readContent(uri.authority, path, "HEAD");
      const diff = this.#diffComputer.computeDirtyDiff(
        ContentLines.arrayLike(ContentLines.fromString(head)),
        ContentLines.arrayLike(ContentLines.fromTextEditorDocument(w.editor.document)),
      );
      this.dirtyDiffDecorator.applyDecorations({
        editor: w.editor,
        changes: diff.changes,
        previousRevisionUri: gitUri(uri.authority, path, "HEAD"),
      });
    } catch {}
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
    ws: string,
    file: KabiroGitFile,
    group: "staged" | "working" | "ticket-base",
  ) {
    const fileUri = wsUri(ws, file.path);
    if (group === "working" && file.status === "??")
      return void (await this.editors.open(fileUri, { mode: "activate" }));
    const [leftRef, rightUri, suffix]: [string, URI, string] =
      group === "ticket-base"
        ? ["BASE", gitUri(ws, file.path, "HEAD"), "Ticket vs. Base"]
        : group === "staged"
          ? ["HEAD", gitUri(ws, file.path, ":0:"), "Staged"]
          : ["HEAD", fileUri, "Working Tree"];
    const diffUri = DiffUris.encode(
      gitUri(ws, file.path, leftRef),
      rightUri,
      `${file.path} (${suffix})`,
    );
    try {
      await (await this.openerService.getOpener(diffUri)).open(diffUri);
    } catch {
      await this.editors.open(fileUri, { mode: "activate" });
    }
  }

  async #saveWorkspaceBuffers(ws: string) {
    await Promise.all(
      this.editors.all
        .filter(
          (w) =>
            w.editor.uri.scheme === workspaceScheme &&
            w.editor.uri.authority === ws &&
            w.saveable.dirty,
        )
        .map((w) => w.saveable.save()),
    );
  }

  #applyStatus(ws: string, raw: unknown): KabiroGitStatus {
    const next = kabiroGitStatus(raw);
    this.gitResourceResolver.clearWorkspace(ws);
    this.#provider?.update(next, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
    for (const w of this.editors.all) void this.#updateGutterDiff(w);
    return next;
  }

  async #refresh() {
    const rt = readyRuntime(this.#runtime);
    if (!rt || !this.#provider || this.#busy) return;
    const serial = this.#serial;
    try {
      const raw = await this.#client.request(rt.workspaceID, "status");
      if (serial === this.#serial && this.#provider) this.#applyStatus(rt.workspaceID, raw);
    } catch {}
  }

  async #mutate(
    action: GitAction,
    extra: Record<string, unknown> = {},
    opts: { saveBuffers?: boolean } = {},
  ): Promise<KabiroGitStatus | undefined> {
    const rt = readyRuntime(this.#runtime);
    const status = this.#provider?.status;
    if (!rt || !status || this.#busy) return undefined;
    if (!kabiroWriteContext.allows(rt.workspaceID)) {
      void this.messages.warn(
        kabiroWriteContext.agentActiveFor(rt.workspaceID)
          ? "The coding agent is currently editing. Wait for it to finish before making Git changes."
          : "Editing access is required for Git changes.",
      );
      return undefined;
    }
    if (opts.saveBuffers) await this.#saveWorkspaceBuffers(rt.workspaceID);
    const serial = this.#serial;
    this.#busy = true;
    try {
      const raw = await this.#client.request(rt.workspaceID, action, {
        commandID: crypto.randomUUID(),
        expectedHead: status.head,
        ...extra,
      });
      return serial === this.#serial && this.#provider
        ? this.#applyStatus(rt.workspaceID, raw)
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
    return uri?.scheme === workspaceScheme ? stripSlash(uri) : undefined;
  }

  registerCommands(commands: CommandRegistry): void {
    const reg = (cmd: (typeof SCM)[keyof typeof SCM], execute: (...args: unknown[]) => unknown) =>
      commands.registerCommand(cmd, { execute });
    const regPath = (cmd: (typeof SCM)[keyof typeof SCM], fn: (path: string) => unknown) =>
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

    reg(SCM.REFRESH, () => void this.#refresh());
    regPath(SCM.STAGE, (path) => void this.#mutate("stage", { path }));
    reg(SCM.STAGE_ALL, () => void this.#mutate("stage"));
    regPath(SCM.UNSTAGE, (path) => void this.#mutate("unstage", { path }));
    reg(SCM.UNSTAGE_ALL, () => void this.#mutate("unstage"));
    regPath(SCM.DISCARD, async (path) => {
      if (window.confirm(`Discard all uncommitted changes in ${path}?`))
        await this.#mutate("discard", { path });
    });
    regPath(SCM.OPEN_FILE, async (path) => {
      if (this.#provider?.workspaceID)
        await this.editors.open(wsUri(this.#provider.workspaceID, path), { mode: "activate" });
    });
    reg(SCM.COMMIT, async () => {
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
    reg(SCM.FETCH, () => notify("fetch", () => "Fetched latest remote changes."));
    reg(SCM.PULL, () =>
      notify("pull", (s) => `Pulled ${s.branch} (${s.head.slice(0, 7)}).`, { saveBuffers: true }),
    );
    reg(SCM.STASH_POP, () => notify("stash-pop", () => "Stash applied."));
    reg(SCM.PUSH, async () => {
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
    reg(SCM.CREATE_BRANCH, async () => {
      const next = await this.#promptCreateBranch(
        "Create new branch from current HEAD",
        "feat/quick-experiment",
      );
      if (next) void this.messages.info(`Switched to new branch ${next.branch}.`);
    });
    reg(SCM.SWITCH_BRANCH, async () => {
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
    reg(SCM.STASH_PUSH, async () => {
      const msg = await this.quickInput.input({
        prompt: "Stash message (optional)",
        placeHolder: "Work in progress",
      });
      if (
        msg !== undefined &&
        (await this.#mutate(
          "stash-push",
          { message: msg.trim() || "Workspace stash" },
          { saveBuffers: true },
        ))
      )
        void this.messages.info("Changes stashed.");
    });
    reg(SCM.SUBMIT_TICKET, async () => {
      const rt = readyRuntime(this.#runtime);
      const status = this.#provider?.status;
      if (!rt || !status) return;
      await this.#saveWorkspaceBuffers(rt.workspaceID);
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
          { type: "kabiro:submit-ticket", workspaceID: rt.workspaceID },
          this.#origin,
        );
        void this.messages.info("Submitting ticket changes for verification…");
      }
    });
  }

  registerMenus(menus: MenuModelRegistry): void {
    const inline = ScmTreeWidget.RESOURCE_INLINE_MENU;
    const group = ScmTreeWidget.RESOURCE_GROUP_INLINE_MENU;
    const p = "scmProvider == kabiro-git";
    for (const [path, commandId, when, order] of [
      [inline, SCM.OPEN_FILE.id, p, "1"],
      [inline, SCM.DISCARD.id, `${p} && scmResourceGroup == working`, "2"],
      [inline, SCM.STAGE.id, `${p} && scmResourceGroup == working`, "3"],
      [inline, SCM.UNSTAGE.id, `${p} && scmResourceGroup == staged`, "3"],
      [group, SCM.STAGE_ALL.id, `${p} && scmResourceGroup == working`, "1"],
      [group, SCM.UNSTAGE_ALL.id, `${p} && scmResourceGroup == staged`, "1"],
    ] as const)
      menus.registerMenuAction(path, { commandId, when, order });
  }
}
