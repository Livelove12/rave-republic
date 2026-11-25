import { useEffect, useState } from "react";
import { commitWagerEntry, getWagerConfiguration, quoteWagerEntry } from "@/lib/economy/wager-api.ts";
import { loadProfile } from "@/lib/profile.ts";
import type { RoomView } from "@/lib/rave/types.ts";
import { getMainnetRecentBlockhash, waitForFinalizedSignature } from "@/lib/solana/external-rpc.ts";
import { formatUnits } from "@/lib/solana/network.ts";
import { getPhantom } from "@/lib/solana/phantom.ts";
import { buildSplEntryTransaction } from "@/lib/solana/spl-transfer.ts";
import { SolanaWallet } from "./solana-wallet.tsx";

type Quote = Awaited<ReturnType<typeof quoteWagerEntry>>;

export function WagerEntry({ room }: { room: RoomView }) {
  const wager = room.wager;
  const [selected, setSelected] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [signature, setSignature] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getWagerConfiguration()
      .then((config) => {
        if (live) setEnabled(config.payments.enabled);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (!wager) return null;

  const house = wager.tokens.find((t) => t.house);
  const token = wager.tokens.find((t) => `${t.mint}:${t.version}` === selected) ?? house ?? wager.tokens[0];

  async function requestQuote() {
    if (!token || !enabled) return;
    setBusy(true);
    setMessage(null);
    setQuote(null);
    try {
      setQuote(await quoteWagerEntry({ data: { roomId: room.id, mint: token.mint, tokenVersion: token.version } }));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "USD quote unavailable");
    } finally {
      setBusy(false);
    }
  }

  async function commitSignature(sig: string) {
    if (!quote || !enabled) return;
    const profile = loadProfile();
    const accepted = await commitWagerEntry({
      data: {
        quoteId: quote.id,
        signature: sig.trim(),
        name: profile.username,
        token: profile.token,
      },
    });
    setMessage(`${accepted.entryUsd} entry verified. Your seat will appear when the room refreshes.`);
    setQuote(null);
    setSignature("");
  }

  async function payAndJoin() {
    if (!quote || !enabled) return;
    setBusy(true);
    setMessage("Preparing transaction for wallet approval…");
    try {
      const provider = getPhantom();
      if (!provider || typeof provider.signAndSendTransaction !== "function") {
        throw new Error(
          "Connected wallet does not support one-click transaction signing. Send manually and paste the signature below.",
        );
      }
      let owner = provider.publicKey?.toString();
      if (!owner) {
        const res = await provider.connect();
        owner = res.publicKey.toString();
      }
      if (owner !== quote.wallet) {
        throw new Error(`Please switch your connected wallet to ${quote.wallet} before paying.`);
      }

      const { blockhash } = await getMainnetRecentBlockhash();
      const tx = buildSplEntryTransaction({
        payer: owner,
        owner,
        mint: quote.token.mint,
        decimals: quote.token.decimals,
        tokenProgram: quote.token.token_program,
        amountAtoms: quote.tokenAtoms,
        vaultOwner: quote.vaultOwner,
        memo: `rave:entry:${quote.id}`,
        recentBlockhash: blockhash,
      });

      const sent = await provider.signAndSendTransaction(tx);
      const txSig = typeof sent === "string" ? sent : sent?.signature;
      if (!txSig) throw new Error("Wallet did not return a transaction signature");
      setSignature(txSig);
      setMessage("Transaction broadcast. Waiting for Solana finality before seating…");

      let finalized = false;
      for (let attempt = 0; attempt < 26 && Date.now() < quote.expiresAt; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const status = await waitForFinalizedSignature({
          data: { network: quote.token.network, signature: txSig },
        });
        if (status.status === "failed") {
          throw new Error(status.err || "Deposit transaction failed on Solana");
        }
        if (status.status === "finalized") {
          finalized = true;
          break;
        }
      }

      if (!finalized) {
        throw new Error(
          "Transaction is still finalizing. Once finalized on Solana, click Verify committed entry below.",
        );
      }

      await commitSignature(txSig);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Mainnet payment was not completed");
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!quote || !enabled) return;
    setBusy(true);
    setMessage(null);
    try {
      await commitSignature(signature);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Deposit was not accepted");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pod-panel my-5 rounded-2xl p-4" aria-label="USD wager entry">
      <h2 className="text-lg font-bold">Entry {wager.entryUsd} per player</h2>
      <p className="mt-2 text-sm">
        Every player starts with {wager.startingBalanceUsd} in virtual Monopoly money, regardless of the token used.
        Game money is not withdrawable USD.
      </p>
      {wager.deposit ? (
        <p className="mt-3 text-sm" role="status">
          Verified entry: {wager.deposit.entryUsd}. Accepted conversion rate permanently recorded.
        </p>
      ) : (
        <>
          <label className="mt-3 block text-sm">
            Pay with
            <select
              className="sunken-recess mt-1 min-h-11 w-full rounded-md px-2"
              aria-label="Accepted entry token"
              value={token ? `${token.mint}:${token.version}` : ""}
              disabled={busy || !enabled || !wager.tokens.length}
              onChange={(e) => {
                setSelected(e.target.value);
                setQuote(null);
                setSignature("");
              }}
            >
              {!house ? (
                <option value="" disabled>
                  House token — not yet issued
                </option>
              ) : null}
              {!wager.tokens.length ? (
                <option value="">No approved tokens configured</option>
              ) : (
                wager.tokens.map((t) => (
                  <option key={`${t.mint}:${t.version}`} value={`${t.mint}:${t.version}`}>
                    {t.house ? `${t.symbol} · house` : t.symbol}
                  </option>
                ))
              )}
            </select>
          </label>
          <p className="mt-2 text-xs opacity-80">
            House token first, then the other approved assets. Until the house token is issued the slot is shown but
            cannot be selected; only assets approved for this room can be deposited.
          </p>
          <button
            type="button"
            className="classic-btn mt-3"
            disabled={!enabled || busy || !token || room.status !== "open"}
            onClick={() => void requestQuote()}
          >
            Review {wager.entryUsd} entry
          </button>
          {quote ? (
            <div className="mt-3 text-sm">
              <p>
                {formatUnits(BigInt(quote.tokenAtoms), quote.token.decimals)} {quote.token.symbol} covers the fixed{" "}
                {wager.entryUsd} entry. Quote expires {new Date(quote.expiresAt).toLocaleTimeString()}.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="classic-btn classic-btn--green"
                  disabled={busy || Date.now() >= quote.expiresAt}
                  onClick={() => void payAndJoin()}
                >
                  {busy ? "Processing…" : "Pay & join room"}
                </button>
              </div>
              <details className="mt-3 text-xs">
                <summary className="cursor-pointer opacity-80 hover:opacity-100">
                  Or verify an existing finalized signature manually
                </summary>
                <label className="mt-2 block">
                  Escrow transaction signature
                  <input
                    className="sunken-recess mt-1 min-h-11 w-full rounded-md px-2"
                    value={signature}
                    onChange={(e) => setSignature(e.target.value)}
                    autoComplete="off"
                  />
                </label>
                <button
                  type="button"
                  className="classic-btn mt-2"
                  disabled={busy || !signature.trim() || Date.now() >= quote.expiresAt}
                  onClick={() => void commit()}
                >
                  Verify committed entry
                </button>
              </details>
            </div>
          ) : null}
        </>
      )}
      {!enabled ? (
        <p className="mt-3 text-sm">
          Real entry deposits are disabled until approved mints, live pricing credentials and the reviewed
          escrow/refund/settlement adapter are configured. Do not transfer tokens to a room address.
        </p>
      ) : null}
      {message ? (
        <p className="mt-3 break-words text-sm" role="status">
          {message}
        </p>
      ) : null}
      <div className="mt-4">
        <SolanaWallet wagerAsset={token} />
      </div>
    </section>
  );
}
