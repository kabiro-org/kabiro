import { lazy } from "solid-js";
import { t } from "../../app/i18n/client";
import { PaneBoundary } from "../../app/ui/feedback";
import type { RichDocumentSurfaceProps } from "./rich-document-editor";

export type { RichDocumentSurfaceProps } from "./rich-document-editor";

const Editor = lazy(() => import("./rich-document-editor"));

export function RichDocumentSurface(props: RichDocumentSurfaceProps) {
  return (
    <PaneBoundary loading={<p role="status">{t("tickets.editorLoading")}</p>}>
      <Editor {...props} />
    </PaneBoundary>
  );
}
