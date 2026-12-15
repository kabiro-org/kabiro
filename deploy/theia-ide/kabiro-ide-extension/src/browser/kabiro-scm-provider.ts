import * as browser from "@theia/core/lib/browser";
import * as core from "@theia/core/lib/common";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import type { EditorWidget } from "@theia/editor/lib/browser/editor-widget";
import { ContentLines } from "@theia/scm/lib/browser/dirty-diff/content-lines";
import { DiffComputer } from "@theia/scm/lib/browser/dirty-diff/diff-computer";
import { DirtyDiffDecorator } from "@theia/scm/lib/browser/dirty-diff/dirty-diff-decorator";
import type * as scm from "@theia/scm/lib/browser/scm-provider";
import type { ScmRepository } from "@theia/scm/lib/browser/scm-repository";
import { ScmService } from "@theia/scm/lib/browser/scm-service";
import { ScmTreeWidget } from "@theia/scm/lib/browser/scm-tree-widget";
import * as git from "./kabiro-git-client";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import * as rtCtx from "./kabiro-runtime-context";
import { workspaceScheme } from "./kabiro-workspace-files";
import { kabiroWriteContext } from "./kabiro-write-context";

export const kabiroGitScheme = "kabiro-git";
type DiffGroup = "staged" | "working" | "ticket-base";
type GitAction = Parameters<git.KabiroGitClient["request"]>[1];
type MutableGroup = scm.ScmResourceGroup & { resources: scm.ScmResource[] };
type CmdRow = readonly [
  string,
  string,
  string,
  GitAction,
  ((s: git.KabiroGitStatus) => string)?,
  boolean?,
];

const cid = (id: string) => `kabiro.scm.${id}`;
const btn = (id: string, title: string, tooltip?: string): scm.ScmCommand => ({
  command: cid(id),
  title,
  ...(tooltip ? { tooltip } : {}),
});
const btns = (...rows: Array<[string, string]>) => rows.map(([i, t]) => btn(i, t));
const gitUri = (ws: string, p: string, ref: string) =>
  new URI(`${kabiroGitScheme}://${ws}/`).resolve(p).withQuery(`ref=${encodeURIComponent(ref)}`);
const wsUri = (ws: string, p: string) => new URI(`${workspaceScheme}://${ws}/`).resolve(p);
const isWs = (u?: URI): u is URI => u?.scheme === workspaceScheme;
const stripSlash = (u: URI) => u.path.toString().replace(/^\/+/, "");
const dec = (l: string, tip: string, tok: string, st?: boolean): scm.ScmResourceDecorations => ({
  letter: l,
  tooltip: tip,
  ...(st ? { strikeThrough: st } : {}),
  color: `var(--theia-gitDecoration-${tok}ResourceForeground)`,
});
const GIT_DEC: Record<string, scm.ScmResourceDecorations> = {
  A: dec("A", "Added", "added"),
  D: dec("D", "Deleted", "deleted", true),
  R: dec("R", "Renamed", "renamed"),
  "?": dec("U", "Untracked", "untracked"),
  M: dec("M", "Modified", "modified"),
};

@injectable()
export class KabiroGitResourceResolver implements core.ResourceResolver {
  readonly #client = new git.KabiroGitClient();
  readonly #cache = new Map<string, string>();

  clearWorkspace(ws: string) {
    for (const k of this.#cache.keys())
      if (k.startsWith(`${kabiroGitScheme}://${ws}/`)) this.#cache.delete(k);
  }

  async readContent(ws: string, path: string, ref: string): Promise<string> {
    if (ref === "EMPTY") return "";
    const key = gitUri(ws, path, ref).toString();
    const hit = this.#cache.get(key);
    if (hit !== undefined) return hit;
    const res = await this.#client.show(ws, path, ref);
    const text = res.exists ? res.content : "";
    this.#cache.set(key, text);
    return text;
  }

  async resolve(uri: URI): Promise<core.Resource> {
    if (uri.scheme !== kabiroGitScheme) throw new Error("Not a Kabiro Git resource");
    const ref = new URLSearchParams(uri.query).get("ref") || "HEAD";
    return {
      uri,
      readOnly: true,
      autosaveable: false,
      dispose() {},
      readContents: () => this.readContent(uri.authority, stripSlash(uri), ref),
    };
  }
}

class KabiroScmProvider implements scm.ScmProvider {
  readonly id = "kabiro-git";
  readonly acceptInputCommand: scm.ScmCommand = btn("commit", "Commit");
  readonly onDidChangeCommitTemplate = core.Event.None;
  readonly #e0 = new core.Emitter<void>();
  readonly #e1 = new core.Emitter<void>();
  readonly #e2 = new core.Emitter<scm.ScmCommand[] | undefined>();
  readonly #e3 = new core.Emitter<scm.ScmActionButton | undefined>();
  readonly onDidChange = this.#e0.event;
  readonly onDidChangeResources = this.#e1.event;
  readonly onDidChangeStatusBarCommands = this.#e2.event;
  readonly onDidChangeActionButton = this.#e3.event;
  readonly #g: Record<DiffGroup, MutableGroup>;
  readonly rootUri: string;
  label = "Git";
  providerContextValue = "personal";
  groups: scm.ScmResourceGroup[] = [];
  statusBarCommands: scm.ScmCommand[] = [];
  actionButton?: scm.ScmActionButton;
  status?: git.KabiroGitStatus;

  constructor(
    readonly workspaceID: string,
    kind: "personal" | "ticket",
    private readonly openDiff: (f: git.KabiroGitFile, g: DiffGroup) => Promise<void>,
  ) {
    this.rootUri = `${workspaceScheme}://${workspaceID}/`;
    const mk = (id: DiffGroup, label: string, hideWhenEmpty = true): MutableGroup => ({
      id,
      label,
      contextValue: id,
      provider: this,
      hideWhenEmpty,
      resources: [],
      dispose() {},
    });
    this.#g = {
      staged: mk("staged", "Staged Changes"),
      working: mk("working", "Changes", false),
      "ticket-base": mk("ticket-base", "Ticket Changes vs. Base"),
    };
    this.#syncMeta(kind);
  }

  #syncMeta(kind: "personal" | "ticket") {
    const ticket = kind === "ticket";
    const st = this.status;
    const br = st?.branch || "Detached HEAD";
    const n = st?.files.length ?? 0;
    this.label = ticket ? "Ticket Git" : "Git";
    this.providerContextValue = kind;
    this.groups = ticket
      ? [this.#g.staged, this.#g.working, this.#g["ticket-base"]]
      : [this.#g.staged, this.#g.working];
    this.statusBarCommands = [
      btn(
        ticket ? "refresh" : "switchBranch",
        `$(git-branch) ${br}${n ? `* (${n})` : ""}`,
        ticket ? "Ticket branch (managed by Kabiro)" : "Switch or create a branch",
      ),
    ];
    const stash = [
      btn("stashPush", "Stash Changes"),
      ...(st?.stashes?.length ? [btn("stashPop", "Pop Stash")] : []),
      btn("refresh", "Refresh"),
    ];
    const command = ticket
      ? btn(
          "submitTicket",
          n ? "$(rocket) Commit & Submit" : "$(rocket) Submit & Verify",
          "Submit ticket changes for verification and review",
        )
      : n
        ? btn("commit", "$(check) Commit", "Commit staged (or all) changes")
        : btn("push", "$(cloud-upload) Push", `Push ${st?.branch ?? "branch"} to remote`);
    this.actionButton = {
      enabled: Boolean(st),
      command,
      secondaryCommands: ticket
        ? [
            btns(
              ["commit", "Commit Locally"],
              ["stageAll", "Stage All Changes"],
              ["unstageAll", "Unstage All Changes"],
            ),
            stash,
          ]
        : [
            btns(["commit", "Commit"], ["push", "Push"], ["pull", "Pull"], ["fetch", "Fetch"]),
            btns(["createBranch", "New Branch…"], ["switchBranch", "Switch Branch…"]),
            stash,
          ],
    };
  }

  update(status: git.KabiroGitStatus | undefined, kind: "personal" | "ticket") {
    this.status = status;
    const toRes = (f: git.KabiroGitFile, key: DiffGroup, code: string): scm.ScmResource => ({
      sourceUri: wsUri(this.workspaceID, f.path),
      group: this.#g[key],
      decorations: GIT_DEC[code.trim()[0] ?? "M"] ?? GIT_DEC.M,
      open: () => this.openDiff(f, key),
    });
    const staged: scm.ScmResource[] = [];
    const working: scm.ScmResource[] = [];
    for (const f of status?.files ?? []) {
      const [x = " ", y = " "] = f.status;
      if (x !== " " && x !== "?") staged.push(toRes(f, "staged", x));
      if (y !== " " || f.status === "??")
        working.push(toRes(f, "working", f.status === "??" ? "?" : y));
    }
    this.#g.staged.resources = staged;
    this.#g.working.resources = working;
    this.#g["ticket-base"].resources = (status?.baseFiles ?? []).map((f) =>
      toRes(f, "ticket-base", f.status),
    );
    const [e0, e1, e2, e3] = [this.#e0, this.#e1, this.#e2, this.#e3];
    this.#syncMeta(kind);
    e1.fire();
    e2.fire(this.statusBarCommands);
    e3.fire(this.actionButton);
    e0.fire();
  }

  dispose() {
    for (const e of [this.#e0, this.#e1, this.#e2, this.#e3]) e.dispose();
  }
}

@injectable()
export class KabiroScmContribution
  implements
    browser.FrontendApplicationContribution,
    core.CommandContribution,
    core.MenuContribution
{
  readonly #client = new git.KabiroGitClient();
  readonly #diff = new DiffComputer();
  readonly #toDispose = new core.DisposableCollection();
  #runtime?: rtCtx.KabiroRuntimeState;
  #provider?: KabiroScmProvider;
  #repo?: ScmRepository;
  #origin?: string;
  #busy = false;
  #serial = 0;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(
    @inject(ScmService) private readonly scm: ScmService,
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(browser.OpenerService) private readonly opener: browser.OpenerService,
    @inject(browser.QuickInputService) private readonly qi: browser.QuickInputService,
    @inject(core.MessageService) private readonly msg: core.MessageService,
    @inject(DirtyDiffDecorator) private readonly gutter: DirtyDiffDecorator,
    @inject(KabiroGitResourceResolver) private readonly resolver: KabiroGitResourceResolver,
  ) {}

  async onDidInitializeLayout() {
    this.#origin = await authorizedKabiroOrigin(window.location.href, document.referrer);
    this.#toDispose.pushAll([
      rtCtx.kabiroRuntimeContext.subscribe((s) => this.#onRuntime(s)),
      this.editors.onCreated((w) => this.#watch(w)),
      this.editors.onActiveEditorChanged((w) => {
        if (this.#origin && window.parent !== window) {
          const u = w?.editor.uri;
          window.parent.postMessage(
            {
              type: "kabiro:active-file",
              workspaceID: isWs(u) ? u.authority : this.#runtime?.workspaceID,
              path: (isWs(u) ? stripSlash(u) : undefined) || undefined,
            },
            this.#origin,
          );
        }
        if (w) void this.#gutter(w);
      }),
    ]);
    for (const w of this.editors.all) this.#watch(w);
    window.addEventListener("focus", this.#onFocus);
  }

  onStop() {
    window.removeEventListener("focus", this.#onFocus);
    clearTimeout(this.#timer);
    this.#detach();
    this.#toDispose.dispose();
  }

  readonly #onFocus = () => this.#provider && this.#scheduleRefresh(150);

  #scheduleRefresh(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#refresh(), ms);
  }

  #detach() {
    this.#repo?.dispose();
    this.#provider?.dispose();
    this.#repo = this.#provider = undefined;
  }

  #onRuntime(state: rtCtx.KabiroRuntimeState | undefined) {
    const prev = this.#runtime?.workspaceID;
    this.#runtime = state;
    if (state?.workspaceID !== prev) {
      this.#serial++;
      if (prev) this.resolver.clearWorkspace(prev);
      this.#detach();
    }
    if (state?.state !== "ready" || !state.workspaceID) return;
    if (this.#provider?.workspaceID !== state.workspaceID) {
      this.#detach();
      const kind = state.kind === "ticket" ? "ticket" : "personal";
      this.#provider = new KabiroScmProvider(state.workspaceID, kind, (f, g) =>
        this.#openDiff(state.workspaceID, f, g),
      );
      const placeholder =
        kind === "ticket"
          ? "Commit message (optional checkpoint on ticket branch)"
          : "Message (⌘Enter to commit)";
      this.#repo = this.scm.registerScmProvider(this.#provider, { input: { placeholder } });
      this.scm.selectedRepository = this.#repo;
    }
    void this.#refresh();
  }

  #watch(w: EditorWidget) {
    if (!isWs(w.editor.uri)) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const sched = () => {
      clearTimeout(t);
      t = setTimeout(() => void this.#gutter(w), 250);
    };
    const cSub = w.editor.onDocumentContentChanged(sched);
    const dSub = w.saveable.onDirtyChanged(() => {
      if (w.saveable.dirty) return;
      this.#scheduleRefresh(200);
      sched();
    });
    w.onDispose(() => {
      clearTimeout(t);
      cSub.dispose();
      dSub.dispose();
    });
    void this.#gutter(w);
  }

  async #gutter(w: EditorWidget) {
    const u = w.editor.uri;
    const path = isWs(u) ? stripSlash(u) : "";
    if (!path || this.#runtime?.workspaceID !== u.authority || this.#runtime.state !== "ready")
      return;
    try {
      const head = await this.resolver.readContent(u.authority, path, "HEAD");
      const diff = this.#diff.computeDirtyDiff(
        ContentLines.arrayLike(ContentLines.fromString(head)),
        ContentLines.arrayLike(ContentLines.fromTextEditorDocument(w.editor.document)),
      );
      this.gutter.applyDecorations({
        editor: w.editor,
        changes: diff.changes,
        previousRevisionUri: gitUri(u.authority, path, "HEAD"),
      });
    } catch {}
  }

  async #openDiff(ws: string, file: git.KabiroGitFile, group: DiffGroup) {
    const fileUri = wsUri(ws, file.path);
    if (group === "working" && file.status === "??")
      return void (await this.editors.open(fileUri, { mode: "activate" }));
    const [ref, right, suffix]: [string, URI, string] =
      group === "ticket-base"
        ? ["BASE", gitUri(ws, file.path, "HEAD"), "Ticket vs. Base"]
        : group === "staged"
          ? ["HEAD", gitUri(ws, file.path, ":0:"), "Staged"]
          : ["HEAD", fileUri, "Working Tree"];
    const diffUri = browser.DiffUris.encode(
      gitUri(ws, file.path, ref),
      right,
      `${file.path} (${suffix})`,
    );
    try {
      await (await this.opener.getOpener(diffUri)).open(diffUri);
    } catch {
      await this.editors.open(fileUri, { mode: "activate" });
    }
  }

  #saveBuffers(ws: string) {
    return Promise.all(
      this.editors.all
        .filter((w) => isWs(w.editor.uri) && w.editor.uri.authority === ws && w.saveable.dirty)
        .map((w) => w.saveable.save()),
    );
  }

  #apply(ws: string, raw: unknown) {
    const next = git.kabiroGitStatus(raw);
    this.resolver.clearWorkspace(ws);
    this.#provider?.update(next, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
    for (const w of this.editors.all) void this.#gutter(w);
    return next;
  }

  async #refresh() {
    const rt = rtCtx.readyRuntime(this.#runtime);
    if (!rt || !this.#provider || this.#busy) return;
    const serial = this.#serial;
    try {
      const raw = await this.#client.request(rt.workspaceID, "status");
      if (serial === this.#serial && this.#provider) this.#apply(rt.workspaceID, raw);
    } catch {}
  }

  async #mutate(action: GitAction, extra: Record<string, unknown> = {}, save = false) {
    const rt = rtCtx.readyRuntime(this.#runtime);
    const st = this.#provider?.status;
    if (!rt || !st || this.#busy) return undefined;
    if (!kabiroWriteContext.allows(rt.workspaceID)) {
      const agent = kabiroWriteContext.agentActiveFor(rt.workspaceID);
      void this.msg.warn(
        agent
          ? "The coding agent is currently editing. Wait for it to finish before making Git changes."
          : "Editing access is required for Git changes.",
      );
      return undefined;
    }
    if (save) await this.#saveBuffers(rt.workspaceID);
    const serial = this.#serial;
    this.#busy = true;
    try {
      const raw = await this.#client.request(rt.workspaceID, action, {
        commandID: crypto.randomUUID(),
        expectedHead: st.head,
        ...extra,
      });
      return serial === this.#serial && this.#provider
        ? this.#apply(rt.workspaceID, raw)
        : undefined;
    } catch (e) {
      void this.msg.error(e instanceof Error ? e.message : "Git operation failed.");
      return undefined;
    } finally {
      this.#busy = false;
    }
  }

  async #commit(prompt: string, opts: { placeHolder?: string; value?: string }, save = false) {
    const input = this.#repo?.input;
    const message = input?.value.trim() || (await this.qi.input({ prompt, ...opts }))?.trim();
    if (!message) return undefined;
    const next = await this.#mutate("commit", { message }, save);
    if (next && input) input.value = "";
    return next;
  }

  async #createBranch(prompt: string, placeHolder: string) {
    const name = (await this.qi.input({ prompt, placeHolder }))?.trim();
    return name ? this.#mutate("branch-create", { targetBranch: name }) : undefined;
  }

  registerCommands(commands: core.CommandRegistry) {
    const reg = (id: string, label: string, icon: string, execute: (...a: unknown[]) => unknown) =>
      commands.registerCommand(
        { id: cid(id), label, iconClass: browser.codicon(icon) },
        { execute },
      );
    const regPath = (id: string, label: string, icon: string, fn: (path: string) => unknown) =>
      reg(id, label, icon, (arg: unknown) => {
        const u =
          arg && typeof arg === "object" && "sourceUri" in arg && arg.sourceUri instanceof URI
            ? arg.sourceUri
            : arg instanceof URI
              ? arg
              : undefined;
        return isWs(u) ? fn(stripSlash(u)) : undefined;
      });
    const push = async (extra: Record<string, unknown> = {}) => {
      const n = await this.#mutate("push", extra);
      if (n) void this.msg.info(`Pushed ${n.branch} to remote.`);
    };

    const simple: readonly CmdRow[] = [
      ["stageAll", "Stage All Changes", "add", "stage"],
      ["unstageAll", "Unstage All Changes", "remove", "unstage"],
      ["fetch", "Fetch", "cloud-download", "fetch", () => "Fetched latest remote changes."],
      [
        "pull",
        "Pull",
        "repo-pull",
        "pull",
        (s) => `Pulled ${s.branch} (${s.head.slice(0, 7)}).`,
        true,
      ],
      ["stashPop", "Pop Stash", "inbox", "stash-pop", () => "Stash applied."],
    ];
    for (const [id, label, icon, action, info, save] of simple)
      reg(id, label, icon, async () => {
        const next = await this.#mutate(action, {}, save);
        if (next && info) void this.msg.info(info(next));
      });
    for (const [id, label, icon, act] of [
      ["stage", "Stage Changes", "add", "stage"],
      ["unstage", "Unstage Changes", "remove", "unstage"],
    ] as const)
      regPath(id, label, icon, (path) => void this.#mutate(act, { path }));

    reg("refresh", "Refresh Git Status", "refresh", () => void this.#refresh());
    regPath("discard", "Discard Changes", "discard", async (path) => {
      if (window.confirm(`Discard all uncommitted changes in ${path}?`))
        await this.#mutate("discard", { path });
    });
    regPath("openFile", "Open File", "go-to-file", async (path) => {
      const ws = this.#provider?.workspaceID;
      if (ws) await this.editors.open(wsUri(ws, path), { mode: "activate" });
    });
    reg("commit", "Commit", "check", async () => {
      const n = await this.#commit(
        "Enter a commit message",
        { placeHolder: "Describe your changes" },
        true,
      );
      if (n) void this.msg.info(`Committed ${n.head.slice(0, 7)}`);
    });
    reg("createBranch", "New Branch…", "git-branch-create", async () => {
      const n = await this.#createBranch(
        "Create new branch from current HEAD",
        "feat/quick-experiment",
      );
      if (n) void this.msg.info(`Switched to new branch ${n.branch}.`);
    });
    reg("stashPush", "Stash Changes", "archive", async () => {
      const t = await this.qi.input({
        prompt: "Stash message (optional)",
        placeHolder: "Work in progress",
      });
      if (
        t !== undefined &&
        (await this.#mutate("stash-push", { message: t.trim() || "Workspace stash" }, true))
      )
        void this.msg.info("Changes stashed.");
    });
    reg("push", "Push", "cloud-upload", async () => {
      const st = this.#provider?.status;
      if (!st) return;
      if (st.defaultBranch && st.branch === st.defaultBranch) {
        const pick = await this.qi.showQuickPick(
          [
            { label: "$(git-branch-create) Create a new branch & push (Recommended)", id: "new" },
            { label: `$(warning) Push directly to ${st.branch}`, id: "direct" },
          ],
          {
            placeholder: `You are on the default branch (${st.branch}). How would you like to push?`,
          },
        );
        if (!pick) return;
        if (pick.id === "new")
          return void (
            (await this.#createBranch("New branch name", "feat/my-change")) && (await push())
          );
        return push({ allowDefaultBranch: true });
      }
      await push();
    });
    reg("switchBranch", "Switch Branch…", "git-branch", async () => {
      const st = this.#provider?.status;
      if (!st) return;
      const items = [
        { label: "$(git-branch-create) Create new branch…", id: "__create__" },
        ...(st.branches ?? []).map((b) => ({
          label: `${b === st.branch ? "$(check) " : "$(git-branch) "}${b}`,
          id: b,
        })),
      ];
      const pick = await this.qi.showQuickPick(items, {
        placeholder: `Current branch: ${st.branch}`,
      });
      if (!pick || pick.id === st.branch) return;
      const creating = pick.id === "__create__";
      const n = creating
        ? await this.#createBranch("New branch name", "feat/quick-experiment")
        : await this.#mutate("branch-switch", { targetBranch: pick.id }, true);
      if (n) void this.msg.info(`Switched to ${creating ? "new " : ""}branch ${n.branch}.`);
    });
    reg("submitTicket", "Submit & Verify", "rocket", async () => {
      const rt = rtCtx.readyRuntime(this.#runtime);
      const st = this.#provider?.status;
      if (!rt || !st) return;
      await this.#saveBuffers(rt.workspaceID);
      if (
        st.files.length > 0 &&
        !(await this.#commit("Commit message before submitting for verification", {
          value: "Update ticket changes",
        }))
      )
        return;
      if (this.#origin && window.parent !== window) {
        window.parent.postMessage(
          { type: "kabiro:submit-ticket", workspaceID: rt.workspaceID },
          this.#origin,
        );
        void this.msg.info("Submitting ticket changes for verification…");
      }
    });
  }

  registerMenus(menus: core.MenuModelRegistry) {
    const [inline, group, p] = [
      ScmTreeWidget.RESOURCE_INLINE_MENU,
      ScmTreeWidget.RESOURCE_GROUP_INLINE_MENU,
      "scmProvider == kabiro-git",
    ];
    for (const [path, id, when, order] of [
      [inline, "openFile", p, "1"],
      [inline, "discard", `${p} && scmResourceGroup == working`, "2"],
      [inline, "stage", `${p} && scmResourceGroup == working`, "3"],
      [inline, "unstage", `${p} && scmResourceGroup == staged`, "3"],
      [group, "stageAll", `${p} && scmResourceGroup == working`, "1"],
      [group, "unstageAll", `${p} && scmResourceGroup == staged`, "1"],
    ] as const)
      menus.registerMenuAction(path, { commandId: cid(id), when, order });
  }
}
