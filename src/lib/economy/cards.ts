import { ECONOMY_POLICY, type BankClass } from "./policy.ts";

/** Preview-only immutable domain model: no NFT minting, signatures or transfers.
 * actor/owner and earnings provenance must be supplied by a trusted verifier,
 * never copied from an unauthenticated request. These strings are not proofs.
 */
export type CardKind = BankClass | "mayor" | "community";
export interface Card {
  readonly id: string;
  readonly kind: CardKind;
  readonly serial: number;
  readonly owner: string;
  readonly tier: string | null;
  readonly revision: number;
  readonly positionId: string | null;
  readonly retired: boolean;
}
export interface CardRegistry { readonly cards: readonly Card[] }
export type CardResult<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly error: string };
export interface AcquisitionBalance {
  readonly owner: string;
  readonly provenance: "verified-settled-winnings";
  readonly eligibleEarnings: bigint;
  readonly deposits: bigint;
  readonly principal: bigint;
  readonly reserve: bigint;
}
export interface UpgradeConfig {
  readonly version: string;
  readonly transitions: readonly { readonly from: string; readonly to: string }[];
}
export interface UpgradeAuthorization {
  readonly approved: true;
  readonly owner: string;
  readonly cardId: string;
  readonly revision: number;
  readonly fromTier: string;
  readonly toTier: string;
  readonly configVersion: string;
}

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
const kinds: readonly CardKind[] = ["apex", "executive", "department", "mayor", "community"];
function cap(kind: CardKind): number {
  if (kind === "community") return ECONOMY_POLICY.communityLifetimeSupply;
  if (kind === "mayor") return ECONOMY_POLICY.mayorSupply;
  return ECONOMY_POLICY.bank[kind].supply;
}
function registry(cards: readonly Card[]): CardRegistry {
  return Object.freeze({ cards: Object.freeze(cards.map((card) => Object.freeze({ ...card }))) });
}
export function createCardRegistry(): CardRegistry { return registry([]); }

/** Explicit serials make duplicate issuance deterministic. Retired serials stay used.
 * This is preview issuance, not a paid-purchase endpoint or mint authorization.
 */
export function issueCard(state: CardRegistry, actor: string, input: {
  readonly owner: string; readonly kind: CardKind; readonly serial: number; readonly communityTier?: string;
}): CardResult<{ registry: CardRegistry; card: Card }> {
  if (!text(actor) || !text(input.owner) || actor !== input.owner) return fail("Owner authorization required");
  if (!kinds.includes(input.kind)) return fail("Invalid card kind");
  if (!Number.isSafeInteger(input.serial) || input.serial < 1 || input.serial > cap(input.kind)) return fail("Serial outside lifetime supply cap");
  if (input.kind === "community" ? !text(input.communityTier) : input.communityTier !== undefined) return fail("Explicit Community tier required only for Community cards");
  const id = `${input.kind}:${input.serial}`;
  if (state.cards.some((card) => card.id === id || (card.kind === input.kind && card.serial === input.serial))) return fail("Identity already issued");
  if (state.cards.filter((card) => card.kind === input.kind).length >= cap(input.kind)) return fail("Lifetime supply exhausted");
  const next = registry([...state.cards, { id, kind: input.kind, serial: input.serial, owner: input.owner,
    tier: input.kind === "community" ? input.communityTier! : null, revision: 0, positionId: null, retired: false }]);
  return { ok: true, registry: next, card: next.cards[next.cards.length - 1]! };
}

/** Caller must atomically persist both returned objects with its trusted ledger.
 * No deposits, reserves or borrowed principal are convertible to eligible earnings.
 */
export function acquireCard(state: CardRegistry, actor: string, input: Parameters<typeof issueCard>[2],
  balance: AcquisitionBalance, cost: bigint): CardResult<{ registry: CardRegistry; card: Card; balance: AcquisitionBalance }> {
  if (!text(actor) || actor !== balance.owner || actor !== input.owner) return fail("Owner authorization required");
  if (balance.provenance !== "verified-settled-winnings") return fail("Verified settled winnings required");
  if (![balance.eligibleEarnings, balance.deposits, balance.principal, balance.reserve].every((n) => typeof n === "bigint" && n >= 0n)) return fail("Invalid balance");
  if (typeof cost !== "bigint" || cost <= 0n) return fail("Explicit positive acquisition cost required");
  if (balance.eligibleEarnings < cost) return fail("Insufficient eligible settled winnings");
  const issued = issueCard(state, actor, input);
  if (!issued.ok) return issued;
  return { ...issued, balance: Object.freeze({ ...balance, eligibleEarnings: balance.eligibleEarnings - cost }) };
}

function owned(state: CardRegistry, actor: string, id: string): CardResult<{ card: Card }> {
  if (!text(actor) || !text(id)) return fail("Invalid owner or card identity");
  const card = state.cards.find((candidate) => candidate.id === id);
  if (!card || card.retired) return fail("Active card not found");
  if (card.owner !== actor) return fail("Owner authorization required");
  return { ok: true, card };
}
function replace(state: CardRegistry, card: Card, patch: Partial<Card>): CardResult<{ registry: CardRegistry; card: Card }> {
  const next = registry(state.cards.map((candidate) => candidate.id === card.id ? { ...card, ...patch, revision: card.revision + 1 } : candidate));
  return { ok: true, registry: next, card: next.cards.find((candidate) => candidate.id === card.id)! };
}
export function stakeCard(state: CardRegistry, actor: string, id: string, positionId: string): CardResult<{ registry: CardRegistry; card: Card }> {
  const result = owned(state, actor, id);
  if (!result.ok) return result;
  if (!text(positionId)) return fail("Invalid position identity");
  if (result.card.positionId !== null) return fail("Card already staked");
  if (state.cards.some((card) => !card.retired && card.positionId === positionId && card.owner !== actor)) return fail("Position belongs to another owner");
  return replace(state, result.card, { positionId });
}
export function unstakeCard(state: CardRegistry, actor: string, id: string, positionId: string): CardResult<{ registry: CardRegistry; card: Card }> {
  const result = owned(state, actor, id);
  if (!result.ok) return result;
  if (!text(positionId) || result.card.positionId !== positionId) return fail("Card not staked in this position");
  return replace(state, result.card, { positionId: null });
}
export function transferCard(state: CardRegistry, actor: string, id: string, newOwner: string): CardResult<{ registry: CardRegistry; card: Card }> {
  const result = owned(state, actor, id);
  if (!result.ok) return result;
  if (!text(newOwner) || newOwner === actor) return fail("Invalid new owner");
  if (result.card.positionId !== null) return fail("Unstake before transfer");
  return replace(state, result.card, { owner: newOwner });
}
/** Retirement models a burned identity, without making its lifetime serial reusable. */
export function retireCard(state: CardRegistry, actor: string, id: string): CardResult<{ registry: CardRegistry; card: Card }> {
  const result = owned(state, actor, id);
  if (!result.ok) return result;
  if (result.card.positionId !== null) return fail("Unstake before retirement");
  return replace(state, result.card, { retired: true });
}

/** No default tier ordering, rarity thresholds, prices or reward weights.
 * Upgrades are blocked while staked: reward accrual integration is not yet present.
 */
export function upgradeCommunityCard(state: CardRegistry, actor: string, id: string,
  config: UpgradeConfig | null, authorization: UpgradeAuthorization | null): CardResult<{ registry: CardRegistry; card: Card }> {
  const result = owned(state, actor, id);
  if (!result.ok) return result;
  const card = result.card;
  if (card.kind !== "community") return fail("Community card required");
  if (card.positionId !== null) return fail("Unstake before upgrade");
  if (!config || !text(config.version) || !Array.isArray(config.transitions) ||
      !config.transitions.every((edge) => edge && text(edge.from) && text(edge.to) && edge.from !== edge.to)) return fail("Explicit valid upgrade configuration required");
  if (!authorization || authorization.approved !== true || authorization.owner !== actor || authorization.cardId !== id ||
      authorization.revision !== card.revision || authorization.fromTier !== card.tier || authorization.configVersion !== config.version ||
      !text(authorization.toTier)) return fail("Valid owner-bound upgrade authorization required");
  if (!config.transitions.some((edge) => edge.from === card.tier && edge.to === authorization.toTier)) return fail("Upgrade transition not configured");
  return replace(state, card, { tier: authorization.toTier });
}

export interface Qualification {
  readonly tier: 1 | 2 | null;
  readonly counts: Readonly<Record<CardKind, number>>;
  readonly entitlementConfigured: false;
  readonly rewardWeight: null;
}
/** Read-only qualification, not an entitlement grant. Each ID can count once.
 * Tier 1 supersedes tier 2; the stated 3%/2% are deliberately not reward weights.
 */
export function qualifyHoldings(state: CardRegistry, actor: string, cardIds: readonly string[]): CardResult<{ qualification: Qualification }> {
  if (!text(actor) || !Array.isArray(cardIds) || new Set(cardIds).size !== cardIds.length) return fail("Valid owner and unique card identities required");
  const counts: Record<CardKind, number> = { apex: 0, executive: 0, department: 0, mayor: 0, community: 0 };
  for (const id of cardIds) {
    const result = owned(state, actor, id);
    if (!result.ok) return result;
    counts[result.card.kind]++;
  }
  const tier = counts.mayor >= 1 && counts.apex >= 5 && counts.executive >= 3 && counts.department >= 8 ? 1
    : counts.apex >= 5 && counts.executive >= 2 && counts.department >= 5 ? 2 : null;
  return { ok: true, qualification: Object.freeze({ tier, counts: Object.freeze(counts), entitlementConfigured: false, rewardWeight: null }) };
}
/** Only cards exclusively staked in this owner's position can qualify it. */
export function qualifyPosition(state: CardRegistry, actor: string, positionId: string): CardResult<{ qualification: Qualification }> {
  if (!text(positionId)) return fail("Invalid position identity");
  const cards = state.cards.filter((card) => !card.retired && card.positionId === positionId);
  return qualifyHoldings(state, actor, cards.map((card) => card.id));
}
