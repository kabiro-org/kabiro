type ElementAttributes = {
  class?: string;
  role?: string;
  title?: string;
  type?: string;
  placeholder?: string;
  value?: string;
  hidden?: boolean;
  disabled?: boolean;
  tabIndex?: number;
  dataset?: Record<string, string | undefined>;
  on?: Partial<{ [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void }>;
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
        for (const [event, handler] of Object.entries(value as Record<string, EventListener>))
          if (handler) node.addEventListener(event, handler);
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

export const consoleRow = (
  active: boolean,
  main: HTMLElement,
  actions?: HTMLElement | false,
  onContext?: (e: MouseEvent) => void,
) =>
  el(
    "div",
    {
      class: active ? "kabiro-console-row active" : "kabiro-console-row",
      ...(onContext ? { on: { contextmenu: onContext } } : {}),
    },
    main,
    actions,
  );

export function mountInlineRename(
  target: HTMLElement,
  current: string,
  ariaLabel: string,
  onCommit: (next: string) => void,
) {
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    onCommit(input.value.trim().slice(0, 32) || current);
  };
  const input = el("input", {
    class: "kabiro-console-rename",
    value: current,
    "aria-label": ariaLabel,
    on: {
      keydown: (e) => {
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") input.value = current;
        commit();
      },
    },
  });
  input.addEventListener("blur", commit, { once: true });
  target.replaceWith(input);
  input.select();
}

export function menuItem(
  label: string,
  icon: string,
  disabled: boolean,
  onSelect: () => void,
  detail?: string,
): HTMLButtonElement {
  const copy = detail
    ? el("span", "kabiro-console-menu-copy", el("span", null, label), el("small", null, detail))
    : el("span", null, label);
  return el(
    "button",
    { type: "button", role: "menuitem", disabled, on: { click: onSelect } },
    codicon(icon),
    copy,
  );
}

export function mountFloatingMenu(
  menu: HTMLElement,
  position: { anchor: HTMLElement | null } | { x: number; y: number },
  onClose: () => void,
): HTMLElement {
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const anchor = "anchor" in position ? position.anchor : null;
  const anchorRect = anchor?.getBoundingClientRect();
  const clamp = (v: number, max: number) => Math.max(8, Math.min(v, max));
  menu.style.left = `${clamp(anchorRect?.left ?? ("x" in position ? position.x : 8), window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${
    "anchor" in position
      ? Math.max(8, (anchorRect?.top ?? window.innerHeight - 28) - rect.height - 6)
      : clamp(position.y, window.innerHeight - rect.height - 8)
  }px`;
  const dismiss = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== "Escape") return;
    if (e.target instanceof Node && (menu.contains(e.target) || anchor?.contains(e.target))) return;
    onClose();
  };
  window.addEventListener("pointerdown", dismiss, true);
  window.addEventListener("keydown", dismiss, true);
  menu.dataset.dismissBound = "true";
  const origRemove = menu.remove.bind(menu);
  menu.remove = () => {
    window.removeEventListener("pointerdown", dismiss, true);
    window.removeEventListener("keydown", dismiss, true);
    origRemove();
  };
  return menu;
}
