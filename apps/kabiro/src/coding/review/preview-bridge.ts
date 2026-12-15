type BridgePin = {
  id: string;
  selector: string;
  label: string;
  element: string;
};

type BridgeTheme = {
  accent: string;
  foreground: string;
  fontFamily: string;
  fontSize: string;
};

type BridgePhase =
  | { kind: "disconnected" }
  | { kind: "attached"; token: string }
  | { kind: "waiting"; token: string; selected: Element | null }
  | { kind: "selected"; token: string; selectionId: string; selected: Element | null };

type BridgeSession = ReturnType<typeof createBridgeSession>;

// Self-contained session state serialized into the isolated App origin bridge script.
// Must not reference any outer module bindings.
export function createBridgeSession(initialPage: string) {
  const state = {
    phase: { kind: "disconnected" } as BridgePhase,
    documentId: crypto.randomUUID(),
    page: initialPage,
    pins: [] as BridgePin[],
    theme: {
      accent: "Highlight",
      foreground: "HighlightText",
      fontFamily: "system-ui",
      fontSize: "13px",
    } as BridgeTheme,
    lastActivityAt: -Infinity,
    frameScheduled: false,
  };

  const currentToken = () => (state.phase.kind === "disconnected" ? "" : state.phase.token);
  const strMax = (value: unknown, max: number): value is string =>
    typeof value === "string" && value.length <= max;

  return {
    phase: () => state.phase,
    documentId: () => state.documentId,
    page: () => state.page,
    pins: () => state.pins,
    theme: () => state.theme,
    token: currentToken,
    isActive: () => state.phase.kind === "waiting" || state.phase.kind === "selected",
    isWaiting: () => state.phase.kind === "waiting",
    selectedElement: () =>
      state.phase.kind === "waiting" || state.phase.kind === "selected"
        ? state.phase.selected
        : null,
    matchesParent(token: unknown, documentId: unknown) {
      const active = currentToken();
      return Boolean(active && token === active && documentId === state.documentId);
    },
    enterSelect(token: string, mode: unknown, initialTarget: Element | null) {
      state.phase =
        mode === "element"
          ? { kind: "waiting", token, selected: initialTarget }
          : { kind: "attached", token };
      return state.phase;
    },
    hover(node: Element | null) {
      if (state.phase.kind === "waiting") state.phase = { ...state.phase, selected: node };
    },
    focusElement(node: Element) {
      if (state.phase.kind === "waiting" || state.phase.kind === "selected")
        state.phase = { ...state.phase, selected: node };
    },
    choose(node: Element, selectionId: string) {
      const token = currentToken();
      if (!token) return state.phase;
      state.phase = { kind: "selected", token, selectionId, selected: node };
      return state.phase;
    },
    cancel() {
      const token = currentToken();
      state.phase = token ? { kind: "attached", token } : { kind: "disconnected" };
      return state.phase;
    },
    applyTheme(raw: unknown) {
      if (!raw || typeof raw !== "object") return false;
      const theme = raw as Record<string, unknown>;
      const validColor = (v: unknown): v is string => strMax(v, 80) && CSS.supports("color", v);
      if (validColor(theme["accent"])) state.theme.accent = theme["accent"];
      if (validColor(theme["foreground"])) state.theme.foreground = theme["foreground"];
      if (strMax(theme["fontFamily"], 256) && CSS.supports("font-family", theme["fontFamily"]))
        state.theme.fontFamily = theme["fontFamily"];
      if (typeof theme["fontSize"] === "string" && /^(?:1[0-9]|20)px$/.test(theme["fontSize"]))
        state.theme.fontSize = theme["fontSize"];
      return true;
    },
    setPins(raw: unknown[]) {
      state.pins = raw.slice(0, 100).filter((pin: unknown): pin is BridgePin => {
        if (!pin || typeof pin !== "object") return false;
        const p = pin as Record<string, unknown>;
        return (
          typeof p["id"] === "string" &&
          strMax(p["selector"], 1_000) &&
          strMax(p["label"], 12) &&
          strMax(p["element"], 1_000)
        );
      });
    },
    invalidate(nextPage: string) {
      state.documentId = crypto.randomUUID();
      state.page = nextPage;
      state.pins = [];
      if (state.phase.kind === "selected") state.phase = { ...state.phase, selectionId: "" };
      return Boolean(currentToken());
    },
    claimActivity(now: number) {
      if (now - state.lastActivityAt < 15_000) return false;
      state.lastActivityAt = now;
      return true;
    },
    scheduleFrame(run: () => void) {
      if (state.frameScheduled || !this.isActive()) return;
      state.frameScheduled = true;
      requestAnimationFrame(() => {
        state.frameScheduled = false;
        run();
      });
    },
  };
}

let serializedBridgeParts: { readonly prefix: string; readonly suffix: string } | undefined;

// Runs on the isolated App origin, without Kabiro credentials or decision authority.
export function previewBridge(origin: string) {
  if (serializedBridgeParts === undefined) {
    serializedBridgeParts = {
      prefix: `(${installPreviewBridge.toString()})(`,
      suffix: `, ${createBridgeSession.toString()})`,
    };
  }
  return `${serializedBridgeParts.prefix}${JSON.stringify(origin)}${serializedBridgeParts.suffix}`;
}

function installPreviewBridge(
  kabiroOrigin: string,
  createSession: (initialPage: string) => BridgeSession,
) {
  const scriptSource = (document.currentScript as HTMLScriptElement | null)?.src;
  const session = createSession(location.pathname);

  const mkDiv = (styles?: Partial<CSSStyleDeclaration>) => {
    const el = document.createElement("div");
    if (styles) Object.assign(el.style, styles);
    return el;
  };
  const decoration = mkDiv();
  decoration.dataset["kabiroReview"] = "";
  const outline = mkDiv({
    position: "fixed",
    pointerEvents: "none",
    border: "2px solid Highlight",
    background: "transparent",
    zIndex: "2147483646",
    display: "none",
    boxSizing: "border-box",
    borderRadius: "4px",
  });
  outline.setAttribute("aria-hidden", "true");
  const pinLayer = mkDiv();
  decoration.append(outline, pinLayer);

  const label = (node: Element) => {
    const field =
      node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement;
    const name = (
      node.getAttribute("aria-label") ||
      (node.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .slice(0, 5)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim() ||
      (field ? [...(node.labels ?? [])].map((item) => item.textContent).join(" ") : "") ||
      node.getAttribute("alt") ||
      node.textContent ||
      ""
    )
      .trim()
      .replace(/\s+/g, " ");
    const role = field
      ? node instanceof HTMLInputElement && node.type === "checkbox"
        ? "checkbox"
        : "field"
      : node.matches("button,[role=button]")
        ? "button"
        : node.matches("a[href]")
          ? "link"
          : "";
    return (name ? `${name}${role ? ` ${role}` : ""}` : "Selected area").trim().slice(0, 1_000);
  };

  const selector = (node: Element) => {
    const path: string[] = [];
    for (let cur: Element | null = node; cur && path.length < 12; cur = cur.parentElement) {
      if (cur === document.documentElement) {
        path.unshift("html");
        break;
      }
      if (cur.id && document.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
        path.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      const siblings = cur.parentElement
        ? [...cur.parentElement.children].filter((item) => item.tagName === cur.tagName)
        : [];
      path.unshift(`${cur.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(cur) + 1})`);
    }
    const value = path.join(" > ");
    return value.length <= 1_000 ? value : undefined;
  };

  const showOutline = (node: Element) => {
    const rect = node.getBoundingClientRect();
    Object.assign(outline.style, {
      display: "block",
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
  };

  const send = (data: Record<string, unknown>) =>
    parent.postMessage(
      { ...data, token: session.token(), documentId: session.documentId() },
      kabiroOrigin,
    );

  const reportUse = () => {
    if (document.hidden || !scriptSource || !session.claimActivity(Date.now())) return;
    const target = new URL(scriptSource);
    if (
      target.origin !== location.origin ||
      !target.pathname.endsWith("/__kabiro/review-bridge.js")
    )
      return;
    target.pathname = target.pathname.replace(/review-bridge\.js$/, "activity");
    target.search = "";
    void fetch(target, {
      method: "POST",
      credentials: "same-origin",
      signal: AbortSignal.timeout(420_000),
    }).catch(() => undefined);
  };
  for (const name of ["pointerdown", "wheel", "keydown"] as const) {
    document.addEventListener(
      name,
      (e) => {
        if (e.isTrusted) reportUse();
      },
      name === "keydown" ? undefined : { passive: true },
    );
  }

  const reportLocation = () =>
    parent.postMessage(
      {
        type: "kabiro-preview-location",
        path: `${location.pathname}${location.search ?? ""}${location.hash ?? ""}`,
      },
      kabiroOrigin,
    );

  if (typeof history !== "undefined") {
    for (const method of ["pushState", "replaceState"] as const) {
      const original = history[method];
      if (typeof original !== "function") continue;
      history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
        const result = original.apply(this, args);
        reportLocation();
        return result;
      };
    }
  }

  function invalidate() {
    outline.style.display = "none";
    pinLayer.replaceChildren();
    if (session.invalidate(location.pathname))
      send({ type: "kabiro-review-ready", page: session.page() });
  }

  function drawPins() {
    pinLayer.replaceChildren();
    if (!session.isActive()) return;
    if (location.pathname !== session.page()) return invalidate();
    const theme = session.theme();
    for (const pin of session.pins()) {
      let node: Element | null = null;
      try {
        node = document.querySelector(pin.selector);
      } catch {
        /* Invalid selector. */
      }
      if (!node || decoration.contains(node) || label(node) !== pin.element) continue;
      const rect = node.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight || !rect.width || !rect.height) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = pin.label;
      button.dataset["feedbackId"] = pin.id;
      button.setAttribute("aria-label", `Open feedback ${pin.label}`);
      Object.assign(button.style, {
        position: "fixed",
        left: `${Math.min(innerWidth - 32, Math.max(0, rect.right - 14))}px`,
        top: `${Math.max(0, rect.top - 14)}px`,
        width: "32px",
        height: "32px",
        border: `2px solid ${theme.foreground}`,
        borderRadius: "50% 50% 50% 3px",
        background: theme.accent,
        color: theme.foreground,
        fontFamily: theme.fontFamily,
        fontSize: theme.fontSize,
        zIndex: "2147483647",
        cursor: "pointer",
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        send({ type: "kabiro-review-open-feedback", feedbackId: pin.id });
      });
      pinLayer.append(button);
    }
  }

  function choose(node: Element) {
    if (innerWidth <= 0 || innerHeight <= 0) return;
    const rect = node.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, rect.x));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.y));
    const selectionId = crypto.randomUUID();
    session.choose(node, selectionId);
    showOutline(node);
    send({
      type: "kabiro-review-selection",
      selectionId,
      page: location.pathname,
      element: label(node),
      selector: selector(node),
      region: {
        x: x / innerWidth,
        y: y / innerHeight,
        width: Math.max(1, Math.min(rect.width, innerWidth - x)) / innerWidth,
        height: Math.max(1, Math.min(rect.height, innerHeight - y)) / innerHeight,
      },
    });
  }

  function handleNavigate(d: { action?: unknown; path?: unknown }) {
    if (d.action === "back") history.back();
    else if (d.action === "forward") history.forward();
    else if (d.action === "reload") location.reload();
    else if (
      d.action === "goto" &&
      typeof d.path === "string" &&
      d.path.startsWith("/") &&
      !d.path.startsWith("//")
    )
      location.assign(d.path);
  }

  function handleSelect(d: Record<string, unknown>, token: string) {
    if (session.applyTheme(d["theme"])) {
      outline.style.borderColor = session.theme().accent;
      outline.style.backgroundColor = `color-mix(in srgb, ${session.theme().accent} 8%, transparent)`;
    }
    outline.style.display = "none";
    if (!decoration.isConnected) document.documentElement.append(decoration);
    const phase = session.enterSelect(
      token,
      d["mode"],
      d["mode"] === "element" ? document.body : null,
    );
    drawPins();
    if (phase.kind === "waiting") send({ type: "kabiro-review-ready", page: location.pathname });
  }

  function handleReviewMsg(d: Record<string, unknown>) {
    const token = d["token"] as string;
    if (d["type"] === "kabiro-review-select") return handleSelect(d, token);
    if (!session.matchesParent(token, d["documentId"])) return;
    if (d["type"] === "kabiro-review-focus-feedback") {
      const btn = [...pinLayer.querySelectorAll("button")].find(
        (n) => n.dataset["feedbackId"] === d["feedbackId"],
      );
      if (btn) {
        session.focusElement(btn);
        btn.focus({ preventScroll: true });
      }
    } else if (d["type"] === "kabiro-review-pins" && Array.isArray(d["pins"])) {
      session.setPins(d["pins"]);
      drawPins();
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== kabiroOrigin) return;
    const d = event.data;
    if (event.isTrusted && d?.type === "kabiro-runtime-use") {
      reportUse();
      reportLocation();
    } else if (event.isTrusted && d?.type === "kabiro-preview-navigate") handleNavigate(d);
    else if (typeof d?.token === "string") handleReviewMsg(d);
  });

  window.addEventListener(
    "pointermove",
    (event) => {
      if (
        session.isWaiting() &&
        event.target instanceof Element &&
        !decoration.contains(event.target)
      ) {
        session.hover(event.target);
        showOutline(event.target);
      }
    },
    true,
  );

  for (const name of ["pointerdown", "pointerup", "click"] as const) {
    window.addEventListener(
      name,
      (event) => {
        if (!session.isActive() || decoration.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (name === "click" && session.isWaiting() && event.target instanceof Element) {
          session.hover(event.target);
          choose(event.target);
        }
      },
      true,
    );
  }

  window.addEventListener(
    "keydown",
    (event) => {
      if (!session.isActive() || event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      session.cancel();
      outline.style.display = "none";
      drawPins();
      send({ type: "kabiro-review-cancel" });
    },
    true,
  );

  const reposition = () =>
    session.scheduleFrame(() => {
      const current = session.selectedElement();
      if (current && session.isActive()) showOutline(current);
      drawPins();
    });
  const onRouteChange = () => {
    invalidate();
    reportLocation();
  };
  window.addEventListener("scroll", reposition, true);
  window.addEventListener("resize", reposition);
  window.addEventListener("popstate", onRouteChange);
  window.addEventListener("hashchange", onRouteChange);
  (window as unknown as { navigation?: EventTarget }).navigation?.addEventListener(
    "currententrychange",
    onRouteChange,
  );

  const documentTiming = performance.getEntriesByType("navigation")[0] as
    | { responseStatus?: number }
    | undefined;
  if (parent !== window)
    parent.postMessage(
      { type: "kabiro-preview-document-ready", status: documentTiming?.responseStatus },
      kabiroOrigin,
    );
}
