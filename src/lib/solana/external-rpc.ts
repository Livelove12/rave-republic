import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { isSolanaAddress } from "./network.ts";

export const getExternalWalletSnapshot = createServerFn({ method: "POST" })
  .validator(
    z
      .object({
        network: z.enum(["devnet", "mainnet-beta"]),
        address: z.string().refine(isSolanaAddress, "Invalid Solana wallet address"),
        fallbackRpcUrl: z.string().url().optional(),
        extraMint: z.string().refine(isSolanaAddress).nullable().optional(),
        extraSymbol: z.string().max(12).nullable().optional(),
      })
      .strict(),
  )
  .handler(async ({ data }) => {
    const { readExternalWalletSnapshotServer } = await import("./external-rpc.server.ts");
    return readExternalWalletSnapshotServer(data);
  });

export const getMainnetRecentBlockhash = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to prepare a mainnet entry transaction");
    }
    const { readRecentBlockhashServer } = await import("./external-rpc.server.ts");
    return readRecentBlockhashServer("mainnet-beta");
  });

export const waitForFinalizedSignature = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z
      .object({
        network: z.enum(["devnet", "mainnet-beta"]),
        signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,96}$/),
      })
      .strict(),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to check transaction finality");
    }
    const { readSignatureStatusServer } = await import("./external-rpc.server.ts");
    return readSignatureStatusServer(data.network, data.signature);
  });
