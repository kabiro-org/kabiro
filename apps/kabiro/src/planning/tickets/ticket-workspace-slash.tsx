import { t } from "../../app/i18n/client";
import type { DocumentSlashItem } from "../editor/markdown-editor";

export function getTicketSlashItems(): readonly DocumentSlashItem[] {
  return [
    {
      id: "acceptance",
      label: t("tickets.acceptanceCriteria"),
      command: "/acceptance",
      keywords: [
        "acceptance",
        "acceptance criteria",
        "acceptance criterion",
        "criteria",
        "criterion",
        "akzeptanz",
        "akzeptanzkriterien",
        "kriterien",
        "kriterium",
      ],
      section: "ticket",
    },
    {
      id: "non-goal",
      label: t("tickets.outOfScope"),
      command: "/out-of-scope",
      keywords: [
        "out-of-scope",
        "out of scope",
        "non-goal",
        "non goal",
        "exclusion",
        "scope",
        "nicht im umfang",
        "ausschluss",
        "nicht-ziel",
        "abgrenzung",
      ],
      section: "ticket",
    },
  ];
}
