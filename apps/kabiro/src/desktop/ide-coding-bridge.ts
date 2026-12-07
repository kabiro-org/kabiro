import { createSignal } from "solid-js";

interface ActiveIDEFile {
  readonly workspaceID: string;
  readonly path: string;
}

interface ActiveIDEContext {
  readonly workspaceID: string | undefined;
  readonly kind: "personal" | "ticket";
  readonly ticketID?: string | undefined;
  readonly label: string;
}

const [activeIDEFile, setActiveIDEFile] = createSignal<ActiveIDEFile | undefined>(undefined);
const [activeIDEContext, setActiveIDEContext] = createSignal<ActiveIDEContext | undefined>(
  undefined,
);

export { activeIDEContext, activeIDEFile, setActiveIDEContext, setActiveIDEFile };
