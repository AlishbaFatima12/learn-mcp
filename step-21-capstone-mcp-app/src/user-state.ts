import { DurableObject } from "cloudflare:workers";
import { type EventName, type EventOccurrence, type Subscription, mayHear } from "./events";
import { type Role, type TenantContext, tenantObjectName } from "./tenant";

/**
 * Small, strongly consistent state that doesn't belong in Neon, in ONE
 * Durable Object class with two kinds of object, both named only by the
 * tenant helper from verified IDs, never from tool input:
 *
 * - org:<orgId>:user:<userId>  one user's event subscriptions and the events
 *   delivered to them (for events/poll and list_recent_events), plus the event
 *   IDs already delivered, so a retried queue message is never shown twice.
 * - org:<orgId>  the company's list of subscribed users (so an event finds
 *   every subscriber without a scan) and its audit log (step 16).
 *
 * Why a Durable Object: every request for one name reaches the same object,
 * which handles them one at a time, so a duplicate event can't slip in
 * between a read and a write. Stock levels, purchase orders and every other
 * business record are in Neon, never here.
 */

/** Events kept per user for poll and list_recent_events. */
export const INBOX_SIZE = 100;
/** Event IDs remembered for de-duplication (far more than any retry window holds). */
export const SEEN_SIZE = 1000;
/** Audit entries kept per company (the newest). */
export const AUDIT_KEEP = 5000;

const OWNER = "events:owner";
const SUBS = "events:subscriptions";
const INBOX = "events:inbox";
const SEQ = "events:seq";
const SEEN = "events:seen";
const SUBSCRIBERS = "events:subscribers";
const COMPANY_OWNER = "audit:owner";

/** One audit row: who called which tool, when, and how it ended. Nothing else. */
export interface AuditEntry {
  at: string;
  userId: string;
  role: string;
  /** The OAuth client (its metadata URL or ID), never a token. */
  client: string;
  tool: string;
  /** ok | error | refused | rate_limited | confirm_asked | confirm_refused */
  outcome: string;
  ms: number;
  requestId: string;
}

export interface InboxEntry {
  seq: number;
  event: EventOccurrence;
}

export type PublicSubscription = Omit<Subscription, "delivery"> & { delivery: { mode: "poll" | "webhook"; url?: string } };

export type Receipt = { delivered: true; seq: number; webhooks: Subscription[] } | { delivered: false; reason: "other-company" | "duplicate" | "not-subscribed" };

export class UserState extends DurableObject<Env> {
  // ── Events (step 15), in a USER object ──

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

  /** Removes the subscriptions for this event (the poll one, or the webhook with this URL). Returns how many. */
  unsubscribe(name: EventName, url?: string): number {
    const subs = this.subs();
    const keep = subs.filter((s) => !(s.name === name && (url === undefined ? s.delivery.mode === "poll" : s.delivery.mode === "webhook" && s.delivery.url === url)));
    this.ctx.storage.kv.put(SUBS, keep);
    return subs.length - keep.length;
  }

  /** This user's subscriptions, without webhook secrets. */
  subscriptions(): PublicSubscription[] {
    return this.subs().map((s): PublicSubscription => ({ ...s, delivery: s.delivery.mode === "webhook" ? { mode: "webhook", url: s.delivery.url } : { mode: "poll" } }));
  }

  /**
   * Takes one event for this user. Refuses an event of another company (the
   * envelope re-checked at the last step), ignores an event ID it has already
   * delivered, and drops manager-only subscriptions if the user is no longer
   * a manager. Otherwise keeps the event for poll and returns the webhooks to call.
   */
  receive(orgId: string, event: EventOccurrence, role: Role): Receipt {
    const owner = this.ctx.storage.kv.get<{ orgId: string; userId: string }>(OWNER);
    if (!owner || owner.orgId !== orgId) return { delivered: false, reason: "other-company" };
    const seen = this.ctx.storage.kv.get<string[]>(SEEN) ?? [];
    if (seen.includes(event.eventId)) return { delivered: false, reason: "duplicate" };

    let subs = this.subs();
    const allowed = subs.filter((s) => mayHear(role, s.name));
    if (allowed.length !== subs.length) {
      // Demoted since subscribing: manager-only events stop at once.
      subs = allowed;
      this.ctx.storage.kv.put(SUBS, subs);
    }
    const matching = subs.filter((s) => s.name === event.name);
    if (matching.length === 0) return { delivered: false, reason: "not-subscribed" };

    const seq = (this.ctx.storage.kv.get<number>(SEQ) ?? 0) + 1;
    const inbox = this.ctx.storage.kv.get<InboxEntry[]>(INBOX) ?? [];
    inbox.push({ seq, event });
    this.ctx.storage.kv.put(INBOX, inbox.slice(-INBOX_SIZE));
    this.ctx.storage.kv.put(SEQ, seq);
    this.ctx.storage.kv.put(SEEN, [...seen, event.eventId].slice(-SEEN_SIZE));
    return { delivered: true, seq, webhooks: matching.filter((s) => s.delivery.mode === "webhook") };
  }

  recordDeliveryError(subId: string, error: string): void {
    this.ctx.storage.kv.put(SUBS, this.subs().map((s) => (s.id === subId ? { ...s, lastError: error } : s)));
  }

  /**
   * Events after a cursor position, oldest first, for one event name, at
   * most max. truncated: older events were dropped from the inbox before the
   * client caught up.
   */
  eventsSince(after: number, name: EventName, max: number, notBefore?: string) {
    const inbox = this.ctx.storage.kv.get<InboxEntry[]>(INBOX) ?? [];
    const latestSeq = this.ctx.storage.kv.get<number>(SEQ) ?? 0;
    const matching = inbox.filter((e) => e.seq > after && e.event.name === name && (!notBefore || e.event.timestamp >= notBefore));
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

  // ── COMPANY object (org:<orgId>): subscriber list and audit log ──

  /** This object belongs to one company; a call for another is refused. */
  private companyOwner(orgId: string): void {
    const owner = this.ctx.storage.kv.get<string>(COMPANY_OWNER);
    if (owner === undefined) this.ctx.storage.kv.put(COMPANY_OWNER, orgId);
    else if (owner !== orgId) throw new Error("subscriber or audit entry for another company");
  }

  addSubscriber(orgId: string, userId: string): void {
    this.companyOwner(orgId);
    const list = this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? [];
    if (!list.includes(userId)) this.ctx.storage.kv.put(SUBSCRIBERS, [...list, userId]);
  }
  removeSubscriber(userId: string): void {
    this.ctx.storage.kv.put(SUBSCRIBERS, (this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? []).filter((u) => u !== userId));
  }
  subscribers(): string[] {
    return this.ctx.storage.kv.get<string[]>(SUBSCRIBERS) ?? [];
  }

  // Audit log (step 16): one row per tool call: who, which tool, when, the
  // outcome and how long it took. Never arguments, results, tokens or
  // personal data. Appended to and read only through these two methods.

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
}

/** A user's object: named from the verified company and user IDs with the tenant helper, never from tool input. */
export function userStateFor(env: Env, tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
