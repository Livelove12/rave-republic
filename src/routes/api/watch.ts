import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/watch")({
  server: { handlers: { GET: async ({ request }) => {
    const { getSql } = await import("@/lib/db");
    const { readPublicMatch } = await import("@/lib/multiplayer/spectator.server.ts");
    const room = new URL(request.url).searchParams.get("room") ?? "";
    if (!/^[A-Z0-9]{1,8}$/.test(room)) return Response.json({ error: "Invalid room" }, { status: 400 });
    try {
      const state = await readPublicMatch(await getSql(), room);
      return Response.json(state ? { state } : { error: "Public match not found" }, { status: state ? 200 : 404, headers: { "Cache-Control": "no-store" } });
    } catch {
      return Response.json({ error: "Table temporarily unavailable" }, { status: 503 });
    }
  } } },
});
