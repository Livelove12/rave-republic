import assert from "node:assert/strict";
import test from "node:test";
import {
  filterHelpArticles,
  findHelpArticle,
  HELP_ARTICLES,
  HELP_CATEGORIES,
} from "./help-content.ts";

test("HELP_CATEGORIES all have articles in HELP_ARTICLES", () => {
  for (const cat of HELP_CATEGORIES) {
    const matches = HELP_ARTICLES.filter((a) => a.category === cat.id);
    assert.ok(matches.length >= 4, `Expected at least 4 articles in ${cat.id}`);
  }
});

test("filterHelpArticles filters cleanly by category and search keywords", () => {
  const walletOnly = filterHelpArticles("", "wallet");
  assert.equal(walletOnly.every((a) => a.category === "wallet"), true);

  const auctionMatches = filterHelpArticles("auction", "all");
  assert.ok(auctionMatches.some((a) => a.id === "properties"));

  const none = filterHelpArticles("nonexistent-topic-xyz", "all");
  assert.equal(none.length, 0);
});

test("findHelpArticle resolves valid deep-link topic IDs", () => {
  const article = findHelpArticle("game-balance-wallet");
  assert.ok(article);
  assert.equal(article.category, "wallet");
  assert.equal(findHelpArticle("missing"), undefined);
});
