export type EditorRectangle = { left: number; top: number; right: number; bottom: number };

export function editorPopoverPosition(input: {
  anchor: EditorRectangle;
  bounds: EditorRectangle;
  width: number;
  height: number;
  gap: number;
  preferBelow: boolean;
  align?: "start" | "center";
}) {
  const { anchor, bounds, height, gap, preferBelow } = input;
  const width = Math.min(input.width, bounds.right - bounds.left);
  const x =
    (input.align ?? (preferBelow ? "start" : "center")) === "start"
      ? anchor.left
      : (anchor.left + anchor.right) / 2 - width / 2;
  const [above, below] = [anchor.top - gap - height, anchor.bottom + gap];
  const [fitsAbove, fitsBelow] = [above >= bounds.top, below + height <= bounds.bottom];
  return {
    left: Math.max(bounds.left, Math.min(x, bounds.right - width)),
    top:
      preferBelow && fitsBelow
        ? below
        : fitsAbove
          ? above
          : fitsBelow
            ? below
            : Math.max(bounds.top, Math.min(below, bounds.bottom - height)),
  };
}
