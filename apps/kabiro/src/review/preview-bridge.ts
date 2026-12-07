import { type BridgeDom, createBridgeDom } from "./preview-bridge-dom";
import { type BridgeSession, createBridgeSession } from "./preview-bridge-state";

// Runs on the isolated App origin, without Kabiro credentials or decision authority.
export function previewBridge(origin: string) {
  return `(${installPreviewBridge.toString()})(${JSON.stringify(origin)}, ${createBridgeSession.toString()}, ${createBridgeDom.toString()})`;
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
    send({ type: "kabiro-review-ready", page: location.pathname });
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
