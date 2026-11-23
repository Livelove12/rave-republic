#!/usr/bin/env node
/**
 * Verify a proposed house-token mint before it is approved.
 *
 *   node scripts/verify-mint.mjs <MINT> [--network mainnet-beta|devnet]
 *
 * On-chain checks only. Price acceptance is separate: run the real server
 * adapter (payment-adapters.server.ts readPrice) because it enforces the
 * Jupiter + Helius corroboration the app uses. A mint with no DEX liquidity
 * has no quote, and the app fails closed.
 *
 * Exits 1 when the mint cannot be approved. Prints the reviewed registry row
 * but never writes it.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { ExtensionType, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getExtensionTypes, getMint } from "@solana/spl-token";

const CLASSIC_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const HOUSE_SORT = 0;

/** Inert for transfers; everything else needs separate review. */
const SAFE_EXTENSIONS = new Set(["MetadataPointer", "TokenMetadata", "ImmutableOwner"]);
const EXTENSION_NAMES = Object.fromEntries(
  Object.entries(ExtensionType).filter(([, value]) => typeof value === "number").map(([name, value]) => [value, name]),
);

const argv = process.argv.slice(2);
const mintArg = argv.find((a) => !a.startsWith("--"));
const networkFlag = argv.includes("--network") ? argv[argv.indexOf("--network") + 1] : "mainnet-beta";
const network = networkFlag === "devnet" ? "devnet" : "mainnet-beta";

const RPC =
  process.env.RPC_URL ??
  (network === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");

const problems = [];
const notes = [];

function done() {
  for (const note of notes) console.log(`note  ${note}`);
  if (problems.length) {
    console.log("");
    for (const problem of problems) console.log(`FAIL  ${problem}`);
    process.exit(1);
  }
  console.log("\nOK    mint is eligible for registry approval (price check still required)");
}

if (!mintArg) {
  console.error("usage: node scripts/verify-mint.mjs <MINT>");
  process.exit(1);
}

let mintKey;
try {
  mintKey = new PublicKey(mintArg.trim());
} catch {
  console.error(`FAIL  not a base58 Solana address: ${mintArg}`);
  process.exit(1);
}

const connection = new Connection(RPC, "confirmed");
console.log(`mint     ${mintKey.toBase58()}`);
console.log(`network  ${network}  (rpc ${RPC.replace(/api-key=[^&]+/, "api-key=***")})`);

const info = await connection.getAccountInfo(mintKey);
if (!info) {
  console.error("FAIL  mint account does not exist on this network");
  process.exit(1);
}

const owner = info.owner.toBase58();
console.log(`program  ${owner}`);
if (owner !== CLASSIC_TOKEN && owner !== TOKEN_2022) problems.push(`unexpected owner ${owner}; expected an SPL Token program`);

let mint;
try {
  mint = await getMint(connection, mintKey, "confirmed", owner === TOKEN_2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);
} catch (error) {
  console.error(`FAIL  account is not a readable SPL mint (${error?.name ?? error})`);
  process.exit(1);
}
console.log(`decimals ${mint.decimals}`);
console.log(`supply   ${mint.supply} base units (${Number(mint.supply) / 10 ** mint.decimals} tokens)`);
console.log(`mint auth    ${mint.mintAuthority ? mint.mintAuthority.toBase58() : "revoked (fixed supply)"}`);
console.log(`freeze auth  ${mint.freezeAuthority ? mint.freezeAuthority.toBase58() : "none"}`);

if (mint.decimals > 18) problems.push(`decimals ${mint.decimals} is above the 18 supported`);
if (mint.freezeAuthority) problems.push("freeze authority is set; the house token must not be freezable");
if (mint.mintAuthority) notes.push("mint authority is retained — confirm that is intended before approval");
if (mint.supply === 0n) problems.push("supply is zero; the token has not been minted yet");
if (mint.isInitialized === false) problems.push("mint is not initialized");

// Token-2022 extensions are allowlisted, not blocklisted: any extension that can
// change a transfer amount, freeze an account, redirect authority or execute
// code breaks exact-amount escrow accounting and must be reviewed separately.
if (owner === TOKEN_2022) {
  const types = getExtensionTypes(mint.tlvData ?? Buffer.alloc(0));
  const names = types.map((type) => EXTENSION_NAMES[type] ?? `unclassified(${type})`);
  console.log(`extensions  ${names.length ? names.join(", ") : "none (base mint)"}`);
  for (const name of names) {
    if (!SAFE_EXTENSIONS.has(name)) problems.push(`extension ${name} is not on the reviewed allowlist`);
  }
  notes.push("Token-interface escrow is locally tested, not deployed; Token-2022 deposits still require reviewed deployment and adapters");
}

console.log("\nregistry row (reviewed write, docs/ACCEPTED-TOKENS.md):");
console.log(
  `  INSERT INTO wager_supported_tokens (network, mint, version, symbol, decimals, token_program, approved, house, sort_order)\n` +
    `  VALUES ('${network}', '${mintKey.toBase58()}', 'v1', '<SYMBOL>', ${mint.decimals},\n` +
    `          '${owner}', true, ${network === "mainnet-beta"}, ${network === "mainnet-beta" ? HOUSE_SORT : 100});`,
);
if (network !== "mainnet-beta") notes.push("devnet rows cannot price or accept wager deposits; mainnet approval is separate");
if (network === "mainnet-beta") {
  console.log("\nprice check (required next):");
  console.log("  node --env-file=.grok/server.env --experimental-strip-types --input-type=module <<'NODE'");
  console.log("  import { paymentAdapters } from './src/lib/economy/payment-adapters.server.ts';");
  console.log(`  console.log(await paymentAdapters().wagering.readPrice({ network: 'mainnet-beta', mint: '${mintKey.toBase58()}', decimals: ${mint.decimals} }, Date.now()));`);
  console.log("  NODE");
}

done();
