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

  const desktopURL = new URL("./desktop.ts", import.meta.url).pathname;
  const locationURL = new URL("./location.ts", import.meta.url).pathname;
  const workspaceStateURL = new URL("../../coding/workspace/state.ts", import.meta.url).pathname;
  const script = `
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createDesktopNavigation, unavailableLink } from ${JSON.stringify(desktopURL)};
    import { kabiroLocation, kabiroPath } from ${JSON.stringify(locationURL)};
    import { createWorkspaceState } from ${JSON.stringify(workspaceStateURL)};

    const projectID = ${JSON.stringify(projectID)};
    const ticketID = ${JSON.stringify(resourceID)};
    const ticket = { view: "ticket", projectID, ticketID };
    const ticketPath = kabiroPath(ticket);
    const tick = async () => { flush(); await Promise.resolve(); flush(); };
    const makeNav = (path, setPath) => ({
      path,
      location: () => kabiroLocation(path()),
      failure: () => "",
      retry() {},
      open(dest) { setPath(kabiroPath(dest)); },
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
          coordinator.publish({ view: "home" });
          if (access() !== "allowed") throw new Error("forbidden");
          if (destination.view === "unavailable") throw new Error("missing");
          return gates.get(kabiroPath(destination))?.promise;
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
    assert.equal(stop.calls.length, 1, "an already-applied internal selection is not replayed");
    stop.setPath(ticketPath);
    await tick();
    assert.equal(stop.calls.length, 2, "Back restores the Ticket");
    stop.coordinator.publish(ticket);
    stop.setPath("/inbox");
    await tick();
    stop.setPath(ticketPath);
    await tick();
    assert.equal(stop.calls.length, 4, "same-path publication cannot swallow a later Back");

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
      const [path, setPath] = createSignal(kabiroPath({ view: "project", projectID }));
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
    initial.coordinator.publish({ view: "project", projectID: "00000000-0000-4000-8000-000000000003" });
    await tick();
    initial.setReady(true);
    await tick();
    assert.equal(initial.restored.length, 0, "initial query completion cannot replay restoration over a newer explicit Project selection");
    initial.setPath(kabiroPath({ view: "project", projectID }));
    await tick();
    assert.deepEqual(initial.restored, [{ view: "project", projectID }], "Back still restores the earlier Project after an explicit initial selection");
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
