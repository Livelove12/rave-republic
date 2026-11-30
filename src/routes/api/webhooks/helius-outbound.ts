import { createFileRoute } from "@tanstack/react-router";
import { handleHeliusOutboundWebhook } from "@/lib/economy/provenance-gate.server.ts";

export const Route = createFileRoute("/api/webhooks/helius-outbound")({
  server: {
    handlers: {
      POST: ({ request }) => handleHeliusOutboundWebhook(request),
    },
  },
});
