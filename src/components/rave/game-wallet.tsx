import type { GameWalletView } from "@/lib/economy/game-currency.server.ts";
import { formatUnits } from "@/lib/solana/network.ts";

/** This wallet cannot request a transfer or substitute reference USD for assets. */
export function GameWallet({ wallet, selfId }: { wallet: GameWalletView; selfId: string }) {
  const mine = wallet.players.find(player => player.id === selfId);
  return <section className="bg-felt px-3 py-2 text-sm text-ink" aria-label="Game currency wallet">
    <details>
      <summary className="min-h-11 cursor-pointer py-2 font-bold">
        Game wallet · {mine?.monopolyUnits ?? "—"} Monopoly units · {mine?.usdReference.display ?? "—"} reference
      </summary>
      <div className="mx-auto grid max-w-5xl gap-3 pb-3 sm:grid-cols-2">
        <div>
          <h2 className="font-bold">One currency for every player</h2>
          <p>{wallet.startingUnits.toLocaleString()} starting Monopoly units represent the locked {wallet.entryUsd} entry reference. Purchases, rent, auctions and trades all use Monopoly units, never SPL amounts.</p>
          <ul className="mt-2" aria-label="Player game balances">{wallet.players.map(player => <li key={player.id}>{player.name}{player.username ? ` (@${player.username})` : ""}: {player.monopolyUnits} Monopoly · {player.usdReference.display} reference</li>)}</ul>
          <p className="mt-2">Your original contribution: {wallet.contributionUsd}. Retained entry pot: {wallet.poolUsd} at accepted deposit rates—not a current market valuation. Pending refunds are reserved within this pot.</p>
        </div>
        <div>
          <h2 className="font-bold">Assets and settlement stay separate</h2>
          <ul aria-label="Underlying SPL asset pool">{wallet.assets.map(asset => <li className="break-words" key={`${asset.network}:${asset.mint}`}>
            {asset.symbol}: {formatUnits(BigInt(asset.retainedAtoms), asset.decimals)} retained · {formatUnits(BigInt(asset.refundReservedAtoms), asset.decimals)} reserved for refunds · {formatUnits(BigInt(asset.refundedAtoms), asset.decimals)} refunded · {formatUnits(BigInt(asset.withdrawalReservedAtoms), asset.decimals)} reserved for withdrawals · {formatUnits(BigInt(asset.withdrawnAtoms), asset.decimals)} withdrawn
          </li>)}</ul>
          <p className="mt-2">Bank net game position: {wallet.bank.netGameUnits} Monopoly · {wallet.bank.usdReference.display} reference. The {wallet.bank.capitalSupplyBps / 100}% supply reserve must be funded and verified; it is not credited automatically.</p>
          <p className="mt-2">{wallet.entitlement.status === "verified" ? `Verified available basket entitlement: ${wallet.entitlement.eligibleUsd?.display} at accepted entry rates. View the actual token balances in your economy account.` : `Eligible financial entitlement: not verified. ${wallet.entitlement.status === "awaiting-verifier" ? "Game complete; independent settlement verification is pending." : "Game cash does not authorize a withdrawal."}`}</p>
          <p className="mt-2">Multi-asset withdrawals: live payments disabled. {wallet.withdrawals.pending} pending · {wallet.withdrawals.completed} completed (latest 50). Additional platform withdrawal fee: {wallet.withdrawals.platformFeeUsd}. Network costs are separate from platform fees.</p>
        </div>
      </div>
      <p className="pb-2 font-bold">USD equivalents are accounting references, not token balances or guaranteed withdrawable USD. ≈ marks display-only rounding; the ledger keeps exact fractions.</p>
    </details>
  </section>;
}
