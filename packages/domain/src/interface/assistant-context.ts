/** Surface context selects the next request's existing authority, never grants approval. */
export function assistantContext(input: { ticketChangeId: string | undefined }): "plan" | "build" {
  return input.ticketChangeId ? "build" : "plan";
}
