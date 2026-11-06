import { verifyJobAuthorization } from "./job-auth.ts";
import { paymentAdapters } from "./payment-adapters.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";

export async function handleEconomyJob(request: Request): Promise<Response> {
  const respond = (data: unknown, status: number) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) return respond({ error: "Economy job authorization is not configured" }, 503);
  if (!verifyJobAuthorization(request.headers.get("authorization"), secret)) return respond({ error: "Unauthorized" }, 401);
  const adapters = paymentAdapters();
  if (!adapters.enabled) return respond({ enabled: false, error: PAYMENT_BLOCKER }, 503);
  try {
    const { getSql, withSqlTransaction } = await import("../db.ts");
    const { runEconomyAutomation } = await import("./automation.server.ts");
    const result = await runEconomyAutomation(await getSql(), { ...adapters, transaction: withSqlTransaction }, Date.now());
    return respond(result, 200);
  } catch (error) {
    console.error("[economy] Automated settlement failed", error);
    return respond({ error: "Economy processing failed. Pending operations remain reserved for reconciliation." }, 500);
  }
}
