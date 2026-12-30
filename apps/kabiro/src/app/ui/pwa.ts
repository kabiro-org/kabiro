import { createRoot, createSignal, runWithOwner } from "solid-js";
import { rpc } from "../../platform/rpc/client";
import {
  readStorageText,
  subscribeStorageKey,
  writeStorageText,
} from "../../shared/browser-storage";
import { resolvedLocale } from "../i18n/client";

const PUSH_PROMPT_DISMISSED_KEY = "kabiro:push-prompt-dismissed";
const SW_UPDATE_CHECK_COOLDOWN_MS = 30 * 60_000;
const ALLOWED_PROTOCOL_PATH = /^\/(?:projects\/[^/?#]+(?:\/[^?#]*)?|settings(?:\/[^?#]*)?)?$/;

type BeforeInstallPromptEvent = Event & {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

type BadgingNavigator = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
  standalone?: boolean;
};

export function resolveKabiroProtocolPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (/^web\+kabiro:/i.test(candidate)) {
    candidate = candidate.replace(/^web\+kabiro:\/{0,3}/i, "/");
  }
  if (!candidate.startsWith("/")) return undefined;
  try {
    const parsed = new URL(candidate, "https://kabiro.invalid");
    if (parsed.origin !== "https://kabiro.invalid") return undefined;
    const normalizedPath = parsed.pathname.replace(/\/{2,}/g, "/");
    if (!ALLOWED_PROTOCOL_PATH.test(normalizedPath)) return undefined;
    return `${normalizedPath || "/"}${parsed.search}`;
  } catch {
    return undefined;
  }
}

export function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const OS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/i, "iOS"],
  [/Macintosh|Mac OS X/i, "macOS"],
  [/Windows/i, "Windows"],
  [/Android/i, "Android"],
  [/Linux/i, "Linux"],
];

const BROWSER_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//i, "Edge"],
  [/Firefox\//i, "Firefox"],
  [/Chrome\//i, "Chrome"],
  [/Safari\//i, "Safari"],
];

function detectDeviceLabel(standalone = false): string {
  if (typeof navigator === "undefined") return "This device";
  const ua = navigator.userAgent;
  const os = OS_PATTERNS.find(([re]) => re.test(ua))?.[1] ?? "";
  const browser = standalone
    ? "Kabiro App"
    : (BROWSER_PATTERNS.find(([re]) => re.test(ua))?.[1] ?? "Browser");
  return os ? `${browser} on ${os}` : browser;
}

const readStandalone = (): boolean => {
  if (typeof window === "undefined") return false;
  const nav = navigator as BadgingNavigator;
  return (
    Boolean(nav.standalone) || Boolean(window.matchMedia?.("(display-mode: standalone)").matches)
  );
};

const readPushSupported = (): boolean =>
  typeof window !== "undefined" &&
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

const readPermission = (): NotificationPermission | "unsupported" =>
  readPushSupported() ? Notification.permission : "unsupported";

const readDismissed = (): boolean => readStorageText(PUSH_PROMPT_DISMISSED_KEY) === "1";

type PwaSignals = {
  readonly standalone: ReturnType<typeof createSignal<boolean>>;
  readonly canInstall: ReturnType<typeof createSignal<boolean>>;
  readonly fullscreen: ReturnType<typeof createSignal<boolean>>;
  readonly permission: ReturnType<typeof createSignal<NotificationPermission | "unsupported">>;
  readonly subscribed: ReturnType<typeof createSignal<boolean>>;
  readonly endpoint: ReturnType<typeof createSignal<string | null>>;
  readonly busy: ReturnType<typeof createSignal<boolean>>;
  readonly dismissed: ReturnType<typeof createSignal<boolean>>;
};

let signals: PwaSignals | undefined;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;

const getSignals = (): PwaSignals =>
  (signals ??= runWithOwner(null, () =>
    createRoot(() => ({
      standalone: createSignal<boolean>(readStandalone()),
      canInstall: createSignal<boolean>(false),
      fullscreen: createSignal<boolean>(
        typeof document !== "undefined" && Boolean(document.fullscreenElement),
      ),
      permission: createSignal<NotificationPermission | "unsupported">(readPermission()),
      subscribed: createSignal<boolean>(false),
      endpoint: createSignal<string | null>(null),
      busy: createSignal<boolean>(false),
      dismissed: createSignal<boolean>(readDismissed()),
    })),
  ));

const isStandalone = (): boolean => getSignals().standalone[0]();
export const canInstallApp = (): boolean => !isStandalone() && getSignals().canInstall[0]();
export const isDocumentFullscreen = (): boolean => getSignals().fullscreen[0]();
export const canToggleFullscreen = (): boolean =>
  typeof document !== "undefined" && Boolean(document.fullscreenEnabled) && !isStandalone();
export const pushSupported = (): boolean => readPushSupported();
export const pushPermission = (): NotificationPermission | "unsupported" =>
  getSignals().permission[0]();
export const pushSubscribedOnDevice = (): boolean => getSignals().subscribed[0]();
export const pushBusy = (): boolean => getSignals().busy[0]();
const pushPromptDismissed = (): boolean => getSignals().dismissed[0]();
export const shouldOfferPushSoftPrompt = (): boolean =>
  pushSupported() &&
  pushPermission() === "default" &&
  !pushSubscribedOnDevice() &&
  !pushPromptDismissed();

export function dismissPushPrompt(): void {
  getSignals().dismissed[1](true);
  writeStorageText(PUSH_PROMPT_DISMISSED_KEY, "1");
}

export async function promptInstallApp(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const promptEvent = deferredPrompt;
  if (!promptEvent) return "unavailable";
  deferredPrompt = null;
  getSignals().canInstall[1](false);
  try {
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    return outcome;
  } catch {
    return "dismissed";
  }
}

export async function toggleDocumentFullscreen(): Promise<void> {
  if (typeof document === "undefined" || !document.fullscreenEnabled) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {}
}

export function syncAppBadge(count: number): void {
  if (typeof navigator === "undefined") return;
  const nav = navigator as BadgingNavigator;
  if (typeof nav.setAppBadge !== "function") return;
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (normalized > 0) {
    void nav.setAppBadge(normalized).catch(() => {});
  } else if (typeof nav.clearAppBadge === "function") {
    void nav.clearAppBadge().catch(() => {});
  }
}

export async function syncCurrentPushSubscription(
  knownAccountEndpoints?: readonly string[],
): Promise<void> {
  const s = getSignals();
  s.permission[1](readPermission());
  if (!readPushSupported()) {
    s.subscribed[1](false);
    s.endpoint[1](null);
    return;
  }
  try {
    const reg = swRegistration ?? (await navigator.serviceWorker.getRegistration("/"));
    if (!reg) {
      s.subscribed[1](false);
      s.endpoint[1](null);
      return;
    }
    swRegistration = reg;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      s.subscribed[1](false);
      s.endpoint[1](null);
      return;
    }
    // Reconcile the browser's subscription against the currently signed-in account so a
    // previous user's subscription on a shared browser is never shown as active for this user.
    const accountEndpoints =
      knownAccountEndpoints ??
      (await rpc
        .getPushNotificationConfig()
        .then((cfg) => cfg.subscriptions.map((row) => row.endpoint))
        .catch(() => [] as string[]));
    const ownedByCurrentAccount = accountEndpoints.includes(sub.endpoint);
    s.subscribed[1](ownedByCurrentAccount);
    s.endpoint[1](ownedByCurrentAccount ? sub.endpoint : null);
  } catch {
    s.subscribed[1](false);
    s.endpoint[1](null);
  }
}

export async function enablePushNotifications(): Promise<
  "enabled" | "denied" | "unsupported" | "error"
> {
  const s = getSignals();
  if (!readPushSupported()) return "unsupported";
  if (s.busy[0]()) return "error";
  s.busy[1](true);
  try {
    const permission = await Notification.requestPermission();
    s.permission[1](permission);
    if (permission !== "granted") return "denied";

    const reg =
      swRegistration ??
      (await navigator.serviceWorker.register("/sw.js", { scope: "/" })) ??
      (await navigator.serviceWorker.ready);
    swRegistration = reg;
    const ready = await navigator.serviceWorker.ready;
    const config = await rpc.getPushNotificationConfig();
    let sub = await ready.pushManager.getSubscription();
    if (!sub) {
      sub = await ready.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(config.vapidPublicKey),
      });
    }
    const serialized = sub.toJSON();
    const p256dh = serialized.keys?.["p256dh"];
    const auth = serialized.keys?.["auth"];
    if (!serialized.endpoint || !p256dh || !auth) return "error";
    await rpc.subscribePushNotification({
      endpoint: serialized.endpoint,
      p256dh,
      auth,
      deviceLabel: detectDeviceLabel(isStandalone()),
    });
    s.subscribed[1](true);
    s.endpoint[1](serialized.endpoint);
    return "enabled";
  } catch {
    return "error";
  } finally {
    s.busy[1](false);
  }
}

export async function disablePushNotifications(): Promise<void> {
  const s = getSignals();
  if (s.busy[0]()) return;
  s.busy[1](true);
  try {
    const reg = swRegistration ?? (await navigator.serviceWorker.getRegistration("/"));
    const sub = await reg?.pushManager.getSubscription();
    const endpoint = sub?.endpoint ?? s.endpoint[0]();
    let serverRemoved = !endpoint;
    let browserRemoved = !sub;
    let failure: unknown;

    if (endpoint) {
      try {
        await rpc.unsubscribePushNotification({ endpoint });
        serverRemoved = true;
      } catch (cause) {
        failure = cause;
      }
    }
    if (sub) {
      try {
        browserRemoved = await sub.unsubscribe();
      } catch (cause) {
        failure ??= cause;
      }
    }

    if (serverRemoved && browserRemoved) {
      s.subscribed[1](false);
      s.endpoint[1](null);
      return;
    }
    await syncCurrentPushSubscription();
    throw failure instanceof Error
      ? failure
      : new Error("Could not disable push notifications on this device.");
  } finally {
    s.busy[1](false);
  }
}

export async function cleanupPushOnSignOut(): Promise<void> {
  syncAppBadge(0);
  if (!readPushSupported()) return;
  try {
    const reg = swRegistration ?? (await navigator.serviceWorker.getRegistration("/"));
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    await rpc.unsubscribePushNotification({ endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
    const s = getSignals();
    s.subscribed[1](false);
    s.endpoint[1](null);
  } catch {}
}

export async function sendTestPushNotification(): Promise<void> {
  const endpoint = getSignals().endpoint[0]();
  if (!endpoint) throw new Error("No active push subscription on this device.");
  await rpc.sendTestPushNotification({ endpoint, locale: resolvedLocale() });
}

export function initPwaRuntime(options: {
  readonly onNavigate: (path: string) => void;
  readonly onUpdateAvailable: (applyUpdate: () => void) => void;
}): () => void {
  if (typeof window === "undefined") return () => {};
  const s = getSignals();
  const displayQuery = window.matchMedia?.("(display-mode: standalone)");
  const onDisplayChange = () => s.standalone[1](readStandalone());
  displayQuery?.addEventListener("change", onDisplayChange);

  const onFullscreenChange = () => s.fullscreen[1](Boolean(document.fullscreenElement));
  document.addEventListener("fullscreenchange", onFullscreenChange);

  const onBeforeInstall = (event: Event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    s.canInstall[1](true);
  };
  const onInstalled = () => {
    deferredPrompt = null;
    s.canInstall[1](false);
    s.standalone[1](true);
  };
  window.addEventListener("beforeinstallprompt", onBeforeInstall);
  window.addEventListener("appinstalled", onInstalled);

  const stopDismissStorage = subscribeStorageKey(PUSH_PROMPT_DISMISSED_KEY, () =>
    s.dismissed[1](readDismissed()),
  );

  let reloadingForUpdate = false;
  const onControllerChange = () => {
    if (reloadingForUpdate) window.location.reload();
  };
  const onSwMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    if (data?.type !== "KABIRO_NAVIGATE" || typeof data.url !== "string") return;
    const path = resolveKabiroProtocolPath(data.url);
    if (path) options.onNavigate(path);
  };

  let notifiedWaiting = false;
  const notifyWaiting = (waiting: ServiceWorker) => {
    if (notifiedWaiting) return;
    notifiedWaiting = true;
    options.onUpdateAvailable(() => {
      reloadingForUpdate = true;
      waiting.postMessage({ type: "KABIRO_SKIP_WAITING" });
    });
  };

  let lastUpdateCheckAt = Date.now();
  const onVisibilityChange = () => {
    if (document.visibilityState !== "visible" || !swRegistration) return;
    const now = Date.now();
    if (now - lastUpdateCheckAt < SW_UPDATE_CHECK_COOLDOWN_MS) return;
    lastUpdateCheckAt = now;
    void swRegistration.update().catch(() => {});
  };

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    document.addEventListener("visibilitychange", onVisibilityChange);
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((reg) => {
        swRegistration = reg;
        if (reg.waiting && navigator.serviceWorker.controller) notifyWaiting(reg.waiting);
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              notifyWaiting(installing);
            }
          });
        });
        return syncCurrentPushSubscription();
      })
      .catch(() => {});
  }

  return () => {
    displayQuery?.removeEventListener("change", onDisplayChange);
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    window.removeEventListener("beforeinstallprompt", onBeforeInstall);
    window.removeEventListener("appinstalled", onInstalled);
    stopDismissStorage();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}
