import { useEffect, useState, type FormEvent } from "react";
import { allocateBankRewards, allocateRevenue, reserveForSupply, nextCheckpoint } from "@/lib/economy/ledger.ts";
import { ECONOMY_POLICY } from "@/lib/economy/policy.ts";
import { EconomyAccount } from "./economy-account.tsx";
import "./economy-dashboard.css";

const policy = ECONOMY_POLICY;
const percent = (bps: number) => `${bps / 100}%`;
const bankClasses = ["apex", "executive", "department"] as const;
const classLabels = { apex: "Apex", executive: "Executive", department: "Department" };

function calculate(totalSupply: bigint, revenue: bigint, expenses: bigint) {
  const allocation = allocateRevenue(revenue);
  const paidExpenses = expenses < allocation.bank ? expenses : allocation.bank;
  const netBank = allocation.bank - paidExpenses;
  const bankAllocation = allocateBankRewards(netBank);
  const subclasses = bankClasses.map((name) => ({
    name,
    amount: bankAllocation[name],
  }));
  return {
    totalSupply, revenue, expenses, allocation, netBank, paidExpenses, subclasses,
    reserve: reserveForSupply(totalSupply),
    unpaidExpenses: expenses - paidExpenses,
    subclassRemainder: netBank - subclasses.reduce((sum, row) => sum + row.amount, 0n),
  };
}

type Preview = ReturnType<typeof calculate>;

function AmountRow({ label, amount, testId }: { label: string; amount?: bigint; testId?: string }) {
  return <div className="economy-amount-row"><dt>{label}</dt><dd><output data-testid={testId}>{amount === undefined ? "—" : amount.toString()}</output> <span>base units</span></dd></div>;
}

function Checkpoint() {
  const [clock, setClock] = useState<{ now: number; next: number } | null>(null);
  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      setClock({ now, next: nextCheckpoint(now) });
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, []);
  const seconds = clock ? Math.max(0, Math.ceil((clock.next - clock.now) / 1000)) : 0;
  const countdown = `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ${seconds % 60}s`;
  return (
    <section className="economy-panel" aria-labelledby="economy-checkpoints">
      <p className="economy-eyebrow">Reward timing</p>
      <h2 id="economy-checkpoints">Five-hour checkpoints</h2>
      <p>Checkpoints are accounting boundaries, not daily bonuses or automatic transfers. Only realized, eligible revenue can support a reward; a checkpoint may have nothing to distribute.</p>
      <p className="economy-clock" data-testid="economy-next-checkpoint" role="timer" aria-label={clock ? `Next preview checkpoint in ${countdown}` : "Loading preview checkpoint clock"}>
        {clock ? countdown : "Loading clock…"}
      </p>
      {clock ? <p className="economy-note">Next preview boundary: <time dateTime={new Date(clock.next).toISOString()}>{new Date(clock.next).toISOString().replace("T", " ").replace(".000Z", " UTC")}</time></p> : null}
      <p className="economy-note">Five-hour intervals align to the Unix epoch and do not reset at midnight. This preview uses your device clock. No live reward claim or transfer is enabled.</p>
    </section>
  );
}

function AllocationCalculator() {
  const [inputs, setInputs] = useState({ totalSupply: "", revenue: "", expenses: "" });
  const [result, setResult] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invalidFields, setInvalidFields] = useState<string[]>([]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const invalid = Object.entries(inputs).filter(([, value]) => !/^\d{1,1024}$/.test(value.trim())).map(([key]) => key);
    setInvalidFields(invalid);
    if (invalid.length) {
      setResult(null);
      setError("Enter a nonnegative whole number of up to 1,024 digits in every field, using digits only. Enter 0 for no approved expenses; decimals, signs and separators are not supported.");
      return;
    }
    try {
      setResult(calculate(BigInt(inputs.totalSupply.trim()), BigInt(inputs.revenue.trim()), BigInt(inputs.expenses.trim())));
      setError(null);
    } catch {
      setResult(null);
      setError("This preview could not be calculated. Check your whole-number inputs and try again. No transaction was created.");
    }
  }

  const fields = [
    { key: "totalSupply", label: "Total token supply", help: "Hypothetical supply in integer base units. No actual supply is configured." },
    { key: "revenue", label: "Realized eligible fee revenue", help: "Hypothetical earned fees only—not player deposits or reserved capital." },
    { key: "expenses", label: "Approved Bank expenses", help: "Deducted only from the Bank allocation. This input does not approve an expense." },
  ] as const;

  return (
    <section className="economy-panel economy-calculator" aria-labelledby="economy-calculator-title">
      <p className="economy-eyebrow">Optional · local calculation only</p>
      <h2 id="economy-calculator-title">Allocation calculator</h2>
      <p>Supply your own hypothetical amounts. Every amount uses integer base units of the same token; no token price, decimal precision or yield is assumed.</p>
      <form onSubmit={submit} noValidate>
        <div className="economy-inputs">
          {fields.map(({ key, label, help }) => (
            <div className="economy-field" key={key}>
              <label htmlFor={`economy-${key}`}>{label} <span>(base units)</span></label>
               <input id={`economy-${key}`} data-testid={`economy-${key === "totalSupply" ? "supply" : key}`} type="text" inputMode="numeric" autoComplete="off" spellCheck={false} required value={inputs[key]}
                aria-invalid={invalidFields.includes(key)} aria-describedby={`economy-${key}-help${error ? " economy-calculator-error" : ""}`}
                onChange={(event) => { setInputs((previous) => ({ ...previous, [key]: event.target.value })); setResult(null); setError(null); setInvalidFields([]); }} />
              <p id={`economy-${key}-help`} className="economy-note">{help}</p>
            </div>
          ))}
        </div>
        {error ? <p id="economy-calculator-error" className="economy-error" role="alert">{error}</p> : null}
        <button type="submit" className="classic-btn classic-btn--green" data-testid="economy-calculate"><span>Calculate allocation</span></button>
      </form>
      <p className="economy-note" role="status">{result ? "Preview calculated from your inputs. No funds moved and no rewards were created." : "No live amounts are shown. Enter all three values to calculate a preview."}</p>
        <div className="economy-results">
          <section aria-labelledby="economy-reserve-result">
            <h3 id="economy-reserve-result">Supply reserve · separate from revenue</h3>
            <dl><AmountRow label="Your hypothetical total supply" amount={result?.totalSupply} /><AmountRow label="10% Bank capital reserve" amount={result?.reserve} testId="economy-reserve" /></dl>
            <p className="economy-note">The reserve is not a fee or holder reward. Fractional base units are rounded down; the balance of supply is not allocated by this calculator.</p>
          </section>
          <section aria-labelledby="economy-revenue-result">
            <h3 id="economy-revenue-result">Eligible revenue allocation</h3>
            <dl>
              <AmountRow label="Your hypothetical realized fee revenue" amount={result?.revenue} />
              <AmountRow label="Bank · 40% gross allocation" amount={result?.allocation.bank} testId="economy-bank-gross" />
              <AmountRow label="Mayor · 5% allocation" amount={result?.allocation.mayor} testId="economy-mayor" />
              <AmountRow label="Community · 25% allocation" amount={result?.allocation.community} testId="economy-community" />
              <AmountRow label="House · 30% allocation" amount={result?.allocation.house} testId="economy-house" />
              <AmountRow label="Revenue rounding dust · unallocated remainder" amount={result?.allocation.remainder} />
            </dl>
          </section>
          <section aria-labelledby="economy-bank-result">
            <h3 id="economy-bank-result">Bank expense waterfall</h3>
            <dl>
              <AmountRow label="Gross Bank allocation" amount={result?.allocation.bank} />
              <AmountRow label="Approved expenses requested in your input" amount={result?.expenses} />
              <AmountRow label="Expenses deducted · capped at gross Bank allocation" amount={result?.paidExpenses} testId="economy-bank-expenses" />
              <AmountRow label="Net Bank available for holder allocation" amount={result?.netBank} testId="economy-bank-net" />
              <AmountRow label="Unpaid expense excess" amount={result?.unpaidExpenses} testId="economy-expense-shortfall" />
            </dl>
            <p className="economy-note">Net Bank = max(0, gross Bank − approved expenses). Excess stays unpaid: it does not charge Mayor, Community, House, player deposits or Bank capital.</p>
            <h4>Subclass shares of net Bank</h4>
            <dl>{bankClasses.map((name) => <AmountRow key={name} label={`${classLabels[name]} · ${percent(policy.bank[name].rewardBps)} of net Bank`} amount={result?.subclasses.find((row) => row.name === name)?.amount} />)}<AmountRow label="Bank subclass rounding dust · unallocated remainder" amount={result?.subclassRemainder} /></dl>
            <p className="economy-note">These are pool allocations, not per-card payments or claimable rewards. Rounding dust is shown explicitly, not silently assigned to the House.</p>
          </section>
        </div>
    </section>
  );
}

export function EconomyDashboard() {
  return (
    <main className="economy-dashboard" data-testid="economy-dashboard">
      <header className="economy-header">
        <p className="economy-eyebrow">Rave Republic · approved economy rules</p>
        <h1>The economy, explained</h1>
        <p className="economy-preview-banner">Economy preview — token not configured; real transactions disabled</p>
        <p>Token mint, supply, card prices and contracts are not configured. This public preview explains the rules; it does not connect a wallet, accept funds or offer live financial services.</p>
      </header>

      <EconomyAccount />

      <section className="economy-panel" aria-labelledby="economy-balances">
        <h2 id="economy-balances">Three different kinds of balance</h2>
        <div className="economy-three-columns">
          <article><h3>Virtual match cash · MM</h3><p>Used for the board game’s purchases, rent and scoring. Not a token and not withdrawable.</p></article>
          <article><h3>Practice credit · GC</h3><p>App simulation credits. Not on-chain assets, not purchase-eligible token winnings and not withdrawable.</p></article>
          <article><h3>Actual token assets</h3><p>Separate from MM and GC. No live token account, escrow balance or claim is provided by this preview.</p></article>
        </div>
      </section>

      <div className="economy-two-columns">
        <section className="economy-panel" aria-labelledby="economy-capital">
          <p className="economy-eyebrow">Supply allocation</p>
          <h2 id="economy-capital">{percent(policy.bankSupplyReserveBps)} Bank capital</h2>
          <p>Ten percent of total token supply is designated as Bank capital. This is separate from the Bank’s share of eligible revenue—not an additional revenue fee or promised holder return.</p>
          <p className="economy-note">Actual supply and reserve amount: not configured.</p>
        </section>
        <section className="economy-panel" aria-labelledby="economy-revenue">
          <p className="economy-eyebrow">Earned fees only</p>
          <h2 id="economy-revenue">Eligible revenue split</h2>
          <dl className="economy-policy-split">{(["bank", "mayor", "community", "house"] as const).map((pool) => <div key={pool}><dt>{pool === "bank" ? "Bank · before expenses" : pool[0]!.toUpperCase() + pool.slice(1)}</dt><dd>{percent(policy.revenueBps[pool])}</dd></div>)}</dl>
          <p className="economy-note">Approved Bank expenses come out of the Bank’s 40% first. Holder allocations use the remaining net Bank amount, never less than zero. Unpaid expenses cannot draw from other pools or principal.</p>
        </section>
      </div>

      <section className="economy-panel" aria-labelledby="economy-cards">
        <p className="economy-eyebrow">Card inventory & progression</p>
        <h2 id="economy-cards">Defined identities, not promised returns</h2>
        <div className="economy-three-columns">
          <article><h3>Bank · 100 identities</h3><ul>{bankClasses.map((name) => <li key={name}><strong>{classLabels[name]}</strong>: {policy.bank[name].supply} identities · {percent(policy.bank[name].rewardBps)} of net Bank holder allocation</li>)}</ul><p>Bank role cards are game assets—not bank accounts, deposit insurance or claims to regulated banking status.</p></article>
          <article><h3>Mayor · {policy.mayorSupply} identities</h3><p>Mayor cards participate in the designated Mayor pool under configured eligibility rules. The role does not confer public office or governmental authority.</p></article>
          <article><h3>Community · {policy.communityLifetimeSupply} lifetime identities</h3><p>Achievement-based tiers upgrade the same identity without burning or minting a replacement. Upgrades never reset the lifetime cap. Each actively staked Community card has the same base pool share.</p></article>
        </div>
        <div className="economy-empty-state"><h3>No owned on-chain cards shown yet</h3><p>This public preview does not read a connected wallet or verify ownership. Acquisition, staking, upgrades and reward claims are unavailable until the required configuration and contracts exist.</p></div>
        <p><strong>Cards and staking use settled game-wallet proceeds only.</strong> Returned stake within a settled payout qualifies. Normal-wallet deposits, borrowed funds, pending prizes, collected rewards, MM and practice GC do not qualify.</p>
        <p>Each pool is divided equally among its actively staked cards. Per player, per pool: 1–2 cards earn 100% each; at 3+, the first three earn 95% each and every additional card earns 98%. Withheld amounts stay reserved.</p>
      </section>

      <Checkpoint />
      <AllocationCalculator />

      <footer className="economy-panel economy-safety">
        <h2>Player funds come first</h2>
        <p>Match prizes belong to the disclosed match pool after disclosed fees. Holder rewards must come from realized eligible revenue—not new participant deposits or new card-sale proceeds recycled as yield. No guaranteed returns, token appreciation or fixed yield is promised.</p>
        <p>Overdraft policy: up to 20% of unreserved eligible game-wallet funds, with one-time 2% interest and no unlock threshold. Principal plus interest stays reserved until repayment from the game wallet at game end, independently of that match’s payout. Borrowed funds are for gameplay only.</p>
        <p>Loans are not live. There is no daily bonus and no automatic daily payout. This preview makes no audit or security-review claim.</p>
      </footer>
    </main>
  );
}
