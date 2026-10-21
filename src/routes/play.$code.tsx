import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RemoteTable } from "@/components/rave/remote-table.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/play/$code")({ component: PlayPage });

function PlayPage() {
  const { code } = Route.useParams();
  const nav = useNavigate();
  const { user, isPending } = useCurrentUserState();
  if (isPending) return <div className="grid min-h-dvh place-items-center bg-felt text-sm text-muted">Loading table…</div>;
  if (!user) return <RedirectToSignIn />;
  return (
    <RemoteTable
      roomId={code}
      selfId={user.id}
      onQuit={() => {
        void nav({ to: "/" });
      }}
    />
  );
}
