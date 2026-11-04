import { createFileRoute } from "@tanstack/react-router";
import { EconomyDashboard } from "@/components/rave/economy-dashboard.tsx";
import { Shell } from "@/components/rave/shell.tsx";

export const Route = createFileRoute("/economy")({ component: EconomyPage });

function EconomyPage() {
  return <Shell><EconomyDashboard /></Shell>;
}
