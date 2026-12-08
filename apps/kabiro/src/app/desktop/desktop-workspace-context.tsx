import { createContext, type ParentProps, useContext } from "solid-js";
import type { KabiroViewModels } from "./kabiro-view-models";

const DesktopWorkspaceContext = createContext<KabiroViewModels | null>(null, {
  name: "DesktopWorkspace",
});

export function DesktopWorkspaceProvider(props: ParentProps<{ value: KabiroViewModels }>) {
  return DesktopWorkspaceContext({
    get value() {
      return props.value;
    },
    get children() {
      return props.children;
    },
  });
}

export function useDesktopWorkspace(): KabiroViewModels {
  const workspace = useContext(DesktopWorkspaceContext);
  if (!workspace) {
    throw new Error("useDesktopWorkspace must be used within a DesktopWorkspaceProvider");
  }
  return workspace;
}
