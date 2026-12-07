import { expect, test } from "bun:test";
import {
  configureServerFunctionsClient,
  createServerReference,
  invoke,
} from "@solidjs/web/server-functions/client";
import { configureKabiroFunctionClient } from "./client-transport";

test("native transport preserves the invocation signal without replay", async () => {
  const sent: RequestInit[] = [];
  const ordinary = createServerReference("owned-command");
  const controller = new AbortController();
  try {
    configureKabiroFunctionClient();
    configureServerFunctionsClient({
      endpoint: "https://owned-functions.invalid/_server",
      fetch: async (_address, init) => {
        sent.push(init);
        throw new Error("Owned transport failure");
      },
    });
    await expect(invoke(ordinary, { signal: controller.signal })).rejects.toThrow(
      "Owned transport failure",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.signal).toBe(controller.signal);
    expect(sent[0]?.method).toBe("POST");
  } finally {
    configureServerFunctionsClient({
      endpoint: "/_server",
      fetch: null,
      prepareRequest: (init) => init,
    });
  }
});
