import { expect, test } from "bun:test";
import { type KabiroDestination, kabiroLocationFromMatches, kabiroRouteTarget } from "./location";

test("TanStack Router routes round-trip, reject malformed paths, and browser navigation engine passes fixture", async () => {
  const projectID = "00000000-0000-4000-8000-000000000001";
  const resourceID = "00000000-0000-4000-8000-000000000002";
  const destinations: KabiroDestination[] = [
    { view: "home" },
    { view: "inbox" },
    { view: "settings" },
    { view: "settings", projectID },
    { view: "project", projectID },
    { view: "agents", projectID },
    { view: "system", projectID },
    { view: "ticket", projectID, ticketID: resourceID },
    { view: "knowledge", projectID },
    { view: "knowledge", projectID, pageID: resourceID },
  ];
  const badPaths = [
    "/projects/not-a-uuid",
    `/projects/${projectID}/tickets/not-a-uuid`,
    `/projects/${projectID}/wiki/%`,
    `/projects/${projectID}/wiki/%2F`,
    `/projects/${projectID}/wiki/${resourceID}/edit`,
    `/projects/${projectID}/settings/${resourceID}`,
    `/projects/${projectID}/unknown/${resourceID}`,
    "//",
    "/missing",
  ];

  // Verify direct kabiroLocationFromMatches guards before spawning the browser-condition fixture.
  expect(kabiroLocationFromMatches([], "/")).toEqual({ view: "unavailable" });
  expect(
    kabiroLocationFromMatches(
      [{ routeId: "/", staticData: { view: "home" }, params: {}, status: "success" }],
      "//",
    ),
  ).toEqual({ view: "unavailable" });
  expect(kabiroRouteTarget({ view: "inbox" })).toEqual({ to: "/inbox" });

  const desktopURL = new URL("./desktop.ts", import.meta.url).pathname;
  const locationURL = new URL("./location.ts", import.meta.url).pathname;
  const workspaceStateURL = new URL("../../coding/workspace/state.ts", import.meta.url).pathname;
  const script = `
    import assert from "node:assert/strict";
    import { createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/solid-router";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createDesktopNavigation, unavailableLink } from ${JSON.stringify(desktopURL)};
    import { kabiroLocationFromMatches, kabiroRouteTarget } from ${JSON.stringify(locationURL)};
    import { createWorkspaceState } from ${JSON.stringify(workspaceStateURL)};

    function buildTestRouteTree() {
      const rootRoute = createRootRoute({});
      const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", staticData: { view: "home" } });
      const inboxRoute = createRoute({ getParentRoute: () => rootRoute, path: "/inbox", staticData: { view: "inbox" } });
      const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", staticData: { view: "settings" } });
      const splatRoute = createRoute({ getParentRoute: () => rootRoute, path: "/$", staticData: { view: "unavailable" } });
      const projectRoute = createRoute({ getParentRoute: () => rootRoute, path: "/projects/$projectId", staticData: { view: "project" } });
      const projectSettingsRoute = createRoute({ getParentRoute: () => projectRoute, path: "/settings", staticData: { view: "settings" } });
      const projectAgentsRoute = createRoute({ getParentRoute: () => projectRoute, path: "/agents", staticData: { view: "agents" } });
      const projectSystemRoute = createRoute({ getParentRoute: () => projectRoute, path: "/system", staticData: { view: "system" } });
      const projectWikiRoute = createRoute({ getParentRoute: () => projectRoute, path: "/wiki", staticData: { view: "knowledge" } });
      const projectWikiPageRoute = createRoute({ getParentRoute: () => projectWikiRoute, path: "/$pageId", staticData: { view: "knowledge" } });
      const projectTicketRoute = createRoute({ getParentRoute: () => projectRoute, path: "/tickets/$ticketId", staticData: { view: "ticket" } });
      return rootRoute.addChildren([
        indexRoute,
        inboxRoute,
        settingsRoute,
        splatRoute,
        projectRoute.addChildren([
          projectSettingsRoute,
          projectAgentsRoute,
          projectSystemRoute,
          projectWikiRoute.addChildren([projectWikiPageRoute]),
          projectTicketRoute,
        ]),
      ]);
    }

    const routeTree = buildTestRouteTree();
    async function matchPath(path) {
      const router = createRouter({
        routeTree,
        origin: "http://kabiro.test",
        history: createMemoryHistory({ initialEntries: [path] }),
      });
      await router.load();
      return kabiroLocationFromMatches(router.state.matches, path);
    }

    const pathBuilder = createRouter({
      routeTree,
      origin: "http://kabiro.test",
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const pathFor = (dest) => pathBuilder.buildLocation(kabiroRouteTarget(dest)).pathname;

    const projectID = ${JSON.stringify(projectID)};
    const ticketID = ${JSON.stringify(resourceID)};
    const destinations = ${JSON.stringify(destinations)};
    for (const dest of destinations) {
      const path = pathFor(dest);
      assert.deepEqual(await matchPath(path), dest, "round-trip failed for " + path);
      if (path !== "/") {
        assert.deepEqual(await matchPath(path + "/"), dest, "trailing slash failed for " + path);
      }
      assert.doesNotMatch(path, /[?#]/);
    }
    for (const bad of ${JSON.stringify(badPaths)}) {
      assert.deepEqual(await matchPath(bad), { view: "unavailable" }, "expected unavailable for " + bad);
    }

    const ticket = { view: "ticket", projectID, ticketID };
    const ticketPath = pathFor(ticket);
    const tick = async () => { flush(); await Promise.resolve(); flush(); };
    const makeNav = (path, setPath) => ({
      path,
      pathFor,
      location: () => {
        const currentPath = path();
        if (!currentPath.startsWith("/") || currentPath.includes("//")) return { view: "unavailable" };
        const matched = pathBuilder.matchRoutes(currentPath);
        return kabiroLocationFromMatches(matched, currentPath);
      },
      failure: () => "",
      retry() {},
      open(dest) { setPath(pathFor(dest)); },
    });

    const stop = createRoot((dispose) => {
      const [path, setPath] = createSignal(ticketPath);
      const [ready, setReady] = createSignal(false);
      const [access, setAccess] = createSignal("allowed");
      const calls = [], currents = [], gates = new Map();
      const coordinator = createDesktopNavigation({
        navigation: makeNav(path, setPath),
        ready,
        accessKey: access,
        apply(destination, current) {
          calls.push(destination);
          currents.push(current);
          if (access() !== "allowed") throw new Error("forbidden");
          if (destination.view === "unavailable") throw new Error("missing");
          return gates.get(pathFor(destination))?.promise;
        },
      });
      return { dispose, path, setPath, setReady, setAccess, calls, gates, currents, coordinator };
    });

    await tick();
    assert.equal(stop.calls.length, 0);
    stop.setReady(true);
    await tick();
    assert.deepEqual(stop.calls, [ticket]);
    assert.equal(stop.path(), ticketPath);
    assert.equal(stop.coordinator.pending(), false);

    stop.setReady(false);
    stop.setAccess("projection temporarily unknown");
    await tick();
    stop.setReady(true);
    stop.setAccess("allowed");
    await tick();
    assert.equal(stop.calls.length, 1, "cache recovery must not replay the route over a local draft");

    stop.coordinator.publish({ view: "inbox" });
    await tick();
    assert.equal(stop.calls.length, 2, "publish drives one-way navigation through the router");
    assert.deepEqual(stop.calls.at(-1), { view: "inbox" });
    stop.setPath(ticketPath);
    await tick();
    assert.equal(stop.calls.length, 3, "Back restores the Ticket");
    stop.coordinator.publish(ticket);
    await tick();
    assert.equal(stop.calls.length, 3, "same-path publish is a no-op");
    stop.setPath("/inbox");
    await tick();
    stop.setPath(ticketPath);
    await tick();
    assert.equal(stop.calls.length, 5, "same-path publication cannot swallow a later Back");

    stop.setAccess("revoked");
    await tick();
    assert.equal(stop.coordinator.failure(), unavailableLink);
    stop.setAccess("allowed");
    await tick();
    assert.equal(stop.coordinator.failure(), "");
    stop.setPath("/missing");
    await tick();
    assert.equal(stop.coordinator.failure(), unavailableLink);
    const attempts = stop.calls.length;
    stop.coordinator.retry();
    await tick();
    assert.equal(stop.calls.length, attempts + 1);

    const gate = Promise.withResolvers();
    stop.gates.set(ticketPath, gate);
    stop.setPath(ticketPath);
    await tick();
    assert.equal(stop.coordinator.pending(), true);
    const current = stop.currents.at(-1);
    assert(current);
    stop.coordinator.publish({ view: "settings" });
    await tick();
    assert.equal(current(), false, "internal navigation fences an older read");
    gate.reject(new Error("late read failed"));
    await tick();
    assert.equal(stop.coordinator.failure(), "");
    assert.equal(stop.coordinator.pending(), false);

    stop.gates.set(ticketPath, Promise.withResolvers());
    stop.setPath(ticketPath);
    await tick();
    const disposedRead = stop.currents.at(-1);
    assert(disposedRead);
    stop.dispose();
    assert.equal(disposedRead(), false);

    const initial = createRoot((dispose) => {
      const [path, setPath] = createSignal(pathFor({ view: "project", projectID }));
      const [ready, setReady] = createSignal(false);
      const restored = [];
      const coordinator = createDesktopNavigation({
        navigation: makeNav(path, setPath),
        ready,
        accessKey: () => "allowed",
        apply(location) { restored.push(location); },
      });
      return { dispose, setPath, setReady, restored, coordinator };
    });
    await tick();
    const projectB = "00000000-0000-4000-8000-000000000003";
    initial.coordinator.publish({ view: "project", projectID: projectB });
    await tick();
    initial.setReady(true);
    await tick();
    assert.deepEqual(initial.restored, [{ view: "project", projectID: projectB }], "ready applies the current router destination rather than the stale initial project");
    initial.setPath(pathFor({ view: "project", projectID }));
    await tick();
    assert.deepEqual(initial.restored.at(-1), { view: "project", projectID }, "Back still restores the earlier Project");
    initial.dispose();

    createRoot((dispose) => {
      const [project, setProject] = createSignal(projectID);
      const workspaces = createWorkspaceState(project);
      const draft = { id: "draft", view: "ticket-draft", label: "Keep my writing" };
      workspaces.open(draft);
      flush();
      workspaces.open({ id: "ticket", view: "ticket", label: "Shared Ticket", ticketID });
      flush();
      setProject("another-project");
      flush();
      assert.equal(workspaces.tabs().length, 0);
      workspaces.open({ id: "wiki", view: "knowledge", label: "Wiki" });
      flush();
      setProject(projectID);
      flush();
      assert.deepEqual(workspaces.tabs().map((tab) => tab.id), ["draft", "ticket"]);
      workspaces.close("ticket");
      flush();
      assert.equal(workspaces.current()?.activeTabID, draft.id);
      assert.equal(workspaces.tabs()[0]?.label, "Keep my writing");
      workspaces.close("does-not-exist");
      assert.equal(workspaces.tabs().length, 1);
      setProject("another-project");
      flush();
      assert.equal(workspaces.tabs()[0]?.id, "wiki");
      dispose();
    });
  `;
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "--conditions=browser", "-e", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [error, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ status, error }).toEqual({ status: 0, error: "" });
});
