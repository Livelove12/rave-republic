import { createFileRoute } from "@tanstack/react-router";
import { P2PTable } from "@/components/game/p2p-table.tsx";

export const Route = createFileRoute("/demo/$code")({
  component: DemoP2PPage,
  validateSearch: (search: Record<string, string | string[] | undefined>) => ({
    host: Boolean(search.host) && search.host !== "0" && search.host !== "false",
    limit: Math.min(5, Math.max(2, Number(search.limit) || 4)),
  }),
});

function DemoP2PPage() {
  const { code } = Route.useParams();
  const { host, limit } = Route.useSearch();
  return <P2PTable code={code} host={host} limit={limit} onQuit={() => { window.location.assign("/"); }} />;
}
