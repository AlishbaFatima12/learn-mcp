import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { usagePeriod } from "../../src/billing";
import { forTenant } from "../../src/db";
import { tenantObjectName } from "../../src/tenant";
import type { UserState } from "../../src/user-state";
import { callTool } from "../helpers";
import { BILLING_TABLES, asApp, asOwner, freshOrgId, makeCompany } from "../tenants";

// Step 20's cross-tenant suite for billing: plans and usage are counted per
// company, so nothing company A does (or tries) may change company B's plan,
// usage or billing rows. Both companies are shared-tier, because billing
// lives in the shared database for every company, under row-level security.

type Company = Awaited<ReturnType<typeof makeCompany>>;
let a: Company;
let b: Company;

const meterOf = (orgId: string) => env.USER_STATE.getByName(tenantObjectName({ orgId, userId: "-" }, "company"));

beforeAll(async () => {
  a = await makeCompany(freshOrgId("bill-a"), "shared", "free");
  b = await makeCompany(freshOrgId("bill-b"), "shared", "free");
  // Each company has a row in every billing table, so a leak would show.
  await asOwner(async (db) => {
    for (const c of [a, b]) {
      await db.query("INSERT INTO company_plans (org_id, plan_id, status, stripe_subscription_id, stripe_event_at) VALUES ($1, 'pro', 'active', $2, now() - interval '1 hour')", [c.orgId, `sub_${c.orgId}`]);
      await db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'pro', 'seed')", [c.orgId, `cs_${c.orgId}`]);
      await db.query("INSERT INTO stripe_events (org_id, event_id, type, outcome) VALUES ($1, $2, 'checkout.session.completed', 'applied')", [c.orgId, `evt_${c.orgId}`]);
    }
  });
});

describe("billing: company A can't see or change company B's plan or usage", () => {
  it("A's usage is counted in A's object only: B's count doesn't move", async () => {
    const { period } = usagePeriod();
    const before = await meterOf(b.orgId).unitsUsed(b.orgId, period);
    for (let i = 0; i < 3; i++) expect((await callTool(a.token, "view_draft")).isError ?? false).toBe(false);
    expect(await meterOf(b.orgId).unitsUsed(b.orgId, period)).toBe(before);
    expect(await meterOf(a.orgId).unitsUsed(a.orgId, period)).toBeGreaterThanOrEqual(3);
    // get_my_plan shows each company its own plan and usage.
    const aPlan = (await callTool(a.token, "get_my_plan")).structuredContent;
    const bPlan = (await callTool(b.token, "get_my_plan")).structuredContent;
    expect(aPlan.usage.used).toBeGreaterThanOrEqual(3);
    expect(bPlan.usage.used).toBe(before);
  });

  it("A using up its limit doesn't limit B", async () => {
    const { period } = usagePeriod();
    await meterOf(a.orgId).useUnits(a.orgId, period, 2000 - (await meterOf(a.orgId).unitsUsed(a.orgId, period)), 2000);
    expect((await callTool(a.token, "view_draft")).structuredContent).toMatchObject({ error: "usage_limit" });
    expect((await callTool(b.token, "view_draft")).isError ?? false).toBe(false);
  });

  it("B's company object refuses to count or read A's usage", async () => {
    const { period } = usagePeriod();
    await meterOf(b.orgId).unitsUsed(b.orgId, period); // claims the object for B
    // Called inside the object, so the refusal is a plain throw (no stray RPC rejection).
    const refusals = await runInDurableObject(meterOf(b.orgId), (meter: UserState) =>
      [() => meter.useUnits(a.orgId, period, 1, 100), () => meter.unitsUsed(a.orgId, period)].map((call) => {
        try {
          call();
          return "allowed";
        } catch (error) {
          return (error as Error).message;
        }
      }),
    );
    expect(refusals).toEqual(["usage or audit entry for another company", "usage or audit entry for another company"]);
  });

  it("row-level security on every billing table: as B, A's rows can't be read, written or claimed", async () => {
    await forTenant(env.HYPERDRIVE.connectionString, b.orgId, async (db) => {
      for (const table of BILLING_TABLES) {
        const rows = (await db.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id);
        expect(rows, table).toEqual([b.orgId]);
      }
      // Updates of A's rows match nothing.
      expect((await db.query("UPDATE company_plans SET plan_id = 'team' WHERE org_id = $1", [a.orgId])).rowCount).toBe(0);
      expect((await db.query("UPDATE checkout_sessions SET status = 'completed' WHERE org_id = $1", [a.orgId])).rowCount).toBe(0);
    }, { write: true });
    // Inserting a row that names A is refused by WITH CHECK.
    for (const insert of [
      ["INSERT INTO company_plans (org_id, plan_id, status, stripe_event_at) VALUES ($1, 'team', 'active', now())", [a.orgId]],
      ["INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, 'cs_forged', 'team', 'b')", [a.orgId]],
      ["INSERT INTO stripe_events (org_id, event_id, type, outcome) VALUES ($1, 'evt_forged', 'x', 'applied')", [a.orgId]],
    ] as const) {
      await expect(forTenant(env.HYPERDRIVE.connectionString, b.orgId, (db) => db.query(insert[0], [...insert[1]]), { write: true })).rejects.toThrow(/row-level security/);
    }
    const aRow = await asOwner(async (db) => (await db.query("SELECT plan_id FROM company_plans WHERE org_id = $1", [a.orgId])).rows[0]);
    expect(aRow).toEqual({ plan_id: "pro" });
  });

  it("the webhook's two lookups return a company ID for one exact Stripe ID, never rows", async () => {
    const rows = await asApp(async (db) => {
      return (
        await db.query(
          "SELECT billing_company_for_checkout($1) AS a_checkout, billing_company_for_subscription($2) AS b_sub, billing_company_for_checkout('%') AS wildcard",
          [`cs_${a.orgId}`, `sub_${b.orgId}`],
        )
      ).rows;
    });
    expect(rows).toEqual([{ a_checkout: a.orgId, b_sub: b.orgId, wildcard: null }]);
  });
});
