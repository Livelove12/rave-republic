import { createFileRoute } from "@tanstack/react-router";
import { handlePracticeRooms } from "@/lib/multiplayer/practice-rooms.server";

const handle = ({ request }: { request: Request }) => handlePracticeRooms(request);
export const Route = createFileRoute("/api/rooms")({ server: { handlers: { GET: handle, POST: handle } } });
