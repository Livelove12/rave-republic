import { positive, USD_SCALE } from "./wager-values.ts";
export interface ExactUsd { numeratorMicros: string; denominator: string; display: string }
export function exactUsd(numerator: bigint, denominator = 1n): ExactUsd {
  if (denominator <= 0n || numerator < 0n) throw new Error("Invalid USD attribution");
  let a = numerator, b = denominator;
  while (b) { const r = a % b; a = b; b = r; }
  const divisor = a || 1n;
  numerator /= divisor; denominator /= divisor;
  const cent = denominator * (USD_SCALE / 100n);
  const cents = (numerator + cent / 2n) / cent;
  return { numeratorMicros: numerator.toString(), denominator: denominator.toString(),
    display: `${numerator % cent ? "≈" : ""}$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}` };
}
export function addUsd(a: ExactUsd, b: ExactUsd): ExactUsd {
  return exactUsd(BigInt(a.numeratorMicros) * BigInt(b.denominator) + BigInt(b.numeratorMicros) * BigInt(a.denominator), BigInt(a.denominator) * BigInt(b.denominator));
}
export function lotUsd(atoms: string, acceptedAtoms: string, acceptedUsdMicros: string): ExactUsd {
  return exactUsd(BigInt(atoms) * positive(acceptedUsdMicros), positive(acceptedAtoms));
}
export function parseBasketAmount(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18 || !/^(0|[1-9]\d{0,19})(\.\d{1,18})?$/.test(value)) throw new Error("Enter an exact positive token quantity");
  const [whole, part = ""] = value.split(".");
  if (part.length > decimals) throw new Error("Quantity exceeds token precision");
  const atoms = (BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(part.padEnd(decimals, "0") || "0")).toString();
  if (positive(atoms) > 18_446_744_073_709_551_615n) throw new Error("Quantity exceeds SPL limits");
  return atoms;
}
