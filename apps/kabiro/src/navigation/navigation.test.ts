import { expect, test } from "bun:test";
import { type KabiroLocation, kabiroLocation, kabiroPath } from "./location";

test("resource URLs round-trip, reject malformed paths, and browser navigation engine passes fixture", async () => {
  const projectID = "00000000-0000-4000-8000-000000000001";
  const resourceID = "00000000-0000-4000-8000-000000000002";
  const destinations: Exclude<KabiroLocation, { view: "unavailable" }>[] = [
    { view: "home" },
    { view: "inbox" },
    { view: "settings" },
    { view: "settings", projectID },
    { view: "project", projectID },
    { view: "ticket", projectID, ticketID: resourceID },
    { view: "knowledge", projectID },
    { view: "knowledge", projectID, pageID: resourceID },
  ];
  for (const dest of destinations) {
    const path = kabiroPath(dest);
    expect(kabiroLocation(path)).toEqual(dest);
    if (path !== "/") expect(kabiroLocation(`${path}/`)).toEqual(dest);
    expect(path).not.toMatch(/[?#]/);
  }
  for (const bad of [
    "/projects/not-a-uuid",
    `/projects/${projectID}/tickets/not-a-uuid`,
    `/projects/${projectID}/wiki/%`,
    `/projects/${projectID}/wiki/%2F`,
    `/projects/${projectID}/wiki/${resourceID}/edit`,
    `/projects/${projectID}/settings/${resourceID}`,
    `/projects/${projectID}/unknown/${resourceID}`,
    "//",
    "/missing",
  ])
    expect(kabiroLocation(bad)).toEqual({ view: "unavailable" });

  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--conditions=browser",
      "test/fixtures/desktop-navigation.ts",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status) throw new Error(error);
  expect(output).toContain("desktop navigation passed");
});
