-- Approved entry tokens: stablecoins only.
--
-- The project token does not exist yet, so nothing else may act as a wager
-- asset. USDC and USDT are approved per cluster:
--   * mainnet-beta: canonical Circle USDC and Tether USDT mints.
--   * devnet: Circle's devnet USDC mint and the devnet-only USDT test mint
--     created alongside it (mint authority is the local devnet key, never a
--     production secret).
-- Payments stay disabled until the reviewed escrow adapter exists; this only
-- decides which assets a room may offer once they do.

INSERT INTO wager_supported_tokens (network, mint, version, symbol, decimals, token_program, approved)
VALUES
  ('mainnet-beta', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'v1', 'USDC', 6, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true),
  ('mainnet-beta', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'v1', 'USDT', 6, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true),
  ('devnet', '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', 'v1', 'USDC', 6, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true),
  ('devnet', 'E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L', 'v1', 'USDT', 6, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true)
ON CONFLICT (network, mint, version) DO UPDATE
  SET approved = excluded.approved,
      symbol = excluded.symbol,
      decimals = excluded.decimals,
      token_program = excluded.token_program;

-- Keep the allowlist honest: only the four mints above stay approved.
UPDATE wager_supported_tokens
   SET approved = false
 WHERE approved
   AND mint NOT IN (
     'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
     'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
     '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
     'E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L'
   );
