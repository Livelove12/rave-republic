import { Link } from "@tanstack/react-router";
import {
  filterHelpArticles,
  findHelpArticle,
  HELP_CATEGORIES,
  type HelpCategoryId,
} from "@/components/rave/help-content.ts";
import {
  AccountTrustVisual,
  PlatformFlowWalkthrough,
  TurnLoopWalkthrough,
  WalletCompareVisual,
} from "@/components/rave/help-visuals.tsx";
import { ArrowRight, BookOpen, Search } from "lucide-react";
import { useEffect, useState } from "react";

export function HelpCentre({
  initialCategory,
  initialTopic,
}: {
  initialCategory?: HelpCategoryId;
  initialTopic?: string;
}) {
  const matchedTopic = findHelpArticle(initialTopic);
  const [category, setCategory] = useState<HelpCategoryId>(
    matchedTopic?.category ?? initialCategory ?? "getting-started",
  );
  const [query, setQuery] = useState("");
  const [highlightedTopic, setHighlightedTopic] = useState<string | null>(initialTopic ?? null);

  useEffect(() => {
    if (matchedTopic) {
      setCategory(matchedTopic.category);
      setHighlightedTopic(matchedTopic.id);
      const el = document.getElementById(`help-topic-${matchedTopic.id}`);
      if (el) {
        window.setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
      }
    } else if (initialCategory) {
      setCategory(initialCategory);
    }
  }, [initialCategory, matchedTopic]);

  const effectiveFilter: HelpCategoryId | "all" = query.trim() ? "all" : category;
  const articles = filterHelpArticles(query, effectiveFilter);
  const activeMeta = HELP_CATEGORIES.find((c) => c.id === category) ?? HELP_CATEGORIES[0]!;

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Header + Search */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Help Centre header">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="account-label text-[11px]">Platform guide</p>
            <h1 className="account-title mt-0.5 text-3xl leading-none sm:text-4xl">Help Centre</h1>
            <p className="mt-2 text-xs text-[#a9e9df]/90">
              Guides and walkthroughs for rooms, wallets, gameplay, and your account.
            </p>
          </div>

          <label className="relative w-full sm:w-72">
            <span className="sr-only">Search Help Centre</span>
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#a9e9df]/80"
              aria-hidden="true"
            />
            <input
              type="search"
              aria-label="Search Help Centre"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlightedTopic(null);
              }}
              placeholder="Search wallets, rules, rooms…"
              className="sunken-recess min-h-11 w-full rounded-lg pr-3 pl-9 text-sm text-white"
            />
          </label>
        </div>

        {/* Category Tabs */}
        <nav className="mt-5 flex flex-wrap gap-2 border-t border-[#8ed8d1]/25 pt-4" aria-label="Help categories">
          {HELP_CATEGORIES.map((cat) => {
            const active = !query.trim() && category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setQuery("");
                  setCategory(cat.id);
                  setHighlightedTopic(null);
                }}
                className={`lobby-chip ${active ? "is-active" : ""}`}
              >
                {cat.label}
              </button>
            );
          })}
        </nav>
      </section>

      {/* Active Category Interactive Walkthrough / Visual */}
      {!query.trim() ? (
        <section className="classic-panel p-5 sm:p-6" aria-label={`${activeMeta.label} walkthrough`}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="account-title text-2xl">{activeMeta.label}</h2>
              <p className="mt-0.5 text-xs text-[#a9e9df]/85">{activeMeta.tagline}</p>
            </div>
            <BookOpen className="h-5 w-5 text-[#8ef06a]" aria-hidden="true" />
          </div>

          {category === "getting-started" ? <PlatformFlowWalkthrough /> : null}
          {category === "wallet" ? <WalletCompareVisual /> : null}
          {category === "gameplay" ? <TurnLoopWalkthrough /> : null}
          {category === "account" ? <AccountTrustVisual /> : null}
        </section>
      ) : null}

      {/* Concise Guide Cards */}
      <section aria-label="Help articles">
        {articles.length === 0 ? (
          <div className="classic-panel p-6 text-center">
            <p className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">No matching guides</p>
            <p className="mt-1 text-xs text-[#a9e9df]/85">Try another keyword or clear your search.</p>
            <button type="button" className="classic-btn classic-btn--tiny mt-4" onClick={() => setQuery("")}>
              Clear search
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {articles.map((article) => {
              const isHighlighted = highlightedTopic === article.id;
              return (
                <article
                  key={article.id}
                  id={`help-topic-${article.id}`}
                  className={`classic-panel flex flex-col justify-between p-5 ${
                    isHighlighted ? "ring-2 ring-[#ffe66a]" : ""
                  }`}
                >
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="account-label text-[10px]">
                        {HELP_CATEGORIES.find((c) => c.id === article.category)?.label}
                      </span>
                      {isHighlighted ? <span className="wallet-pill wallet-pill--ok">Selected</span> : null}
                    </div>
                    <h3 className="account-title mt-1 text-xl">{article.title}</h3>
                    <p className="mt-2 text-xs leading-relaxed text-[#d9f3ec]">{article.summary}</p>

                    <ol className="mt-3 space-y-1.5 text-xs text-[#c3f6f0]">
                      {article.steps.map((step, i) => (
                        <li key={step} className="flex items-start gap-2">
                          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#082c29] font-mono text-[10px] font-bold text-[#8ef06a]">
                            {i + 1}
                          </span>
                          <span>{step}</span>
                        </li>
                      ))}
                    </ol>

                    {article.tip ? (
                      <p className="account-panel-inset mt-3 rounded-lg px-3 py-2 text-[11px] text-[#ffe66a]">
                        Tip: {article.tip}
                      </p>
                    ) : null}
                  </div>

                  {article.action ? (
                    <div className="mt-4 flex justify-end border-t border-[#8ed8d1]/20 pt-3">
                      <Link
                        to={article.action.to}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-[#8ef06a] underline underline-offset-4 hover:text-[#fbf9ee]"
                      >
                        <span>{article.action.label}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Link>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}
