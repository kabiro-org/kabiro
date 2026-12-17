import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import type { Resource, ResourceResolver } from "@theia/core/lib/common/resource";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type { TextEditor } from "@theia/editor/lib/browser/editor";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { MonacoEditor } from "@theia/monaco/lib/browser/monaco-editor";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import {
  type ActivityNavigationMessage,
  AgentFollowGate,
  activityNavigationMessage,
} from "./kabiro-activity-message";
import { listenKabiroParentMessages } from "./kabiro-parent-context";
import { kabiroRuntimeContext } from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import type { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";

const FOLLOW_QUIET_MS = 4_000;
const FOLLOW_COALESCE_MS = 500;
const INTERACTION_EVENTS = ["keydown", "wheel", "pointerdown", "touchmove"] as const;

@injectable()
export class KabiroActivityNavigation implements FrontendApplicationContribution, ResourceResolver {
  #unbindParentMessages: (() => void) | undefined;
  readonly #snapshots = new Map<string, string>();
  readonly #gate = new AgentFollowGate<ActivityNavigationMessage>(
    () => performance.now(),
    FOLLOW_QUIET_MS,
  );
  #followTimer: ReturnType<typeof setTimeout> | undefined;
  #lifecycle: AbortController | undefined;
  #disposed = false;
  #subscriptions: Array<{ dispose(): void }> = [];
  #followActiveWorkspace: string | undefined;
  #sawWriterAgentActive = false;
  #highlight:
    | { editor: TextEditor; ids: string[]; timer: ReturnType<typeof setTimeout> }
    | undefined;
  constructor(
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(WorkspaceService) private readonly workspaces: KabiroWorkspaceSelection,
    @inject(StatusBar) private readonly statusBar: StatusBar,
  ) {}
  onStart() {
    this.#disposed = false;
    this.#unbindParentMessages = listenKabiroParentMessages((data, origin) =>
      this.#receive(data, origin),
    );
  }
  onDidInitializeLayout() {
    this.#disposed = false;
    this.#gate.setFollowing(this.#storedFollowing());
    this.#lifecycle?.abort();
    this.#lifecycle = new AbortController();
    const { signal } = this.#lifecycle;
    const onInteract = () => {
      this.#gate.interact();
      if (this.#gate.waiting) this.#scheduleCatchUp(true);
    };
    for (const type of INTERACTION_EVENTS)
      document.addEventListener(type, onInteract, { capture: true, passive: true, signal });
    this.#subscriptions = [
      this.workspaces.onWorkspaceChanged(() => {
        if (
          this.#followActiveWorkspace &&
          this.#followActiveWorkspace !== this.#currentWorkspaceID()
        )
          this.#resetFollow();
        this.#followStatus();
      }),
      kabiroRuntimeContext.subscribe(() => {
        const workspaceID = this.#currentWorkspaceID();
        if (!workspaceID) this.#resetFollow();
        else if (kabiroRuntimeContext.agentActiveFor(workspaceID))
          this.#sawWriterAgentActive = true;
        else if (this.#sawWriterAgentActive || kabiroRuntimeContext.allowsWrite(workspaceID)) {
          this.#sawWriterAgentActive = false;
          if (this.#followActiveWorkspace === workspaceID) this.#followActiveWorkspace = undefined;
        }
        this.#followStatus();
      }),
    ];
    this.#followStatus();
  }
  #resetFollow() {
    this.#followActiveWorkspace = undefined;
    this.#sawWriterAgentActive = false;
  }
  #clearFollowTimer() {
    clearTimeout(this.#followTimer);
    this.#followTimer = undefined;
  }
  #scheduleCatchUp(reschedule = false) {
    if (this.#disposed || !this.#gate.waiting || !this.#gate.following)
      return this.#clearFollowTimer();
    if (this.#followTimer !== undefined && !reschedule) return;
    this.#clearFollowTimer();
    const quietRemaining = this.#gate.quietRemaining();
    const delayMS = quietRemaining > 0 ? Math.ceil(quietRemaining) + 50 : FOLLOW_COALESCE_MS;
    this.#followTimer = setTimeout(() => {
      this.#followTimer = undefined;
      void this.#catchUp();
    }, delayMS);
  }
  #currentWorkspaceID(): string | undefined {
    const resource = this.workspaces.workspace?.resource;
    return resource?.scheme === workspaceScheme ? resource.authority : undefined;
  }
  #isCurrentWorkspace(workspaceID: string) {
    return (
      this.workspaces.workspace?.resource.toString() === `${workspaceScheme}://${workspaceID}/`
    );
  }
  #hasActiveAgent(): boolean {
    const workspaceID = this.#currentWorkspaceID();
    return Boolean(
      workspaceID &&
        (kabiroRuntimeContext.agentActiveFor(workspaceID) ||
          this.#followActiveWorkspace === workspaceID),
    );
  }
  #storedFollowing() {
    try {
      return window.localStorage.getItem("kabiro.ide.followAgent") !== "off";
    } catch {
      return true;
    }
  }
  #followStatus() {
    if (!this.#hasActiveAgent()) {
      void this.statusBar.removeElement("kabiro-agent-follow");
      return;
    }
    const following = this.#gate.following;
    void this.statusBar.setElement("kabiro-agent-follow", {
      text: following ? "Following agent" : "Follow paused",
      tooltip: following
        ? "The editor moves to the files the agent changes. It waits while you type or scroll. Click to pause."
        : "The editor stays where you are. Click to follow the agent again.",
      alignment: StatusBarAlignment.LEFT,
      priority: 97,
      accessibilityInformation: {
        label: following
          ? "Following agent. Activate to pause."
          : "Follow paused. Activate to follow the agent.",
      },
      onclick: () => {
        this.#gate.setFollowing(!this.#gate.following);
        if (!this.#gate.following) this.#clearFollowTimer();
        try {
          window.localStorage.setItem(
            "kabiro.ide.followAgent",
            this.#gate.following ? "on" : "off",
          );
        } catch {
          // The choice still holds for this session.
        }
        this.#followStatus();
      },
    });
  }
  async #catchUp() {
    if (this.#disposed) return;
    const target = this.#gate.take();
    if (target) await this.#follow(target);
    if (this.#gate.waiting) this.#scheduleCatchUp(true);
  }
  async #follow(target: ActivityNavigationMessage) {
    try {
      const resource = new URI(`${workspaceScheme}://${target.workspaceID}/`).resolve(target.path);
      workspaceResource(resource);
      const widget = await this.editors.open(resource, { mode: "reveal" });
      if (!target.line) return;
      const editor = widget.editor;
      // The file watch brings the agent's new text in a moment later than the tool result.
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (this.#disposed) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (editor instanceof MonacoEditor)
        editor.getControl().updateOptions({ smoothScrolling: !reduced });
      const range = {
        start: { line: target.line - 1, character: 0 },
        end: { line: target.line - 1, character: 0 },
      };
      editor.revealRange(range, { at: "centerIfOutsideViewport" });
      this.#clearHighlight();
      const ids = editor.deltaDecorations({
        oldDecorations: [],
        newDecorations: [{ range, options: { className: "kabiro-agent-line", isWholeLine: true } }],
      });
      this.#highlight = {
        editor,
        ids,
        timer: setTimeout(() => this.#clearHighlight(), 4_000),
      };
    } catch {
      // Following is a courtesy. A file that cannot open leaves the editor where it is.
    }
  }
  #clearHighlight() {
    const current = this.#highlight;
    if (!current) return;
    clearTimeout(current.timer);
    this.#highlight = undefined;
    try {
      current.editor.deltaDecorations({ oldDecorations: current.ids, newDecorations: [] });
    } catch {
      // The editor was already closed.
    }
  }
  #ack(target: ActivityNavigationMessage, origin: string, error?: string) {
    window.parent.postMessage(
      {
        type: "kabiro:activity-opened",
        id: target.id,
        workspaceID: target.workspaceID,
        ...(error ? { error } : {}),
      },
      origin,
    );
  }
  #receive(data: unknown, origin: string) {
    const target = activityNavigationMessage(data);
    if (!target) return;
    if (target.kind === "follow") {
      if (this.#isCurrentWorkspace(target.workspaceID)) {
        this.#followActiveWorkspace = target.workspaceID;
        this.#gate.offer(target);
        this.#scheduleCatchUp();
        this.#followStatus();
      }
      // Kabiro only needs to know the target arrived. It never waits on the editor to follow.
      return this.#ack(target, origin);
    }
    // Selection is acknowledged by Kabiro before it sends a navigation target.
    // A late target never selects another Workspace or opens a file in the current one.
    if (!this.#isCurrentWorkspace(target.workspaceID)) return;
    void this.open(target, origin);
  }
  async open(target: ActivityNavigationMessage, origin: string) {
    try {
      let resource = new URI(`${workspaceScheme}://${target.workspaceID}/`).resolve(target.path);
      workspaceResource(resource);
      if (target.kind === "diff") {
        resource = new URI(`kabiro-activity://${target.workspaceID}/${target.id}/`).resolve(
          `${target.path}.diff`,
        );
        this.#snapshots.set(
          resource.toString(),
          [
            "# Recorded tool diff. This is not a comparison against the current working file.",
            ...(target.truncated
              ? ["# Shortened snapshot. The complete diff is not available here."]
              : []),
            target.diff,
          ].join("\n"),
        );
        while (this.#snapshots.size > 32) {
          const oldest = this.#snapshots.keys().next().value;
          if (oldest === undefined) break;
          this.#snapshots.delete(oldest);
        }
      }
      await this.editors.open(resource, { mode: "activate" });
      this.#ack(target, origin);
    } catch {
      this.#ack(
        target,
        origin,
        "This file or recorded diff could not be opened. Existing files and buffers are unchanged.",
      );
    }
  }
  resolve(uri: URI): Resource {
    const text = this.#snapshots.get(uri.toString());
    if (uri.scheme !== "kabiro-activity" || text === undefined)
      throw new Error("Reopen the recorded diff from its chat activity.");
    return {
      uri,
      readOnly: true,
      autosaveable: false,
      readContents: async () => text,
      dispose() {},
    };
  }
  onStop() {
    this.#disposed = true;
    this.#unbindParentMessages?.();
    this.#lifecycle?.abort();
    this.#lifecycle = undefined;
    this.#clearFollowTimer();
    for (const sub of this.#subscriptions) sub.dispose();
    this.#subscriptions = [];
    this.#resetFollow();
    this.#clearHighlight();
    void this.statusBar.removeElement("kabiro-agent-follow");
    this.#snapshots.clear();
  }
}
