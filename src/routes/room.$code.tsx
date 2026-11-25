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
        <main className="mx-auto max-w-5xl space-y-5 px-3 py-6" aria-busy="true" aria-label="Loading waiting room">
          <div className="classic-panel p-6">
            <div className="dash-skeleton h-8 w-44 rounded" />
            <div className="dash-skeleton mt-3 h-4 w-72 rounded" />
          </div>
        </main>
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
