// Pinned Theia 1.77 omits ARIA roles on tabs, landmarks, and clickable status bar entries.
// This layer adds the missing attributes in place without moving or restyling anything.

const LANDMARKS: ReadonlyArray<readonly [id: string, role: string, label: string]> = [
  ["theia-left-content-panel", "region", "Sidebar"],
  ["theia-main-content-panel", "main", "Editor"],
  ["theia-bottom-content-panel", "region", "Panel"],
  ["theia-statusBar", "region", "Status bar"],
];

const POPUPS: ReadonlyArray<readonly [selector: string, role: string, label: string]> = [
  ["#quick-input-container", "region", "Quick input"],
  [".theia-notifications-container", "region", "Notifications"],
  [".context-view", "region", "Popup"],
  [".lm-Menu", "region", "Menu"],
  [".theia-hover", "region", "Details"],
];

const set = (el: Element, name: string, value: string) => {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
};

const RULES: ReadonlyArray<readonly [selector: string, apply: (el: Element) => void]> = [
  [
    "ul[role='tablist'] > li",
    (tab) => {
      set(tab, "role", "tab");
      set(tab, "aria-selected", String(tab.classList.contains("lm-mod-current")));
      if (tab.parentElement?.getAttribute("aria-orientation") === "vertical") {
        const label = tab.querySelector(".lm-TabBar-tabLabel")?.textContent?.trim();
        if (label) set(tab, "aria-label", label);
      }
    },
  ],
  [
    "#theia-statusBar .element",
    (entry) => {
      const cmd = entry.classList.contains("hasCommand");
      set(entry, "role", cmd ? "button" : "group");
      if (cmd) set(entry, "tabindex", "0");
      else entry.removeAttribute("tabindex");
    },
  ],
  [
    ".lm-Menu-item[data-type='separator']",
    (el) => {
      set(el, "role", "separator");
      el.removeAttribute("tabindex");
    },
  ],
  [
    ".single-pref",
    (pref) => {
      const box = pref.parentElement;
      if (box && pref.tagName === "LI" && box.tagName !== "UL") {
        set(box, "role", "list");
        for (const c of box.children) if (c.tagName === "UL") set(c, "role", "presentation");
      }
      const name = pref.querySelector(".pref-name")?.textContent?.replace(/\s+/g, " ").trim();
      if (!name) return;
      for (const ctrl of pref.querySelectorAll("input, select, textarea"))
        if (!ctrl.hasAttribute("aria-label") && !ctrl.hasAttribute("aria-labelledby"))
          ctrl.setAttribute("aria-label", name);
    },
  ],
  [
    ":is(input, textarea)[title]:not([title='']):not([aria-label]):not([aria-labelledby])",
    (el) => set(el, "aria-label", el.getAttribute("title") ?? ""),
  ],
  [".iPadShowKeyboard:not([aria-label])", (el) => set(el, "aria-label", "Show on-screen keyboard")],
  ["[role='option'][aria-level]", (el) => el.removeAttribute("aria-level")],
  ...POPUPS.map(([selector, role, label]): readonly [string, (el: Element) => void] => [
    selector,
    (el) => {
      set(el, "role", role);
      set(el, "aria-label", label);
    },
  ]),
];

function hardenDocument(doc: Document) {
  for (const [id, role, label] of LANDMARKS) {
    const el = doc.getElementById(id);
    if (el) {
      set(el, "role", role);
      set(el, "aria-label", label);
    }
  }
  for (const [selector, apply] of RULES) for (const el of doc.querySelectorAll(selector)) apply(el);
}

/** Hardens the document now and on DOM mutations (coalesced per animation frame). */
export function installAccessibility(document: Document): () => void {
  const view = document.defaultView;
  if (!view) return () => {};
  hardenDocument(document);

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = view.requestAnimationFrame(() => {
      raf = 0;
      hardenDocument(document);
    });
  };
  const ignoredContainer = (node: Node | null): boolean => {
    const el = node instanceof view.Element ? node : node?.parentElement;
    return Boolean(
      el?.closest(
        ".monaco-editor .view-lines, .monaco-editor .cursors-layer, .monaco-editor .view-overlays, .monaco-editor .margin-view-overlays, .xterm, .kabiro-runtime-output",
      ),
    );
  };
  const observer = new view.MutationObserver((records) => {
    if (records.some((r) => !ignoredContainer(r.target))) schedule();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "aria-level"],
  });

  const activate = (e: KeyboardEvent) => {
    if ((e.key !== "Enter" && e.key !== " ") || !(e.target instanceof view.Element)) return;
    if (!e.target.matches("#theia-statusBar [role='button']")) return;
    e.preventDefault();
    (e.target as HTMLElement).click();
  };
  document.addEventListener("keydown", activate);
  return () => {
    if (raf) view.cancelAnimationFrame(raf);
    observer.disconnect();
    document.removeEventListener("keydown", activate);
  };
}
