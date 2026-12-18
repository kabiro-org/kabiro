import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";

export type DesktopBackground = {
  key: DesktopBackgroundKey;
  title: string;
  artist: string;
  date: string;
};

const BG_ROWS: readonly [DesktopBackgroundKey, string, string, string][] = [
  ["seaport-at-sunrise", "A Seaport at Sunrise", "Claude Lorrain", "1674"],
  ["the-harvesters", "The Harvesters", "Pieter Bruegel the Elder", "1565"],
  ["vesuvius-from-portici", "Eruption of Vesuvius", "Joseph Wright of Derby", "c. 1774–1776"],
  ["gulf-of-marseille", "The Gulf of Marseille", "Paul Cézanne", "c. 1885"],
  ["grand-canal-venice", "The Grand Canal, Venice", "Canaletto", "1730s"],
  ["keelmen-by-moonlight", "Keelmen Heaving in Coals by Moonlight", "J. M. W. Turner", "1835"],
];

export const desktopBackgrounds: readonly DesktopBackground[] = BG_ROWS.map(
  ([key, title, artist, date]) => ({ key, title, artist, date }),
);

const LAST_BG_KEY = "kabiro:bg:last";
const PROJECT_BG_PREFIX = "kabiro:bg:project:";

export const projectIDFromPathname = (pathname: string): string | undefined => {
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
};

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    for (const key of [projectID ? `${PROJECT_BG_PREFIX}${projectID}` : undefined, LAST_BG_KEY]) {
      const candidate = key ? window.localStorage.getItem(key) : null;
      if (candidate && isDesktopBackgroundKey(candidate)) return candidate;
    }
  } catch {
    /* Storage unavailable. */
  }
  return undefined;
}

export function writeCachedDesktopBackground(key: DesktopBackgroundKey, projectID?: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_BG_KEY, key);
    if (projectID) window.localStorage.setItem(`${PROJECT_BG_PREFIX}${projectID}`, key);
  } catch {
    /* Ignore storage quota errors. */
  }
}
