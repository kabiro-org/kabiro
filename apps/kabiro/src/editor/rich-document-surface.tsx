import { Loading, lazy } from "solid-js";
import { t } from "../i18n/client";
import type { RichDocumentSurfaceProps } from "./rich-document-editor";

export type { RichDocumentSurfaceProps } from "./rich-document-editor";

const Editor = lazy(() => import("./rich-document-editor"));

export function RichDocumentSurface(props: RichDocumentSurfaceProps) {
  return (
    <Loading fallback={<p role="status">{t("tickets.editorLoading")}</p>}>
      <Editor {...props} />
    </Loading>
  );
}
