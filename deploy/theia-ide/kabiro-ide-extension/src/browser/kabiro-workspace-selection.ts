import { Deferred } from "@theia/core/lib/common/promise-util";
import type { MaybePromise } from "@theia/core/lib/common/types";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type { FileStat } from "@theia/filesystem/lib/common/files";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import { kabiroRuntimeContext } from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import { KabiroWorkspaceLabels } from "./kabiro-workspace-labels";
import { requestedWorkspace, selectedWorkspaceLocation } from "./kabiro-workspace-location";

// Keep Theia's root/preference/watch lifecycle. Only selection and URI identity
// differ; selecting Kabiro source never invokes upstream's window-reload path.
@injectable()
export class KabiroWorkspaceSelection extends WorkspaceService {
  private selection = 0;
  private navigatorWorkspace: string | undefined;
  private kabiroOrigin: string | undefined;
  private readonly sourceReady = new Deferred<void>();
  @inject(KabiroWorkspaceLabels)
  protected readonly workspaceLabels!: KabiroWorkspaceLabels;

  override get ready(): Promise<void> {
    return this.sourceReady.promise;
  }

  override get roots(): Promise<FileStat[]> {
    return this.sourceReady.promise.then(() => super.roots);
  }
  private readonly selected = (event: MessageEvent<unknown>): void => {
    if (
      window.parent === window ||
      event.source !== window.parent ||
      !this.kabiroOrigin ||
      event.origin !== this.kabiroOrigin
    )
      return;
    const value = event.data;
    if (
      typeof value !== "object" ||
      value === null ||
      !("type" in value) ||
      value.type !== "kabiro:select-workspace" ||
      !("workspaceID" in value) ||
      typeof value.workspaceID !== "string"
    )
      return;
    void this.select(value.workspaceID).catch(() =>
      this.messageService.error("Workspace source is unavailable. Retry opening the Workspace."),
    );
  };

  protected override getDefaultWorkspaceUri(): MaybePromise<string | undefined> {
    return window.location.pathname.startsWith("/editor/") ||
      requestedWorkspace(window.location.href)
      ? undefined
      : super.getDefaultWorkspaceUri();
  }

  protected override getWorkspacePath(resource: URI): string {
    return resource.scheme === workspaceScheme
      ? resource.toString()
      : super.getWorkspacePath(resource);
  }

  protected override setURLFragment(workspacePath: string): void {
    const resource = new URI(workspacePath);
    if (resource.scheme === workspaceScheme) {
      window.history.replaceState(
        null,
        "",
        selectedWorkspaceLocation(window.location.href, resource),
      );
    } else {
      super.setURLFragment(workspacePath);
    }
  }

  protected override async doInit(): Promise<void> {
    const [origin] = await Promise.all([
      authorizedKabiroOrigin(window.location.href, document.referrer),
      super.doInit(),
    ]);
    this.kabiroOrigin = origin;
    const workspaceID = requestedWorkspace(window.location.href);
    window.addEventListener("message", this.selected);
    // The embedded opener may have no Workspace query. Signal the parent below,
    // but keep roots/layout storage gated until select installs its first root.
    // Otherwise Theia restores _global_ editors and may wake a former Workspace.
    if (!workspaceID && window.parent === window) this.sourceReady.resolve();
    if (this.kabiroOrigin && window.parent !== window)
      window.parent.postMessage({ type: "kabiro:ide-ready" }, this.kabiroOrigin);
    if (workspaceID) {
      void this.select(workspaceID).catch(() =>
        this.messageService.error("Workspace source is unavailable. Retry opening the Workspace."),
      );
    }
  }

  async select(workspaceID: string): Promise<void> {
    if (this.workspace?.resource.toString() === `${workspaceScheme}://${workspaceID}/`) {
      this.sourceReady.resolve();
      if (this.navigatorWorkspace === workspaceID) this.acknowledge(workspaceID);
      return;
    }
    const serial = ++this.selection;
    const root = new URI(`${workspaceScheme}://${workspaceID}/`);
    workspaceResource(root);
    const [stat] = await Promise.all([
      this.fileService.resolve(root),
      this.workspaceLabels.prepare(workspaceID),
    ]);
    if (serial !== this.selection) return;
    await this.setWorkspace(stat);
    if (serial !== this.selection) return;
    kabiroRuntimeContext.select(workspaceID);
    this.sourceReady.resolve();
    if (this.navigatorWorkspace === workspaceID) this.acknowledge(workspaceID);
  }

  navigatorReady(workspaceID: string): void {
    if (this.workspace?.resource.toString() !== `${workspaceScheme}://${workspaceID}/`) return;
    this.navigatorWorkspace = workspaceID;
    this.acknowledge(workspaceID);
  }

  private acknowledge(workspaceID: string): void {
    if (this.kabiroOrigin && window.parent !== window)
      window.parent.postMessage(
        { type: "kabiro:workspace-selected", workspaceID },
        this.kabiroOrigin,
      );
  }

  onStop(): void {
    this.selection++;
    window.removeEventListener("message", this.selected);
  }
}
