import type { CompositeTreeNode } from "@theia/core/lib/browser/tree/tree";
import type URI from "@theia/core/lib/common/uri";
import { injectable } from "@theia/core/shared/inversify";
import type { FileStat } from "@theia/filesystem/lib/common/files";
import { FileNavigatorModel } from "@theia/navigator/lib/browser/navigator-model";
import {
  FileNavigatorTree,
  WorkspaceNode,
  type WorkspaceRootNode,
} from "@theia/navigator/lib/browser/navigator-tree";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import type { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";

@injectable()
export class KabiroWorkspaceTree extends FileNavigatorTree {
  override async createWorkspaceRoot(
    folder: FileStat,
    workspace: WorkspaceNode,
  ): Promise<WorkspaceRootNode> {
    const root = await super.createWorkspaceRoot(folder, workspace);
    if (folder.resource.scheme === workspaceScheme) {
      root.expanded = true;
      // Workspace selection already resolves this directory through FileService.
      // Install its exact snapshot once; subsequent refreshes still use the
      // normal FileTree resolution and its authenticated provider.
      root.children = folder.children
        ? await this.filter.filter(this.toNodes(folder, root))
        : await this.resolveChildren(root);
    }
    return root;
  }

  protected override toNodeId(uri: URI, parent: CompositeTreeNode): string {
    return uri.scheme === workspaceScheme ? uri.toString() : super.toNodeId(uri, parent);
  }

  override createId(root: WorkspaceRootNode, uri: URI): string {
    return uri.scheme === workspaceScheme ? uri.toString() : super.createId(root, uri);
  }
}

@injectable()
export class KabiroWorkspaceNavigator extends FileNavigatorModel {
  declare protected readonly workspaceService: KabiroWorkspaceSelection;
  private selection = 0;

  protected override async updateRoot(): Promise<void> {
    const serial = ++this.selection;
    const resource = this.workspaceService.workspace?.resource;
    const root = await this.createRoot();
    // Upstream rebuilds the Explorer asynchronously. A delayed former root must
    // not replace the newly selected Workspace or acknowledge stale file rows.
    if (
      serial !== this.selection ||
      resource?.toString() !== this.workspaceService.workspace?.resource.toString()
    )
      return;
    this.root = root;
    if (
      resource?.scheme === workspaceScheme &&
      WorkspaceNode.is(root) &&
      root.children.some((child) => child.uri.toString() === resource.toString())
    )
      this.workspaceService.navigatorReady(workspaceResource(resource).workspaceID);
  }
}
