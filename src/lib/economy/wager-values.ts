/** USD uses exact millionths; token amounts use SPL base units. No floats or
 * undocumented tolerance. Unrepresentable exact entries are refused. */
export const USD_SCALE = 1_000_000n;
export interface Fraction { numerator: string; denominator: string }
export function integer(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,77})$/.test(value)) throw new Error("Invalid exact amount");
  return BigInt(value);
}
export function positive(value: string): bigint {
  const n = integer(value);
  if (!n) throw new Error("Positive amount required");
  return n;
}
export function fraction(numerator: bigint, denominator: bigint): Fraction {
  if (numerator <= 0n || denominator <= 0n) throw new Error("Positive rate required");
  let a = numerator, b = denominator;
  while (b) { const r = a % b; a = b; b = r; }
  return { numerator: (numerator / a).toString(), denominator: (denominator / a).toString() };
}
export function parseUsd(value: string): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(value)) throw new Error("Enter USD with at most six decimal places");
  const [whole, part = ""] = value.split(".");
  const amount = BigInt(whole!) * USD_SCALE + BigInt(part.padEnd(6, "0"));
  if (!amount) throw new Error("Positive USD entry required");
  return amount.toString();
}
export function displayUsd(micros: string): string {
  const value = integer(micros);
  const decimals = (value % USD_SCALE).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${value / USD_SCALE}.${decimals}`;
}
export function exactTokenAtoms(usdMicros: string, price: Fraction, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("Unsupported SPL decimals");
  const numerator = positive(usdMicros) * 10n ** BigInt(decimals) * positive(price.denominator);
  const denominator = USD_SCALE * positive(price.numerator);
  if (numerator % denominator) throw new Error("Exact USD entry cannot be represented in this token's base units; choose another approved token");
  const atoms = numerator / denominator;
  positive(atoms.toString());
  if (atoms > 18_446_744_073_709_551_615n) throw new Error("Deposit exceeds SPL token amount limits");
  return atoms.toString();
}
export function assertEqualUsd(atoms: string, decimals: number, price: Fraction, required: string): void {
  if (exactTokenAtoms(required, price, decimals) !== atoms) throw new Error("Deposit does not equal the required USD entry");
}
