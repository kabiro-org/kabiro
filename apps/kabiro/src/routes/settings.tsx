import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/settings")({ staticData: { view: "settings" } });
