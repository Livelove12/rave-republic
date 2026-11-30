-- Boardwalk Exchange: asset catalog, Jail-Free circulation caps, blind order book,
-- append-only trade ledger, and 5-hour epoch buy-limit tracking.
-- Compatible with both Neon PostgreSQL and PGLite.
-- Existing migrations (0001-0031) and core gameplay tables remain untouched.

CREATE TABLE IF NOT EXISTS exchange_assets (
  asset_key text PRIMARY KEY CHECK (
    asset_key IN (
      'bank_right_apex',
      'bank_right_executive',
      'bank_right_department',
      'get_out_of_jail_free'
    )
  ),
  asset_family text NOT NULL CHECK (asset_family IN ('bank_right', 'jail_card')),
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  max_supply integer NOT NULL CHECK (max_supply > 0),
  max_per_user integer CHECK (max_per_user IS NULL OR max_per_user > 0),
  trade_tax_bps integer NOT NULL DEFAULT 200 CHECK (trade_tax_bps BETWEEN 0 AND 10000),
  enabled boolean NOT NULL DEFAULT true,
  created_at bigint NOT NULL DEFAULT 0 CHECK (created_at >= 0),
  CHECK (
    (asset_family = 'bank_right' AND asset_key IN ('bank_right_apex', 'bank_right_executive', 'bank_right_department'))
    OR (asset_family = 'jail_card' AND asset_key = 'get_out_of_jail_free' AND max_supply = 10 AND max_per_user = 1)
  )
);

INSERT INTO exchange_assets (
  asset_key,
  asset_family,
  display_name,
  max_supply,
  max_per_user,
  trade_tax_bps,
  enabled,
  created_at
) VALUES
  ('bank_right_apex', 'bank_right', 'Apex Bank Right', 30, NULL, 200, true, 0),
  ('bank_right_executive', 'bank_right', 'Executive Bank Right', 30, NULL, 200, true, 0),
  ('bank_right_department', 'bank_right', 'Department Bank Right', 40, NULL, 200, true, 0),
  ('get_out_of_jail_free', 'jail_card', 'Get Out of Jail Free', 10, 1, 200, true, 0)
ON CONFLICT (asset_key) DO NOTHING;

CREATE OR REPLACE FUNCTION protect_exchange_assets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Boardwalk exchange catalog assets cannot be deleted';
  END IF;
  IF (NEW.asset_key, NEW.asset_family, NEW.created_at)
    IS DISTINCT FROM (OLD.asset_key, OLD.asset_family, OLD.created_at)
  THEN
    RAISE EXCEPTION 'Boardwalk exchange catalog identity fields are immutable';
  END IF;
  IF OLD.asset_key = 'get_out_of_jail_free' AND (NEW.max_supply <> 10 OR NEW.max_per_user IS DISTINCT FROM 1) THEN
    RAISE EXCEPTION 'Get Out of Jail Free circulation caps (10 global / 1 per user) are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_exchange_assets ON exchange_assets;
CREATE TRIGGER immutable_exchange_assets
  BEFORE UPDATE OR DELETE ON exchange_assets
  FOR EACH ROW EXECUTE FUNCTION protect_exchange_assets();

CREATE TABLE IF NOT EXISTS jail_card_circulation (
  card_id text PRIMARY KEY CHECK (length(trim(card_id)) > 0),
  owner_user_id text NOT NULL CHECK (length(trim(owner_user_id)) > 0),
  status text NOT NULL CHECK (status IN ('held', 'listed', 'burned')),
  acquired_at bigint NOT NULL CHECK (acquired_at > 0),
  burned_match_id text REFERENCES matches(id),
  burned_at bigint CHECK (burned_at IS NULL OR burned_at > 0),
  CHECK (owner_user_id <> 'central_bank' OR status IN ('listed', 'burned')),
  CHECK (
    (status = 'burned' AND burned_at IS NOT NULL)
    OR (status IN ('held', 'listed') AND burned_match_id IS NULL AND burned_at IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS jail_card_one_active_per_user
  ON jail_card_circulation (owner_user_id)
  WHERE status IN ('held', 'listed') AND owner_user_id <> 'central_bank';
CREATE INDEX IF NOT EXISTS jail_card_circulation_status_idx
  ON jail_card_circulation (status, acquired_at DESC);
CREATE INDEX IF NOT EXISTS jail_card_circulation_burned_match_idx
  ON jail_card_circulation (burned_match_id)
  WHERE burned_match_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_jail_card_circulation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  active_global integer;
  active_user integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Jail card circulation records are append/state-only and cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (NEW.card_id, NEW.acquired_at) IS DISTINCT FROM (OLD.card_id, OLD.acquired_at) THEN
      RAISE EXCEPTION 'Jail card identity and acquisition timestamp are immutable';
    END IF;
    IF OLD.status = 'burned' THEN
      RAISE EXCEPTION 'Burned jail cards are terminal and cannot be modified';
    END IF;
  END IF;

  IF NEW.status IN ('held', 'listed') THEN
    PERFORM pg_advisory_xact_lock(30010);

    SELECT COUNT(*)::integer INTO active_global
    FROM jail_card_circulation
    WHERE status IN ('held', 'listed')
      AND (TG_OP = 'INSERT' OR card_id <> OLD.card_id);

    IF active_global >= 10 THEN
      RAISE EXCEPTION 'JAIL_CARD_GLOBAL_SUPPLY_CAP: Maximum 10 active Get Out of Jail Free cards allowed in circulation';
    END IF;

    IF NEW.owner_user_id <> 'central_bank' THEN
      SELECT COUNT(*)::integer INTO active_user
      FROM jail_card_circulation
      WHERE owner_user_id = NEW.owner_user_id
        AND status IN ('held', 'listed')
        AND (TG_OP = 'INSERT' OR card_id <> OLD.card_id);

      IF active_user >= 1 THEN
        RAISE EXCEPTION 'JAIL_CARD_USER_CAP: A player may hold at most 1 active Get Out of Jail Free card';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_jail_card_circulation_caps ON jail_card_circulation;
CREATE TRIGGER enforce_jail_card_circulation_caps
  BEFORE INSERT OR UPDATE OR DELETE ON jail_card_circulation
  FOR EACH ROW EXECUTE FUNCTION enforce_jail_card_circulation();

CREATE TABLE IF NOT EXISTS exchange_orders (
  order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  asset_key text NOT NULL REFERENCES exchange_assets(asset_key),
  side text NOT NULL CHECK (side IN ('buy', 'sell')),
  limit_price_atoms numeric(78,0) NOT NULL CHECK (limit_price_atoms > 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  filled_quantity integer NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0 AND filled_quantity <= quantity),
  escrowed_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (escrowed_atoms >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'filled', 'cancelled')),
  created_at bigint NOT NULL CHECK (created_at > 0),
  CHECK (
    (status = 'open' AND filled_quantity = 0)
    OR (status = 'partial' AND filled_quantity > 0 AND filled_quantity < quantity)
    OR (status = 'filled' AND filled_quantity = quantity)
    OR (status = 'cancelled' AND filled_quantity < quantity)
  )
);

CREATE INDEX IF NOT EXISTS exchange_orders_book_idx
  ON exchange_orders (asset_key, side, limit_price_atoms, created_at, order_id)
  WHERE status IN ('open', 'partial');
CREATE INDEX IF NOT EXISTS exchange_orders_user_idx
  ON exchange_orders (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION protect_exchange_orders() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Exchange orders cannot be deleted';
  END IF;
  IF (NEW.order_id, NEW.user_id, NEW.asset_key, NEW.side, NEW.limit_price_atoms, NEW.quantity, NEW.created_at)
    IS DISTINCT FROM (OLD.order_id, OLD.user_id, OLD.asset_key, OLD.side, OLD.limit_price_atoms, OLD.quantity, OLD.created_at)
  THEN
    RAISE EXCEPTION 'Exchange order terms and identity are immutable';
  END IF;
  IF OLD.status IN ('filled', 'cancelled') THEN
    RAISE EXCEPTION 'Terminal exchange orders cannot be modified';
  END IF;
  IF NEW.filled_quantity < OLD.filled_quantity THEN
    RAISE EXCEPTION 'Exchange order filled_quantity cannot decrease';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_exchange_orders ON exchange_orders;
CREATE TRIGGER immutable_exchange_orders
  BEFORE UPDATE OR DELETE ON exchange_orders
  FOR EACH ROW EXECUTE FUNCTION protect_exchange_orders();

CREATE TABLE IF NOT EXISTS exchange_trades (
  trade_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buy_order_id uuid NOT NULL REFERENCES exchange_orders(order_id),
  sell_order_id uuid NOT NULL REFERENCES exchange_orders(order_id),
  asset_key text NOT NULL REFERENCES exchange_assets(asset_key),
  execution_price_atoms numeric(78,0) NOT NULL CHECK (execution_price_atoms > 0),
  tax_atoms numeric(78,0) NOT NULL CHECK (tax_atoms >= 0 AND tax_atoms <= execution_price_atoms),
  epoch_id bigint NOT NULL CHECK (epoch_id >= 0),
  executed_at bigint NOT NULL CHECK (executed_at > 0),
  CHECK (buy_order_id <> sell_order_id)
);

CREATE INDEX IF NOT EXISTS exchange_trades_asset_idx
  ON exchange_trades (asset_key, executed_at DESC);
CREATE INDEX IF NOT EXISTS exchange_trades_epoch_idx
  ON exchange_trades (epoch_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS exchange_trades_orders_idx
  ON exchange_trades (buy_order_id, sell_order_id);

CREATE OR REPLACE FUNCTION protect_exchange_trades() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Exchange trades are strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS immutable_exchange_trades ON exchange_trades;
CREATE TRIGGER immutable_exchange_trades
  BEFORE UPDATE OR DELETE ON exchange_trades
  FOR EACH ROW EXECUTE FUNCTION protect_exchange_trades();

CREATE TABLE IF NOT EXISTS exchange_epoch_buy_limits (
  epoch_id bigint NOT NULL CHECK (epoch_id >= 0),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  asset_key text NOT NULL REFERENCES exchange_assets(asset_key),
  bought_count integer NOT NULL DEFAULT 0 CHECK (bought_count >= 0),
  PRIMARY KEY (epoch_id, user_id, asset_key)
);

CREATE INDEX IF NOT EXISTS exchange_epoch_buy_limits_user_idx
  ON exchange_epoch_buy_limits (user_id, epoch_id DESC);

CREATE OR REPLACE FUNCTION protect_exchange_epoch_buy_limits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Exchange epoch buy limit rows cannot be deleted';
  END IF;
  IF (NEW.epoch_id, NEW.user_id, NEW.asset_key)
    IS DISTINCT FROM (OLD.epoch_id, OLD.user_id, OLD.asset_key)
  THEN
    RAISE EXCEPTION 'Exchange epoch buy limit keys are immutable';
  END IF;
  IF NEW.bought_count < OLD.bought_count THEN
    RAISE EXCEPTION 'Exchange epoch buy limit bought_count cannot decrease';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_exchange_epoch_buy_limits ON exchange_epoch_buy_limits;
CREATE TRIGGER immutable_exchange_epoch_buy_limits
  BEFORE UPDATE OR DELETE ON exchange_epoch_buy_limits
  FOR EACH ROW EXECUTE FUNCTION protect_exchange_epoch_buy_limits();
