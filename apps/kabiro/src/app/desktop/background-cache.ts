import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface/background";

const LAST_BACKGROUND_KEY = "kabiro:bg:last";
const PROJECT_BACKGROUND_PREFIX = "kabiro:bg:project:";

export function projectIDFromPathname(pathname: string): string | undefined {
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

/**
 * Synchronously reads the last active wallpaper for a project (or the last visited project)
 * so reloads paint the exact wallpaper from frame 0 without flashing the default artwork.
 */
export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const candidates = [
      projectID ? window.localStorage.getItem(`${PROJECT_BACKGROUND_PREFIX}${projectID}`) : null,
      window.localStorage.getItem(LAST_BACKGROUND_KEY),
    ];
    for (const candidate of candidates) {
      if (candidate && isDesktopBackgroundKey(candidate)) return candidate;
    }
  } catch {
    /* Private browsing / storage unavailable: fall back gracefully. */
  }
  return undefined;
}

export function writeCachedDesktopBackground(key: DesktopBackgroundKey, projectID?: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_BACKGROUND_KEY, key);
    if (projectID) {
      window.localStorage.setItem(`${PROJECT_BACKGROUND_PREFIX}${projectID}`, key);
    }
  } catch {
    /* Ignore storage quota errors. */
  }
}
