type ElementAttributes = {
  class?: string | undefined;
  role?: string | undefined;
  title?: string | undefined;
  type?: string | undefined;
  hidden?: boolean | undefined;
  disabled?: boolean | undefined;
  tabIndex?: number | undefined;
  dataset?: Record<string, string | undefined> | undefined;
  on?:
    | Partial<{ [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void }>
    | undefined;
  [attr: `aria-${string}`]: string | undefined;
};

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: string | ElementAttributes | null,
  ...children: Array<Node | string | false | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (typeof attrs === "string") node.className = attrs;
  else if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === false) continue;
      if (key === "class") node.className = String(value);
      else if (key === "dataset") {
        for (const [k, v] of Object.entries(value as Record<string, string | undefined>))
          if (v !== undefined) node.dataset[k] = v;
      } else if (key === "on") {
        for (const [ev, fn] of Object.entries(value as Record<string, EventListener>))
          if (fn) node.addEventListener(ev, fn);
      } else if (key === "role" || key.startsWith("aria-")) node.setAttribute(key, String(value));
      else Object.assign(node, { [key]: value });
    }
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

export const codicon = (name: string, className?: string): HTMLSpanElement =>
  el("span", {
    class: className ? `codicon codicon-${name} ${className}` : `codicon codicon-${name}`,
    "aria-hidden": "true",
  });

export const iconBtn = (
  icon: string,
  label: string,
  action: () => void,
  opts?: {
    title?: string;
    control?: string;
    className?: string;
    disabled?: boolean;
    busy?: boolean;
  },
) =>
  el(
    "button",
    {
      type: "button",
      class: opts?.className
        ? `kabiro-console-icon-btn ${opts.className}`
        : "kabiro-console-icon-btn",
      title: opts?.title ?? label,
      disabled: opts?.disabled,
      dataset: { control: opts?.control },
      "aria-label": label,
      "aria-busy": opts?.busy === undefined ? undefined : String(opts.busy),
      on: {
        click: (e) => {
          e.stopPropagation();
          action();
        },
      },
    },
    codicon(icon),
  );

export const consoleRow = (active: boolean, main: HTMLElement, actions?: HTMLElement | false) =>
  el("div", active ? "kabiro-console-row active" : "kabiro-console-row", main, actions);

type Pointer = Pick<
  PointerEvent,
  "pointerId" | "pointerType" | "isPrimary" | "button" | "clientX" | "clientY"
>;

export function treeTouchGesture() {
  let pressed: { pointerID: number; nodeID: string; x: number; y: number } | undefined;
  return {
    down(e: Pointer, nodeID: string) {
      pressed =
        e.pointerType === "touch" && e.isPrimary && e.button === 0
          ? { pointerID: e.pointerId, nodeID, x: e.clientX, y: e.clientY }
          : undefined;
    },
    up(e: Pointer) {
      const orig = pressed;
      pressed = undefined;
      return orig &&
        e.pointerType === "touch" &&
        e.isPrimary &&
        e.pointerId === orig.pointerID &&
        Math.hypot(e.clientX - orig.x, e.clientY - orig.y) <= 10
        ? orig.nodeID
        : undefined;
    },
    cancel() {
      pressed = undefined;
    },
  };
}

export function isTreeTouchClick(event: Event) {
  const n = event as Event & {
    pointerType?: string;
    sourceCapabilities?: { firesTouchEvents?: boolean };
  };
  return n.pointerType === "touch" || n.sourceCapabilities?.firesTouchEvents === true;
}
