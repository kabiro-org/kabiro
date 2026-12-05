import type { DesktopBackgroundKey } from "#domain/interface/background";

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
