export type BridgePin = {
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
  | { kind: "selected"; token: string; selectionId: string; selected: Element | null }
  | { kind: "failed"; token: string; reason: string }
  | { kind: "disposed" };

type BridgeSession = ReturnType<typeof createBridgeSession>;

// Self-contained kabiro serialized into the isolated App origin bridge script.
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
    renderer: undefined as Promise<void> | undefined,
  };

  const currentToken = () =>
    state.phase.kind === "disconnected" || state.phase.kind === "disposed" ? "" : state.phase.token;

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
    isSelectionCurrent(selectionId: string, requestToken: string, expectedPage?: string) {
      return (
        state.phase.kind === "selected" &&
        state.phase.selectionId === selectionId &&
        state.phase.token === requestToken &&
        (expectedPage === undefined || location.pathname === expectedPage)
      );
    },
    enterSelect(token: string, mode: unknown, initialTarget: Element | null) {
      if (state.phase.kind === "disposed") return state.phase;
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
    fail(reason: string) {
      const token = currentToken();
      state.phase = token ? { kind: "failed", token, reason } : { kind: "disconnected" };
      return state.phase;
    },
    dispose() {
      state.phase = { kind: "disposed" };
      state.pins = [];
      return state.phase;
    },
    applyTheme(raw: unknown) {
      if (!raw || typeof raw !== "object") return false;
      const theme = raw as Record<string, unknown>;
      const validColor = (value: unknown): value is string =>
        typeof value === "string" && value.length <= 80 && CSS.supports("color", value);
      if (validColor(theme["accent"])) state.theme.accent = theme["accent"];
      if (validColor(theme["foreground"])) state.theme.foreground = theme["foreground"];
      if (
        typeof theme["fontFamily"] === "string" &&
        theme["fontFamily"].length <= 256 &&
        CSS.supports("font-family", theme["fontFamily"])
      )
        state.theme.fontFamily = theme["fontFamily"];
      if (typeof theme["fontSize"] === "string" && /^(?:1[0-9]|20)px$/.test(theme["fontSize"]))
        state.theme.fontSize = theme["fontSize"];
      return true;
    },
    setPins(raw: unknown[]) {
      state.pins = raw
        .slice(0, 100)
        .filter((pin: unknown): pin is BridgePin =>
          Boolean(
            pin &&
              typeof pin === "object" &&
              "id" in pin &&
              typeof pin.id === "string" &&
              "selector" in pin &&
              typeof pin.selector === "string" &&
              pin.selector.length <= 1_000 &&
              "label" in pin &&
              typeof pin.label === "string" &&
              pin.label.length <= 12 &&
              "element" in pin &&
              typeof pin.element === "string" &&
              pin.element.length <= 1_000,
          ),
        );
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
    loadRenderer(loader: () => Promise<void>) {
      state.renderer ??= loader();
      return state.renderer;
    },
  };
}

type BridgeDom = ReturnType<typeof createBridgeDom>;

// Runs on the isolated App origin, without Kabiro credentials or decision authority.
export function previewBridge(origin: string) {
  return `(${installPreviewBridge.toString()})(${JSON.stringify(origin)}, ${createBridgeSession.toString()}, ${createBridgeDom.toString()})`;
}

// Self-contained DOM overlay helper serialized into the isolated App origin bridge script.
// Must not reference any outer module bindings.
function createBridgeDom(scriptSource: string | undefined) {
  const decoration = document.createElement("div");
  decoration.dataset["kabiroReview"] = "";
  decoration.tabIndex = -1;

  const outline = document.createElement("div");
  outline.setAttribute("aria-hidden", "true");
  Object.assign(outline.style, {
    position: "fixed",
    pointerEvents: "none",
    border: "2px solid Highlight",
    background: "transparent",
    zIndex: "2147483646",
    display: "none",
    boxSizing: "border-box",
    borderRadius: "4px",
  });

  const announcement = document.createElement("div");
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-live", "polite");
  Object.assign(announcement.style, {
    position: "fixed",
    width: "1px",
    height: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
  });

  const pinLayer = document.createElement("div");
  decoration.append(outline, announcement, pinLayer);

  function label(node: Element) {
    const referenced = (node.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .slice(0, 5)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    const field =
      node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement;
    const name = (
      node.getAttribute("aria-label") ||
      referenced.trim() ||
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
  }

  function selector(node: Element) {
    const path: string[] = [];
    for (
      let current: Element | null = node;
      current && path.length < 12;
      current = current.parentElement
    ) {
      if (current === document.documentElement) {
        path.unshift("html");
        break;
      }
      if (current.id && document.querySelectorAll(`#${CSS.escape(current.id)}`).length === 1) {
        path.unshift(`#${CSS.escape(current.id)}`);
        break;
      }
      const siblings = current.parentElement
        ? [...current.parentElement.children].filter((item) => item.tagName === current.tagName)
        : [];
      path.unshift(
        `${current.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(current) + 1})`,
      );
    }
    const value = path.join(" > ");
    return value.length <= 1_000 ? value : undefined;
  }

  function loadRendererScript() {
    return new Promise<void>((resolve, reject) => {
      if (!scriptSource) return reject(new Error("Context renderer is unavailable"));
      const script = document.createElement("script");
      script.dataset["kabiroReview"] = "";
      script.src = new URL("./review-renderer.js", scriptSource).href;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("App policy did not allow a context image"));
      document.head.append(script);
    });
  }

  return {
    label,
    selector,
    loadRendererScript,
    contains: (node: Node) => decoration.contains(node),
    isPinButton: (node: Element): node is HTMLButtonElement =>
      node instanceof HTMLButtonElement && pinLayer.contains(node),
    isOwned: (node: Node) =>
      decoration.contains(node) ||
      (node instanceof Element && Boolean(node.closest("[data-kabiro-review]"))),
    ensureAttached() {
      if (!decoration.isConnected) document.documentElement.append(decoration);
    },
    focusDecoration() {
      decoration.focus({ preventScroll: true });
    },
    announce(text: string) {
      announcement.textContent = text;
    },
    applyTheme(theme: BridgeTheme) {
      outline.style.borderColor = theme.accent;
      outline.style.backgroundColor = `color-mix(in srgb, ${theme.accent} 8%, transparent)`;
    },
    showOutline(node: Element) {
      const rect = node.getBoundingClientRect();
      Object.assign(outline.style, {
        display: "block",
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
    },
    hideOutline() {
      outline.style.display = "none";
    },
    clearPins() {
      pinLayer.replaceChildren();
    },
    findPinButton(feedbackId: unknown) {
      return [...pinLayer.querySelectorAll("button")].find(
        (node) => node.dataset["feedbackId"] === feedbackId,
      );
    },
    targets() {
      return [
        ...document.querySelectorAll(
          "h1,h2,h3,p,label,button,a,input,select,textarea,[role=button],[tabindex]",
        ),
      ]
        .filter(
          (node) =>
            !decoration.contains(node) &&
            node.getBoundingClientRect().width > 0 &&
            node.getBoundingClientRect().height > 0,
        )
        .slice(0, 2_000)
        .concat([...pinLayer.querySelectorAll("button")]);
    },
    drawPins(pins: readonly BridgePin[], theme: BridgeTheme, onOpen: (id: string) => void) {
      pinLayer.replaceChildren();
      for (const pin of pins) {
        let node: Element | null = null;
        try {
          node = document.querySelector(pin.selector);
        } catch {
          /* No arbitrary script evaluation. */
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
          onOpen(pin.id);
        });
        pinLayer.append(button);
      }
    },
    async renderContextImage(
      node: Element,
      ensureRenderer: () => Promise<void>,
      stillCurrent: () => boolean,
    ): Promise<string | undefined> {
      // Supplementary element context, never exact-candidate screenshot proof.
      const target = node.closest("label") ?? node;
      const rect = target.getBoundingClientRect();
      if (
        rect.width > 2560 ||
        rect.height > 1600 ||
        target.querySelectorAll("*").length > 2000 ||
        target.matches('input[type="password"],iframe,canvas,video')
      )
        throw new Error("Element exceeds the context image bound");
      await Promise.race([
        ensureRenderer(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Context image timed out")), 3_000),
        ),
      ]);
      if (!stillCurrent()) return undefined;
      const library = (
        globalThis as unknown as {
          modernScreenshot?: {
            createContext(
              node: Element,
              options: Record<string, unknown>,
            ): Promise<{ sandbox?: HTMLIFrameElement }>;
            domToJpeg(context: { sandbox?: HTMLIFrameElement }): Promise<string>;
            destroyContext(context: { sandbox?: HTMLIFrameElement }): void;
          };
        }
      ).modernScreenshot;
      if (!library) throw new Error("Context renderer unavailable");
      const context = await library.createContext(target, {
        type: "image/jpeg",
        quality: 0.86,
        scale: 1,
        timeout: 2_000,
        maximumCanvasSize: 2560,
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        filter: (child: Node) =>
          !(child instanceof Element) ||
          (!decoration.contains(child) &&
            !child.matches('input[type="password"],script,iframe,video,canvas')),
        onCloneEachNode: (child: Node) => {
          if (child instanceof HTMLInputElement && child.type === "password") child.value = "";
        },
      });
      // The renderer uses a hidden document to compare default styles. Own that
      // node so its insertion/removal cannot masquerade as an App state change.
      const styles = document.createElement("iframe");
      styles.setAttribute("aria-hidden", "true");
      styles.tabIndex = -1;
      Object.assign(styles.style, {
        position: "fixed",
        width: "0",
        height: "0",
        visibility: "hidden",
      });
      decoration.append(styles);
      context.sandbox = styles;
      try {
        const image = await library.domToJpeg(context);
        if (!stillCurrent()) return undefined;
        if (!image.startsWith("data:image/jpeg;base64,") || image.length > 2_800_000)
          throw new Error("Context image exceeds its bound");
        return image;
      } finally {
        library.destroyContext(context);
        styles.remove();
      }
    },
  };
}

function installPreviewBridge(
  kabiroOrigin: string,
  createSession: (initialPage: string) => BridgeSession,
  createDom: (scriptSource: string | undefined) => BridgeDom,
) {
  const scriptSource = (document.currentScript as HTMLScriptElement | null)?.src;
  const session = createSession(location.pathname);
  const dom = createDom(scriptSource);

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
    }).catch(() => {});
  };
  const activity = (event: Event) => {
    if (event.isTrusted) reportUse();
  };
  document.addEventListener("pointerdown", activity, { passive: true });
  document.addEventListener("wheel", activity, { passive: true });
  document.addEventListener("keydown", activity);

  const reportLocation = () => {
    parent.postMessage(
      {
        type: "kabiro-preview-location",
        path: `${location.pathname}${location.search ?? ""}${location.hash ?? ""}`,
      },
      kabiroOrigin,
    );
  };

  if (typeof history !== "undefined") {
    const wrapHistory = (method: "pushState" | "replaceState") => {
      const original = history[method];
      if (typeof original !== "function") return;
      history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
        const result = original.apply(this, args);
        reportLocation();
        return result;
      };
    };
    wrapHistory("pushState");
    wrapHistory("replaceState");
  }

  const send = (data: Record<string, unknown>) => {
    parent.postMessage(
      { ...data, token: session.token(), documentId: session.documentId() },
      kabiroOrigin,
    );
  };

  function invalidate() {
    dom.hideOutline();
    dom.clearPins();
    if (session.invalidate(location.pathname))
      send({ type: "kabiro-review-ready", page: session.page() });
  }

  function drawPins() {
    if (!session.isActive()) {
      dom.clearPins();
      return;
    }
    if (location.pathname !== session.page()) {
      invalidate();
      return;
    }
    dom.drawPins(session.pins(), session.theme(), (feedbackId) =>
      send({ type: "kabiro-review-open-feedback", feedbackId }),
    );
  }

  async function captureContextImage(node: Element, id: string, page: string) {
    const requestToken = session.token();
    try {
      const image = await dom.renderContextImage(
        node,
        () => session.loadRenderer(dom.loadRendererScript),
        () => session.isSelectionCurrent(id, requestToken, page),
      );
      if (image !== undefined)
        send({ type: "kabiro-review-context-image", selectionId: id, image });
    } catch {
      if (session.isSelectionCurrent(id, requestToken))
        send({ type: "kabiro-review-context-image", selectionId: id, image: null });
    }
  }

  function choose(node: Element) {
    const rect = node.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, rect.x));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.y));
    const selectionId = crypto.randomUUID();
    session.choose(node, selectionId);
    dom.showOutline(node);
    dom.announce("");
    const page = location.pathname;
    send({
      type: "kabiro-review-selection",
      selectionId,
      page,
      element: dom.label(node),
      selector: dom.selector(node),
      region: {
        x: x / innerWidth,
        y: y / innerHeight,
        width: Math.max(1, Math.min(rect.width, innerWidth - x)) / innerWidth,
        height: Math.max(1, Math.min(rect.height, innerHeight - y)) / innerHeight,
      },
    });
    void captureContextImage(node, selectionId, page);
  }

  function handleNavigateMessage(data: { action?: unknown; path?: unknown }) {
    const action = data.action;
    if (action === "back") history.back();
    else if (action === "forward") history.forward();
    else if (action === "reload") location.reload();
    else if (
      action === "goto" &&
      typeof data.path === "string" &&
      data.path.startsWith("/") &&
      !data.path.startsWith("//")
    ) {
      location.assign(data.path);
    }
  }

  function handleSelectMessage(data: { token: string; mode?: string; theme?: unknown }) {
    if (session.applyTheme(data.theme)) dom.applyTheme(session.theme());
    dom.hideOutline();
    dom.ensureAttached();
    const initial = data.mode === "element" ? (dom.targets()[0] ?? document.body) : null;
    const phase = session.enterSelect(data.token, data.mode, initial);
    if (phase.kind === "waiting" && phase.selected) {
      dom.showOutline(phase.selected);
      dom.focusDecoration();
      dom.announce("Comment mode. Tab changes element, Enter selects, Escape exits.");
    } else {
      dom.announce("");
    }
    drawPins();
    if (phase.kind === "waiting") send({ type: "kabiro-review-ready", page: location.pathname });
  }

  function handleReviewMessage(data: {
    type?: unknown;
    token: string;
    documentId?: unknown;
    feedbackId?: unknown;
    pins?: unknown;
    mode?: string;
    theme?: unknown;
  }) {
    if (data.type === "kabiro-review-focus-feedback") {
      if (!session.matchesParent(data.token, data.documentId)) return;
      const button = dom.findPinButton(data.feedbackId);
      if (button) {
        session.focusElement(button);
        button.focus({ preventScroll: true });
      }
      return;
    }
    if (data.type === "kabiro-review-pins") {
      if (!session.matchesParent(data.token, data.documentId) || !Array.isArray(data.pins)) return;
      session.setPins(data.pins);
      drawPins();
      return;
    }
    if (data.type === "kabiro-review-select") handleSelectMessage(data);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== kabiroOrigin) return;
    if (event.isTrusted && event.data?.type === "kabiro-runtime-use") {
      reportUse();
      reportLocation();
      return;
    }
    if (event.isTrusted && event.data?.type === "kabiro-preview-navigate") {
      handleNavigateMessage(event.data);
      return;
    }
    if (typeof event.data?.token !== "string") return;
    handleReviewMessage(event.data);
  });

  window.addEventListener(
    "pointermove",
    (event) => {
      if (session.isWaiting() && event.target instanceof Element && !dom.contains(event.target)) {
        session.hover(event.target);
        dom.showOutline(event.target);
      }
    },
    true,
  );

  for (const name of ["pointerdown", "pointerup", "click"] as const) {
    window.addEventListener(
      name,
      (event) => {
        if (!session.isActive() || dom.contains(event.target as Node)) return;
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

  function stepFocusTarget(shiftKey: boolean) {
    const nodes = dom.targets();
    const current = session.selectedElement();
    const index = current ? nodes.indexOf(current) : -1;
    const next = nodes[(index + (shiftKey ? -1 : 1) + nodes.length) % nodes.length] ?? null;
    session.hover(next);
    if (!next) return;
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    dom.showOutline(next);
    dom.announce(dom.label(next));
  }

  function activateSelectedElement() {
    const current = session.selectedElement();
    if (!current) return;
    if (dom.isPinButton(current)) current.click();
    else choose(current);
  }

  window.addEventListener(
    "keydown",
    (event) => {
      if (!session.isActive()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") {
        session.cancel();
        dom.hideOutline();
        drawPins();
        send({ type: "kabiro-review-cancel" });
        return;
      }
      if (!session.isWaiting()) return;
      if (event.key === "Tab") stepFocusTarget(event.shiftKey);
      else if (event.key === "Enter" || event.key === " ") activateSelectedElement();
    },
    true,
  );

  const reposition = () =>
    session.scheduleFrame(() => {
      const current = session.selectedElement();
      if (current && session.isActive()) dom.showOutline(current);
      drawPins();
    });
  window.addEventListener("scroll", reposition, true);
  window.addEventListener("resize", reposition);
  window.addEventListener("input", invalidate, true);
  window.addEventListener("change", invalidate, true);
  const onRouteChange = () => {
    invalidate();
    reportLocation();
  };
  window.addEventListener("popstate", onRouteChange);
  window.addEventListener("hashchange", onRouteChange);
  const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
  navigation?.addEventListener("currententrychange", onRouteChange);

  new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          !dom.isOwned(record.target) &&
          (record.type !== "childList" ||
            [...record.addedNodes, ...record.removedNodes].some((node) => !dom.isOwned(node))),
      )
    )
      invalidate();
  }).observe(document.documentElement, {
    childList: true,
    characterData: true,
    attributes: true,
    subtree: true,
  });

  // Kabiro appends this script after the complete HTML document. Show that
  // delivered content without waiting for deferred App modules to finish.
  // This acknowledges document delivery, not App health or hydration.
  // The status is the App's own HTTP answer for this document, so Kabiro can
  // tell an App error page from a connection it failed to make.
  const documentTiming = performance.getEntriesByType("navigation")[0] as
    | { responseStatus?: number }
    | undefined;
  if (parent !== window)
    parent.postMessage(
      { type: "kabiro-preview-document-ready", status: documentTiming?.responseStatus },
      kabiroOrigin,
    );
}
