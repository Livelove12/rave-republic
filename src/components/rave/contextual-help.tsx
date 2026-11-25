import * as Popover from "@radix-ui/react-popover";
import { Link } from "@tanstack/react-router";
import type { HelpCategoryId } from "@/components/rave/help-content.ts";
import { ArrowUpRight, Info } from "lucide-react";

/**
 * Small, unobtrusive contextual help trigger that shows a concise popover
 * and optionally links to the matching Help Centre topic (in a new tab when
 * inside live waiting rooms so active table state is never interrupted).
 */
export function ContextualHelp({
  label,
  title,
  summary,
  category,
  topic,
  newTab = false,
}: {
  label: string;
  title: string;
  summary: string;
  category?: HelpCategoryId;
  topic?: string;
  newTab?: boolean;
}) {
  const searchParams = new URLSearchParams();
  if (category) searchParams.set("category", category);
  if (topic) searchParams.set("topic", topic);
  const href = searchParams.toString() ? `/help?${searchParams.toString()}` : "/help";

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="help-info-trigger"
          aria-label={label}
          title={title}
        >
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="classic-panel help-popover z-50 max-w-xs p-3.5 text-left shadow-xl"
          sideOffset={6}
          align="center"
        >
          <p className="font-display text-sm tracking-wide text-[#ffe66a] uppercase">{title}</p>
          <p className="mt-1.5 text-xs leading-relaxed text-[#d9f3ec]">{summary}</p>
          <div className="mt-2.5 flex items-center justify-end border-t border-[#8ed8d1]/20 pt-2">
            {newTab ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8ef06a] underline underline-offset-4 hover:text-[#fbf9ee]"
              >
                <span>Open guide</span>
                <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </a>
            ) : (
              <Link
                to="/help"
                search={{ category, topic }}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8ef06a] underline underline-offset-4 hover:text-[#fbf9ee]"
              >
                <span>Open guide</span>
                <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            )}
          </div>
          <Popover.Arrow className="fill-[#0e423f]" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
