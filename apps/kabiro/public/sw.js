const ASSET_CACHE = "kabiro-assets-v1";
const ART_CACHE = "kabiro-art-v1";
const ACTIVE_CACHES = new Set([ASSET_CACHE, ART_CACHE]);
const MAX_ASSET_ENTRIES = 200;
const MAX_ART_ENTRIES = 120;
const HASHED_ASSET_RE = /^\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i;
const ART_ASSET_RE = /^\/(?:art|icons)\//;
const PASSTHROUGH_RE = /^\/(?:_rpc|api|health|internal)(?:\/|$)/;

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Kabiro · Offline</title>
<style>
:root{color-scheme:light dark;--bg:#f7f5ef;--card:#fff;--ink:#1b2421;--muted:#5b6763;--line:rgba(27,36,33,.12);--accent:#3f5e63}
@media(prefers-color-scheme:dark){:root{--bg:#131715;--card:#1a201d;--ink:#edf1ee;--muted:#98a49e;--line:rgba(237,241,238,.12);--accent:#5f8b91}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{width:min(380px,100%);padding:24px;border-radius:16px;border:1px solid var(--line);background:var(--card);display:grid;gap:12px;text-align:center}
svg{width:44px;height:44px;margin:0 auto}
h1{margin:0;font-size:17px;font-weight:600}
p{margin:0;color:var(--muted);font-size:13px}
button{margin-top:4px;height:34px;padding:0 16px;border-radius:999px;border:0;background:var(--accent);color:#f7f5ef;font:500 13px/1 inherit;cursor:pointer}
</style>
</head>
<body>
<main>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#3f5e63"/><path d="M22 16h22v8H31v6h10v8H31v10h-9z" fill="#f7f5ef"/></svg>
<h1 id="t">Kabiro is offline</h1>
<p id="d">Waiting for your connection to return. Your workspace will reconnect automatically once you are back online.</p>
<button id="b" type="button" onclick="location.reload()">Try again</button>
</main>
<script>
if(/^de\\b/i.test(navigator.language||"")){
document.documentElement.lang="de";
document.title="Kabiro · Offline";
document.getElementById("t").textContent="Kabiro ist offline";
document.getElementById("d").textContent="Verbindung unterbrochen. Dein Workspace verbindet sich automatisch neu, sobald du wieder online bist.";
document.getElementById("b").textContent="Erneut versuchen";
}
addEventListener("online",()=>location.reload());
</script>
</body>
</html>`;

self.addEventListener("install", () => {
  // New updates wait cleanly until the user confirms reload (or closes all tabs).
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("kabiro-") && !ACTIVE_CACHES.has(key))
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "KABIRO_SKIP_WAITING") {
    self.skipWaiting();
  }
});

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const extra = keys.length - maxEntries;
    await Promise.all(keys.slice(0, extra).map((key) => cache.delete(key)));
  } catch {}
}

async function safeCachePut(cache, request, response, maxEntries) {
  try {
    await cache.put(request, response);
    await trimCache(cache, maxEntries);
  } catch {}
}

async function cacheFirst(event, request, cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok) {
      event.waitUntil(safeCachePut(cache, request, response.clone(), maxEntries));
    }
    return response;
  } catch {
    return fetch(request);
  }
}

async function staleWhileRevalidate(event, request, cacheName, maxEntries) {
  let cache = null;
  let cached;
  try {
    cache = await caches.open(cacheName);
    cached = await cache.match(request);
  } catch {}
  const refresh = fetch(request)
    .then(async (response) => {
      if (response.ok && cache) {
        await safeCachePut(cache, request, response.clone(), maxEntries);
      }
      return response;
    })
    .catch(() => cached);
  event.waitUntil(refresh);
  return cached || (await refresh) || Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (PASSTHROUGH_RE.test(url.pathname)) return;
  if (request.headers.get("accept")?.includes("text/event-stream")) return;

  if (HASHED_ASSET_RE.test(url.pathname)) {
    event.respondWith(cacheFirst(event, request, ASSET_CACHE, MAX_ASSET_ENTRIES));
    return;
  }

  if (ART_ASSET_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event, request, ART_CACHE, MAX_ART_ENTRIES));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(OFFLINE_HTML, {
            status: 503,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          }),
      ),
    );
  }
});

function sanitizeTargetURL(raw) {
  const fallback = new URL("/", self.location.origin);
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//")) return fallback;
  try {
    const target = new URL(trimmed, self.location.origin);
    if (target.origin !== self.location.origin) return fallback;
    if (target.pathname.startsWith("//")) return fallback;
    const rechecked = new URL(
      `${target.pathname}${target.search}${target.hash}`,
      self.location.origin,
    );
    return rechecked.origin === self.location.origin ? rechecked : fallback;
  } catch {
    return fallback;
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title =
    typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Kabiro";
  const body = typeof payload.body === "string" ? payload.body.trim() : "";
  const targetURL = sanitizeTargetURL(payload.url);
  const url = `${targetURL.pathname}${targetURL.search}${targetURL.hash}`;
  const tag =
    typeof payload.tag === "string" && payload.tag.trim() ? payload.tag.trim() : "kabiro-inbox";
  const badgeCount =
    typeof payload.badgeCount === "number" && Number.isFinite(payload.badgeCount)
      ? Math.max(0, Math.floor(payload.badgeCount))
      : undefined;

  event.waitUntil(
    (async () => {
      if (badgeCount !== undefined && "setAppBadge" in self.registration) {
        try {
          if (badgeCount > 0) await self.registration.setAppBadge(badgeCount);
          else await self.registration.clearAppBadge();
        } catch {}
      }
      // Always display a notification to honor the userVisibleOnly: true push contract.
      await self.registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag,
        renotify: true,
        data: { url },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetURL = sanitizeTargetURL(event.notification.data?.url);
  const targetPath = `${targetURL.pathname}${targetURL.search}${targetURL.hash}`;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((c) => c.visibilityState === "visible") || windows[0];
      if (existing) {
        try {
          await existing.focus();
          existing.postMessage({ type: "KABIRO_NAVIGATE", url: targetPath });
          return;
        } catch {}
        if ("navigate" in existing) {
          await existing.navigate(targetURL.href);
          return;
        }
      }
      await self.clients.openWindow(targetURL.href);
    })(),
  );
});
