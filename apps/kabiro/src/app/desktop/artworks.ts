import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";

export type DesktopBackground = {
  key: DesktopBackgroundKey;
  title: string;
  artist: string;
  date: string;
  museum: string;
  image: string;
};

export const desktopBackgrounds: readonly DesktopBackground[] = [
  {
    key: "seaport-at-sunrise",
    title: "A Seaport at Sunrise",
    artist: "Claude Lorrain",
    date: "1674",
    museum: "Alte Pinakothek, Munich",
    image: "/art/seaport-at-sunrise.jpg",
  },
  {
    key: "the-harvesters",
    title: "The Harvesters",
    artist: "Pieter Bruegel the Elder",
    date: "1565",
    museum: "The Metropolitan Museum of Art",
    image: "/art/the-harvesters.jpg",
  },
  {
    key: "vesuvius-from-portici",
    title: "Eruption of Vesuvius",
    artist: "Joseph Wright of Derby",
    date: "c. 1774–1776",
    museum: "The Huntington Library",
    image: "/art/vesuvius-from-portici.jpg",
  },
  {
    key: "gulf-of-marseille",
    title: "The Gulf of Marseille",
    artist: "Paul Cézanne",
    date: "c. 1885",
    museum: "The Metropolitan Museum of Art",
    image: "/art/gulf-of-marseille.jpg",
  },
  {
    key: "grand-canal-venice",
    title: "The Grand Canal, Venice",
    artist: "Canaletto",
    date: "1730s",
    museum: "The Metropolitan Museum of Art",
    image: "/art/grand-canal-venice.jpg",
  },
  {
    key: "keelmen-by-moonlight",
    title: "Keelmen Heaving in Coals by Moonlight",
    artist: "J. M. W. Turner",
    date: "1835",
    museum: "National Gallery of Art",
    image: "/art/keelmen-by-moonlight.jpg",
  },
] as const;

export function orderedDesktopBackgrounds(selectedKey: DesktopBackgroundKey) {
  return [
    ...desktopBackgrounds.filter((background) => background.key === selectedKey),
    ...desktopBackgrounds.filter((background) => background.key !== selectedKey),
  ];
}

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
