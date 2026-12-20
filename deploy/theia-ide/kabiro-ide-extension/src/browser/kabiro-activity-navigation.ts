import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import type { Resource, ResourceResolver } from "@theia/core/lib/common/resource";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type { TextEditor } from "@theia/editor/lib/browser/editor";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import {
  type ActivityNavigationMessage,
  activityNavigationMessage,
  onParentMessage,
  postParentMessage,
} from "./kabiro-parent-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import type { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";

const FOLLOW_QUIET_MS = 4_000;

@injectable()
export class KabiroActivityNavigation implements FrontendApplicationContribution, ResourceResolver {
  readonly #snapshots = new Map<string, string>();
  #unbindParent?: () => void;
  #lifecycle?: AbortController;
  #lastInteraction = Number.NEGATIVE_INFINITY;
  #followTimer?: ReturnType<typeof setTimeout>;
  #highlight?: { editor: TextEditor; ids: string[]; timer: ReturnType<typeof setTimeout> };

  constructor(
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(WorkspaceService) private readonly workspaces: KabiroWorkspaceSelection,
  ) {}

  onStart() {
    this.#unbindParent = onParentMessage("kabiro:open-activity", (data, origin) =>
      this.#receive(data, origin),
    );
  }

  onDidInitializeLayout() {
    this.#lifecycle?.abort();
    this.#lifecycle = new AbortController();
    const markActive = () => {
      this.#lastInteraction = performance.now();
    };
    for (const type of ["keydown", "wheel", "pointerdown", "touchmove"] as const)
      document.addEventListener(type, markActive, {
        capture: true,
        passive: true,
        signal: this.#lifecycle.signal,
      });
  }

  #workspaceID() {
    const r = this.workspaces.workspace?.resource;
    return r?.scheme === workspaceScheme ? r.authority : undefined;
  }

  #clearHighlight() {
    const current = this.#highlight;
    if (!current) return;
    clearTimeout(current.timer);
    this.#highlight = undefined;
    try {
      current.editor.deltaDecorations({ oldDecorations: current.ids, newDecorations: [] });
    } catch {}
  }

  #ack(target: ActivityNavigationMessage, origin: string, error?: string) {
    void postParentMessage(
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
    if (!target || this.#workspaceID() !== target.workspaceID) return;
    if (target.kind === "follow") {
      clearTimeout(this.#followTimer);
      this.#followTimer = setTimeout(() => void this.#follow(target), 500);
      return this.#ack(target, origin);
    }
    void this.open(target, origin);
  }

  async #follow(target: ActivityNavigationMessage) {
    if (!this.#lifecycle || performance.now() - this.#lastInteraction < FOLLOW_QUIET_MS) return;
    try {
      const resource = new URI(`${workspaceScheme}://${target.workspaceID}/`).resolve(target.path);
      workspaceResource(resource);
      const { editor } = await this.editors.open(resource, { mode: "reveal" });
      if (!target.line || !this.#lifecycle) return;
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
      this.#highlight = { editor, ids, timer: setTimeout(() => this.#clearHighlight(), 4_000) };
    } catch {}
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
      this.#ack(target, origin, "This file or recorded diff could not be opened.");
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
    this.#unbindParent?.();
    this.#lifecycle?.abort();
    this.#lifecycle = undefined;
    clearTimeout(this.#followTimer);
    this.#followTimer = undefined;
    this.#clearHighlight();
    this.#snapshots.clear();
  }
}
