import { commonDe } from "./common";
import { desktopDe } from "./desktop";
import { knowledgeDe } from "./knowledge";
import { settingsCoreDe } from "./settingsCore";
import { settingsOpsDe } from "./settingsOps";
import { ticketsDe } from "./tickets";
import { voiceDe } from "./voice";
import { workspaceDe } from "./workspace";

export const deDictionary = {
  common: commonDe,
  voice: voiceDe,
  desktop: desktopDe,
  tickets: ticketsDe,
  workspace: workspaceDe,
  knowledge: knowledgeDe,
  settingsCore: settingsCoreDe,
  settingsOps: settingsOpsDe,
} as const;
