import { commonEn } from "./common";
import { desktopEn } from "./desktop";
import { knowledgeEn } from "./knowledge";
import { settingsCoreEn } from "./settingsCore";
import { settingsOpsEn } from "./settingsOps";
import { ticketsEn } from "./tickets";
import { voiceEn } from "./voice";
import { workspaceEn } from "./workspace";

export const enDictionary = {
  common: commonEn,
  voice: voiceEn,
  desktop: desktopEn,
  tickets: ticketsEn,
  workspace: workspaceEn,
  knowledge: knowledgeEn,
  settingsCore: settingsCoreEn,
  settingsOps: settingsOpsEn,
} as const;

export type FactoryDictionary = typeof enDictionary;
