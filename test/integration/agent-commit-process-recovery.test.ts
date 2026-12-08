import { expect, test } from "bun:test";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { controlledForgeProtection } from "../fixtures/forge-protection";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeBuildProcessFixture } from "../fixtures/native-build-process";
import { nativeProcessProtocol } from "../fixtures/native-process-protocol";
import { callKabiroFunction } from "../fixtures/server-functions";

test.each(["restore", "mode revoked", "Session replaced"] as const)(
  "actual Kabiro commit recovery under %s waits for Connector readiness without paid replay",
  async (boundary) => {
    const forge = controlledForgeProtection();
    const proc = await kabiroProcess(undefined, {
      KABIRO_FORGEJO_ADMIN_TOKEN: forge.KABIRO_FORGEJO_ADMIN_TOKEN,
      KABIRO_FORGEJO_API_URL: forge.KABIRO_FORGEJO_API_URL,
      KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
    });
    const database = proc.connect();
    const sql = database.client;
    let native: Awaited<ReturnType<typeof nativeProcessProtocol>> | undefined;
    let ownedFixture: Awaited<ReturnType<typeof nativeBuildProcessFixture>> | undefined;
    try {
      native = await nativeProcessProtocol(proc, database);
      const peer = native;
      await proc.kill(await proc.start());
      const owned = await nativeBuildProcessFixture(database, peer);
      ownedFixture = owned;
      const lifecycleBefore = peer.calls.filter((c) => !c.method.startsWith("Get"));
      const sockets: WebSocket[] = [];
      const frames: Array<{ operationId: string; action: string }> = [];
      const childRequests: Array<{ method: string; path: string }> = [];
      const [pushEntered, releasePush] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      try {
        const install = owned.hub.parentOperation.bind(owned.hub);
        owned.hub.parentOperation = async (...args) => {
          if (args[1].action === "skills-install") return install(...args);
          throw new Error("Owned pending commit fixture");
        };
        const controller = owned.controller();
        const [conversation] = await sql<{ id: string }[]>`
          SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${owned.ticketID}`;
        if (!conversation) throw Error("Controlled native Coding conversation missing");
        const commandID = crypto.randomUUID();
        await controller.prompt(owned.changeID, "Owned process recovery", owned.userID, commandID);
        await owned.requested;
        owned.finish();
        owned.release();
        const readOpError = async () =>
          (
            await sql<{ error: string | null }[]>`
              SELECT meta->>'lastError' AS error FROM kabiro.change_commit_operation
              WHERE change_id=${owned.changeID} AND id=(SELECT id FROM kabiro.agent_turn WHERE command_id=${commandID})`
          )[0]?.error;
        await eventually(
          readOpError,
          (e) => e?.includes("not confirmed") === true,
          "Owned commit intent missing",
        );
        await controller.shutdown();
        const first = await proc.start();
        await proc.kill(first);
        if (boundary === "mode revoked") {
          await sql`UPDATE kabiro.ticket_conversation SET mode = 'plan', version = version + 1 WHERE id = ${conversation.id}`;
        }
        if (boundary === "Session replaced") {
          await sql`UPDATE kabiro.change SET opencode_session_id = 'ses_owned_replacement', meta = meta || jsonb_build_object('sessionLastError', 'Retain replacement Session'::text) WHERE id = ${owned.changeID}`;
        }
        const recovered = await proc.start();
        expect(recovered.pid).not.toBe(first.pid);
        const headers = {
          cookie: await proc.signIn(),
          origin: proc.base,
          "content-type": "application/json",
        };
        const connect = (role: "parent" | "child") =>
          peer.connect(owned.attemptID, role, (socket) => {
            sockets.push(socket);
            socket.addEventListener("message", async (event) => {
              const frame = JSON.parse(String(event.data)) as {
                type: string;
                operationId: string;
                action: string;
                method: string;
                path: string;
                streamId: string;
                channel: string;
              };
              if (frame.channel === "source") return peer.sourceFence(socket, frame);
              if (role === "child" && frame.type === "http-request") {
                childRequests.push({ method: frame.method, path: frame.path });
                socket.send(
                  JSON.stringify({
                    type: "http-response",
                    streamId: frame.streamId,
                    status: 503,
                    headers: {},
                  }),
                );
                socket.send(JSON.stringify({ type: "stream-close", streamId: frame.streamId }));
              }
              if (frame.type !== "operation-request") return;
              frames.push({ operationId: frame.operationId, action: frame.action });
              const acknowledge = () =>
                socket.send(
                  JSON.stringify({
                    type: "operation-response",
                    operationId: frame.operationId,
                    action: frame.action,
                    commitSha: "d".repeat(40),
                    remoteSha: "d".repeat(40),
                  }),
                );
              if (frame.action === "git-push") {
                pushEntered.resolve();
                void releasePush.promise.then(acknowledge);
              } else acknowledge();
            });
          });
        await connect("parent");
        const child = await connect("child");
        await eventually(
          async () =>
            (
              await sql<
                { state: string }[]
              >`SELECT state FROM kabiro.runtime_attempt WHERE id = ${owned.attemptID}`
            )[0]?.state,
          (state) => state === "ready",
          "Owned runtime did not become ready",
        );
        const getView = async () => {
          const response = await callKabiroFunction(
            proc.base,
            "getAgentView",
            [owned.changeID],
            headers,
          );
          expect(response).toMatchObject({ ok: true });
          return serverCall(Promise.resolve(response)) as Promise<{
            state: string;
            lastError: string;
            commitOperation?: { id: string };
          }>;
        };
        if (boundary !== "restore") {
          await eventually(
            readOpError,
            (e) => e?.includes("The work changed while this was running") === true,
            "Revoked recovery was not observed",
          );
          expect(frames).toEqual([]);
          const view = await getView();
          expect(view.state).toBe("waiting");
          expect(view.commitOperation?.id).toBe((await owned.turn(commandID))?.id);
          if (boundary === "Session replaced")
            expect(view.lastError).toBe("Retain replacement Session");
        } else {
          await eventually(
            async () => frames.some(({ action }) => action === "git-push"),
            Boolean,
            "Owned push was not reached",
          );
          await pushEntered.promise;
          for (let i = 0; i < 3; i += 1)
            child.send(JSON.stringify({ type: "status", phase: "ready" }));
          releasePush.resolve();
          await eventually(
            getView,
            (view) => view.state === "committed" && !view.commitOperation,
            "Kabiro left the commit pending after Connector readiness",
            3_000,
          );
          expect(frames.map(({ action }) => action)).toEqual(["git-observe-commit", "git-push"]);
          expect(new Set(frames.map(({ operationId }) => operationId)).size).toBe(1);
        }
        expect(owned.requests()).toBe(2);
        expect(childRequests.every(({ method }) => method === "GET" || method === "HEAD")).toBe(
          true,
        );
        expect((await owned.turn(commandID))?.state).toBe("completed");
        expect(peer.calls.filter((c) => !c.method.startsWith("Get"))).toEqual(lifecycleBefore);
      } finally {
        releasePush.resolve();
        for (const socket of sockets) socket.close();
        await proc.shutdown();
      }
    } finally {
      await proc.shutdown();
      await ownedFixture?.shutdown();
      ownedFixture?.restoreEnvironment();
      await native?.close();
      await sql.end({ timeout: 1 });
      await proc.dispose();
      await forge.dispose();
    }
  },
  120_000,
);
