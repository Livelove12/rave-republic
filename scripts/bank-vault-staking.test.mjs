import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const mint = "1".repeat(32);
const migration = await readFile(new URL("../migrations/0038_bank_vault_staking.sql", import.meta.url), "utf8");

async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(migration);
  await db.query("INSERT INTO bank_vault_pools (mint, updated_at) VALUES ($1, 1)", [mint]);
  return db;
}

async function stake(db, signature, principal = "1000", lockEpochs = 1) {
  const { rows } = await db.query(`INSERT INTO bank_vault_stakes
    (user_id, embedded_pubkey, mint, principal_atoms, reward_debt, lock_epochs,
     unlock_epoch_id, entry_tx_signature, created_at)
    VALUES ('alice', $1, $1, $2, 0, $3, 36000000, $4, 1) RETURNING stake_id`,
  [mint, principal, lockEpochs, signature]);
  return rows[0].stake_id;
}

function jailEvent(db, id, principal, penalty, net, user = "alice") {
  return db.query(`INSERT INTO bank_vault_jail_events
    (stake_id, user_id, principal_atoms, penalty_atoms, net_returned_atoms, created_at)
    VALUES ($1, $2, $3, $4, $5, 2)`, [id, user, principal, penalty, net]);
}

test("staking migration is repeatable over populated tables and preserves exact reward precision", async (t) => {
  const db = await setup(t);
  const principal = "123456789012345678901234567890123456789";
  await stake(db, "entry-precise", principal);
  await db.query(`UPDATE bank_vault_pools SET total_staked_atoms=$1,
    acc_reward_per_share=1000000000000000001, updated_at=2 WHERE mint=$2`, [principal, mint]);
  await db.exec(migration);
  const { rows } = await db.query(`SELECT total_staked_atoms::text AS principal,
    acc_reward_per_share::text AS reward FROM bank_vault_pools`);
  assert.deepEqual(rows, [{ principal, reward: "1000000000000000001" }]);
  await assert.rejects(stake(db, "entry-precise"), /unique constraint/);
  await assert.rejects(stake(db, "zero-lock", "1000", 0), /check constraint/);
  await assert.rejects(stake(db, "zero-principal", "0"), /check constraint/);
  await assert.rejects(db.exec("UPDATE bank_vault_pools SET total_staked_atoms=-1"), /check constraint/);
  await assert.rejects(db.exec("UPDATE bank_vault_pools SET acc_reward_per_share=0"), /cannot decrease/);
  // Total principal is allowed to decrease on withdrawals.
  await db.exec("UPDATE bank_vault_pools SET total_staked_atoms=0, updated_at=3");
});

test("jail receipts enforce 20/80 conservation, whole-atom rounding, stake identity and replay protection", async (t) => {
  const db = await setup(t);
  const id = await stake(db, "entry-jail");
  await assert.rejects(jailEvent(db, id, "1000", "199", "801"), /check constraint/);
  await assert.rejects(jailEvent(db, id, "1000", "200", "799"), /check constraint/);
  await assert.rejects(jailEvent(db, id, "1000", "200", "800", "bob"), /foreign key constraint/);
  await assert.rejects(jailEvent(db, id, "2000", "400", "1600"), /foreign key constraint/);
  await jailEvent(db, id, "1000", "200", "800");
  await assert.rejects(jailEvent(db, id, "1000", "200", "800"), /unique constraint/);
  const odd = await stake(db, "entry-odd", "1003");
  await jailEvent(db, odd, "1003", "200", "803");
  const tiny = await stake(db, "entry-tiny", "1");
  await jailEvent(db, tiny, "1", "0", "1");
  const hugePrincipal = 10n ** 77n + 3n;
  const huge = await stake(db, "entry-huge", hugePrincipal.toString());
  const hugePenalty = hugePrincipal / 5n;
  await jailEvent(db, huge, hugePrincipal.toString(), hugePenalty.toString(),
    (hugePrincipal - hugePenalty).toString());
  await assert.rejects(db.exec("UPDATE bank_vault_jail_events SET tx_signature='late'"), /append-only/);
  await assert.rejects(db.exec("DELETE FROM bank_vault_jail_events"), /append-only/);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM bank_vault_jail_events")).rows[0].count, 4);
});

test("stake terms are immutable while reward accounting and both terminal exits work", async (t) => {
  const db = await setup(t);
  for (const status of ["matured_withdrawn", "jailed_early_exit"]) {
    const id = await stake(db, `entry-${status}`);
    await assert.rejects(db.query("UPDATE bank_vault_stakes SET principal_atoms=2000 WHERE stake_id=$1", [id]), /immutable/);
    await assert.rejects(db.query("UPDATE bank_vault_stakes SET unlock_epoch_id=1 WHERE stake_id=$1", [id]), /immutable/);
    await assert.rejects(db.query("UPDATE bank_vault_stakes SET status=$2 WHERE stake_id=$1", [id, status]), /check constraint/);
    await db.query("UPDATE bank_vault_stakes SET reward_debt=50 WHERE stake_id=$1", [id]);
    await db.query(`UPDATE bank_vault_stakes SET status=$2, exited_at=36000000,
      exit_tx_signature=$3 WHERE stake_id=$1`, [id, status, `exit-${status}`]);
    await assert.rejects(db.query(`UPDATE bank_vault_stakes SET status='locked',
      exited_at=NULL, exit_tx_signature=NULL WHERE stake_id=$1`, [id]), /terminal rows are immutable/);
    await assert.rejects(db.query("DELETE FROM bank_vault_stakes WHERE stake_id=$1", [id]), /cannot be deleted/);
  }
});
