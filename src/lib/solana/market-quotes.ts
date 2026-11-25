import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export const getExternalMarketQuotes = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        network: z.enum(["devnet", "mainnet-beta"]),
        mints: z.array(z.string().min(32).max(44)).max(10),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { readMainnetMarketQuotes } = await import("./market-quotes.server.ts");
    return readMainnetMarketQuotes(data.network, data.mints);
  });
