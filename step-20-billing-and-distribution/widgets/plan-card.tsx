import { useState } from "react";
import { Card, KpiRow } from "./lib";
import { Message, mount, useToolData } from "./shared";

// The shape get_my_plan returns in structuredContent (src/server.ts).
interface PlanData {
  plan: { id: string; name: string; monthlyUnits: number; allowsImports: boolean; priceUsd?: number };
  status: string;
  usage: { period: string; used: number; limit: number; remaining: number; resetsOn: string };
  upgrade: { to: { id: string; name: string; monthlyUnits: number; priceUsd: number }; url: string | null; note: string | null } | null;
  yourRole: "admin" | "member";
}

/**
 * Step 20: the company's plan and this month's usage. No checkout in here:
 * the upgrade button asks the HOST to open Stripe's page in the browser
 * (app.openLink, the standard MCP Apps API), so card details never enter the
 * chat or this frame. The link itself comes from the server, made for this
 * company and this owner or admin only.
 */
function PlanCard() {
  const { app, data, error } = useToolData<PlanData>("PlanCard");
  const [opening, setOpening] = useState<string | null>(null);
  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading your plan…</Message>;
  const { plan, usage, upgrade } = data;
  const pct = Math.min(100, Math.round((usage.used / usage.limit) * 100));

  async function openCheckout(url: string) {
    if (!app) return;
    setOpening("Opening Stripe's page outside the chat…");
    const result = await app.openLink({ url }).catch(() => ({ isError: true }));
    setOpening(result.isError ? `Your app didn't open the link. Open it yourself: ${url}` : "Finish paying on Stripe's page, then ask for your plan again.");
  }

  return (
    <Card title={`${plan.name} plan`} subtitle={`Status: ${data.status}. Usage resets on ${usage.resetsOn}.`}>
      <KpiRow
        items={[
          { label: `Used in ${usage.period}`, value: `${usage.used} / ${usage.limit}`, hint: "units" },
          { label: "Left this month", value: String(usage.remaining) },
          { label: "Bulk imports", value: plan.allowsImports ? "Included" : "Not included" },
        ]}
      />
      <div className="bar" role="img" aria-label={`${pct}% of the monthly limit used`}>
        <span className="sub">{pct}% used</span>
        <span className="track">
          <span className={pct >= 100 ? "fill full" : "fill"} style={{ width: `${pct}%` }} />
        </span>
        <span className="value">{usage.limit}</span>
      </div>
      {upgrade ? (
        <p className="sub">
          {upgrade.note}
          {upgrade.url ? (
            <>
              {" "}
              <button className="primary" type="button" onClick={() => void openCheckout(upgrade.url!)}>
                Upgrade to {upgrade.to.name} on Stripe
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {opening ? <Message>{opening}</Message> : null}
    </Card>
  );
}

mount(<PlanCard />);
