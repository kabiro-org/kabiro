export const RUNTIME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RUNTIME_APP_LABEL_RE = /^([a-f0-9]{32})(?:-(app)|(app-[a-z][a-z0-9-]{0,26}))$/;

export function parseRuntimeAppLabel(label: string) {
  const m = label.match(RUNTIME_APP_LABEL_RE);
  const hex = m?.[1];
  const channel = m?.[2] ?? m?.[3];
  if (!hex || !channel) return undefined;
  return {
    attemptID: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    channel,
  };
}

export function isolatedRuntimeOrigin(kabiroOrigin: string, label: string) {
  const origin = new URL(kabiroOrigin);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !RUNTIME_LABEL_RE.test(label)
  )
    throw new Error("Invalid isolated runtime origin");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  origin.hostname = `${label}.${loopback ? "runtime.localhost" : `runtime.${origin.hostname}`}`;
  if (origin.hostname.length > 253) throw new Error("Runtime hostname exceeds the DNS limit");
  return origin.origin;
}

export function appRuntimeOrigin(kabiroOrigin: string, attemptID: string, channel: string) {
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(attemptID) ||
    !/^(?:ide|app(?:-[a-z][a-z0-9-]{0,26})?)$/.test(channel)
  )
    throw new Error("Invalid runtime App identity");
  const identity = attemptID.replaceAll("-", "");
  return isolatedRuntimeOrigin(
    kabiroOrigin,
    channel.startsWith("app-") ? `${identity}${channel}` : `${identity}-${channel}`,
  );
}

export function runtimeAppOriginRoute(kabiroOrigin: string, url: URL) {
  const suffix = new URL(isolatedRuntimeOrigin(kabiroOrigin, "request")).hostname.slice(7);
  if (!url.hostname.endsWith(suffix)) return undefined;
  const parsed = parseRuntimeAppLabel(url.hostname.slice(0, -suffix.length));
  if (!parsed || url.origin !== appRuntimeOrigin(kabiroOrigin, parsed.attemptID, parsed.channel))
    return undefined;
  return parsed;
}

export function developerIDEOrigin(kabiroOrigin: string, userID: string, epoch = 1) {
  const origin = new URL(kabiroOrigin);
  const secure = origin.protocol === "https:";
  const port = origin.port || (secure ? "443" : "80");
  const listener = secure && port === "443" ? "" : `-${secure ? "s" : "h"}${port}`;
  return isolatedRuntimeOrigin(
    kabiroOrigin,
    `${userID.replaceAll("-", "")}-${epoch}${listener}-editor`,
  );
}
