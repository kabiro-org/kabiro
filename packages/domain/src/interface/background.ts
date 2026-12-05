export const desktopBackgroundKeys = [
  "seaport-at-sunrise",
  "the-harvesters",
  "vesuvius-from-portici",
  "gulf-of-marseille",
  "grand-canal-venice",
  "keelmen-by-moonlight",
] as const;

export type DesktopBackgroundKey = (typeof desktopBackgroundKeys)[number];

export const defaultDesktopBackgroundKey: DesktopBackgroundKey = "seaport-at-sunrise";

export function isDesktopBackgroundKey(value: unknown): value is DesktopBackgroundKey {
  return typeof value === "string" && desktopBackgroundKeys.includes(value as DesktopBackgroundKey);
}
