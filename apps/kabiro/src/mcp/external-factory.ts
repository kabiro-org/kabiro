import { registerFactoryDeliveryTools } from "./external-factory-delivery";
import { registerFactoryTicketTools } from "./external-factory-tickets";
import { registerFactoryWikiTools } from "./external-factory-wiki";
import type { ExternalToolContext } from "./external-schemas";

export function registerFactoryTools(ctx: ExternalToolContext) {
  registerFactoryTicketTools(ctx);
  registerFactoryWikiTools(ctx);
  registerFactoryDeliveryTools(ctx);
}
