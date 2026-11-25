import { createFileRoute } from "@tanstack/react-router";
import { RankingsView } from "@/components/rave/rankings-view.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/rankings")({ component: RankingsPage });

function RankingsPage() {
  const { user } = useCurrentUserState();
  return (
    <Shell>
      <RankingsView signedIn={Boolean(user)} />
    </Shell>
  );
}
