-- Mixed-token financial claims never enter the single-mint economy_accounts.
CREATE TABLE IF NOT EXISTS basket_settlement_plans (
 match_id text PRIMARY KEY REFERENCES matches(id), room_id text NOT NULL UNIQUE REFERENCES room_wager_terms(room_id),
 plan_hash text NOT NULL UNIQUE, state_hash text NOT NULL, action_revision integer NOT NULL,
 payload jsonb NOT NULL, created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS basket_settlement_receipts (
 match_id text PRIMARY KEY REFERENCES basket_settlement_plans(match_id),
 network text NOT NULL, signature text NOT NULL, slot bigint NOT NULL CHECK(slot>0),
 proof jsonb NOT NULL, verified_at bigint NOT NULL, UNIQUE(network,signature)
);
CREATE TABLE IF NOT EXISTS basket_pool_lots (
 deposit_id uuid PRIMARY KEY REFERENCES wager_deposits(id),
 match_id text NOT NULL REFERENCES basket_settlement_receipts(match_id),
 accepted_atoms numeric(78,0) NOT NULL CHECK(accepted_atoms>0),
 allocated_atoms numeric(78,0) NOT NULL CHECK(allocated_atoms>=0),
 fee_atoms numeric(78,0) NOT NULL CHECK(fee_atoms=0),
 remaining_atoms numeric(78,0) NOT NULL CHECK(remaining_atoms>=0),
 CHECK(accepted_atoms=allocated_atoms+fee_atoms+remaining_atoms)
);
CREATE TABLE IF NOT EXISTS basket_entitlements (
 deposit_id uuid NOT NULL REFERENCES basket_pool_lots(deposit_id), user_id text NOT NULL,
 atoms numeric(78,0) NOT NULL CHECK(atoms>0), reference_usd jsonb NOT NULL,
 PRIMARY KEY(deposit_id,user_id)
);
CREATE TABLE IF NOT EXISTS basket_withdrawals (
 id uuid PRIMARY KEY, user_id text NOT NULL, request_id uuid NOT NULL,
 network text NOT NULL, mint text NOT NULL, decimals integer NOT NULL,
 amount numeric(78,0) NOT NULL CHECK(amount>0), destination text NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','dispatching','submitted','confirmed','failed')),
 signature text, confirmation jsonb, created_at bigint NOT NULL, updated_at bigint NOT NULL,
 UNIQUE(user_id,request_id), UNIQUE(network,signature), UNIQUE(id,user_id)
);
CREATE TABLE IF NOT EXISTS basket_withdrawal_items (
 withdrawal_id uuid NOT NULL REFERENCES basket_withdrawals(id), deposit_id uuid NOT NULL,
 user_id text NOT NULL, atoms numeric(78,0) NOT NULL CHECK(atoms>0),
 PRIMARY KEY(withdrawal_id,deposit_id),
 FOREIGN KEY(deposit_id,user_id) REFERENCES basket_entitlements(deposit_id,user_id),
 FOREIGN KEY(withdrawal_id,user_id) REFERENCES basket_withdrawals(id,user_id)
);
CREATE INDEX IF NOT EXISTS basket_claim_owner ON basket_entitlements(user_id,deposit_id);
CREATE INDEX IF NOT EXISTS basket_item_source ON basket_withdrawal_items(deposit_id,user_id,withdrawal_id);
CREATE INDEX IF NOT EXISTS basket_withdrawal_owner ON basket_withdrawals(user_id,created_at);
CREATE INDEX IF NOT EXISTS basket_pending_withdrawals ON basket_withdrawals(created_at,id) WHERE status IN ('queued','dispatching','submitted');
CREATE INDEX IF NOT EXISTS basket_pending_settlements ON wager_settlement_intents(status,created_at,match_id);
CREATE TABLE IF NOT EXISTS basket_market_refresh_limits (
 user_id text PRIMARY KEY, requested_at bigint NOT NULL
);
CREATE OR REPLACE FUNCTION protect_basket_withdrawal_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR (NEW.id,NEW.user_id,NEW.request_id,NEW.network,NEW.mint,NEW.decimals,NEW.amount,NEW.destination,NEW.created_at)
 IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.request_id,OLD.network,OLD.mint,OLD.decimals,OLD.amount,OLD.destination,OLD.created_at)
 THEN RAISE EXCEPTION 'Basket withdrawal request is immutable'; END IF;
 IF OLD.status IN ('confirmed','failed') THEN RAISE EXCEPTION 'Basket withdrawal is terminal'; END IF;
 IF NOT ((OLD.status='queued' AND NEW.status='dispatching') OR
 (OLD.status='dispatching' AND NEW.status IN ('submitted','confirmed','failed')) OR
 (OLD.status='submitted' AND NEW.status IN ('confirmed','failed')))
 THEN RAISE EXCEPTION 'Invalid basket withdrawal transition'; END IF;
 RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS basket_withdrawal_request_guard ON basket_withdrawals;
CREATE TRIGGER basket_withdrawal_request_guard BEFORE UPDATE OR DELETE ON basket_withdrawals
 FOR EACH ROW EXECUTE FUNCTION protect_basket_withdrawal_request();
DO $$ DECLARE name text; BEGIN
 FOREACH name IN ARRAY ARRAY['basket_settlement_plans','basket_settlement_receipts','basket_pool_lots','basket_entitlements','basket_withdrawal_items'] LOOP
   EXECUTE format('DROP TRIGGER IF EXISTS basket_append_only ON %I',name);
   EXECUTE format('CREATE TRIGGER basket_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION prevent_match_history_mutation()',name);
 END LOOP;
END; $$;
