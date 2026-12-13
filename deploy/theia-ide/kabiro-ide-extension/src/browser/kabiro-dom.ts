export type ElementAttributes = {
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

export function codicon(name: string, className?: string): HTMLSpanElement {
  return el("span", {
    class: className ? `codicon codicon-${name} ${className}` : `codicon codicon-${name}`,
    "aria-hidden": "true",
  });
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
