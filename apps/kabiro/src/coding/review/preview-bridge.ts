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
    lastActivityAt: -Infinity,
    frameScheduled: false,
  };
  const currentToken = () => (state.phase.kind === "disconnected" ? "" : state.phase.token);
  return {
    phase: () => state.phase,
    documentId: () => state.documentId,
    page: () => state.page,
    token: currentToken,
    isActive: () => state.phase.kind === "waiting" || state.phase.kind === "selected",
    isWaiting: () => state.phase.kind === "waiting",
    selectedElement: () =>
      state.phase.kind === "waiting" || state.phase.kind === "selected"
        ? state.phase.selected
        : null,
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
    invalidate(nextPage: string) {
      state.documentId = crypto.randomUUID();
      state.page = nextPage;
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

export function previewBridge(origin: string) {
  serializedBridgeParts ??= {
    prefix: `(${installPreviewBridge.toString()})(`,
    suffix: `, ${createBridgeSession.toString()})`,
  };
  return `${serializedBridgeParts.prefix}${JSON.stringify(origin)}${serializedBridgeParts.suffix}`;
}

function installPreviewBridge(
  kabiroOrigin: string,
  createSession: (initialPage: string) => BridgeSession,
) {
  const scriptSource = (document.currentScript as HTMLScriptElement | null)?.src;
  const session = createSession(location.pathname);
  const outline = document.createElement("div");
  outline.dataset["kabiroReview"] = "";
  outline.setAttribute("aria-hidden", "true");
  Object.assign(outline.style, {
    position: "fixed",
    pointerEvents: "none",
    border: "2px solid Highlight",
    background: "color-mix(in srgb, Highlight 8%, transparent)",
    zIndex: "2147483646",
    display: "none",
    boxSizing: "border-box",
    borderRadius: "4px",
  });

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
      const sibs = cur.parentElement
        ? [...cur.parentElement.children].filter((i) => i.tagName === cur.tagName)
        : [];
      path.unshift(`${cur.tagName.toLowerCase()}:nth-of-type(${sibs.indexOf(cur) + 1})`);
    }
    const v = path.join(" > ");
    return v.length <= 1_000 ? v : undefined;
  };

  const showOutline = (node: Element) => {
    const r = node.getBoundingClientRect();
    Object.assign(outline.style, {
      display: "block",
      left: `${r.x}px`,
      top: `${r.y}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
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
    if (target.origin !== location.origin) return;
    target.pathname = target.pathname.replace(/[^/]+$/, "activity");
    target.search = "";
    void fetch(target, {
      method: "POST",
      credentials: "same-origin",
      signal: AbortSignal.timeout(420_000),
    }).catch(() => undefined);
  };
  for (const name of ["pointerdown", "wheel", "keydown"] as const)
    document.addEventListener(
      name,
      (e) => {
        if (e.isTrusted) reportUse();
      },
      name === "keydown" ? undefined : { passive: true },
    );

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
        const res = original.apply(this, args);
        reportLocation();
        return res;
      };
    }
  }

  function choose(node: Element) {
    if (innerWidth <= 0 || innerHeight <= 0) return;
    const r = node.getBoundingClientRect();
    const [x, y] = [
      Math.max(0, Math.min(innerWidth - 1, r.x)),
      Math.max(0, Math.min(innerHeight - 1, r.y)),
    ];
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
        width: Math.max(1, Math.min(r.width, innerWidth - x)) / innerWidth,
        height: Math.max(1, Math.min(r.height, innerHeight - y)) / innerHeight,
      },
    });
  }

  function handleNavigate(d: Record<string, unknown>) {
    if (d["action"] === "back") history.back();
    else if (d["action"] === "forward") history.forward();
    else if (d["action"] === "reload") location.reload();
    else if (
      d["action"] === "goto" &&
      typeof d["path"] === "string" &&
      d["path"].startsWith("/") &&
      !d["path"].startsWith("//")
    )
      location.assign(d["path"]);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== kabiroOrigin) return;
    const d = event.data as Record<string, unknown> | null;
    if (!d) return;
    if (event.isTrusted && d["type"] === "kabiro-runtime-use") {
      reportUse();
      reportLocation();
    } else if (event.isTrusted && d["type"] === "kabiro-preview-navigate") {
      handleNavigate(d);
    } else if (d["type"] === "kabiro-review-select" && typeof d["token"] === "string") {
      outline.style.display = "none";
      if (!outline.isConnected) document.documentElement.append(outline);
      const phase = session.enterSelect(
        d["token"],
        d["mode"],
        d["mode"] === "element" ? document.body : null,
      );
      if (phase.kind === "waiting") send({ type: "kabiro-review-ready", page: location.pathname });
    }
  });

  window.addEventListener(
    "pointermove",
    (e) => {
      if (session.isWaiting() && e.target instanceof Element && e.target !== outline) {
        session.hover(e.target);
        showOutline(e.target);
      }
    },
    true,
  );
  for (const name of ["pointerdown", "pointerup", "click"] as const)
    window.addEventListener(
      name,
      (e) => {
        if (!session.isActive() || e.target === outline) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (name === "click" && session.isWaiting() && e.target instanceof Element) {
          session.hover(e.target);
          choose(e.target);
        }
      },
      true,
    );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!session.isActive() || e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      session.cancel();
      outline.style.display = "none";
      send({ type: "kabiro-review-cancel" });
    },
    true,
  );

  const reposition = () =>
    session.scheduleFrame(() => {
      const cur = session.selectedElement();
      if (cur && session.isActive()) showOutline(cur);
    });
  const onRouteChange = () => {
    outline.style.display = "none";
    if (session.invalidate(location.pathname))
      send({ type: "kabiro-review-ready", page: session.page() });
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
  const nav = performance.getEntriesByType("navigation")[0] as
    | { responseStatus?: number }
    | undefined;
  if (parent !== window)
    parent.postMessage(
      { type: "kabiro-preview-document-ready", status: nav?.responseStatus },
      kabiroOrigin,
    );
}
