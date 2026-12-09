import { createFileRoute } from "@tanstack/solid-router";
import { kabiroProtocolContext } from "../../platform/server/protocols";

export const Route = createFileRoute("/internal/$")({
  server: {
    handlers: {
      ANY: ({ request, context }) => kabiroProtocolContext(context).internal(request),
    },
  },
});
