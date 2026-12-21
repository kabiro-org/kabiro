import { Deferred } from "@theia/core/lib/common/promise-util";
import type { MaybePromise } from "@theia/core/lib/common/types";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type { FileStat } from "@theia/filesystem/lib/common/files";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import {
  authorizedKabiroOrigin,
  onParentMessage,
  postParentMessage,
} from "./kabiro-parent-context";
import { kabiroRuntimeContext } from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import {
  KabiroWorkspaceLabels,
  requestedWorkspace,
  selectedWorkspaceLocation,
} from "./kabiro-workspace-integration";

@injectable()
export class KabiroWorkspaceSelection extends WorkspaceService {
  private selection = 0;
  private navigatorWorkspace?: string;
  private kabiroOrigin?: string;
  private unbindParent?: () => void;
  private readonly sourceReady = new Deferred<void>();
  @inject(KabiroWorkspaceLabels) protected readonly workspaceLabels!: KabiroWorkspaceLabels;

  override get ready(): Promise<void> {
    return this.sourceReady.promise;
  }
  override get roots(): Promise<FileStat[]> {
    return this.sourceReady.promise.then(() => super.roots);
  }

  private readonly selected = (value: unknown): void => {
    const wsID = (value as { workspaceID?: unknown } | null)?.workspaceID;
    if (typeof wsID === "string")
      void this.select(wsID).catch((cause) => this.failSelection(wsID, cause));
  };

  protected override getDefaultWorkspaceUri(): MaybePromise<string | undefined> {
    return window.location.pathname.startsWith("/editor/") ||
      requestedWorkspace(window.location.href)
      ? undefined
      : super.getDefaultWorkspaceUri();
  }
  protected override getWorkspacePath(r: URI): string {
    return r.scheme === workspaceScheme ? r.toString() : super.getWorkspacePath(r);
  }
  protected override setURLFragment(workspacePath: string): void {
    const r = new URI(workspacePath);
    if (r.scheme === workspaceScheme)
      window.history.replaceState(null, "", selectedWorkspaceLocation(window.location.href, r));
    else super.setURLFragment(workspacePath);
  }

  protected override async doInit(): Promise<void> {
    await super.doInit();
    this.kabiroOrigin = authorizedKabiroOrigin(window.location.href, document.referrer);
    const wsID = requestedWorkspace(window.location.href);
    this.unbindParent?.();
    this.unbindParent = onParentMessage("kabiro:select-workspace", this.selected);
    if (!wsID && window.parent === window) this.sourceReady.resolve();
    if (this.kabiroOrigin) void postParentMessage({ type: "kabiro:ide-ready" }, this.kabiroOrigin);
    if (wsID) void this.select(wsID).catch((cause) => this.failSelection(wsID, cause));
  }

  private failSelection(workspaceID: string, cause: unknown): void {
    const message =
      cause instanceof Error && cause.message.trim()
        ? cause.message.trim()
        : "Workspace source is unavailable. Retry opening the Workspace.";
    this.messageService.error(message);
    if (this.kabiroOrigin)
      void postParentMessage(
        { type: "kabiro:workspace-failed", workspaceID, error: message },
        this.kabiroOrigin,
      );
  }

  async select(wsID: string): Promise<void> {
    const target = `${workspaceScheme}://${wsID}/`;
    if (this.workspace?.resource.toString() === target) {
      this.sourceReady.resolve();
      if (this.navigatorWorkspace === wsID) this.acknowledge(wsID);
      return;
    }
    const serial = ++this.selection;
    const root = new URI(target);
    workspaceResource(root);
    const [stat] = await Promise.all([
      this.fileService.resolve(root),
      this.workspaceLabels.prepare(wsID),
    ]);
    if (serial !== this.selection) return;
    await this.setWorkspace(stat);
    if (serial !== this.selection) return;
    kabiroRuntimeContext.select(wsID);
    this.sourceReady.resolve();
    if (this.navigatorWorkspace === wsID) this.acknowledge(wsID);
  }

  navigatorReady(wsID: string): void {
    if (this.workspace?.resource.toString() !== `${workspaceScheme}://${wsID}/`) return;
    this.navigatorWorkspace = wsID;
    this.acknowledge(wsID);
  }

  private acknowledge(workspaceID: string): void {
    if (this.kabiroOrigin)
      void postParentMessage({ type: "kabiro:workspace-selected", workspaceID }, this.kabiroOrigin);
  }

  onStop(): void {
    this.selection++;
    this.unbindParent?.();
    this.unbindParent = undefined;
  }
}
