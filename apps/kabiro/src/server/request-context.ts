import type { KabiroProtocols } from "./protocols";

// Keep Start's injected host context at the framework boundary. The RC route
// generics do not carry the optional fetch context through every parent route.
export function kabiroProtocolContext(context: unknown): KabiroProtocols {
  const protocols = (context as { protocols?: KabiroProtocols } | undefined)?.protocols;
  if (!protocols) throw new Response("Kabiro host unavailable", { status: 503 });
  return protocols;
}
