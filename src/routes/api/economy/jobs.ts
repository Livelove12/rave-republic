import { createFileRoute } from "@tanstack/react-router";
import { handleEconomyJob } from "@/lib/economy/jobs.server.ts";

const handle = ({ request }: { request: Request }) => handleEconomyJob(request);
export const Route = createFileRoute("/api/economy/jobs")({ server: { handlers: { GET: handle, POST: handle } } });
