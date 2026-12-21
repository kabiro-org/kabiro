import { agentsProcedures } from "./procedures-agents";
import { codingProcedures } from "./procedures-coding";
import { integrationsProcedures } from "./procedures-integrations";
import { planningProcedures } from "./procedures-planning";
import { platformProcedures } from "./procedures-platform";

export const kabiroProcedures = {
  ...agentsProcedures,
  ...codingProcedures,
  ...integrationsProcedures,
  ...planningProcedures,
  ...platformProcedures,
} as const;

export type KabiroProcedures = typeof kabiroProcedures;
export type KabiroProcedureName = keyof KabiroProcedures;
