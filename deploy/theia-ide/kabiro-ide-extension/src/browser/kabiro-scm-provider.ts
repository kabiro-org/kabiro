import * as browser from "@theia/core/lib/browser";
import * as core from "@theia/core/lib/common";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import type * as scm from "@theia/scm/lib/browser/scm-provider";
import type { ScmRepository } from "@theia/scm/lib/browser/scm-repository";
import { ScmService } from "@theia/scm/lib/browser/scm-service";
import { ScmTreeWidget } from "@theia/scm/lib/browser/scm-tree-widget";
import * as git from "./kabiro-git-client";
import { postParentMessage } from "./kabiro-parent-context";
import * as rtCtx from "./kabiro-runtime-context";
import { workspaceScheme } from "./kabiro-workspace-files";

export const kabiroGitScheme = "kabiro-git";
type DiffGroup = "staged" | "working" | "ticket-base";
type MutableGroup = scm.ScmResourceGroup & { resources: scm.ScmResource[] };

const cid = (id: string) => `kabiro.scm.${id}`;
const btn = (id: string, title: string): scm.ScmCommand => ({ command: cid(id), title });
const gitUri = (ws: string, p: string, ref: string) =>
  new URI(`${kabiroGitScheme}://${ws}/`).resolve(p).withQuery(`ref=${encodeURIComponent(ref)}`);
const wsUri = (ws: string, p: string) => new URI(`${workspaceScheme}://${ws}/`).resolve(p);
const stripSlash = (u: URI) => u.path.toString().replace(/^\/+/, "");
const DEC = Object.fromEntries(
  (
    [
      ["A", "A", "Added", "added"],
      ["D", "D", "Deleted", "deleted", true],
      ["R", "R", "Renamed", "renamed"],
      ["?", "U", "Untracked", "untracked"],
      ["M", "M", "Modified", "modified"],
    ] as const
  ).map(([k, letter, tooltip, tok, strikeThrough]) => [
    k,
    {
      letter,
      tooltip,
      ...(strikeThrough ? { strikeThrough } : {}),
      color: `var(--theia-gitDecoration-${tok}ResourceForeground)`,
    },
  ]),
) as Record<string, scm.ScmResourceDecorations>;

@injectable()
export class KabiroGitResourceResolver implements core.ResourceResolver {
  readonly client = new git.KabiroGitClient();
  async resolve(uri: URI): Promise<core.Resource> {
    if (uri.scheme !== kabiroGitScheme) throw new Error("Not a Kabiro Git resource");
    const ref = new URLSearchParams(uri.query).get("ref") || "HEAD";
    return {
      uri,
      readOnly: true,
      autosaveable: false,
      dispose() {},
      readContents: async () => {
        if (ref === "EMPTY") return "";
        const res = await this.client.show(uri.authority, stripSlash(uri), ref);
        return res.exists ? res.content : "";
      },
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
    const [ticket, st] = [kind === "ticket", this.status];
    const [br, n] = [st?.branch || "Detached HEAD", st?.files.length ?? 0];
    this.label = ticket ? "Ticket Git" : "Git";
    this.providerContextValue = kind;
    this.groups = ticket
      ? [this.#g.staged, this.#g.working, this.#g["ticket-base"]]
      : [this.#g.staged, this.#g.working];
    this.statusBarCommands = [
      btn(ticket ? "refresh" : "switchBranch", `$(git-branch) ${br}${n ? `* (${n})` : ""}`),
    ];
    const row = (pairs: ReadonlyArray<readonly [string, string]>) =>
      pairs.map(([i, t]) => btn(i, t));
    this.actionButton = {
      enabled: Boolean(st),
      command: ticket
        ? btn("submitTicket", n ? "$(rocket) Commit & Submit" : "$(rocket) Submit & Verify")
        : n
          ? btn("commit", "$(check) Commit")
          : btn("push", "$(cloud-upload) Push"),
      secondaryCommands: [
        ...(ticket
          ? [
              row([
                ["commit", "Commit Locally"],
                ["stageAll", "Stage All"],
                ["unstageAll", "Unstage All"],
              ]),
            ]
          : [
              row([
                ["commit", "Commit"],
                ["push", "Push"],
                ["pull", "Pull"],
                ["fetch", "Fetch"],
              ]),
              row([
                ["createBranch", "New Branch…"],
                ["switchBranch", "Switch Branch…"],
              ]),
            ]),
        [
          btn("stashPush", "Stash Changes"),
          ...(st?.stashes?.length ? [btn("stashPop", "Pop Stash")] : []),
          btn("refresh", "Refresh"),
        ],
      ],
    };
  }

  update(status: git.KabiroGitStatus | undefined, kind: "personal" | "ticket") {
    this.status = status;
    const toRes = (f: git.KabiroGitFile, key: DiffGroup, code: string): scm.ScmResource => ({
      sourceUri: wsUri(this.workspaceID, f.path),
      group: this.#g[key],
      decorations: DEC[code.trim()[0] ?? "M"] ?? DEC.M,
      open: () => this.openDiff(f, key),
    });
    const [staged, working]: [scm.ScmResource[], scm.ScmResource[]] = [[], []];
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
    this.#syncMeta(kind);
    this.#e1.fire();
    this.#e2.fire(this.statusBarCommands);
    this.#e3.fire(this.actionButton);
    this.#e0.fire();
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
  readonly #toDispose = new core.DisposableCollection();
  #runtime?: rtCtx.KabiroRuntimeState;
  #provider?: KabiroScmProvider;
  #repo?: ScmRepository;
  #busy = false;
  #serial = 0;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(
    @inject(ScmService) private readonly scm: ScmService,
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(browser.OpenerService) private readonly opener: browser.OpenerService,
    @inject(browser.QuickInputService) private readonly qi: browser.QuickInputService,
    @inject(core.MessageService) private readonly msg: core.MessageService,
    @inject(KabiroGitResourceResolver) private readonly resolver: KabiroGitResourceResolver,
  ) {}

  onDidInitializeLayout() {
    const watchSave = (w: {
      saveable: { dirty: boolean; onDirtyChanged: core.Event<void> };
      onDispose: core.Event<void>;
    }) => {
      const sub = w.saveable.onDirtyChanged(
        () => !w.saveable.dirty && this.#scheduleRefresh(200, true),
      );
      w.onDispose(() => sub.dispose());
    };
    this.#toDispose.pushAll([
      rtCtx.kabiroRuntimeContext.subscribe((s) => this.#onRuntime(s)),
      this.editors.onCreated(watchSave),
    ]);
    for (const w of this.editors.all) watchSave(w);
    window.addEventListener("focus", this.#onFocus);
  }

  onStop() {
    window.removeEventListener("focus", this.#onFocus);
    clearTimeout(this.#timer);
    this.#detach();
    this.#toDispose.dispose();
  }

  readonly #onFocus = () => this.#provider && this.#scheduleRefresh(150, true);
  #scheduleRefresh(ms: number, light = false) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#refresh(light), ms);
  }
  #detach() {
    this.#repo?.dispose();
    this.#provider?.dispose();
    this.#repo = this.#provider = undefined;
  }

  #onRuntime(state: rtCtx.KabiroRuntimeState | undefined) {
    if (state?.workspaceID !== this.#runtime?.workspaceID) {
      this.#serial++;
      this.#detach();
    }
    this.#runtime = state;
    if (state?.state !== "ready" || !state.workspaceID) return;
    if (this.#provider?.workspaceID !== state.workspaceID) {
      this.#detach();
      const kind = state.kind === "ticket" ? "ticket" : "personal";
      this.#provider = new KabiroScmProvider(state.workspaceID, kind, (f, g) =>
        this.#openDiff(state.workspaceID, f, g),
      );
      this.#repo = this.scm.registerScmProvider(this.#provider, {
        input: {
          placeholder:
            kind === "ticket"
              ? "Commit message (optional checkpoint)"
              : "Message (⌘Enter to commit)",
        },
      });
      this.scm.selectedRepository = this.#repo;
    }
    void this.#refresh();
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

  #saveBuffers = (ws: string) =>
    Promise.all(
      this.editors.all
        .filter(
          (w) =>
            w.editor.uri.scheme === workspaceScheme &&
            w.editor.uri.authority === ws &&
            w.saveable.dirty,
        )
        .map((w) => w.saveable.save()),
    );

  #apply(next: git.KabiroGitStatus) {
    this.#provider?.update(next, this.#runtime?.kind === "ticket" ? "ticket" : "personal");
    return next;
  }

  async #refresh(light = false) {
    const rt = rtCtx.readyRuntime(this.#runtime);
    if (!rt || !this.#provider || this.#busy) return;
    const serial = this.#serial;
    const prev = this.#provider.status;
    const skipEnrich = light && Boolean(prev);
    try {
      const next = await this.resolver.client.request(
        rt.workspaceID,
        "status",
        skipEnrich ? { skipEnrich: true } : {},
      );
      if (serial === this.#serial && this.#provider) {
        const merged =
          skipEnrich && prev && next.head === prev.head
            ? {
                ...next,
                branches: prev.branches,
                baseFiles: prev.baseFiles,
                stashes: prev.stashes,
              }
            : next;
        this.#apply(merged);
      }
    } catch {}
  }

  async #mutate(action: git.KabiroGitAction, extra: Record<string, unknown> = {}, save = false) {
    const [rt, st] = [rtCtx.readyRuntime(this.#runtime), this.#provider?.status];
    if (!rt || !st || this.#busy) return undefined;
    if (!rtCtx.kabiroRuntimeContext.allowsWrite(rt.workspaceID)) {
      void this.msg.warn(
        rtCtx.kabiroRuntimeContext.agentActiveFor(rt.workspaceID)
          ? "Wait for the coding agent to finish before making Git changes."
          : "Editing access is required for Git changes.",
      );
      return undefined;
    }
    if (save) await this.#saveBuffers(rt.workspaceID);
    const serial = this.#serial;
    this.#busy = true;
    try {
      const next = await this.resolver.client.request(rt.workspaceID, action, {
        commandID: crypto.randomUUID(),
        expectedHead: st.head,
        ...extra,
      });
      return serial === this.#serial && this.#provider ? this.#apply(next) : undefined;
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
    const pathOf = (arg: unknown) => {
      const u =
        arg && typeof arg === "object" && "sourceUri" in arg && arg.sourceUri instanceof URI
          ? arg.sourceUri
          : arg instanceof URI
            ? arg
            : undefined;
      return u?.scheme === workspaceScheme ? stripSlash(u) : undefined;
    };
    const simple: ReadonlyArray<
      readonly [
        string,
        string,
        string,
        git.KabiroGitAction,
        ((s: git.KabiroGitStatus) => string)?,
        boolean?,
      ]
    > = [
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
      reg(id, label, icon, (a) => {
        const p = pathOf(a);
        if (p) void this.#mutate(act, { path: p });
      });

    reg("refresh", "Refresh Git Status", "refresh", () => void this.#refresh());
    reg("discard", "Discard Changes", "discard", async (a) => {
      const p = pathOf(a);
      if (p && window.confirm(`Discard all uncommitted changes in ${p}?`))
        await this.#mutate("discard", { path: p });
    });
    reg("openFile", "Open File", "go-to-file", async (a) => {
      const [p, ws] = [pathOf(a), this.#provider?.workspaceID];
      if (p && ws) await this.editors.open(wsUri(ws, p), { mode: "activate" });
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
      const push = async (extra: Record<string, unknown> = {}) => {
        const n = await this.#mutate("push", extra);
        if (n) void this.msg.info(`Pushed ${n.branch} to remote.`);
      };
      if (st.defaultBranch && st.branch === st.defaultBranch) {
        const pick = await this.qi.showQuickPick(
          [
            { label: "$(git-branch-create) Create a new branch & push (Recommended)", id: "new" },
            { label: `$(warning) Push directly to ${st.branch}`, id: "direct" },
          ],
          { placeholder: `On default branch (${st.branch}). How would you like to push?` },
        );
        if (!pick) return;
        return pick.id === "new"
          ? void ((await this.#createBranch("New branch name", "feat/my-change")) && (await push()))
          : push({ allowDefaultBranch: true });
      }
      await push();
    });
    reg("switchBranch", "Switch Branch…", "git-branch", async () => {
      const st = this.#provider?.status;
      if (!st) return;
      const pick = await this.qi.showQuickPick(
        [
          { label: "$(git-branch-create) Create new branch…", id: "__create__" },
          ...(st.branches ?? []).map((b) => ({
            label: `${b === st.branch ? "$(check) " : "$(git-branch) "}${b}`,
            id: b,
          })),
        ],
        { placeholder: `Current branch: ${st.branch}` },
      );
      if (!pick || pick.id === st.branch) return;
      const creating = pick.id === "__create__";
      const n = creating
        ? await this.#createBranch("New branch name", "feat/quick-experiment")
        : await this.#mutate("branch-switch", { targetBranch: pick.id }, true);
      if (n) void this.msg.info(`Switched to ${creating ? "new " : ""}branch ${n.branch}.`);
    });
    reg("submitTicket", "Submit & Verify", "rocket", async () => {
      const [rt, st] = [rtCtx.readyRuntime(this.#runtime), this.#provider?.status];
      if (!rt || !st) return;
      await this.#saveBuffers(rt.workspaceID);
      if (
        st.files.length > 0 &&
        !(await this.#commit("Commit message before submitting for verification", {
          value: "Update ticket changes",
        }))
      )
        return;
      await postParentMessage({ type: "kabiro:submit-ticket", workspaceID: rt.workspaceID });
      void this.msg.info("Submitting ticket changes for verification…");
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
