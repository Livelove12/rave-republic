import { createFileRoute } from "@tanstack/react-router";
import { RoomWait } from "@/components/rave/room-wait.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/room/$code")({ component: RoomPage });

function RoomPage() {
  const { code } = Route.useParams();
  const { user, isPending } = useCurrentUserState();
  if (isPending) {
    return (
      <Shell>
        <div className="p-8 text-sm text-muted">Loading…</div>
      </Shell>
    );
  }
  if (!user) return <RedirectToSignIn />;
  return (
    <Shell>
      <RoomWait code={code} />
    </Shell>
  );
}
