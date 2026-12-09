import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import solid from "@solidjs/vite-plugin";
import { createServer, type ViteDevServer } from "vite";
import { CommandError } from "../../../apps/kabiro/src/shared/command-error";
import { kabiroFixtureStart } from "../../fixtures/browser-build";
import { fixtureValue } from "../../fixtures/value";

export const HYDRATION_TICKET_STORAGE_KEY =
  "ticket-edit:owned-user:10000000-0000-4000-8000-000000000002";

// Render the real Ticket owner with independently arriving saved revisions. Keeping the
// module local to this regression avoids a Kabiro build, database, or runtime fixture.
const ticketHydrationSurfaceSource = `
import { render } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { TicketWorkspace } from "../../apps/kabiro/src/planning/tickets/ticket-workspace";
import "../../apps/kabiro/src/app/styles/tokens.css";
import "../../apps/kabiro/src/app/styles/style.css";
import "@fontsource-variable/inter";
import "@fontsource/sansita/400-italic.css";

function Surface() {
  const ticketID = "10000000-0000-4000-8000-000000000002";
  const revisionID = "10000000-0000-4000-8000-000000000003";
  const approvalID = "10000000-0000-4000-8000-000000000004";
  const drafts = new Map();
  const [open, setOpen] = createSignal(false);
  const [version, setVersion] = createSignal(3);
  const [writes, setWrites] = createSignal([]);
  const [work, setWork] = createSignal(0);
  const original = { summary: "Old manual specification. Do not implement this fixture.",
    acceptanceCriteria: ["Keep the existing approved scope."], nonGoals: [] };
  const fresh = { ...original, summary: "Fresh manual specification without fixture directives." };
  const revision = { id: revisionID, ordinal: 1, canonicalContent: JSON.stringify(original),
    contentDigest: "a".repeat(64), approvalId: approvalID, approvedAt: "2026-11-22T10:00:00Z" };
  const document = (ordinal) => ({ id: "10000000-0000-4000-8000-" + String(ordinal).padStart(12, "0"),
    ordinal, title: "Owned manual Ticket", description: "Original request",
    requirementRevisionId: revisionID,
    canonicalContent: JSON.stringify(ordinal === 4 ? fresh : original),
    contentDigest: "b".repeat(64), createdAt: ordinal === 4 ? "2026-11-22T11:00:00Z" : "2026-11-22T09:00:00Z" });
  const noop = () => {};
  const commission = () => setWork(v => v + 1);
  return <main class="kabiro-desktop" data-background="seaport-at-sunrise">
    <header class="kabiro-topbar">
      <button onClick={() => setOpen(true)}>Open Ticket</button>
      <button onClick={() => setOpen(false)}>Close Ticket</button>
      <button onClick={() => setVersion(4)}>Receive authenticated v4</button>
    </header>
    <Show when={open()}>
      <section class="workspace-window">
        <TicketWorkspace
          current={{ ticket: { id: ticketID, title: "Owned manual Ticket",
            description: "Original request", state: "in-progress", version: version() },
            revisions: [revision], documentRevisions: version() === 4 ? [document(4), document(3)] : [document(3)],
            origin: null, followUps: [] }}
          latestRevision={revision} latestRequirement={version() === 4 ? fresh : original}
          change={{ id: "owned-change", requirementApprovalId: approvalID, state: "starting",
            baseSha: "a".repeat(40), branchName: "kabiro/owned", implementationState: "starting" }}
          storageKey={"ticket-edit:owned-user:" + ticketID} drafts={drafts}
          ticketReference="Owned Ticket" pending={false} epics={[]}
          dependencies={{ prerequisites: [], candidates: [], admitted: true, pending: false,
            onOpen: noop, onAdd: noop, onRemove: noop }}
          clarificationAction={{ label: "", status: false }}
          codingOptionsOpen={false} implementationAvailable canDevelop={false}
          onSaveDocument={async (input) => { setWrites(v => [...v, input]); return undefined; }}
          onConfirmRequirements={commission} onImplement={commission} onCodingOptions={commission}
          onInterview={commission} onAssignEpic={noop} onFollowUp={noop} onOpenTicket={noop}
          onOpenEpic={noop} onTrash={noop} onRestore={noop} onStopImplementation={noop}
          onOpenIDE={noop} onApproveDelivery={noop}
        />
      </section>
    </Show>
    <output class="sr-only" aria-label="Hydration writes">{JSON.stringify(writes())}</output>
    <output class="sr-only" aria-label="Commissioned work">{work()}</output>
  </main>;
}
render(() => <Surface />, document.getElementById("root"));
`;

export async function startTicketHydrationServer() {
  const cache = resolve(".kabiro/test-results/vite", `ticket-hydration-${crypto.randomUUID()}`);
  const moduleID = resolve("test/fixtures/ticket-hydration.tsx");
  const server: ViteDevServer = await createServer({
    configFile: false,
    root: resolve("test/fixtures"),
    cacheDir: cache,
    publicDir: resolve("apps/kabiro/public"),
    optimizeDeps: { entries: [], exclude: ["@ui-sdk/core"] },
    plugins: [
      {
        name: "owned-ticket-hydration-fixture",
        resolveId: (id) => (id === "/ticket-hydration.tsx" ? moduleID : undefined),
        load: (id) => (id === moduleID ? ticketHydrationSurfaceSource : undefined),
        configureServer(viteServer) {
          viteServer.middlewares.use(async (request, response, next) => {
            if (request.url !== "/ticket-hydration.html") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await viteServer.transformIndexHtml(
                "/ticket-hydration.html",
                '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/ticket-hydration.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
      kabiroFixtureStart(),
      solid({ ssr: false }),
    ],
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  const origin = fixtureValue(
    fixtureValue(server.resolvedUrls, "hydration server URLs").local[0],
    "hydration local URL",
  ).replace(/\/$/, "");
  return {
    origin,
    async dispose() {
      await server.close();
      await rm(cache, { recursive: true, force: true });
    },
  };
}

export async function seedRetainedTicketDraft(page: Page, edited: boolean) {
  await page.evaluate(
    ({ key, isEdited }) =>
      localStorage.setItem(
        key,
        JSON.stringify({
          title: "Owned manual Ticket",
          description: "Original request",
          expectedVersion: 3,
          expectedDocumentId: "10000000-0000-4000-8000-000000000003",
          requirementRevisionId: "10000000-0000-4000-8000-000000000003",
          requirement: {
            summary: isEdited
              ? "My genuinely unsaved specification."
              : "Old manual specification. Do not implement this fixture.",
            acceptanceCriteria: ["Keep the existing approved scope."],
            nonGoals: [],
          },
        }),
      ),
    { key: HYDRATION_TICKET_STORAGE_KEY, isEdited: edited },
  );
}

export function noRuntimeWorkspaceMocks(reason: string) {
  return {
    ensurePersonalSource: async () => {
      throw new CommandError("unavailable", reason);
    },
    ensureEditor: async () => {
      throw new CommandError("unavailable", reason);
    },
  };
}
