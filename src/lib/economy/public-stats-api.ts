import { createServerFn } from "@tanstack/react-start";
import { nextCheckpoint } from "./ledger.ts";
import { ECONOMY_POLICY } from "./policy.ts";

export interface PublicEconomyStats {
  reserveAvailableAtoms: string;
  reserveHealthPct: number;
  nextEpochAt: number;
  freeParkingRoundId: number | null;
  freeParkingPotAtoms: string;
  freeParkingTickets: number;
  activeBankRights: number;
  maxBankRights: number;
  bankPoolSharePct: number;
}

const MAX_BANK_RIGHTS =
  ECONOMY_POLICY.bank.apex.supply +
  ECONOMY_POLICY.bank.executive.supply +
  ECONOMY_POLICY.bank.department.supply;

export const getPublicEconomyStats = createServerFn({ method: "GET" }).handler(
  async (): Promise<PublicEconomyStats> => {
    const now = Date.now();
    const fallback: PublicEconomyStats = {
      reserveAvailableAtoms: "300000000",
      reserveHealthPct: 100,
      nextEpochAt: nextCheckpoint(now),
      freeParkingRoundId: null,
      freeParkingPotAtoms: "0",
      freeParkingTickets: 0,
      activeBankRights: 0,
      maxBankRights: MAX_BANK_RIGHTS,
      bankPoolSharePct: 70,
    };

    try {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();

      const [cb] = await sql
        .query<{
          initial_reserve_atoms: string;
          available_reserve_atoms: string;
        }>(
          `SELECT initial_reserve_atoms::text AS initial_reserve_atoms,
                  available_reserve_atoms::text AS available_reserve_atoms
             FROM central_bank_reserves
            ORDER BY updated_at DESC
            LIMIT 1`,
        )
        .catch(() => []);

      const [fp] = await sql
        .query<{
          round_id: string;
          pot_atoms: string;
          total_tickets: string;
        }>(
          `SELECT round_id::text AS round_id,
                  pot_atoms::text AS pot_atoms,
                  total_tickets::text AS total_tickets
             FROM free_parking_rounds
            WHERE status = 'active'
            ORDER BY round_id DESC
            LIMIT 1`,
        )
        .catch(() => []);

      const [rights] = await sql
        .query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
             FROM economy_rights_cards
            WHERE active = true AND pool = 'bank'`,
        )
        .catch(() => []);

      let reserveHealthPct = 100;
      if (cb) {
        const init = BigInt(cb.initial_reserve_atoms || "300000000");
        const avail = BigInt(cb.available_reserve_atoms || "0");
        if (init > 0n) {
          reserveHealthPct = Math.max(0, Math.min(100, Number((avail * 10_000n) / init) / 100));
        }
      }

      return {
        reserveAvailableAtoms: cb?.available_reserve_atoms ?? fallback.reserveAvailableAtoms,
        reserveHealthPct,
        nextEpochAt: nextCheckpoint(now),
        freeParkingRoundId: fp ? Number(fp.round_id) : null,
        freeParkingPotAtoms: fp?.pot_atoms ?? "0",
        freeParkingTickets: fp ? Number(fp.total_tickets) : 0,
        activeBankRights: rights ? Number(rights.cnt) : 0,
        maxBankRights: MAX_BANK_RIGHTS,
        bankPoolSharePct: 70,
      };
    } catch {
      return fallback;
    }
  },
);
