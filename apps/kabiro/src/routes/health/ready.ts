import { createFileRoute } from "@tanstack/solid-router";
import { kabiroProtocolContext } from "../../platform/server/protocols";

export const Route = createFileRoute("/health/ready")({
  server: {
    handlers: {
      ANY: ({ request, context }) => kabiroProtocolContext(context).health(request),
    },
  },
});
