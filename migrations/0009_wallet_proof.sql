-- Only the wallet proof server functions write verified_wallets. A unique wallet
-- limits multi-account reuse; it is not evidence of one human per account.
CREATE TABLE IF NOT EXISTS verified_wallets (
  user_id TEXT PRIMARY KEY,
  pubkey TEXT UNIQUE NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_proof_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  domain TEXT NOT NULL,
  uri TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('devnet', 'mainnet-beta')),
  nonce TEXT UNIQUE NOT NULL,
  message TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  CHECK (expires_at = issued_at + interval '5 minutes')
);
CREATE INDEX IF NOT EXISTS wallet_proof_challenges_user_session
  ON wallet_proof_challenges (user_id, session_id, expires_at);
CREATE INDEX IF NOT EXISTS wallet_proof_challenges_rate
  ON wallet_proof_challenges (user_id, issued_at);
