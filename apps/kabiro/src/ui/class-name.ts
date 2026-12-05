export function joinClass(base: string, extra: unknown) {
  return typeof extra === "string" && extra.trim() ? `${base} ${extra}` : base;
}

export function mergePartClass<State>(
  base: string,
  extra: unknown,
): string | ((state: State) => string) {
  return typeof extra === "function"
    ? (state) => joinClass(base, (extra as (s: State) => unknown)(state))
    : joinClass(base, extra);
}
