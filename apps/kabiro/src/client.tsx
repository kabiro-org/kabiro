import { hydrate } from "@solidjs/web";
import { hydrateStart, StartClient } from "@tanstack/solid-start/client";

const router = await hydrateStart();
hydrate(() => <StartClient router={router} />, document);
