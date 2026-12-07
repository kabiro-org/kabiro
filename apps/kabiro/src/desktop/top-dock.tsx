import type { TopDockModel } from "./kabiro-view-models";
import { DockAppNav, DockOrchestratorButton } from "./top-dock-apps";
import { DockProfileMenu } from "./top-dock-profile-menu";
import { DockProjectMenu } from "./top-dock-project-menu";

export {
  DOCK_DRAG_MIME,
  type OpenTicketPill,
  readDockDragPayload,
  writeDockDragPayload,
} from "./dock-drag";
export type { TopDockModel };

export function TopDock(props: {
  model: TopDockModel;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 has-[.floating-menu]:z-[calc(var(--layer-modal)+1)] max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      {/* Left: Personal Orchestrator sparkle icon only */}
      <DockOrchestratorButton model={props.model} />

      {/* Center: Floating Glass macOS-style App Dock + Active Ticket Pills */}
      <DockAppNav model={props.model} />

      {/* Right: Project Switcher + Calm Avatar menu */}
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <DockProjectMenu model={props.model} />
        <DockProfileMenu model={props.model} onOpenShortcuts={props.onOpenShortcuts} />
      </div>
    </header>
  );
}
