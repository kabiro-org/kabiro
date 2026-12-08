import { createFileRoute } from "@tanstack/solid-router";
import { kabiroProtocolContext } from "../../platform/server/request-context";

export const Route = createFileRoute("/api/$")({
  server: {
    handlers: {
      ANY: ({ request, context }) => kabiroProtocolContext(context).api(request),
    },
  },
});
