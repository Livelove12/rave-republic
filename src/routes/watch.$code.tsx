import { createFileRoute } from "@tanstack/react-router";
import { SpectatorTable } from "@/components/game/spectator-table.tsx";
export const Route = createFileRoute("/watch/$code")({ component: WatchPage });
function WatchPage() {
  const { code } = Route.useParams();
  return <SpectatorTable code={code} />;
}
