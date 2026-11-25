import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { MAINNET_USDC_MINT, deriveAssociatedTokenAddress, encodeBase58 } from "../solana/spl-transfer.ts";
import { createMainnetVaultAdapters, readMainnetVaultConfig } from "./mainnet-vault-adapter.server.ts";
import { paymentAdapters } from "./payment-adapters.server.ts";
import { isMainnetVaultConfigured, paymentReadiness } from "./readiness.ts";

test("readiness and paymentAdapters fail closed when mainnet vault env vars are absent", () => {
  assert.equal(isMainnetVaultConfigured({}), false);
  assert.equal(isMainnetVaultConfigured({ SOLANA_MAINNET_VAULT_ENABLED: "true", HELIUS_API_KEY: "h" }), false);
  // Default process.env without mainnet vault vars stays fail closed.
  if (process.env.SOLANA_MAINNET_VAULT_ENABLED !== "true") {
    assert.equal(paymentReadiness().enabled, false);
    assert.equal(paymentAdapters().enabled, false);
  }
});

test("readMainnetVaultConfig rejects fee wallet identical to vault wallet", () => {
  const vault = Keypair.generate();
  assert.throws(
    () =>
      readMainnetVaultConfig({
        SOLANA_MAINNET_VAULT_ENABLED: "true",
        HELIUS_API_KEY: "test-helius",
        JUPITER_API_KEY: "test-jup",
        SOLANA_VAULT_SECRET_KEY: encodeBase58(vault.secretKey),
        SOLANA_FEE_WALLET_ADDRESS: vault.publicKey.toBase58(),
      }),
    /distinct/,
  );
});

test("createMainnetVaultAdapters builds mainnet wagering and basket adapters with distinct fee custody", () => {
  const vault = Keypair.generate();
  const feeWallet = Keypair.generate().publicKey.toBase58();
  const cfg = readMainnetVaultConfig({
    SOLANA_MAINNET_VAULT_ENABLED: "true",
    HELIUS_API_KEY: "test-helius",
    JUPITER_API_KEY: "test-jup",
    SOLANA_VAULT_SECRET_KEY: JSON.stringify(Array.from(vault.secretKey)),
    SOLANA_FEE_WALLET_ADDRESS: feeWallet,
  });
  assert.ok(cfg);
  assert.equal(cfg.vaultPubkey, vault.publicKey.toBase58());
  assert.equal(cfg.feeWalletPubkey, feeWallet);

  const adapters = createMainnetVaultAdapters(cfg, async (work) => work({ query: async () => [] } as unknown as Sql));
  assert.equal(adapters.enabled, true);
  assert.equal(adapters.wagering?.enabled, true);
  assert.equal(adapters.wagering?.network, "mainnet-beta");
  assert.equal(adapters.wagering?.escrowProgram, vault.publicKey.toBase58());
  assert.equal(adapters.wagering?.supportsMultiAssetEscrow, true);
  assert.equal(adapters.wagering?.onchainIdempotency, true);

  assert.equal(adapters.baskets?.enabled, true);
  assert.equal(adapters.baskets?.network, "mainnet-beta");
  assert.equal(adapters.baskets?.escrowProgram, vault.publicKey.toBase58());
  assert.equal(adapters.baskets?.onchainIdempotency, true);

  const feeCustody = adapters.baskets?.feeCustody?.(MAINNET_USDC_MINT);
  assert.ok(feeCustody);
  assert.equal(feeCustody.owner, feeWallet);
  assert.equal(feeCustody.account, deriveAssociatedTokenAddress(feeWallet, MAINNET_USDC_MINT));
});
