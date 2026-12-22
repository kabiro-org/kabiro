import { createFileRoute } from "@tanstack/solid-router";
import { ideSearchSchema } from "../app/navigation/params";

export const Route = createFileRoute("/projects/$projectId/ide")({
  staticData: { view: "ide" as const },
  validateSearch: (search) => ideSearchSchema.parse(search),
  component: () => null,
});
