let cachedBridge: string | undefined;

export function previewBridge(origin: string) {
  cachedBridge ??= `(${installPreviewBridge.toString()})(`;
  return `${cachedBridge}${JSON.stringify(origin)})`;
}

function installPreviewBridge(kabiroOrigin: string) {
  const scriptSource = (document.currentScript as HTMLScriptElement | null)?.src;
  let phase: "disconnected" | "attached" | "waiting" | "selected" = "disconnected";
  let [token, documentId, lastActivityAt, scheduled] = ["", crypto.randomUUID(), -Infinity, false];
  let selected: Element | null = null;
  const isActive = () => phase === "waiting" || phase === "selected";

  const outline = document.createElement("div");
  outline.dataset["kabiroReview"] = "";
  outline.setAttribute("aria-hidden", "true");
  outline.style.cssText =
    "position:fixed;pointer-events:none;border:2px solid Highlight;background:color-mix(in srgb,Highlight 8%,transparent);z-index:2147483646;display:none;box-sizing:border-box;border-radius:4px";

  const label = (n: Element) =>
    (n.getAttribute("aria-label") || n.getAttribute("alt") || n.textContent || "Selected area")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 1_000);

  const selector = (node: Element) => {
    const path: string[] = [];
    for (let cur: Element | null = node; cur && path.length < 10; cur = cur.parentElement) {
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

  const showOutline = (n: Element) => {
    const r = n.getBoundingClientRect();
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
  const reportLoc = () =>
    parent.postMessage(
      {
        type: "kabiro-preview-location",
        path: `${location.pathname}${location.search ?? ""}${location.hash ?? ""}`,
      },
      kabiroOrigin,
    );
  const reportUse = () => {
    const now = Date.now();
    if (document.hidden || !scriptSource || now - lastActivityAt < 15_000) return;
    lastActivityAt = now;
    const u = new URL(scriptSource);
    if (u.origin !== location.origin) return;
    u.pathname = u.pathname.replace(/[^/]+$/, "activity");
    u.search = "";
    void fetch(u, {
      method: "POST",
      credentials: "same-origin",
      signal: AbortSignal.timeout(420_000),
    }).catch(() => undefined);
  };

  for (const name of ["pointerdown", "wheel", "keydown"] as const)
    document.addEventListener(
      name,
      (e) => void (e.isTrusted && reportUse()),
      name === "keydown" ? undefined : { passive: true },
    );
  for (const m of ["pushState", "replaceState"] as const) {
    const orig = typeof history !== "undefined" ? history[m] : undefined;
    if (typeof orig === "function")
      history[m] = function (this: History, ...args: Parameters<History["pushState"]>) {
        const res = orig.apply(this, args);
        reportLoc();
        return res;
      };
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

  function handleNav(d: Record<string, unknown>) {
    const a = d["action"];
    if (a === "back") history.back();
    else if (a === "forward") history.forward();
    else if (a === "reload") location.reload();
    else if (
      a === "goto" &&
      typeof d["path"] === "string" &&
      d["path"].startsWith("/") &&
      !d["path"].startsWith("//")
    )
      location.assign(d["path"]);
  }

  function handleSelect(d: Record<string, unknown>) {
    outline.style.display = "none";
    if (!outline.isConnected) document.documentElement.append(outline);
    token = d["token"] as string;
    phase = d["mode"] === "element" ? "waiting" : "attached";
    selected = phase === "waiting" ? document.body : null;
    if (phase === "waiting") send({ type: "kabiro-review-ready", page: location.pathname });
  }

  function handleAutofill(d: Record<string, unknown>) {
    const username = typeof d["username"] === "string" ? d["username"] : "";
    const password = typeof d["password"] === "string" ? d["password"] : "";
    const setVal = (el: HTMLInputElement | null, val: string) => {
      if (!el || !val) return;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const inputs = [...document.querySelectorAll<HTMLInputElement>("input:not([type=hidden])")];
    const passInput = inputs.find((i) => i.type === "password") ?? null;
    const userInput =
      inputs.find(
        (i) =>
          i.type === "email" ||
          i.autocomplete === "username" ||
          /email|user|login/i.test(`${i.name} ${i.id} ${i.placeholder}`),
      ) ?? null;
    setVal(userInput, username);
    setVal(passInput, password);
  }

  window.addEventListener("message", (event) => {
    const d =
      event.source === parent && event.origin === kabiroOrigin
        ? (event.data as Record<string, unknown> | null)
        : null;
    if (!d) return;
    if (event.isTrusted && d["type"] === "kabiro-runtime-use") {
      reportUse();
      reportLoc();
    } else if (event.isTrusted && d["type"] === "kabiro-preview-navigate") handleNav(d);
    else if (event.isTrusted && d["type"] === "kabiro-preview-autofill") handleAutofill(d);
    else if (
      event.isTrusted &&
      d["type"] === "kabiro-review-select" &&
      typeof d["token"] === "string"
    )
      handleSelect(d);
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
    if (scheduled || !isActive()) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (selected && isActive()) showOutline(selected);
    });
  };
  const onRoute = () => {
    outline.style.display = "none";
    documentId = crypto.randomUUID();
    if (token) send({ type: "kabiro-review-ready", page: location.pathname });
    reportLoc();
  };
  window.addEventListener("scroll", reposition, true);
  window.addEventListener("resize", reposition);
  window.addEventListener("popstate", onRoute);
  window.addEventListener("hashchange", onRoute);
  (window as unknown as { navigation?: EventTarget }).navigation?.addEventListener(
    "currententrychange",
    onRoute,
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
