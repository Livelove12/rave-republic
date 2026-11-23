#!/usr/bin/env node
/**
 * Create the house token mint after the token decision is recorded.
 *
 * This only creates the SPL mint (and optionally mints the initial supply to
 * the deploy wallet). It does not write the registry row: approval is a
 * reviewed database step, see docs/ACCEPTED-TOKENS.md.
 *
 * Dry run is the default. Nothing is signed until CONFIRM=yes.
 *
 *   HOUSE_SYMBOL=RR HOUSE_NAME="Rave Republic" HOUSE_DECIMALS=6 \
 *   HOUSE_SUPPLY=1000000 node scripts/create-house-mint.mjs              # plan only
 *
 *   ... CONFIRM=yes node scripts/create-house-mint.mjs                   # devnet
 *   ... RPC_URL=<mainnet> CONFIRM=yes CONFIRM_MAINNET=yes node ...       # mainnet
 *
 * Freeze authority is dropped unless HOUSE_FREEZE_AUTHORITY=yes. Mint
 * authority stays on the deploy wallet so supply policy is explicit; moving it
 * to a multisig is a separate, deliberate transaction.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { createMint, getMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const NETWORK = RPC.includes("mainnet") ? "mainnet-beta" : "devnet";

const SYMBOL = (process.env.HOUSE_SYMBOL ?? "").trim().toUpperCase();
const NAME = (process.env.HOUSE_NAME ?? "Rave Republic").trim();
const DECIMALS = Number(process.env.HOUSE_DECIMALS ?? 6);
const SUPPLY = process.env.HOUSE_SUPPLY ? Number(process.env.HOUSE_SUPPLY) : 0;
const FREEZE = process.env.HOUSE_FREEZE_AUTHORITY === "yes";
const CONFIRM = process.env.CONFIRM === "yes";
const CONFIRM_MAINNET = process.env.CONFIRM_MAINNET === "yes";

function fail(message) {
  console.error(`house-mint: ${message}`);
  process.exit(1);
}

if (!/^[A-Z0-9]{2,10}$/.test(SYMBOL)) fail("HOUSE_SYMBOL must be 2-10 characters A-Z/0-9");
if (!NAME || NAME.length > 32) fail("HOUSE_NAME must be 1-32 characters");
if (!Number.isInteger(DECIMALS) || DECIMALS < 0 || DECIMALS > 18) fail("HOUSE_DECIMALS must be an integer 0-18");
if (!Number.isFinite(SUPPLY) || SUPPLY < 0) fail("HOUSE_SUPPLY must be a non-negative number");
if (NETWORK === "mainnet-beta" && CONFIRM && !CONFIRM_MAINNET) {
  fail("refusing mainnet without CONFIRM_MAINNET=yes");
}

const baseUnits = BigInt(Math.round(SUPPLY * 10 ** DECIMALS));
if (baseUnits > 2n ** 64n - 1n) fail("HOUSE_SUPPLY exceeds the u64 supply limit");

const keyPath = join(repo, ".keys", `house-mint-${NETWORK}.json`);
if (existsSync(keyPath)) {
  const existing = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8"))));
  console.log(`house-mint: existing keypair at ${keyPath}`);
  console.log(`house-mint: mint ${existing.publicKey.toBase58()} (fresh creation only; nothing changed)`);
  process.exit(0);
}

async function main() {
  console.log(`house-mint: ${NAME} (${SYMBOL})`);
  console.log(`house-mint: network ${NETWORK}, decimals ${DECIMALS}, initial supply ${SUPPLY}`);
  console.log(`house-mint: freeze authority ${FREEZE ? "deploy wallet" : "none"}, mint authority deploy wallet`);
  console.log(`house-mint: keypair path ${keyPath}`);

  if (!CONFIRM) {
    console.log("house-mint: dry run — set CONFIRM=yes to sign");
    return;
  }

  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(join(repo, ".keys", "deploy.json"), "utf8"))),
  );
  const mintKeypair = Keypair.generate();
  const connection = new Connection(RPC, "confirmed");

  const sol = (await connection.getBalance(payer.publicKey)) / LAMPORTS_PER_SOL;
  const rent = (await connection.getMinimumBalanceForRentExemption(82)) / LAMPORTS_PER_SOL;
  console.log(`house-mint: payer ${payer.publicKey.toBase58()} (${sol.toFixed(4)} SOL), mint rent ~${rent.toFixed(4)} SOL`);
  if (sol < rent * 3) fail("payer SOL is too low for the mint and token account");

  const mint = await createMint(
    connection,
    payer,
    payer.publicKey,
    FREEZE ? payer.publicKey : null,
    DECIMALS,
    mintKeypair,
  );
  writeFileSync(keyPath, JSON.stringify(Array.from(mintKeypair.secretKey)), { mode: 0o600 });

  if (baseUnits > 0n) {
    const ata = await getOrCreateAssociatedTokenAccount(connection, payer, mint, payer.publicKey);
    await mintTo(connection, payer, mint, ata.address, payer.publicKey, baseUnits);
    console.log(`house-mint: minted ${SUPPLY} ${SYMBOL} to ${ata.address.toBase58()}`);
  }

  const state = await getMint(connection, mint);
  const account = await connection.getAccountInfo(mint);
  console.log(`house-mint: mint ${mint.toBase58()}`);
  console.log(`house-mint: on-chain decimals ${state.decimals}, supply ${state.supply}, program ${account?.owner.toBase58() ?? "unknown"}`);
  console.log("house-mint: metadata is not set by this script; attach name/symbol/logo before review");
  console.log("house-mint: registry row (reviewed write, docs/ACCEPTED-TOKENS.md):");
  console.log(
    `  INSERT INTO wager_supported_tokens (network, mint, version, symbol, decimals, token_program, approved, house, sort_order)\n` +
      `  VALUES ('${NETWORK}', '${mint.toBase58()}', 'v1', '${SYMBOL}', ${state.decimals},\n` +
      `          'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true, true, 0);`,
  );
}

main().catch((error) => {
  console.error(`house-mint: failed — ${String(error?.message ?? error).split("\n")[0]}`);
  process.exit(1);
});
