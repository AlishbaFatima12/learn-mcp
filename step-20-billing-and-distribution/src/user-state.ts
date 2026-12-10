import { DurableObject } from "cloudflare:workers";
import type { EventName, EventOccurrence, Subscription, ThresholdReachedData } from "./events";
import { type Role, type TenantContext, tenantObjectName } from "./tenant";

/**
 * Per-user state (step 11): ONE Durable Object per signed-in user in a
 * company, named org:<orgId>:user:<userId> by the tenant helper. It holds two
 * small things that must be exact and that don't belong in Neon:
 *
 * - a draft order the user builds over several tool calls, and
 * - the times of their last write-tool calls, for a per-user rate limit, and
 * - (step 20, company object) the company's usage units this month,
 * - (step 15) their event subscriptions, the events delivered to them (for
 *   events/poll and list_recent_events), the event IDs already delivered (so
 *   a copy is ignored) and the last sales threshold sent for each month.
 *
 * The same class, named org:<orgId> (company scope), holds the company's
 * list of subscribed users, so a company-wide event finds every subscriber
 * without scanning anything.
 *
 * Why a Durable Object: every request for one name reaches the same object,
 * which handles them one at a time, so two simultaneous calls can never both
 * read a stale count (Workers KV could). The /mcp handler stays stateless;
 * this object holds application state behind the verified user, not an MCP
 * session (no McpAgent).
 *
 * Storage is the object's own SQLite database, through the synchronous KV
 * API: no await between reading and writing, so each method below runs as one
 * uninterrupted step. Business records stay in Neon: submit_draft writes the
 * order there, and only then clears the draft here.
 */

/** At most this many write-tool calls per user in any WINDOW_MS. */
export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A draft holds at most this many lines, like create_order. */
export const DRAFT_MAX_LINES = 20;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  /** Stored with the order in Neon, so submitting the same draft twice makes one order. */
  draftId: string;
  customerEmail: string | null;
  orderDate: string | null;
  items: DraftLine[];
  createdAt: number;
  updatedAt: number;
}

export interface DraftChange {
  customerEmail?: string;
  orderDate?: string;
  /** Each line sets that product's quantity; 0 removes the line. */
  items?: DraftLine[];
}

export type RateCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number; retryAt: string };

/** Step 20: the result of counting usage units against a company's monthly limit. */
export interface UsageCheck {
  allowed: boolean;
  /** Units used this period, after this call if it was allowed. */
  used: number;
  limit: number;
  remaining: number;
}

export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

const DRAFT = "draft";
const WRITES = "writes";
// Step 15: events
const OWNER = "events:owner";
const SUBS = "events:subscriptions";
const INBOX = "events:inbox";
const SEQ = "events:seq";
const SEEN = "events:seen";
const THRESHOLD_SENT = "events:threshold-sent";
const SUBSCRIBERS = "events:subscribers";
// Step 16: audit log (company object only)
const AUDIT_OWNER = "audit:owner";
// Step 20: usage units per month (company object only): usage:<YYYY-MM>
const USAGE = "usage:";
/** Audit entries kept per company (the newest). */
export const AUDIT_KEEP = 5000;

/** One audit row: who called which tool, when, and how it ended. Nothing else. */
export interface AuditEntry {
  at: string;
  userId: string;
  role: string;
  /** The OAuth client (its metadata URL or ID), never a token. */
  client: string;
  tool: string;
  /** ok | error | refused | rate_limited | usage_limited (step 20) | confirm_asked | confirm_refused */
  outcome: string;
  ms: number;
  requestId: string;
}

/** Events kept per user for poll and list_recent_events. */
export const INBOX_SIZE = 100;
/** Event IDs remembered for de-duplication (far more than any retry window holds). */
export const SEEN_SIZE = 1000;

export interface InboxEntry {
  seq: number;
  event: EventOccurrence;
  /** The threshold of the subscription it was for (sales.threshold_reached only). */
  threshold: number | null;
}

export type PublicSubscription = Omit<Subscription, "delivery"> & { delivery: { mode: "poll" | "webhook"; url?: string } };

export type Receipt = { delivered: true; seq: number; webhooks: Subscription[] } | { delivered: false; reason: "other-company" | "duplicate" | "not-subscribed" };

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call, or refuses it. A sliding window: the times
   * of the calls in the last minute are kept, so the limit is exact (never
   * 21 calls in any 60 seconds), not reset at the top of each minute.
   */
  checkWriteLimit(now: number = Date.now()): RateCheck {
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window leaves it first, freeing one slot.
      const freeAt = recent[0]! + WINDOW_MS;
      this.ctx.storage.kv.put(WRITES, recent);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)), retryAt: new Date(freeAt).toISOString() };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    return { allowed: true, remaining: WRITE_LIMIT - recent.length };
  }

  viewDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  /** Adds lines to the draft (or starts one), changes quantities, or sets the customer and date. */
  async updateDraft(change: DraftChange, now: number = Date.now()): Promise<DraftResult> {
    const draft: Draft = this.viewDraft() ?? {
      draftId: crypto.randomUUID(),
      customerEmail: null,
      orderDate: null,
      items: [],
      createdAt: now,
      updatedAt: now,
    };
    if (change.customerEmail !== undefined) draft.customerEmail = change.customerEmail;
    if (change.orderDate !== undefined) draft.orderDate = change.orderDate;
    for (const line of change.items ?? []) {
      const at = draft.items.findIndex((i) => i.product.toLowerCase() === line.product.toLowerCase());
      if (line.quantity === 0) {
        if (at >= 0) draft.items.splice(at, 1);
      } else if (at >= 0) {
        draft.items[at] = { product: draft.items[at]!.product, quantity: line.quantity };
      } else {
        draft.items.push({ product: line.product, quantity: line.quantity });
      }
    }
    if (draft.items.length > DRAFT_MAX_LINES) {
      return { ok: false, message: `A draft holds at most ${DRAFT_MAX_LINES} lines. Nothing was changed. Submit this draft first, or remove a line (quantity 0).` };
    }
    draft.updatedAt = now;
    this.ctx.storage.kv.put(DRAFT, draft);
    // Every change pushes the clean-up back to 24 hours after this touch.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Clears the draft. With a draftId, only if it is still that draft (submit_draft). */
  async clearDraft(draftId?: string): Promise<boolean> {
    const draft = this.viewDraft();
    if (!draft || (draftId !== undefined && draft.draftId !== draftId)) return false;
    this.ctx.storage.kv.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  // ── Events (step 15) ──

  private subs(): Subscription[] {
    const now = new Date().toISOString();
    // A webhook subscription not refreshed in time has expired.
    return (this.ctx.storage.kv.get<Subscription[]>(SUBS) ?? []).filter((s) => s.refreshBefore === null || s.refreshBefore > now);
  }

  /** Adds or refreshes one subscription (same ID = same subscription). Returns the newest event's cursor position. */
  subscribe(owner: { orgId: string; userId: string }, sub: Subscription): { latestSeq: number } {
    const known = this.ctx.storage.kv.get<{ orgId: string; userId: string }>(OWNER);
    if (known && (known.orgId !== owner.orgId || known.userId !== owner.userId)) throw new Error("This object belongs to another user");
    this.ctx.storage.kv.put(OWNER, owner);
    this.ctx.storage.kv.put(SUBS, [...this.subs().filter((s) => s.id !== sub.id), sub]);
    return { latestSeq: this.ctx.storage.kv.get<number>(SEQ) ?? 0 };
  }

  /** Removes the subscriptions for this event (and threshold, and webhook URL when given). Returns how many. */
  unsubscribe(name: EventName, threshold: number | null | undefined, url?: string): number {
    const subs = this.subs();
    const keep = subs.filter(
      (s) =>
        !(
          s.name === name &&
          (threshold === undefined || s.threshold === threshold) &&
          (url === undefined ? s.delivery.mode === "poll" : s.delivery.mode === "webhook" && s.delivery.url === url)
        ),
    );
    this.ctx.storage.kv.put(SUBS, keep);
    return subs.length - keep.length;
  }

  /** This user's subscriptions, without webhook secrets. */
  subscriptions(): PublicSubscription[] {
    return this.subs().map((s): PublicSubscription => ({ ...s, delivery: s.delivery.mode === "webhook" ? { mode: "webhook", url: s.delivery.url } : { mode: "poll" } }));
  }

  /** Thresholds this user subscribed to that haven't been sent yet for the month. */
  pendingThresholds(month: string): number[] {
    const sent = this.ctx.storage.kv.get<Record<string, number>>(THRESHOLD_SENT)?.[month] ?? 0;
    const wanted = this.subs().filter((s) => s.name === "sales.threshold_reached" && s.threshold !== null && s.threshold > sent);
    return [...new Set(wanted.map((s) => s.threshold!))].sort((a, b) => a - b);
  }

  /**
   * Takes one event for this user. Refuses an event of another company (the
   * envelope re-checked at the last step), ignores an event ID it has already
   * delivered, and drops admin-only subscriptions if the user is no longer an
   * admin. Otherwise keeps the event for poll and returns the webhooks to call.
   */
  receive(orgId: string, event: EventOccurrence, role: Role): Receipt {
    const owner = this.ctx.storage.kv.get<{ orgId: string; userId: string }>(OWNER);
    if (!owner || owner.orgId !== orgId) return { delivered: false, reason: "other-company" };
    const seen = this.ctx.storage.kv.get<string[]>(SEEN) ?? [];
    if (seen.includes(event.eventId)) return { delivered: false, reason: "duplicate" };

    let subs = this.subs();
    if (role !== "admin" && subs.some((s) => s.name === "sales.threshold_reached")) {
      // Demoted since subscribing: monthly totals are for admins only.
      subs = subs.filter((s) => s.name !== "sales.threshold_reached");
      this.ctx.storage.kv.put(SUBS, subs);
    }
    const sentByMonth = this.ctx.storage.kv.get<Record<string, number>>(THRESHOLD_SENT) ?? {};
    const threshold = event.name === "sales.threshold_reached" ? (event.data as ThresholdReachedData) : null;
    const matching = subs.filter(
      (s) => s.name === event.name && (!threshold || (s.threshold === threshold.threshold && (sentByMonth[threshold.month] ?? 0) < threshold.threshold)),
    );
    if (matching.length === 0) return { delivered: false, reason: "not-subscribed" };

    const seq = (this.ctx.storage.kv.get<number>(SEQ) ?? 0) + 1;
    const inbox = this.ctx.storage.kv.get<InboxEntry[]>(INBOX) ?? [];
    inbox.push({ seq, event, threshold: threshold?.threshold ?? null });
    this.ctx.storage.kv.put(INBOX, inbox.slice(-INBOX_SIZE));
    this.ctx.storage.kv.put(SEQ, seq);
    this.ctx.storage.kv.put(SEEN, [...seen, event.eventId].slice(-SEEN_SIZE));
    if (threshold) this.ctx.storage.kv.put(THRESHOLD_SENT, { ...sentByMonth, [threshold.month]: Math.max(sentByMonth[threshold.month] ?? 0, threshold.threshold) });
    return { delivered: true, seq, webhooks: matching.filter((s) => s.delivery.mode === "webhook") };
  }

  recordDeliveryError(subId: string, error: string): void {
    this.ctx.storage.kv.put(SUBS, this.subs().map((s) => (s.id === subId ? { ...s, lastError: error } : s)));
  }

  /**
   * Events after a cursor position, oldest first, for one subscription (name
   * and threshold), at most max. truncated: older events were dropped from
   * the inbox before the client caught up.
   */
  eventsSince(after: number, name: EventName, threshold: number | null, max: number, notBefore?: string) {
    const inbox = this.ctx.storage.kv.get<InboxEntry[]>(INBOX) ?? [];
    const latestSeq = this.ctx.storage.kv.get<number>(SEQ) ?? 0;
    const matching = inbox.filter((e) => e.seq > after && e.event.name === name && e.threshold === threshold && (!notBefore || e.event.timestamp >= notBefore));
    const page = matching.slice(0, max);
    const truncated = inbox.length > 0 && inbox[0]!.seq > after + 1;
    const hasMore = matching.length > page.length;
    return { events: page.map((e) => e.event), cursorSeq: hasMore ? page.at(-1)!.seq : latestSeq, hasMore, truncated };
  }

  /** The newest events delivered to this user, newest first. */
  recentEvents(limit: number, name?: EventName): EventOccurrence[] {
    const inbox = this.ctx.storage.kv.get<InboxEntry[]>(INBOX) ?? [];
    return inbox.filter((e) => !name || e.event.name === name).slice(-limit).reverse().map((e) => e.event);
  }

  /** The user left the company: no subscription may deliver to them again. */
  forgetSubscriptions(): void {
    this.ctx.storage.kv.delete(SUBS);
  }

  // Company scope (org:<orgId>): the company's subscriber list.
  addSubscriber(userId: string): void {
    const list = this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? [];
    if (!list.includes(userId)) this.ctx.storage.kv.put(SUBSCRIBERS, [...list, userId]);
  }
  removeSubscriber(userId: string): void {
    this.ctx.storage.kv.put(SUBSCRIBERS, (this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? []).filter((u) => u !== userId));
  }
  subscribers(): string[] {
    return this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? [];
  }

  // ── Usage metering (step 20), in the COMPANY object (org:<orgId>) only ──
  // One counter per calendar month (UTC), per company: every member's calls
  // count against their company's plan, and never against another company's,
  // because each company has its own object. The object handles one request
  // at a time and the storage calls below are synchronous (no await between
  // reading the count and writing it), so twenty calls at once are counted
  // one by one: the limit can't be passed, however many arrive together.

  /** This object belongs to one company; a call for another is refused (as for the audit log). */
  private companyOwner(orgId: string): void {
    const owner = this.ctx.storage.kv.get<string>(AUDIT_OWNER);
    if (owner === undefined) this.ctx.storage.kv.put(AUDIT_OWNER, orgId);
    else if (owner !== orgId) throw new Error("usage or audit entry for another company");
  }

  /**
   * Counts `units` against this month's limit, or refuses them all. Never
   * counts part of a call: either the whole cost fits, or nothing changes.
   */
  useUnits(orgId: string, period: string, units: number, limit: number): UsageCheck {
    this.companyOwner(orgId);
    const key = `${USAGE}${period}`;
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (!Number.isInteger(units) || units < 1 || used + units > limit) {
      return { allowed: false, used, limit, remaining: Math.max(0, limit - used) };
    }
    this.ctx.storage.kv.put(key, used + units);
    // Only the current month is kept: an older counter is never read again.
    for (const [old] of this.ctx.storage.kv.list<number>({ prefix: USAGE })) if (old !== key) this.ctx.storage.kv.delete(old);
    return { allowed: true, used: used + units, limit, remaining: limit - used - units };
  }

  /** Units this company used in the period (0 if none). */
  unitsUsed(orgId: string, period: string): number {
    this.companyOwner(orgId);
    return this.ctx.storage.kv.get<number>(`${USAGE}${period}`) ?? 0;
  }

  // ── Audit log (step 16), in the COMPANY object (org:<orgId>) only ──
  // One row per tool call: who, which tool, when, the outcome and how long it
  // took. Never arguments, results, tokens or personal data (an email or a
  // customer name never gets here). The object's own SQLite table, appended
  // to and read only through these two methods: no tool can edit or delete it.

  private auditTable(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS audit_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         at TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, client TEXT NOT NULL,
         tool TEXT NOT NULL, outcome TEXT NOT NULL, ms INTEGER NOT NULL, request_id TEXT NOT NULL)`,
    );
  }

  /** Appends one entry and keeps the newest AUDIT_KEEP. */
  audit(orgId: string, entry: AuditEntry): void {
    // The same guard as events: a company's object only ever logs its own company.
    this.companyOwner(orgId);
    this.auditTable();
    this.ctx.storage.sql.exec(
      "INSERT INTO audit_log (at, user_id, role, client, tool, outcome, ms, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      entry.at, entry.userId, entry.role, entry.client, entry.tool, entry.outcome, entry.ms, entry.requestId,
    );
    this.ctx.storage.sql.exec("DELETE FROM audit_log WHERE id <= (SELECT max(id) FROM audit_log) - ?", AUDIT_KEEP);
  }

  /** The newest entries first. */
  auditLog(limit = 50): AuditEntry[] {
    this.auditTable();
    return this.ctx.storage.sql
      .exec<{ at: string; user_id: string; role: string; client: string; tool: string; outcome: string; ms: number; request_id: string }>(
        "SELECT at, user_id, role, client, tool, outcome, ms, request_id FROM audit_log ORDER BY id DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((r) => ({ at: r.at, userId: r.user_id, role: r.role, client: r.client, tool: r.tool, outcome: r.outcome, ms: r.ms, requestId: r.request_id }));
  }

  /**
   * Runs when the alarm fires, even if no request has reached the object for
   * a day (Cloudflare starts it just for this). A draft untouched for 24
   * hours is deleted; a newer one gets an alarm for its own deadline. When
   * nothing is left the whole storage is deleted, so an idle user costs
   * nothing, and the object is evicted from memory until its next request.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.viewDraft();
    if (draft && draft.updatedAt + DRAFT_TTL_MS > now) {
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
      return;
    }
    this.ctx.storage.kv.delete(DRAFT);
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((t) => t > now - WINDOW_MS);
    // Subscriptions and delivered events (step 15) outlive a draft.
    const hasEvents = this.ctx.storage.kv.get(OWNER) !== undefined || this.ctx.storage.kv.get(SUBSCRIBERS) !== undefined;
    if (recent.length === 0 && !hasEvents) await this.ctx.storage.deleteAll();
  }
}

/**
 * The ONLY way to reach a user's object: named from the verified company and
 * user IDs with the tenant helper, never from tool input. The same user ID in
 * two companies gets two different objects.
 */
export function userStateFor(env: Env, tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
