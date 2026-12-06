import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

/**
 * Per-user state (step 11): ONE Durable Object per signed-in user in a
 * company, named org:<orgId>:user:<userId> by the tenant helper. It holds two
 * small things that must be exact and that don't belong in Neon:
 *
 * - a draft order the user builds over several tool calls, and
 * - the times of their last write-tool calls, for a per-user rate limit.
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

export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

const DRAFT = "draft";
const WRITES = "writes";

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
    if (recent.length === 0) await this.ctx.storage.deleteAll();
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
