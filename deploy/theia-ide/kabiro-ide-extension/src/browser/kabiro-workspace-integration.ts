import type {
  DidChangeLabelEvent,
  LabelProviderContribution,
} from "@theia/core/lib/browser/label-provider";
import type { CompositeTreeNode, TreeNode } from "@theia/core/lib/browser/tree/tree";
import type { NodeProps } from "@theia/core/lib/browser/tree/tree-widget";
import { Emitter } from "@theia/core/lib/common/event";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type React = require("@theia/core/shared/react");
import { FileNode } from "@theia/filesystem/lib/browser/file-tree";
import { FileStat } from "@theia/filesystem/lib/common/files";
import { FileNavigatorModel } from "@theia/navigator/lib/browser/navigator-model";
import {
  FileNavigatorTree,
  WorkspaceNode,
  type WorkspaceRootNode,
} from "@theia/navigator/lib/browser/navigator-tree";
import { FileNavigatorWidget } from "@theia/navigator/lib/browser/navigator-widget";
import { isTreeTouchClick, treeTouchGesture } from "./kabiro-dom";
import { KabiroSourceClient } from "./kabiro-source-client";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import type { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";

export { isTreeTouchClick, treeTouchGesture };

export function requestedWorkspace(href: string): string | undefined {
  const url = new URL(href);
  try {
    const resource = new URI(decodeURI(url.hash.slice(1)));
    if (resource.scheme === workspaceScheme) return workspaceResource(resource).workspaceID;
  } catch {}
  return url.searchParams.get("workspace") ?? undefined;
}

export function selectedWorkspaceLocation(href: string, root: URI): string {
  const { workspaceID, path } = workspaceResource(root);
  if (path) throw new Error("Workspace selection requires its root");
  const url = new URL(href);
  url.searchParams.set("workspace", workspaceID);
  url.hash = encodeURI(root.toString());
  return url.href;
}

@injectable()
export class KabiroWorkspaceLabels implements LabelProviderContribution {
  private readonly labels = new Map<string, string>();
  private readonly changed = new Emitter<DidChangeLabelEvent>();
  readonly onDidChange = this.changed.event;

  constructor(@inject(KabiroSourceClient) private readonly source: KabiroSourceClient) {}

  async prepare(workspaceID: string) {
    try {
      const { label } = await this.source.presentation(workspaceID);
      if (this.labels.get(workspaceID) === label) return;
      this.labels.set(workspaceID, label);
      this.changed.fire({
        affects: (el) => {
          const r = this.resource(el);
          return r?.scheme === workspaceScheme && r.authority === workspaceID;
        },
      });
    } catch {}
  }

  canHandle(el: object) {
    return this.resource(el)?.scheme === workspaceScheme ? 20 : 0;
  }
  getName(el: object) {
    const r = this.resource(el);
    return r?.path.isRoot ? this.label(r) : undefined;
  }
  getLongName(el: object) {
    const r = this.resource(el);
    return r ? `${this.label(r)}${r.path.toString()}` : undefined;
  }
  getDetails(el: object) {
    const r = this.resource(el);
    return r ? this.label(r) : undefined;
  }

  private resource(el: object) {
    if (el instanceof URI) return el;
    if (FileStat.is(el)) return el.resource;
    if ("kind" in el && el.kind === "uriIconReference" && "uri" in el && el.uri instanceof URI)
      return el.uri;
    return undefined;
  }
  private label(r: URI) {
    return this.labels.get(r.authority) ?? `Source · ${r.authority.slice(0, 8)}`;
  }
}

@injectable()
export class KabiroWorkspaceTree extends FileNavigatorTree {
  override async createWorkspaceRoot(
    folder: FileStat,
    workspace: WorkspaceNode,
  ): Promise<WorkspaceRootNode> {
    const root = await super.createWorkspaceRoot(folder, workspace);
    if (folder.resource.scheme === workspaceScheme) {
      root.expanded = true;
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
    if (
      serial !== this.selection ||
      resource?.toString() !== this.workspaceService.workspace?.resource.toString()
    )
      return;
    this.root = root;
    if (
      resource?.scheme === workspaceScheme &&
      WorkspaceNode.is(root) &&
      root.children.some((c) => c.uri.toString() === resource.toString())
    )
      this.workspaceService.navigatorReady(workspaceResource(resource).workspaceID);
  }
}

@injectable()
export class KabiroWorkspaceWidget extends FileNavigatorWidget {
  private readonly touch = treeTouchGesture();

  protected override createNodeAttributes(
    node: TreeNode,
    props: NodeProps,
  ): React.Attributes & React.HTMLAttributes<HTMLElement> {
    const orig = super.createNodeAttributes(node, props);
    return {
      ...orig,
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        this.touch.down(e, node.id);
        orig.onPointerDown?.(e);
      },
      onPointerCancel: (e: React.PointerEvent<HTMLElement>) => {
        this.touch.cancel();
        orig.onPointerCancel?.(e);
      },
      onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
        const id = this.touch.up(e);
        const cur = id ? this.model.getNode(id) : undefined;
        if (cur) {
          e.stopPropagation();
          if (FileNode.is(cur)) {
            this.model.selectNode(cur);
            this.model.openNode(cur);
          } else this.tapNode(cur);
        }
        orig.onPointerUp?.(e);
      },
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        if (isTreeTouchClick(e.nativeEvent)) e.stopPropagation();
        else orig.onClick?.(e);
      },
    };
  }
}
