import { createFileRoute } from "@tanstack/solid-router";
import { kabiroProtocolContext } from "../../platform/server/request-context";

export const Route = createFileRoute("/hooks/$")({
  server: {
    handlers: {
      ANY: ({ request, context }) => kabiroProtocolContext(context).hooks(request),
    },
  },
});
