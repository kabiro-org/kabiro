export const routeHead = (prefix?: string) => ({
  meta: [{ title: prefix ? `${prefix} · Kabiro` : "Kabiro" }],
});
