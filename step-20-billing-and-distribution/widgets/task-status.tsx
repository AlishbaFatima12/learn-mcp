import { useEffect, useState } from "react";
import { Card, ReportSummary, type ReportData } from "./lib";
import { Message, callTool, mount, useToolData } from "./shared";

// What get_report_status returns in structuredContent (generate_sales_report
// returns { reportId, status } in apps without Tasks, then this widget polls).
interface ReportView {
  reportId: string;
  year: number;
  status: string;
  finished?: boolean;
  currentStep?: string;
  pagesRead?: number;
  reason?: string | null;
  report?: ReportData | null;
  needsConfirmation?: boolean;
  months?: number;
  orders?: number;
}

/** Polls get_report_status every few seconds until the report is computed or the run has ended. */
function TaskStatus() {
  const { app, data, error } = useToolData<ReportView>("TaskStatus");
  const [view, setView] = useState<ReportView | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const current = view ?? data;
  const done = !current || current.needsConfirmation || current.finished || Boolean(current.report);

  useEffect(() => {
    if (done || !current?.reportId) return;
    // Real progress comes from the Workflow's steps (current step, pages read), not a timer.
    const timer = setTimeout(async () => {
      try {
        setView(await callTool<ReportView>(app, "get_report_status", { report_id: current.reportId }));
      } catch (e) {
        setPollError(e instanceof Error ? e.message : String(e));
      }
    }, 3000);
    return () => clearTimeout(timer);
  }, [app, current, done]);

  if (error) return <Message kind="error">{error}</Message>;
  if (!current) return <Message>Starting the report…</Message>;
  if (current.needsConfirmation) {
    return <Message>This report covers {current.months} months (about {current.orders} orders). Confirm in the chat to build it.</Message>;
  }
  const r = current.report;
  const subtitle = [current.status.replace("_", " "), current.currentStep, current.pagesRead ? `${current.pagesRead} page(s) read` : ""].filter(Boolean).join(" · ");
  return (
    <Card title={`Sales report ${current.year}${r && r.periodMonths !== 12 ? ` (${r.periodMonths} months)` : ""}`} subtitle={subtitle}>
      {current.reason ? <Message kind="error">{current.reason}</Message> : null}
      {pollError ? <Message kind="error">{pollError}</Message> : null}
      {!r && !current.finished ? <progress aria-label="Report progress" /> : null}
      {r ? <ReportSummary report={r} /> : null}
    </Card>
  );
}

mount(<TaskStatus />);
