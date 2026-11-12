import { SPACES, mortgageValue, unmortgageCost } from "@/lib/game/board.ts";
import { legalActions, minAuctionBid } from "@/lib/game/engine.ts";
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
  embedded,
  focus,
}: {
  state: GameState;
  selfId: string;
  onBuild: (spaceId: number) => void;
  onSell: (spaceId: number) => void;
  onClose: () => void;
  embedded?: boolean;
  focus?: "build" | "sell";
}) {
  const legal = legalActions(state, selfId);
  const buildable = focus === "sell" ? [] : legal.filter((a) => a.type === "build");
  const sellable = focus === "build" ? [] : legal.filter((a) => a.type === "sell_building");
  return (
    <Overlay title={focus === "sell" ? "Sell" : "Build"} onClose={onClose} embedded={embedded}>
      <ul className="space-y-2">
        {buildable.map((a) =>
          a.type === "build" ? (
            <li key={`b${a.spaceId}`} className="flex items-center justify-between rounded-lg bg-felt-3 px-3 py-2">
              <span>
                {SPACES[a.spaceId]!.name}
                <span className="ml-2 text-xs text-muted">{money(SPACES[a.spaceId]!.houseCost ?? 0)}</span>
              </span>
              <button type="button" className="buy-btn min-h-11 rounded-md px-3 py-1.5 text-xs" onClick={() => onBuild(a.spaceId)}>
                Build
              </button>
            </li>
          ) : null,
        )}
        {sellable.map((a) =>
          a.type === "sell_building" ? (
            <li key={`s${a.spaceId}`} className="flex items-center justify-between rounded-lg bg-felt-3 px-3 py-2">
              <span>{SPACES[a.spaceId]!.name}</span>
              <button type="button" className="bar-btn min-h-11 rounded-md px-3 py-1.5 text-xs" onClick={() => onSell(a.spaceId)}>
                Sell
              </button>
            </li>
          ) : null,
        )}
        {buildable.length === 0 && sellable.length === 0 && (
          <p className="text-sm text-muted">Own a full color set, then develop evenly across the group.</p>
        )}
      </ul>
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

export function TradeSheet({
  state,
  selfId,
  onPropose,
  onClose,
  embedded,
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
}) {
  const others = state.players.filter((p) => p.id !== selfId && !p.bankrupt);
  const [toId, setToId] = useState(others[0]?.id ?? "");
  const [offerCash, setOfferCash] = useState(0);
  const [requestCash, setRequestCash] = useState(0);
  const [offerProps, setOffer] = useState<number[]>([]);
  const [requestProps, setReq] = useState<number[]>([]);
  const [offerJailCards, setOfferJailCards] = useState(0);
  const [requestJailCards, setRequestJailCards] = useState(0);
  const mine = ownedSpaceIds(state, selfId);
  const theirs = ownedSpaceIds(state, toId);
  const myCards = playerById(state, selfId)?.jailFreeCards ?? 0;
  const theirCards = playerById(state, toId)?.jailFreeCards ?? 0;

  function toggle(list: number[], id: number, set: (v: number[]) => void) {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  return (
    <Overlay title="Trade" onClose={onClose} embedded={embedded}>
      <label className="block text-xs tracking-wide text-muted uppercase">
        Partner
        <select
          className="mt-1 min-h-11 w-full rounded-md bg-felt-3 px-3 py-2 text-ink"
          value={toId}
          onChange={(e) => {
            setToId(e.target.value);
            setReq([]);
            setRequestJailCards(0);
          }}
        >
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
        <div>
          <p className="mb-2 text-xs tracking-wide text-gold uppercase">You offer</p>
          <input
            type="number"
            min={0}
            className="mb-2 min-h-11 w-full rounded-md bg-felt-3 px-2 py-2"
            value={offerCash}
            onChange={(e) => setOfferCash(Number(e.target.value) || 0)}
          />
          {mine.map((id) => (
            <label key={id} className="flex min-h-11 items-center gap-2 py-1">
              <input type="checkbox" checked={offerProps.includes(id)} onChange={() => toggle(offerProps, id, setOffer)} />
              {SPACES[id]!.name}
            </label>
          ))}
          <label className="mt-3 block text-xs">Get Out of Jail Free cards
            <select aria-label="Jail-free cards you offer" className="mt-1 min-h-11 w-full rounded-md bg-felt-3 px-2 py-2" value={offerJailCards} onChange={(e) => setOfferJailCards(Number(e.target.value))}>
              {Array.from({ length: Math.min(2, myCards) + 1 }, (_, n) => <option key={n} value={n}>{n} of {myCards} held</option>)}
            </select>
          </label>
        </div>
        <div>
          <p className="mb-2 text-xs tracking-wide text-gold uppercase">You want</p>
          <input
            type="number"
            min={0}
            className="mb-2 min-h-11 w-full rounded-md bg-felt-3 px-2 py-2"
            value={requestCash}
            onChange={(e) => setRequestCash(Number(e.target.value) || 0)}
          />
          {theirs.map((id) => (
            <label key={id} className="flex min-h-11 items-center gap-2 py-1">
              <input type="checkbox" checked={requestProps.includes(id)} onChange={() => toggle(requestProps, id, setReq)} />
              {SPACES[id]!.name}
            </label>
          ))}
          <label className="mt-3 block text-xs">Get Out of Jail Free cards
            <select aria-label="Jail-free cards you request" className="mt-1 min-h-11 w-full rounded-md bg-felt-3 px-2 py-2" value={requestJailCards} onChange={(e) => setRequestJailCards(Number(e.target.value))}>
              {Array.from({ length: Math.min(2, theirCards) + 1 }, (_, n) => <option key={n} value={n}>{n} of {theirCards} held</option>)}
            </select>
          </label>
        </div>
      </div>
      <button
        type="button"
        className="buy-btn mt-4 min-h-11 w-full rounded-lg py-3"
        disabled={!toId}
        onClick={() => onPropose({ toId, offerCash, offerProps, requestCash, requestProps, offerJailCards, requestJailCards })}
      >
        Send offer
      </button>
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
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
        <div className="flex min-h-0 flex-col overflow-hidden rounded-sm bg-cream text-zinc-900">
          <p className="bg-gold px-2 py-1 text-center font-display text-[10px] tracking-[0.16em] text-felt uppercase">Highest bidder</p>
          <div className="flex flex-1 flex-col items-center justify-center px-2 py-3 text-center">
            <p className="font-display text-sm leading-tight uppercase">{space.name}</p>
            <p className="mt-3 font-mono text-lg">{high ? high.name : "—"}</p>
            <p className="font-mono text-2xl text-zinc-800">{money(a.highBid)}</p>
          </div>
          <p className="border-t border-zinc-300 py-2 text-center font-mono text-xs">Price {money(price)}</p>
        </div>
        <Deed state={state} spaceId={a.spaceId} dense />
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-sm bg-felt-3 px-2 py-2">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-felt">
          <TokenGlyph token={waiting?.token ?? "hat"} className="h-6 w-6" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-display text-xs tracking-wide uppercase">{waiting?.name}</p>
          <p className="text-[10px] tracking-[0.14em] text-gold uppercase">Turn to bid</p>
        </div>
        {mine ? (
          <div className="flex w-full items-center justify-between gap-1" aria-label="Bid controls">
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
}: {
  state: GameState;
  selfId: string;
  onPay: () => void;
  onBankrupt: () => void;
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
        {canBankrupt ? "You cannot raise this. Leaving the table hands everything over." : "Mortgage or sell buildings, then pay."}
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
    </div>
  );
}
