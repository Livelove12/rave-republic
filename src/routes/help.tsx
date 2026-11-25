import { createFileRoute } from "@tanstack/react-router";
import { HelpCentre } from "@/components/rave/help-centre.tsx";
import type { HelpCategoryId } from "@/components/rave/help-content.ts";
import { Shell } from "@/components/rave/shell.tsx";

const VALID_CATEGORIES = new Set<HelpCategoryId>([
  "getting-started",
  "wallet",
  "gameplay",
  "account",
]);

export const Route = createFileRoute("/help")({
  component: HelpPage,
  validateSearch: (search: Record<string, unknown>): { category?: HelpCategoryId; topic?: string } => {
    const rawCat = typeof search.category === "string" ? search.category : undefined;
    const category = rawCat && VALID_CATEGORIES.has(rawCat as HelpCategoryId)
      ? (rawCat as HelpCategoryId)
      : undefined;
    const topic = typeof search.topic === "string" && search.topic.trim() ? search.topic.trim() : undefined;
    return { category, topic };
  },
});

function HelpPage() {
  const { category, topic } = Route.useSearch();
  return (
    <Shell>
      <HelpCentre initialCategory={category} initialTopic={topic} />
    </Shell>
  );
}
