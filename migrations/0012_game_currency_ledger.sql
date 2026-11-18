-- Reference attribution only: neither table can credit a token account.
CREATE TABLE IF NOT EXISTS match_currency_terms (
 match_id text PRIMARY KEY REFERENCES matches(id), room_id text NOT NULL UNIQUE REFERENCES room_wager_terms(room_id),
 entry_usd_micros numeric(78,0) NOT NULL CHECK(entry_usd_micros>0),
 starting_units integer NOT NULL CHECK(starting_units=1500),
 version text NOT NULL CHECK(version='monopoly-reference-v1'), created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS match_money_journal (
 match_id text NOT NULL REFERENCES match_currency_terms(match_id),
 action_revision integer NOT NULL CHECK(action_revision>=0), operation_id text NOT NULL,
 payload jsonb NOT NULL, created_at bigint NOT NULL,
 PRIMARY KEY(match_id,action_revision), UNIQUE(match_id,operation_id)
);
DROP TRIGGER IF EXISTS immutable_match_currency_terms ON match_currency_terms;
CREATE TRIGGER immutable_match_currency_terms BEFORE UPDATE OR DELETE ON match_currency_terms
 FOR EACH ROW EXECUTE FUNCTION prevent_match_history_mutation();
DROP TRIGGER IF EXISTS immutable_match_money_journal ON match_money_journal;
CREATE TRIGGER immutable_match_money_journal BEFORE UPDATE OR DELETE ON match_money_journal
 FOR EACH ROW EXECUTE FUNCTION prevent_match_history_mutation();
