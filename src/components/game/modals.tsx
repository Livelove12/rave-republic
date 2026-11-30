import { SPACES, mortgageValue, unmortgageCost, COLOR_HEX } from "@/lib/game/board.ts";
import {
  evaluateTradeFairness,
  legalActions,
  MAX_TRADE_DEVIATION_PERCENT,
  minAuctionBid,
  type TradeFairnessResult,
} from "@/lib/game/engine.ts";
import { ownedSpaceIds, playerById } from "@/lib/game/rules.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Deed } from "./deed.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

export function Overlay({
  title,
  children,
  onClose,
  embedded,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  embedded?: boolean;
}) {
  if (embedded) {
    return (
      <div className="classic-sheet">
        <div className="classic-sheet-head">
          <h2>{title}</h2>
          <button type="button" className="classic-btn classic-btn--tiny" onClick={onClose}>
            Done
          </button>
        </div>
        <div className="classic-sheet-body">{children}</div>
      </div>
    );
  }
  return (
    <div className="classic-overlay">
      <div className="classic-overlay-card">
        <div className="classic-overlay-head">
          <h2>{title}</h2>
          <button type="button" className="classic-btn classic-btn--tiny" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="classic-overlay-body">{children}</div>
      </div>
    </div>
  );
}

export function BuildSheet({
  state,
  selfId,
  onBuild,
  onSell,
  onClose,
  onSelect,
  selected,
  embedded,
  focus,
}: {
  state: GameState;
  selfId: string;
  onBuild: (spaceId: number) => void;
  onSell: (spaceId: number) => void;
  onClose: () => void;
  onSelect?: (spaceId: number) => void;
  selected?: number | null;
  embedded?: boolean;
  focus?: "build" | "sell";
}) {
  const legal = legalActions(state, selfId);
  const buildable = focus === "sell" ? [] : legal.filter((a) => a.type === "build");
  const sellable = focus === "build" ? [] : legal.filter((a) => a.type === "sell_building");
  const [confirm, setConfirm] = useState<{ spaceId: number; refund: number } | null>(null);
  return (
    <Overlay title={focus === "sell" ? "Sell" : "Build"} onClose={onClose} embedded={embedded}>
      <ul className="classic-build-list">
        {buildable.map((a) =>
          a.type === "build" ? (
            <li key={`b${a.spaceId}`} className={`classic-build-row ${selected === a.spaceId ? "is-active" : ""}`}>
              <button type="button" className="classic-build-pick" onClick={() => onSelect?.(a.spaceId)} aria-label={`Show ${SPACES[a.spaceId]!.name} deed`}>
                <span
                  className="classic-build-swatch"
                  style={{ background: SPACES[a.spaceId]!.color ? COLOR_HEX[SPACES[a.spaceId]!.color!] : "#3d4a45" }}
                  aria-hidden="true"
                />
                <span className="classic-build-name">{SPACES[a.spaceId]!.name}</span>
                <span className="classic-build-price">{money(SPACES[a.spaceId]!.houseCost ?? 0)}</span>
              </button>
              <button type="button" className="classic-btn classic-btn--tiny" onClick={() => onBuild(a.spaceId)}>
                Build
              </button>
            </li>
          ) : null,
        )}
        {sellable.map((a) =>
          a.type === "sell_building" ? (
            <li key={`s${a.spaceId}`} className={`classic-build-row ${selected === a.spaceId ? "is-active" : ""}`}>
              <button type="button" className="classic-build-pick" onClick={() => onSelect?.(a.spaceId)} aria-label={`Show ${SPACES[a.spaceId]!.name} deed`}>
                <span
                  className="classic-build-swatch"
                  style={{ background: SPACES[a.spaceId]!.color ? COLOR_HEX[SPACES[a.spaceId]!.color!] : "#3d4a45" }}
                  aria-hidden="true"
                />
                <span className="classic-build-name">{SPACES[a.spaceId]!.name}</span>
                <span className="classic-build-price is-tag">{state.lots[a.spaceId]?.houses === 5 ? "Hotel" : "House"}</span>
              </button>
              <button
                type="button"
                className="classic-btn classic-btn--tiny classic-btn--green"
                onClick={() => {
                  if (state.lots[a.spaceId]?.houses === 5) {
                    setConfirm({
                      spaceId: a.spaceId,
                      refund: Math.floor((SPACES[a.spaceId]!.houseCost ?? 0) / 2),
                    });
                    return;
                  }
                  onSell(a.spaceId);
                }}
              >
                Sell
              </button>
            </li>
          ) : null,
        )}
        {buildable.length === 0 && sellable.length === 0 && (
          <p className="classic-build-empty">Own a full color set, then develop evenly across the group.</p>
        )}
      </ul>
      {confirm && (
        <div className="classic-sell-confirm" role="dialog" aria-modal="true" aria-labelledby="sell-hotel-title">
          <div className="classic-sell-confirm-card">
            <h3 id="sell-hotel-title">Sell hotel</h3>
            <p className="classic-sell-confirm-property">{SPACES[confirm.spaceId]!.name}</p>
            <p>
              Return the hotel to the Bank for <strong>{money(confirm.refund)}</strong>? Four houses stay on the lot.
            </p>
            <div className="classic-sell-confirm-actions">
              <button type="button" className="classic-btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="classic-btn classic-btn--green"
                onClick={() => {
                  onSell(confirm.spaceId);
                  setConfirm(null);
                }}
              >
                Sell
              </button>
            </div>
          </div>
        </div>
      )}
    </Overlay>
  );
}

export function MortgageSheet({
  state,
  selfId,
  onMortgage,
  onUnmortgage,
  onClose,
  embedded,
  focus,
}: {
  state: GameState;
  selfId: string;
  onMortgage: (spaceId: number) => void;
  onUnmortgage: (spaceId: number) => void;
  onClose: () => void;
  embedded?: boolean;
  focus?: "mortgage" | "unmortgage";
}) {
  const legal = legalActions(state, selfId);
  const ids = ownedSpaceIds(state, selfId);
  return (
    <Overlay title={focus === "unmortgage" ? "Unmortgage" : "Mortgage"} onClose={onClose} embedded={embedded}>
      <ul className="space-y-2">
        {ids.map((id) => {
          const lot = state.lots[id]!;
          const canM = legal.some((a) => a.type === "mortgage" && a.spaceId === id);
          const canU = legal.some((a) => a.type === "unmortgage" && a.spaceId === id);
          return (
            <li key={id} className="flex items-center justify-between rounded-lg bg-felt-3 px-3 py-2">
              <span>
                {SPACES[id]!.name}
                {lot.mortgaged && <span className="ml-2 text-[10px] tracking-wide text-gold uppercase">Mortgaged</span>}
              </span>
              {canM && focus !== "unmortgage" && (
                <button type="button" className="bar-btn min-h-11 rounded-md px-3 py-1.5 text-xs" onClick={() => onMortgage(id)}>
                  Mortgage
                </button>
              )}
              {canU && focus !== "mortgage" && (
                <button type="button" className="buy-btn min-h-11 rounded-md px-3 py-1.5 text-xs" onClick={() => onUnmortgage(id)}>
                  Lift
                </button>
              )}
            </li>
          );
        })}
        {ids.length === 0 && <p className="text-sm text-muted">You do not own any lots.</p>}
      </ul>
    </Overlay>
  );
}

export function FairTradeMeter({ fairness }: { fairness: TradeFairnessResult }) {
  const ratio = Math.min(100, Math.round((fairness.deviationPercent / MAX_TRADE_DEVIATION_PERCENT) * 50));
  return (
    <div
      className="account-panel-inset rounded-lg px-3 py-2 text-left"
      role="region"
      aria-label="Fair Trade Meter"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-display tracking-wide text-[#fbf9ee] uppercase">Fair Trade Meter</span>
        <span
          className={`font-mono text-[11px] font-semibold tabular-nums ${
            fairness.fair ? "text-[#8ef06a]" : "text-[#ffb4a8]"
          }`}
        >
          {fairness.fair ? `Within ±${MAX_TRADE_DEVIATION_PERCENT}%` : `Imbalance · >±${MAX_TRADE_DEVIATION_PERCENT}%`}
        </span>
      </div>
      <p className="mt-1 font-mono text-[11px] text-[#d9f3ec] tabular-nums">
        Offer {money(fairness.offerValue)} · Request {money(fairness.requestValue)} · Δ{" "}
        {fairness.deviationPercent}% / ±{MAX_TRADE_DEVIATION_PERCENT}%
      </p>
      <div
        className="relative mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#061e1c]"
        aria-hidden="true"
      >
        <div
          className="h-full transition-all"
          style={{
            width: `${fairness.fair ? Math.max(8, ratio) : 100}%`,
            background: fairness.fair ? "#8ef06a" : "#ffb4a8",
          }}
        />
        <span
          className="absolute top-0 bottom-0 w-0.5 bg-[#fbf9ee]/80"
          style={{ left: "50%" }}
        />
      </div>
      {!fairness.fair ? (
        <p className="mt-1.5 text-[11px] leading-snug text-[#ffb4a8]" role="alert">
          Trade differs by {fairness.deviationPercent}% (max ±{MAX_TRADE_DEVIATION_PERCENT}% in funded clearing
          rooms). Balance cash or deeds before proposing or accepting.
        </p>
      ) : null}
    </div>
  );
}

export function TradeSheet({
  state,
  selfId,
  onPropose,
  onClose,
  embedded,
  clearingRoom,
  initialDeed,
}: {
  state: GameState;
  selfId: string;
  onPropose: (payload: {
    toId: string;
    offerCash: number;
    offerProps: number[];
    requestCash: number;
    requestProps: number[];
    offerJailCards?: number;
    requestJailCards?: number;
  }) => void;
  onClose: () => void;
  embedded?: boolean;
  clearingRoom?: boolean;
  initialDeed?: number;
}) {
  const others = state.players.filter((p) => p.id !== selfId && !p.bankrupt);
  const initialOwner = initialDeed == null ? null : state.lots[initialDeed]?.ownerId;
  const [toId, setToId] = useState(others.find(p => p.id === initialOwner)?.id ?? others[0]?.id ?? "");
  const [offerCash, setOfferCash] = useState(0);
  const [requestCash, setRequestCash] = useState(0);
  const [offerProps, setOffer] = useState<number[]>(initialDeed != null && initialOwner === selfId ? [initialDeed] : []);
  const [requestProps, setReq] = useState<number[]>(initialDeed != null && initialOwner && initialOwner !== selfId ? [initialDeed] : []);
  const [offerJailCards, setOfferJailCards] = useState(0);
  const [requestJailCards, setRequestJailCards] = useState(0);
  const mine = ownedSpaceIds(state, selfId);
  const theirs = ownedSpaceIds(state, toId);
  const myCards = playerById(state, selfId)?.jailFreeCards ?? 0;
  const theirCards = playerById(state, toId)?.jailFreeCards ?? 0;
  const [peek, setPeek] = useState<number | null>(null);

  function toggle(list: number[], id: number, set: (v: number[]) => void) {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  const peekSpace = peek != null ? SPACES[peek] : null;
  const peekLot = peek != null ? state.lots[peek] : null;
  const fairness = clearingRoom
    ? evaluateTradeFairness(state, {
        offerCash,
        requestCash,
        offerProps,
        requestProps,
        offerJailCards,
        requestJailCards,
      })
    : null;

  function deedButton(id: number, side: "mine" | "theirs") {
    const space = SPACES[id]!;
    const selected = side === "mine" ? offerProps.includes(id) : requestProps.includes(id);
    const lot = state.lots[id];
    const houses = lot?.houses ?? 0;
    return (
      <button
        key={`${side}-${id}`}
        type="button"
        className={`classic-trade-deed ${selected ? "is-picked" : ""} ${lot?.mortgaged ? "is-mortgaged" : ""}`}
        aria-pressed={selected}
        aria-label={`${space.name}${space.color ? `, ${space.color} group` : ""}${lot?.mortgaged ? ", mortgaged" : ""}`}
        onMouseEnter={() => setPeek(id)}
        onFocus={() => setPeek(id)}
        onClick={() => {
          setPeek(id);
          if (side === "mine") toggle(offerProps, id, setOffer);
          else toggle(requestProps, id, setReq);
        }}
      >
        <span
          className="classic-trade-deed-band"
          style={{ background: space.color ? COLOR_HEX[space.color] : "#3d4a45" }}
          aria-hidden="true"
        />
        <span className="classic-trade-deed-name">{space.name}</span>
        {houses > 0 ? (
          <span className="classic-trade-deed-build" aria-hidden="true">
            {houses >= 5 ? "Hotel" : `${houses} house${houses === 1 ? "" : "s"}`}
          </span>
        ) : null}
        <span className="classic-trade-deed-check" aria-hidden="true" />
      </button>
    );
  }

  return (
    <Overlay title="Trade" onClose={onClose} embedded={embedded}>
      <div className="classic-trade">
        <label className="classic-trade-partner">
          <span>Partner</span>
          <select
            className="classic-trade-select"
            value={toId}
            onChange={(e) => {
              setToId(e.target.value);
              setReq([]);
              setRequestJailCards(0);
              setPeek(null);
            }}
          >
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        <div className="classic-trade-board">
          <section className="classic-trade-side" aria-label="What you offer">
            <header className="classic-trade-side-head">
              <span>You offer</span>
              <span className="classic-trade-count">{offerProps.length} deeds</span>
            </header>
            <label className="classic-trade-cash">
              <span aria-hidden="true">$</span>
              <input
                type="number"
                min={0}
                aria-label="Cash you offer"
                value={offerCash}
                onChange={(e) => setOfferCash(Number(e.target.value) || 0)}
              />
            </label>
            <div className="classic-trade-deeds" role="group" aria-label="Deeds you offer">
              {mine.length ? mine.map((id) => deedButton(id, "mine")) : <p className="classic-trade-empty">No deeds to offer.</p>}
            </div>
            <label className="classic-trade-jail">
              <span>Get Out of Jail Free</span>
              <select
                aria-label="Jail-free cards you offer"
                className="classic-trade-select"
                value={offerJailCards}
                onChange={(e) => setOfferJailCards(Number(e.target.value))}
              >
                {Array.from({ length: Math.min(2, myCards) + 1 }, (_, n) => (
                  <option key={n} value={n}>
                    {n} of {myCards} held
                  </option>
                ))}
              </select>
            </label>
          </section>

          <div className="classic-trade-flow" aria-hidden="true">
            <span className="classic-trade-arrow is-out">→</span>
            <span className="classic-trade-arrow is-in">←</span>
          </div>

          <section className="classic-trade-side" aria-label="What you want">
            <header className="classic-trade-side-head">
              <span>You want</span>
              <span className="classic-trade-count">{requestProps.length} deeds</span>
            </header>
            <label className="classic-trade-cash">
              <span aria-hidden="true">$</span>
              <input
                type="number"
                min={0}
                aria-label="Cash you request"
                value={requestCash}
                onChange={(e) => setRequestCash(Number(e.target.value) || 0)}
              />
            </label>
            <div className="classic-trade-deeds" role="group" aria-label="Deeds you want">
              {theirs.length ? theirs.map((id) => deedButton(id, "theirs")) : <p className="classic-trade-empty">No deeds to request.</p>}
            </div>
            <label className="classic-trade-jail">
              <span>Get Out of Jail Free</span>
              <select
                aria-label="Jail-free cards you request"
                className="classic-trade-select"
                value={requestJailCards}
                onChange={(e) => setRequestJailCards(Number(e.target.value))}
              >
                {Array.from({ length: Math.min(2, theirCards) + 1 }, (_, n) => (
                  <option key={n} value={n}>
                    {n} of {theirCards} held
                  </option>
                ))}
              </select>
            </label>
          </section>
        </div>

        <p className="classic-trade-detail" aria-live="polite">
          {peekSpace ? (
            <>
              <strong>{peekSpace.name}</strong>
              {peekSpace.color ? <span className="classic-trade-swatch" style={{ background: COLOR_HEX[peekSpace.color] }} aria-hidden="true" /> : null}
              <span>Rent {money(peekSpace.rents?.[0] ?? 0)}</span>
              <span>{peekLot?.mortgaged ? "Mortgaged" : peekLot && peekLot.houses >= 5 ? "Hotel" : peekLot?.houses ? `${peekLot.houses} houses` : "Unimproved"}</span>
              <span>Mortgage {money(mortgageValue(peekSpace))}</span>
            </>
          ) : (
            <span>Tap a deed to add it. Colors match the board.</span>
          )}
        </p>

        {fairness && !fairness.fair ? <p role="alert" className="text-sm">This offer exceeds the funded room’s trade limits. Adjust the cash or deeds.</p> : null}

        <button
          type="button"
          className="classic-btn classic-btn--green classic-trade-send"
          disabled={!toId || Boolean(fairness && !fairness.fair)}
          onClick={() => onPropose({ toId, offerCash, offerProps, requestCash, requestProps, offerJailCards, requestJailCards })}
        >
          Send Offer
        </button>
      </div>
    </Overlay>
  );
}

export function AuctionPanel({
  state,
  selfId,
  onBid,
  onPass,
}: {
  state: GameState;
  selfId: string;
  onBid: (amount: number) => void;
  onPass: () => void;
}) {
  const a = state.auction;
  const min = minAuctionBid(state);
  const [amt, setAmt] = useState(a?.highBid ?? 0);
  const mine = a?.awaitingId === selfId;
  const space = a ? SPACES[a.spaceId] : null;
  const high = a?.highBidderId ? playerById(state, a.highBidderId) : null;
  const waiting = a ? playerById(state, a.awaitingId) : null;
  const cash = playerById(state, selfId)?.cash ?? 0;
  useEffect(() => { setAmt(a?.highBid ?? 0); }, [a?.highBid, a?.spaceId, a?.awaitingId]);

  if (!a || !space) return null;
  const price = space.price ?? 0;
  return (
    <div className="classic-auction">
      <h2 className="classic-stage-title">Auction</h2>
      <div className="classic-auction-main">
        <div className="classic-auction-summary">
          <p className="classic-auction-label">Highest bidder</p>
          <div className="classic-auction-well">
            {high ? <span className="classic-token-plate"><TokenGlyph token={high.token} className="classic-token-plate-glyph" /></span> : null}
            <p className="classic-auction-name">{high ? high.name : "—"}</p>
            <p className="classic-transfer-amount">{money(a.highBid)}</p>
          </div>
          <p className="classic-auction-property">{space.name}</p>
          <p className="classic-auction-price">Price {money(price)}</p>
        </div>
        <Deed state={state} spaceId={a.spaceId} />
      </div>
      <div className="classic-auction-turn">
        <span className="classic-token-plate">
          <TokenGlyph token={waiting?.token ?? "hat"} className="classic-token-plate-glyph" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-display text-xs tracking-wide uppercase">{waiting?.name}</p>
          <p className="text-[10px] tracking-[0.14em] text-gold uppercase">Turn to bid</p>
        </div>
        {mine ? (
          <div className="classic-auction-controls" aria-label="Bid controls">
            <button type="button" aria-label="Decrease bid by 5" className="bar-btn min-h-11 min-w-11 rounded-md px-2" disabled={amt <= a.highBid} onClick={() => setAmt(Math.max(a.highBid, amt - 5))}>−</button>
            <input
              type="number"
              aria-label="Bid amount"
              className="min-h-11 w-16 min-w-0 rounded-md bg-felt-2 px-1 py-2 font-mono text-sm"
              value={amt}
              min={a.highBid}
              max={cash}
              step={5}
              onChange={(e) => setAmt(Math.max(a.highBid, Math.min(cash, Math.floor(Number(e.target.value) || 0))))}
            />
            <button type="button" aria-label="Increase bid by 5" className="bar-btn min-h-11 min-w-11 rounded-md px-2" disabled={amt + 5 > cash} onClick={() => setAmt(amt + 5)}>+</button>
            {[10, 50, 100].map(step => <button key={step} type="button" className="bar-btn min-h-11 rounded-md px-2" aria-label={`Increase bid by ${step}`} disabled={amt + step > cash} onClick={() => setAmt(amt + step)}>+{step}</button>)}
            <button type="button" className="buy-btn min-h-11 rounded-md px-2 text-xs" disabled={amt < min || amt > cash} onClick={() => onBid(amt)}>
              Bid
            </button>
            <button type="button" className="bar-btn min-h-11 rounded-md px-2 text-xs" onClick={onPass}>
              Fold
            </button>
          </div>
        ) : (
          <p className="font-mono text-sm text-gold">{money(a.highBid)}</p>
        )}
      </div>
    </div>
  );
}

export function MortgageChoicePanel({
  state,
  selfId,
  onKeep,
  onLift,
  onSurrender,
}: {
  state: GameState;
  selfId: string;
  onKeep: () => void;
  onLift: () => void;
  onSurrender: () => void;
}) {
  const item = state.mortgageQueue?.[0];
  if (!item || state.phase !== "mortgage_decision") return null;
  const space = SPACES[item.spaceId];
  const who = playerById(state, item.playerId);
  if (!space) return null;
  const rate = state.houseRules.mortgageRate ?? 10;
  const interest = Math.floor(mortgageValue(space) * (rate / 100));
  const lift = unmortgageCost(space, rate);
  const mine = item.playerId === selfId;
  const cash = playerById(state, selfId)?.cash ?? 0;
  return (
    <div className="w-full rounded-xl border border-gold/40 bg-felt-3 p-4">
      <p className="font-display text-xs tracking-[0.2em] text-gold uppercase">Mortgage</p>
      <h3 className="font-display mt-1 text-lg uppercase">{space.name}</h3>
      <p className="mt-1 text-sm text-muted">
        {mine ? "You took a mortgaged deed." : `${who?.name ?? "Someone"} took a mortgaged deed.`} Pay 10% to keep it, or lift it now.
      </p>
      {mine && (
        <div className="mt-3 flex flex-col gap-2">
          <button type="button" className="bar-btn min-h-11 rounded-md py-2" disabled={cash < interest} onClick={onKeep}>
            Keep mortgaged · {money(interest)}
          </button>
          <button type="button" className="buy-btn min-h-11 rounded-md py-2" disabled={cash < lift} onClick={onLift}>
            Lift now · {money(lift)}
          </button>
          {cash < interest && (
            <button type="button" className="bar-end min-h-11 rounded-md py-2" onClick={onSurrender}>
              Can't cover it · auction
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function DebtBanner({
  state,
  selfId,
  onPay,
  onBankrupt,
  onMortgage,
  onSell,
}: {
  state: GameState;
  selfId: string;
  onPay: () => void;
  onBankrupt: () => void;
  onMortgage: () => void;
  onSell: () => void;
}) {
  const d = state.pendingDebt;
  if (!d || d.playerId !== selfId) return null;
  const p = playerById(state, selfId);
  const canPay = (p?.cash ?? 0) >= d.amount;
  const canBankrupt = legalActions(state, selfId).some((a) => a.type === "declare_bankruptcy");
  return (
    <div className="w-full rounded-xl border border-danger/60 bg-danger/15 p-4">
      <p className="font-display tracking-wide text-ink uppercase">You owe {money(d.amount)}</p>
      <p className="mt-1 text-xs text-muted">
        {canBankrupt ? "You cannot raise this. Leaving the table hands everything over." : "Choose assets to mortgage or sell. The bill is paid as soon as your action raises enough cash."}
      </p>
      <div className="mt-3 flex gap-2">
        <button type="button" className="buy-btn min-h-11 flex-1 rounded-md py-2" disabled={!canPay} onClick={onPay}>
          Pay
        </button>
        {canBankrupt && (
          <button type="button" className="bar-end min-h-11 flex-1 rounded-md py-2" onClick={onBankrupt}>
            Bankrupt
          </button>
        )}
      </div>
      {!canPay && <div className="mt-3 flex gap-2">
        <button type="button" className="classic-btn" disabled={!legalActions(state, selfId).some(a => a.type === "mortgage")} onClick={onMortgage}>Mortgage</button>
        <button type="button" className="classic-btn" disabled={!legalActions(state, selfId).some(a => a.type === "sell_building")} onClick={onSell}>Sell buildings</button>
      </div>}
    </div>
  );
}
