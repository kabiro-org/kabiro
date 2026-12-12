import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import type { Disposable } from "@theia/core/lib/common/disposable";
import type { Resource, ResourceResolver } from "@theia/core/lib/common/resource";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type { TextEditor } from "@theia/editor/lib/browser/editor";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { MonacoEditor } from "@theia/monaco/lib/browser/monaco-editor";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import {
  type ActivityNavigationMessage,
  activityNavigationMessage,
} from "./kabiro-activity-message";
import { AgentFollowGate } from "./kabiro-agent-follow";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import type { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";
import { kabiroWriteContext } from "./kabiro-write-context";

const FOLLOW_QUIET_MS = 4_000;
const FOLLOW_COALESCE_MS = 500;

@injectable()
export class KabiroActivityNavigation implements FrontendApplicationContribution, ResourceResolver {
  #origin: string | undefined;
  readonly #snapshots = new Map<string, string>();
  readonly #gate = new AgentFollowGate<ActivityNavigationMessage>(
    () => performance.now(),
    FOLLOW_QUIET_MS,
  );
  #followTimer: ReturnType<typeof setTimeout> | undefined;
  #lastInteractionAt = Number.NEGATIVE_INFINITY;
  #disposed = false;
  #workspaceSubscription: Disposable | undefined;
  #writeSubscription: { dispose(): void } | undefined;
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
    window.addEventListener("message", this.#receive);
    void authorizedKabiroOrigin(window.location.href, document.referrer)
      .then((origin) => {
        this.#origin = origin;
      })
      .catch(() => {});
  }
  onDidInitializeLayout() {
    this.#disposed = false;
    this.#gate.setFollowing(this.#storedFollowing());
    for (const type of ["keydown", "wheel", "pointerdown", "touchmove"])
      document.addEventListener(type, this.#interaction, { capture: true, passive: true });
    this.#workspaceSubscription = this.workspaces.onWorkspaceChanged(() => {
      const workspaceID = this.#currentWorkspaceID();
      if (this.#followActiveWorkspace && this.#followActiveWorkspace !== workspaceID) {
        this.#followActiveWorkspace = undefined;
        this.#sawWriterAgentActive = false;
      }
      this.#followStatus();
    });
    this.#writeSubscription = kabiroWriteContext.subscribe(() => {
      const workspaceID = this.#currentWorkspaceID();
      if (!workspaceID) {
        this.#followActiveWorkspace = undefined;
        this.#sawWriterAgentActive = false;
      } else if (kabiroWriteContext.agentActiveFor(workspaceID)) {
        this.#sawWriterAgentActive = true;
      } else if (this.#sawWriterAgentActive || kabiroWriteContext.allows(workspaceID)) {
        this.#sawWriterAgentActive = false;
        if (this.#followActiveWorkspace === workspaceID) this.#followActiveWorkspace = undefined;
      }
      this.#followStatus();
    });
    this.#followStatus();
  }
  readonly #interaction = () => {
    this.#lastInteractionAt = performance.now();
    this.#gate.interact();
    if (this.#gate.waiting) this.#scheduleCatchUp(true);
  };
  #clearFollowTimer() {
    if (this.#followTimer === undefined) return;
    clearTimeout(this.#followTimer);
    this.#followTimer = undefined;
  }
  #scheduleCatchUp(reschedule = false) {
    if (this.#disposed || !this.#gate.waiting || !this.#gate.following) {
      this.#clearFollowTimer();
      return;
    }
    if (this.#followTimer !== undefined && !reschedule) return;
    this.#clearFollowTimer();
    const quietRemaining = FOLLOW_QUIET_MS - (performance.now() - this.#lastInteractionAt);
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
  #hasActiveAgent(): boolean {
    const workspaceID = this.#currentWorkspaceID();
    if (!workspaceID) return false;
    return (
      kabiroWriteContext.agentActiveFor(workspaceID) || this.#followActiveWorkspace === workspaceID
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
    if (target) {
      await this.#follow(target);
    }
    if (this.#gate.waiting) this.#scheduleCatchUp(true);
  }
  async #follow(target: ActivityNavigationMessage) {
    try {
      const resource = new URI(`${workspaceScheme}://${target.workspaceID}/`).resolve(target.path);
      workspaceResource(resource);
      const widget = await this.editors.open(resource, { mode: "reveal" });
      const line = target.line;
      if (!line) return;
      const editor = widget.editor;
      // The file watch brings the agent's new text in a moment later than the tool result.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (editor instanceof MonacoEditor)
        editor.getControl().updateOptions({ smoothScrolling: !reduced });
      const range = {
        start: { line: line - 1, character: 0 },
        end: { line: line - 1, character: 0 },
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
  readonly #receive = (event: MessageEvent<unknown>) => {
    if (
      !this.#origin ||
      event.origin !== this.#origin ||
      event.source !== window.parent ||
      window.parent === window
    )
      return;
    const target = activityNavigationMessage(event.data);
    if (!target) return;
    if (target.kind === "follow") {
      if (
        this.workspaces.workspace?.resource.toString() ===
        `${workspaceScheme}://${target.workspaceID}/`
      ) {
        this.#followActiveWorkspace = target.workspaceID;
        this.#gate.offer(target);
        this.#scheduleCatchUp();
        this.#followStatus();
      }
      // Kabiro only needs to know the target arrived. It never waits on the editor to follow.
      window.parent.postMessage(
        { type: "kabiro:activity-opened", id: target.id, workspaceID: target.workspaceID },
        this.#origin,
      );
      return;
    }
    // Selection is acknowledged by Kabiro before it sends a navigation target.
    // A late target never selects another Workspace or opens a file in the current one.
    if (
      this.workspaces.workspace?.resource.toString() !==
      `${workspaceScheme}://${target.workspaceID}/`
    )
      return;
    void this.open(target);
  };
  async open(target: ActivityNavigationMessage) {
    const origin = this.#origin;
    if (!origin) return;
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
      window.parent.postMessage(
        { type: "kabiro:activity-opened", id: target.id, workspaceID: target.workspaceID },
        origin,
      );
    } catch {
      window.parent.postMessage(
        {
          type: "kabiro:activity-opened",
          id: target.id,
          workspaceID: target.workspaceID,
          error:
            "This file or recorded diff could not be opened. Existing files and buffers are unchanged.",
        },
        origin,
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
    window.removeEventListener("message", this.#receive);
    for (const type of ["keydown", "wheel", "pointerdown", "touchmove"])
      document.removeEventListener(type, this.#interaction, { capture: true });
    this.#clearFollowTimer();
    this.#workspaceSubscription?.dispose();
    this.#writeSubscription?.dispose();
    this.#followActiveWorkspace = undefined;
    this.#sawWriterAgentActive = false;
    this.#clearHighlight();
    void this.statusBar.removeElement("kabiro-agent-follow");
    this.#snapshots.clear();
  }
}
