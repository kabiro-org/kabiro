let cachedBridge: { readonly prefix: string; readonly suffix: string } | undefined;

export function previewBridge(origin: string) {
  cachedBridge ??= {
    prefix: `(${installPreviewBridge.toString()})(`,
    suffix: ")",
  };
  return `${cachedBridge.prefix}${JSON.stringify(origin)}${cachedBridge.suffix}`;
}

function installPreviewBridge(kabiroOrigin: string) {
  const scriptSource = (document.currentScript as HTMLScriptElement | null)?.src;
  let phase: "disconnected" | "attached" | "waiting" | "selected" = "disconnected";
  let token = "";
  let documentId = crypto.randomUUID();
  let selected: Element | null = null;
  let lastActivityAt = -Infinity;
  let frameScheduled = false;

  const isActive = () => phase === "waiting" || phase === "selected";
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
      (field ? [...(node.labels ?? [])].map((i) => i.textContent).join(" ") : "") ||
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
    parent.postMessage({ ...data, token, documentId }, kabiroOrigin);

  const reportUse = () => {
    const now = Date.now();
    if (document.hidden || !scriptSource || now - lastActivityAt < 15_000) return;
    lastActivityAt = now;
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
    if (innerWidth <= 0 || innerHeight <= 0 || !token) return;
    const r = node.getBoundingClientRect();
    const [x, y] = [
      Math.max(0, Math.min(innerWidth - 1, r.x)),
      Math.max(0, Math.min(innerHeight - 1, r.y)),
    ];
    phase = "selected";
    selected = node;
    showOutline(node);
    send({
      type: "kabiro-review-selection",
      selectionId: crypto.randomUUID(),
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
      token = d["token"];
      if (d["mode"] === "element") {
        phase = "waiting";
        selected = document.body;
        send({ type: "kabiro-review-ready", page: location.pathname });
      } else {
        phase = "attached";
        selected = null;
      }
    }
  });

  window.addEventListener(
    "pointermove",
    (e) => {
      if (phase === "waiting" && e.target instanceof Element && e.target !== outline) {
        selected = e.target;
        showOutline(e.target);
      }
    },
    true,
  );
  for (const name of ["pointerdown", "pointerup", "click"] as const)
    window.addEventListener(
      name,
      (e) => {
        if (!isActive() || e.target === outline) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (name === "click" && phase === "waiting" && e.target instanceof Element)
          choose(e.target);
      },
      true,
    );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!isActive() || e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      phase = token ? "attached" : "disconnected";
      selected = null;
      outline.style.display = "none";
      send({ type: "kabiro-review-cancel" });
    },
    true,
  );

  const reposition = () => {
    if (frameScheduled || !isActive()) return;
    frameScheduled = true;
    requestAnimationFrame(() => {
      frameScheduled = false;
      if (selected && isActive()) showOutline(selected);
    });
  };
  const onRouteChange = () => {
    outline.style.display = "none";
    documentId = crypto.randomUUID();
    if (token) send({ type: "kabiro-review-ready", page: location.pathname });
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
