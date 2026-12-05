import type { Setter, SourceAccessor } from "solid-js";
import { untrack } from "solid-js";
import {
  type DesktopDomRefs,
  type FocusOpenerState,
  isFocusableElement,
  shouldRestoreWorkspaceFocus,
} from "./window-state-machine";

export interface DesktopFocusControllerOptions {
  refs: DesktopDomRefs;
  openers: FocusOpenerState;
  workspaceVisible: SourceAccessor<boolean>;
  setWorkspaceVisibleSignal: Setter<boolean>;
  setWorkspaceFocusTarget: Setter<string | undefined>;
}

export function createDesktopFocusController(options: DesktopFocusControllerOptions) {
  const { refs, openers, workspaceVisible, setWorkspaceVisibleSignal, setWorkspaceFocusTarget } =
    options;

  function setWorkspaceVisible(value: boolean) {
    const restore = shouldRestoreWorkspaceFocus(
      value,
      untrack(workspaceVisible),
      Boolean(
        refs.workspaceElement?.contains(document.activeElement) ||
          document.activeElement === document.body,
      ),
    );
    setWorkspaceVisibleSignal(value);
    if (!value) setWorkspaceFocusTarget(undefined);
    if (restore)
      requestAnimationFrame(() => {
        if (workspaceVisible()) return;
        // Cached Board updates and responsive navigation can replace the original button.
        const label = openers.workspace?.getAttribute("aria-label");
        const replacement = label
          ? Array.from(
              document.querySelectorAll<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`),
            ).find(isFocusableElement)
          : undefined;
        const target = isFocusableElement(openers.workspace) ? openers.workspace : replacement;
        target?.focus({ preventScroll: true });
      });
  }

  function captureWorkspaceOpener() {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !refs.workspaceElement?.contains(document.activeElement)
    )
      openers.workspace = document.activeElement;
  }

  function captureReopenOpener() {
    if (document.activeElement instanceof HTMLElement) openers.workspace = document.activeElement;
  }

  return {
    setWorkspaceVisible,
    captureWorkspaceOpener,
    captureReopenOpener,
  };
}
