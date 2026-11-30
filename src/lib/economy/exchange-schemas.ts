import { z } from "zod";

export const EXCHANGE_BANK_RIGHT_ASSET_KEYS = [
  "bank_right_apex",
  "bank_right_executive",
  "bank_right_department",
] as const;

export const EXCHANGE_JAIL_CARD_ASSET_KEY = "get_out_of_jail_free" as const;

export const EXCHANGE_ASSET_KEYS = [
  ...EXCHANGE_BANK_RIGHT_ASSET_KEYS,
  EXCHANGE_JAIL_CARD_ASSET_KEY,
] as const;

export const exchangeAssetKeySchema = z.enum(EXCHANGE_ASSET_KEYS);

export const submitExchangeOrderSchema = z.strictObject({
  assetKey: exchangeAssetKeySchema,
  side: z.enum(["buy", "sell"]),
  limitPriceAtoms: z
    .string()
    .regex(/^[1-9]\d{0,77}$/, "Limit price must be a positive integer string in atoms"),
  quantity: z.number().int().min(1).max(10),
  fundingSource: z.string().max(64).optional(),
});

export const cancelExchangeOrderSchema = z.union([
  z.string().uuid("Order ID must be a valid UUID"),
  z.strictObject({
    orderId: z.string().uuid("Order ID must be a valid UUID"),
  }),
]);

export const submitEscrowedBidSchema = z.strictObject({
  assetKey: exchangeAssetKeySchema,
  bidPriceAtoms: z
    .string()
    .regex(/^[1-9]\d{0,77}$/, "Bid price must be a positive integer string in atoms"),
});

export const acceptTopBidSchema = z.strictObject({
  assetKey: exchangeAssetKeySchema,
  minBidPriceAtoms: z
    .string()
    .regex(/^[1-9]\d{0,77}$/, "Minimum bid price must be a positive integer string in atoms")
    .optional(),
});

export function normalizeExchangeFundingSource(fundingSource?: string): string | undefined {
  if (fundingSource === "cleared_funds") return "eligible_winnings";
  return fundingSource;
}
