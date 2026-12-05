import { createBuilder } from "@rocicorp/zero";
import { schema, zeroSchemaVersion } from "./schema.generated";

export const zeroSchema = schema;
export { zeroSchemaVersion };
export const zql = createBuilder(zeroSchema);
export type KabiroZeroSchema = typeof zeroSchema;
export interface KabiroZeroContext {
  readonly userId: string;
  readonly systemManager?: boolean;
}
