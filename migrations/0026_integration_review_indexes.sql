-- Integration review missing-index pass (strictly additive & idempotent).
-- Targets hot query paths across rooms, match action rate checks, wallet
-- session revocations, username claim audits, transfers, and wallet retries.

CREATE INDEX IF NOT EXISTS rooms_open_expiry_idx
  ON rooms (expiry_at)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS rooms_creator_idx
  ON rooms (creator_id, created_at DESC);

CREATE INDEX IF NOT EXISTS matches_winner_idx
  ON matches (winner_id)
  WHERE winner_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS match_events_rate_idx
  ON match_events (match_id, requested_by, occurred_at DESC);

CREATE INDEX IF NOT EXISTS player_username_claims_player_idx
  ON player_username_claims (player_id);

CREATE INDEX IF NOT EXISTS player_wallet_sessions_player_idx
  ON player_wallet_sessions (player_id);

CREATE INDEX IF NOT EXISTS player_embedded_wallets_retry_idx
  ON player_embedded_wallets (status, retry_at)
  WHERE status IN ('pending', 'retry', 'provisioning');

CREATE INDEX IF NOT EXISTS player_auth_challenges_active_expiry_idx
  ON player_auth_challenges (expires_at)
  WHERE used_at IS NULL;

CREATE INDEX IF NOT EXISTS game_point_transfers_sender_idx
  ON game_point_transfers (sender_id, created_at DESC);

CREATE INDEX IF NOT EXISTS game_point_transfers_recipient_idx
  ON game_point_transfers (recipient_id, created_at DESC);
