import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";

export interface McpAppFrameProps {
  toolName: string;
  resourceUri?: string | undefined;
  html: string;
  inputPreview?: string | undefined;
  structuredContent?: Record<string, unknown> | undefined;
  onSendMessage?: ((text: string) => void) | undefined;
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

export const SANDBOX_CSP_META =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; navigate-to 'none';\">";

function findHtmlTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findHtmlCommentEnd(html: string, start: number): number {
  if (html[start + 4] === ">") return start + 5;
  if (html.startsWith("->", start + 4)) return start + 6;
  const end = html.indexOf("-->", start + 4);
  return end === -1 ? -1 : end + 3;
}

function findTagOpenEnd(html: string, start: number, pattern: RegExp, prefixLen: number): number {
  if (!pattern.test(html.slice(start, start + prefixLen))) return -1;
  const end = findHtmlTagEnd(html, start);
  return end === -1 ? -1 : end + 1;
}

export function withSandboxCsp(html: string): string {
  let i = 0;
  const len = html.length;
  let insertAfterLeading = 0;

  while (i < len) {
    while (i < len && /\s/.test(html[i] ?? "")) i += 1;
    if (i >= len) break;

    if (html.startsWith("<!--", i)) {
      const next = findHtmlCommentEnd(html, i);
      if (next === -1) break;
      i = next;
      continue;
    }

    const doctypeNext = /^<!doctype\b/i.test(html.slice(i, i + 10)) ? html.indexOf(">", i + 9) : -1;
    if (doctypeNext !== -1) {
      i = doctypeNext + 1;
      insertAfterLeading = i;
      continue;
    }

    const htmlTagNext = findTagOpenEnd(html, i, /^<html(?=[\s/>])/i, 6);
    if (htmlTagNext !== -1) {
      i = htmlTagNext;
      insertAfterLeading = i;
      continue;
    }

    const headTagNext = findTagOpenEnd(html, i, /^<head(?=[\s/>])/i, 6);
    if (headTagNext !== -1) {
      return `${html.slice(0, headTagNext)}${SANDBOX_CSP_META}${html.slice(headTagNext)}`;
    }

    break;
  }

  if (insertAfterLeading > 0) {
    return `${html.slice(0, insertAfterLeading)}${SANDBOX_CSP_META}${html.slice(insertAfterLeading)}`;
  }
  return `<!doctype html><html><head>${SANDBOX_CSP_META}</head><body>${html}</body></html>`;
}

function openSafeExternalUrl(rawUrl: unknown): void {
  if (typeof rawUrl !== "string") return;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === "https:" &&
      (typeof window === "undefined" || parsed.origin !== window.location.origin)
    ) {
      window.open(parsed.href, "_blank", "noopener,noreferrer");
    }
  } catch {
    /* Ignore malformed URLs from sandboxed app */
  }
}

function handleMcpAppMessage(
  msg: Record<string, unknown>,
  handlers: {
    onResize: (height: number) => void;
    onSendMessage?: ((text: string) => void) | undefined;
    onReady: () => void;
  },
): void {
  const params =
    msg["params"] && typeof msg["params"] === "object"
      ? (msg["params"] as Record<string, unknown>)
      : {};
  if (msg["method"] === "ui/resize") {
    const nextH = Number(params["height"]);
    if (Number.isFinite(nextH) && nextH > 0) {
      handlers.onResize(Math.max(88, Math.min(540, Math.ceil(nextH))));
    }
    return;
  }
  if (msg["method"] === "ui/message") {
    const text = typeof params["text"] === "string" ? params["text"].trim() : "";
    if (text && text.length <= 2_000) handlers.onSendMessage?.(text);
    return;
  }
  if (msg["method"] === "ui/open-link") {
    openSafeExternalUrl(params["url"]);
    return;
  }
  if (msg["method"] === "ui/ready") handlers.onReady();
}

/**
 * Renders a Mastra / MCP Apps `ui://` HTML resource inside a strictly sandboxed iframe
 * (`sandbox="allow-scripts"`, no `allow-same-origin`) and bridges the standard
 * JSON-RPC `postMessage` lifecycle (`ui/notifications/tool-input`,
 * `ui/notifications/tool-result`, `ui/resize`, `ui/message`, `ui/open-link`).
 */
export function McpAppFrame(props: McpAppFrameProps) {
  const [height, setHeight] = createSignal(220);
  let iframeRef: HTMLIFrameElement | undefined;
  let hydrated = false;
  let loadedHtml: string | undefined;

  function currentThemeMode(): "dark" | "light" {
    if (typeof document === "undefined") return "light";
    return document.documentElement.dataset["theme"] === "dark" ? "dark" : "light";
  }

  function postTheme() {
    iframeRef?.contentWindow?.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/theme",
        params: { mode: currentThemeMode(), surface: "embedded" },
      },
      "*",
    );
  }

  function hydrateFrame() {
    if (hydrated) return;
    const win = iframeRef?.contentWindow;
    if (!win) return;
    hydrated = true;
    loadedHtml = props.html;
    postTheme();
    win.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: {
          toolName: props.toolName,
          arguments: parseJsonSafe(props.inputPreview),
        },
      },
      "*",
    );
    win.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          toolName: props.toolName,
          resourceUri: props.resourceUri,
          structuredContent: props.structuredContent ?? {},
        },
      },
      "*",
    );
  }

  const frameInputs = createMemo(
    () => ({
      html: props.html,
      toolName: props.toolName,
      structuredContent: props.structuredContent,
      inputPreview: props.inputPreview,
      resourceUri: props.resourceUri,
    }),
    {
      equals: (prev, next) =>
        prev.html === next.html &&
        prev.toolName === next.toolName &&
        prev.structuredContent === next.structuredContent &&
        prev.inputPreview === next.inputPreview &&
        prev.resourceUri === next.resourceUri,
    },
  );

  createEffect(frameInputs, ({ html }) => {
    hydrated = false;
    if (loadedHtml !== undefined && loadedHtml === html && iframeRef?.contentWindow) {
      hydrateFrame();
    }
  });

  createEffect(
    () => undefined,
    () => {
      if (typeof window === "undefined") return;
      let lastMessageAt = 0;
      const onMessage = (event: MessageEvent) => {
        if (!iframeRef || event.source !== iframeRef.contentWindow || event.origin !== "null")
          return;
        const msg = event.data;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
        handleMcpAppMessage(msg as Record<string, unknown>, {
          onResize: setHeight,
          onSendMessage: (text) => {
            const now = Date.now();
            if (now - lastMessageAt < 1_200) return;
            lastMessageAt = now;
            props.onSendMessage?.(text);
          },
          onReady: hydrateFrame,
        });
      };
      const themeObserver = new MutationObserver(() => postTheme());
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      window.addEventListener("message", onMessage);
      onCleanup(() => {
        themeObserver.disconnect();
        window.removeEventListener("message", onMessage);
      });
    },
  );

  return (
    <div class="overflow-hidden rounded-xl border border-line-subtle bg-card shadow-control">
      <iframe
        ref={iframeRef}
        title={`MCP App · ${props.toolName}`}
        sandbox="allow-scripts"
        srcdoc={withSandboxCsp(props.html)}
        class="block w-full border-0 bg-transparent transition-[height] duration-150"
        style={{ height: `${height()}px` }}
        onLoad={hydrateFrame}
      />
    </div>
  );
}
