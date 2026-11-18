-- Display order for the accepted-token dropdown.
--
-- The house token is always offered first, then USDT, then USDC. Until the
-- project token exists there is no house row at all: the UI renders a disabled
-- "not yet issued" placeholder in that first slot and never treats it as an
-- asset. When the token is issued, insert it with house = true and
-- sort_order = 0; the partial index keeps exactly one house token per cluster.

ALTER TABLE wager_supported_tokens
  ADD COLUMN IF NOT EXISTS house boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 100;

-- One house token identity per cluster, and only while it is approved.
CREATE UNIQUE INDEX IF NOT EXISTS wager_one_house_token
  ON wager_supported_tokens(network)
  WHERE house;

-- Stablecoins keep their explicit order; anything else sorts last by symbol.
UPDATE wager_supported_tokens SET sort_order = 10 WHERE symbol = 'USDT';
UPDATE wager_supported_tokens SET sort_order = 20 WHERE symbol = 'USDC';
UPDATE wager_supported_tokens SET sort_order = 0  WHERE house;

COMMENT ON COLUMN wager_supported_tokens.house IS
  'First-choice house token slot. Never an approved asset until the project token is issued and reviewed.';
COMMENT ON COLUMN wager_supported_tokens.sort_order IS
  'Ascending dropdown order within a cluster; house rows additionally sort first.';
