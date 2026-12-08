import { hydrate } from "@solidjs/web";
import { hydrateStart, StartClient } from "@tanstack/solid-start/client";
import { configureKabiroFunctionClient } from "./platform/server-functions/client-transport";

configureKabiroFunctionClient();
const router = await hydrateStart();
hydrate(() => <StartClient router={router} />, document);
