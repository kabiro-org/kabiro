import { createSignal, onSettled } from "solid-js";
import { createChangeEffect } from "../../app/realtime/reads";
import { withSandboxCsp } from "./agent-detail-helpers";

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

function openSandboxLink(url: unknown) {
  if (typeof url !== "string") return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && parsed.origin !== window.location.origin) {
      window.open(parsed.href, "_blank", "noopener,noreferrer");
    }
  } catch {
    /* Ignore malformed URLs from sandboxed app */
  }
}

/** Renders a Mastra / MCP Apps `ui://` HTML resource in a sandboxed iframe with JSON-RPC bridge. */
export function McpAppFrame(props: McpAppFrameProps) {
  const [height, setHeight] = createSignal(220);
  let iframeRef: HTMLIFrameElement | undefined;
  let hydrated = false;
  let loadedHtml: string | undefined;

  const post = (method: string, params: Record<string, unknown>) =>
    iframeRef?.contentWindow?.postMessage({ jsonrpc: "2.0", method, params }, "*");

  const postTheme = () =>
    post("ui/notifications/theme", {
      mode:
        typeof document !== "undefined" && document.documentElement.dataset["theme"] === "dark"
          ? "dark"
          : "light",
      surface: "embedded",
    });

  function hydrateFrame() {
    if (hydrated || !iframeRef?.contentWindow) return;
    hydrated = true;
    loadedHtml = props.html;
    postTheme();
    post("ui/notifications/tool-input", {
      toolName: props.toolName,
      arguments: parseJsonSafe(props.inputPreview),
    });
    post("ui/notifications/tool-result", {
      toolName: props.toolName,
      resourceUri: props.resourceUri,
      structuredContent: props.structuredContent ?? {},
    });
  }

  createChangeEffect(
    () =>
      [
        props.html,
        props.toolName,
        props.structuredContent,
        props.inputPreview,
        props.resourceUri,
      ] as const,
    ([html]) => {
      hydrated = false;
      if (loadedHtml !== undefined && loadedHtml === html && iframeRef?.contentWindow) {
        hydrateFrame();
      }
    },
  );

  onSettled(() => {
    if (typeof window === "undefined") return;
    let lastMessageAt = 0;
    const handleResize = (params: Record<string, unknown>) => {
      const nextH = Number(params["height"]);
      if (Number.isFinite(nextH) && nextH > 0) {
        setHeight(Math.max(88, Math.min(540, Math.ceil(nextH))));
      }
    };
    const handleMessage = (params: Record<string, unknown>) => {
      const text = typeof params["text"] === "string" ? params["text"].trim() : "";
      const now = Date.now();
      if (text && text.length <= 2_000 && now - lastMessageAt >= 1_200) {
        lastMessageAt = now;
        props.onSendMessage?.(text);
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef || event.source !== iframeRef.contentWindow || event.origin !== "null") return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || msg["jsonrpc"] !== "2.0") return;
      const rawParams = msg["params"];
      const params =
        rawParams && typeof rawParams === "object" ? (rawParams as Record<string, unknown>) : {};
      if (msg["method"] === "ui/resize") handleResize(params);
      else if (msg["method"] === "ui/message") handleMessage(params);
      else if (msg["method"] === "ui/open-link") openSandboxLink(params["url"]);
      else if (msg["method"] === "ui/ready") hydrateFrame();
    };
    const themeObserver = new MutationObserver(postTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener("message", onMessage);
    return () => {
      themeObserver.disconnect();
      window.removeEventListener("message", onMessage);
    };
  });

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
