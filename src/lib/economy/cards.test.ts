import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ECONOMY_POLICY } from "./policy.ts";
import { acquireCard, createCardRegistry, issueCard, qualifyHoldings, qualifyPosition, retireCard, stakeCard,
  transferCard, unstakeCard, upgradeCommunityCard, type CardKind, type CardRegistry, type CardResult,
  type AcquisitionBalance, type UpgradeAuthorization } from "./cards.ts";

function ok<T>(result: CardResult<T>): T {
  if (!result.ok) assert.fail(result.error);
  return result;
}
const input = (kind: CardKind, serial = 1, owner = "alice") => ({ kind, serial, owner, ...(kind === "community" ? { communityTier: "base" } : {}) });
const config = { version: "approved-v1", transitions: [{ from: "base", to: "enhanced" }] };
const authorization: UpgradeAuthorization = { approved: true, owner: "alice", cardId: "community:1", revision: 0,
  fromTier: "base", toTier: "enhanced", configVersion: config.version };
function community(): CardRegistry { return ok(issueCard(createCardRegistry(), "alice", input("community"))).registry; }

describe("immutable preview card registry", () => {
  it("exhausts every approved lifetime cap including all 100 Bank identities", () => {
    let state = createCardRegistry();
    const caps: Record<CardKind, number> = { apex: ECONOMY_POLICY.bank.apex.supply, executive: ECONOMY_POLICY.bank.executive.supply,
      department: ECONOMY_POLICY.bank.department.supply, mayor: ECONOMY_POLICY.mayorSupply, community: ECONOMY_POLICY.communityLifetimeSupply };
    for (const kind of Object.keys(caps) as CardKind[]) {
      for (let serial = 1; serial <= caps[kind]; serial++) state = ok(issueCard(state, "alice", input(kind, serial))).registry;
      const snapshot = structuredClone(state);
      assert.equal(issueCard(state, "alice", input(kind, caps[kind] + 1)).ok, false);
      assert.equal(issueCard(state, "alice", input(kind, 1)).ok, false);
      assert.deepEqual(state, snapshot);
    }
    assert.equal(state.cards.length, 302);
    assert.equal(state.cards.filter((card) => ["apex", "executive", "department"].includes(card.kind)).length, 100);
  });

  it("upgrades the same canonical identity without consuming a serial or changing its owner", () => {
    const before = community();
    const upgraded = ok(upgradeCommunityCard(before, "alice", "community:1", config, authorization));
    assert.equal(upgraded.registry.cards.length, 1);
    assert.equal(upgraded.card.id, "community:1");
    assert.equal(upgraded.card.serial, 1);
    assert.equal(upgraded.card.owner, "alice");
    assert.equal(upgraded.card.tier, "enhanced");
    assert.equal(before.cards[0]!.tier, "base");
    assert.equal(upgradeCommunityCard(upgraded.registry, "alice", "community:1", config, authorization).ok, false);
    assert.equal(issueCard(upgraded.registry, "alice", input("community")).ok, false);
  });

  it("never replenishes a retired/burned lifetime identity", () => {
    const state = ok(retireCard(community(), "alice", "community:1")).registry;
    assert.equal(state.cards[0]!.retired, true);
    assert.equal(issueCard(state, "alice", input("community")).ok, false);
    assert.equal(stakeCard(state, "alice", "community:1", "position").ok, false);
    assert.equal(transferCard(state, "alice", "community:1", "bob").ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, { ...authorization, revision: 1 }).ok, false);
  });

  it("rejects wrong-owner issuance, acquisition, staking, unstaking, transfer, retirement and upgrade", () => {
    const state = community();
    const before = structuredClone(state);
    const balance = funds();
    assert.equal(issueCard(state, "bob", input("apex")).ok, false);
    assert.equal(acquireCard(state, "bob", input("apex"), balance, 1n).ok, false);
    assert.equal(stakeCard(state, "bob", "community:1", "p").ok, false);
    const staked = ok(stakeCard(state, "alice", "community:1", "p")).registry;
    assert.equal(unstakeCard(staked, "bob", "community:1", "p").ok, false);
    assert.equal(transferCard(state, "bob", "community:1", "carol").ok, false);
    assert.equal(retireCard(state, "bob", "community:1").ok, false);
    assert.equal(upgradeCommunityCard(state, "bob", "community:1", config, authorization).ok, false);
    assert.deepEqual(state, before);
  });

  it("enforces exclusive staking and blocks transfers, retirement and upgrades until unstaked", () => {
    const state = ok(stakeCard(community(), "alice", "community:1", "p1")).registry;
    const before = structuredClone(state);
    assert.equal(stakeCard(state, "alice", "community:1", "p1").ok, false);
    assert.equal(stakeCard(state, "alice", "community:1", "p2").ok, false);
    assert.equal(unstakeCard(state, "alice", "community:1", "p2").ok, false);
    assert.equal(transferCard(state, "alice", "community:1", "bob").ok, false);
    assert.equal(retireCard(state, "alice", "community:1").ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, { ...authorization, revision: 1 }).ok, false);
    assert.deepEqual(state, before);
    const free = ok(unstakeCard(state, "alice", "community:1", "p1")).registry;
    const moved = ok(transferCard(free, "alice", "community:1", "bob"));
    assert.equal(moved.card.owner, "bob");
    assert.equal(stakeCard(moved.registry, "alice", "community:1", "p1").ok, false);
  });

  it("does not let another owner join an existing position", () => {
    let state = ok(stakeCard(community(), "alice", "community:1", "p")).registry;
    state = ok(issueCard(state, "bob", input("community", 2, "bob"))).registry;
    assert.equal(stakeCard(state, "bob", "community:2", "p").ok, false);
  });

  it("requires explicit valid configuration and revision-bound authorization", () => {
    const state = community();
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", null, authorization).ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, null).ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", { ...config, transitions: [] }, authorization).ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, { ...authorization, owner: "bob" }).ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, { ...authorization, revision: 99 }).ok, false);
    assert.equal(upgradeCommunityCard(state, "alice", "community:1", config, { ...authorization, configVersion: "other" }).ok, false);
    const bank = ok(issueCard(state, "alice", input("apex"))).registry;
    assert.equal(upgradeCommunityCard(bank, "alice", "apex:1", config, authorization).ok, false);
  });

  it("validates serials, owners, tier and position inputs", () => {
    const state = createCardRegistry();
    for (const serial of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) assert.equal(issueCard(state, "alice", input("apex", serial)).ok, false);
    assert.equal(issueCard(state, "", input("apex", 1, "")).ok, false);
    assert.equal(issueCard(state, "alice", { owner: "alice", kind: "community", serial: 1 }).ok, false);
    assert.equal(issueCard(state, "alice", { ...input("apex"), communityTier: "base" }).ok, false);
    assert.equal(issueCard(state, "alice", { ...input("apex"), kind: "unknown" as CardKind }).ok, false);
    assert.equal(stakeCard(community(), "alice", "community:1", " ").ok, false);
    assert.equal(transferCard(community(), "alice", "community:1", "").ok, false);
    assert.equal(qualifyPosition(state, "alice", "").ok, false);
  });

  it("freezes returned state and leaves historical snapshots untouched", () => {
    const empty = createCardRegistry();
    const state = ok(issueCard(empty, "alice", input("apex"))).registry;
    assert.equal(empty.cards.length, 0);
    assert.equal(Object.isFrozen(state), true);
    assert.equal(Object.isFrozen(state.cards), true);
    assert.equal(Object.isFrozen(state.cards[0]), true);
    assert.throws(() => { (state.cards[0] as { owner: string }).owner = "bob"; }, TypeError);
  });
});

function funds(): AcquisitionBalance {
  return { owner: "alice", provenance: "verified-settled-winnings", eligibleEarnings: 10n, deposits: 100n, principal: 200n, reserve: 300n };
}
describe("winnings-only preview acquisition", () => {
  it("debits only eligible earnings, leaving deposits, principal and reserve untouched", () => {
    const state = createCardRegistry();
    const balance = funds();
    const bought = ok(acquireCard(state, "alice", input("apex"), balance, 7n));
    assert.deepEqual(bought.balance, { ...balance, eligibleEarnings: 3n });
    assert.equal(balance.eligibleEarnings, 10n);
    assert.equal(state.cards.length, 0);
    assert.equal(Object.isFrozen(bought.balance), true);
    assert.equal(acquireCard(bought.registry, "alice", input("executive"), bought.balance, 4n).ok, false);
  });
  it("fails atomically on insufficient winnings, duplicate issuance, invalid cost or provenance", () => {
    const state = community();
    const balance = funds();
    const snapshot = structuredClone({ state, balance });
    assert.equal(acquireCard(state, "alice", input("apex"), { ...balance, eligibleEarnings: 0n }, 1n).ok, false);
    assert.equal(acquireCard(state, "alice", input("community"), balance, 1n).ok, false);
    for (const cost of [0n, -1n, 1 as unknown as bigint]) assert.equal(acquireCard(state, "alice", input("apex"), balance, cost).ok, false);
    assert.equal(acquireCard(state, "alice", input("apex"), { ...balance, provenance: "deposit" as AcquisitionBalance["provenance"] }, 1n).ok, false);
    assert.equal(acquireCard(state, "alice", input("apex"), { ...balance, eligibleEarnings: -1n }, 1n).ok, false);
    assert.deepEqual({ state, balance }, snapshot);
  });
});

describe("highest-tier-only card qualification", () => {
  function holdings(apex: number, executive: number, department: number, mayor: number): CardRegistry {
    let state = createCardRegistry();
    for (const [kind, count] of [["apex", apex], ["executive", executive], ["department", department], ["mayor", mayor]] as const) {
      for (let serial = 1; serial <= count; serial++) state = ok(issueCard(state, "alice", input(kind, serial))).registry;
    }
    return state;
  }
  const qualify = (state: CardRegistry) => ok(qualifyHoldings(state, "alice", state.cards.map((card) => card.id))).qualification;
  it("requires 1 Mayor + 5 Apex + 3 Executive + 8 Department for tier 1", () => {
    const qualified = qualify(holdings(5, 3, 8, 1));
    assert.equal(qualified.tier, 1);
    assert.equal(qualified.entitlementConfigured, false);
    assert.equal(qualified.rewardWeight, null);
    for (const state of [holdings(4, 3, 8, 1), holdings(5, 2, 8, 1), holdings(5, 3, 7, 1), holdings(5, 3, 8, 0)]) assert.notEqual(qualify(state).tier, 1);
  });
  it("requires 5 Apex + 2 Executive + 5 Department for tier 2 without Mayor", () => {
    assert.equal(qualify(holdings(5, 2, 5, 0)).tier, 2);
    for (const state of [holdings(4, 2, 5, 0), holdings(5, 1, 5, 0), holdings(5, 2, 4, 0)]) assert.equal(qualify(state).tier, null);
  });
  it("rejects duplicate, foreign, missing and retired identities", () => {
    const state = holdings(5, 2, 5, 0);
    const ids = state.cards.map((card) => card.id);
    assert.equal(qualifyHoldings(state, "alice", [...ids, ids[0]!]).ok, false);
    assert.equal(qualifyHoldings(state, "bob", ids).ok, false);
    assert.equal(qualifyHoldings(state, "alice", [...ids, "apex:99"]).ok, false);
    const retired = ok(retireCard(state, "alice", ids[0]!)).registry;
    assert.equal(qualifyHoldings(retired, "alice", ids).ok, false);
  });
  it("qualifies only the highest tier in one exclusive stake position", () => {
    let state = holdings(5, 3, 8, 1);
    const ids = state.cards.map((card) => card.id);
    assert.equal(ok(qualifyPosition(state, "alice", "p1")).qualification.tier, null);
    for (const id of ids) state = ok(stakeCard(state, "alice", id, "p1")).registry;
    assert.equal(ok(qualifyPosition(state, "alice", "p1")).qualification.tier, 1);
    assert.equal(ok(qualifyPosition(state, "alice", "p2")).qualification.tier, null);
    assert.equal(qualifyPosition(state, "bob", "p1").ok, false);
    for (const id of ids) assert.equal(stakeCard(state, "alice", id, "p2").ok, false);
  });
});
