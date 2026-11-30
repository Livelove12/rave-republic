import { createFileRoute } from "@tanstack/react-router";
import { BoardwalkExchange } from "@/components/rave/boardwalk-exchange.tsx";
import { Shell } from "@/components/rave/shell.tsx";

export const Route = createFileRoute("/exchange")({ component: ExchangePage });

function ExchangePage() {
  return (
    <Shell>
      <BoardwalkExchange />
    </Shell>
  );
}
