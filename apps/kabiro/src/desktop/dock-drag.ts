import type { SplitPaneSlot } from "./desktop-space-state";

export type DockDragPayload =
  | { kind: "orchestrator" }
  | { kind: "agents" }
  | { kind: "system" }
  | { kind: "wiki" }
  | { kind: "ide" }
  | { kind: "preview" }
  | { kind: "ticket"; ticketID: string }
  | { kind: "pane"; slot: SplitPaneSlot };

export interface OpenTicketPill {
  id: string;
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
}

export const DOCK_DRAG_MIME = "application/x-kabiro-dock-item";

export function writeDockDragPayload(event: DragEvent, payload: DockDragPayload) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData(DOCK_DRAG_MIME, JSON.stringify(payload));
  event.dataTransfer.setData("text/plain", payload.kind);
}

export function readDockDragPayload(event: DragEvent): DockDragPayload | undefined {
  const raw = event.dataTransfer?.getData(DOCK_DRAG_MIME);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as DockDragPayload;
  } catch {
    return undefined;
  }
}
