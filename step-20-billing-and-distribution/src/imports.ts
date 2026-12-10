import type { Client } from "pg";
import { z } from "zod";
import { withTenantDb } from "./db";
import { OrderInputError, createOrder } from "./orders";
import { type Role, type TenantContext, type TenantEnvelope, parseEnvelope, resolveTenant, tenantEnvelope, tenantRoute } from "./tenant";
import { logError } from "./security";
import { withSpan } from "./observability";
import { type PlanId, planDroppedReason } from "./billing";

/**
 * Bulk order imports (step 12): the producer (bulk_import_orders) and the
 * queue consumer, in the same Worker that serves /mcp.
 *
 * The tool checks the CSV's header and size, records the import in Neon,
 * puts the rows on the order-imports queue in batches of 50 and answers at
 * once with an import ID. The Worker's queue() handler then writes each batch
 * in the background:
 *
 * - Every message carries the tenant envelope (orgId, userId, requestId) from
 *   the request that started the import. The company never comes from the file.
 * - Before writing, the consumer re-checks in D1 that the user is STILL a
 *   member of that company with a role that may import (an admin). If not,
 *   the import stops: it is marked refused with a reason, and no more orders
 *   are written.
 * - Delivery is at least once, so writes are idempotent: each CSV line is
 *   recorded once in import_rows (keyed by company, import and line) in the
 *   same transaction as its order, and a repeated batch skips lines already
 *   handled. orders.(import_id, import_line) is unique as a second guard.
 * - A message that keeps failing goes to the dead-letter queue, whose
 *   consumer marks its lines failed, so every import finishes.
 */

/** The columns a CSV must have, in any order, and the order the messages use. */
export const IMPORT_COLUMNS = ["customer_email", "order_date", "product", "quantity"] as const;
/** The CSV travels as text through the model's context, so it stays small. */
export const MAX_IMPORT_ROWS = 1000;
export const MAX_IMPORT_CHARS = 100_000;
/** Rows per queue message: one database transaction each. */
export const BATCH_ROWS = 50;
/** Messages per sendBatch call (Queues allows 100 messages and 256 KB per call). */
const SEND_CHUNK = 20;
const MAX_CELL = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only company admins may import orders; re-checked for every batch. */
export const mayImport = (role: Role) => role === "admin";

/** A mistake in the CSV as a whole (header, size) that the user can fix. */
export class ImportInputError extends Error {}

/** One CSV line on its way to the consumer: its line number in the file and its cells in IMPORT_COLUMNS order. */
export interface ImportLine {
  line: number;
  cells: string[];
  /** Set when the line couldn't even be split into the four values. */
  problem?: string;
}

export interface ImportMessage {
  kind: "order-import";
  tenant: TenantEnvelope;
  importId: string;
  batch: number;
  rows: ImportLine[];
  /** Step 20: the plan the import was started (and paid) under. Missing = before step 20. */
  plan?: PlanId;
}

// ── The CSV ──

/** Splits one CSV line into trimmed values, with "quoted, values" and "" for a quote; null if a quote is left open. */
function splitCsvLine(line: string): string[] | null {
  const values: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        current += c;
      }
    } else if (c === '"' && current.trim() === "") {
      quoted = true;
      current = "";
    } else if (c === ",") {
      values.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  if (quoted) return null;
  values.push(current);
  return values.map((v) => v.trim());
}

/** Text from the file, made safe to show: no control characters, one line, at most `max` characters. */
const clean = (text: string, max = 200) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);

/**
 * Checks the CSV as a whole (size, header, at least one row) and splits it
 * into lines. Each line's values are checked later, by the consumer, so one
 * bad line fails alone instead of the whole file.
 */
export function parseImportCsv(text: string): ImportLine[] {
  if (text.length > MAX_IMPORT_CHARS) {
    throw new ImportInputError(
      `The CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${MAX_IMPORT_CHARS.toLocaleString("en-US")} (about ${MAX_IMPORT_ROWS} rows). Split it into smaller files and import each one.`,
    );
  }
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "")?.map((h) => h.toLowerCase()) ?? [];
  const expected = [...IMPORT_COLUMNS].sort().join(",");
  if (header.length !== IMPORT_COLUMNS.length || [...header].sort().join(",") !== expected) {
    throw new ImportInputError(
      `The first line must be the header ${IMPORT_COLUMNS.join(",")} (columns in any order, nothing else). It was: "${clean(lines[0] ?? "", 120)}". One row per order line: the customer's email as stored, the order date (YYYY-MM-DD), the exact product name and a whole quantity.`,
    );
  }
  const position = IMPORT_COLUMNS.map((column) => header.indexOf(column));

  const rows: ImportLine[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "") continue; // blank lines, such as the last one, are skipped
    const line = i + 1; // the line number a spreadsheet shows (the header is line 1)
    const values = splitCsvLine(lines[i]!);
    if (!values) rows.push({ line, cells: [], problem: 'A quote (") is left open. Put each row on one line and close every quote.' });
    else if (values.length !== IMPORT_COLUMNS.length) {
      rows.push({ line, cells: [], problem: `Has ${values.length} values; expected ${IMPORT_COLUMNS.length} (${IMPORT_COLUMNS.join(", ")}).` });
    } else if (values.some((v) => v.length > MAX_CELL)) {
      rows.push({ line, cells: [], problem: `A value is longer than ${MAX_CELL} characters.` });
    } else rows.push({ line, cells: position.map((p) => values[p]!) });
  }
  if (rows.length === 0) throw new ImportInputError("The CSV has a header but no rows to import.");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(`The CSV has ${rows.length} rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it and import each part.`);
  }
  return rows;
}

const isRealDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** One line's values, checked in the consumer. The first failed check is the line's reason. */
const RowSchema = z.object({
  customer_email: z.string().email("customer_email isn't a valid email address.").max(200),
  order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "order_date must look like 2026-11-01.").refine(isRealDate, "order_date isn't a real date."),
  product: z.string().min(1, "product is empty.").max(100, "product is longer than 100 characters."),
  quantity: z
    .string()
    .regex(/^\d{1,5}$/, "quantity must be a whole number from 1 to 10000.")
    .transform(Number)
    .refine((n) => n >= 1 && n <= 10_000, "quantity must be a whole number from 1 to 10000."),
});

function checkRow(row: ImportLine): { ok: true; value: z.infer<typeof RowSchema> } | { ok: false; reason: string } {
  if (row.problem) return { ok: false, reason: row.problem };
  const parsed = RowSchema.safeParse(Object.fromEntries(IMPORT_COLUMNS.map((c, i) => [c, row.cells[i] ?? ""])));
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: parsed.error.issues[0]?.message ?? "This row isn't valid." };
}

// ── The producer: bulk_import_orders ──

export interface StartedImport {
  importId: string;
  totalRows: number;
  batches: number;
  /** Rows that couldn't be put on the queue (already marked failed). Normally 0. */
  notQueued: number;
}

const ImportMessageSchema = z.object({
  kind: z.literal("order-import"),
  tenant: z.unknown(),
  importId: z.string().regex(UUID),
  batch: z.number().int().min(1),
  rows: z
    .array(z.object({ line: z.number().int().min(2), cells: z.array(z.string().max(MAX_CELL)).max(IMPORT_COLUMNS.length), problem: z.string().max(300).optional() }))
    .min(1)
    .max(BATCH_ROWS),
  plan: z.enum(["free", "pro", "team"]).optional(),
});

/** Reads a message back from the queue (untrusted storage), or throws. */
export function parseImportMessage(body: unknown): ImportMessage {
  const message = ImportMessageSchema.parse(body);
  return { ...message, tenant: parseEnvelope(message.tenant) };
}

/**
 * Records the import, then sends its batches. The import row exists before
 * any message can arrive, so the consumer always finds it. If sending fails
 * part-way, the rows that weren't queued are marked failed at once, so the
 * import still finishes and says which lines to send again.
 */
export async function startImport(env: Env, tenant: TenantContext, csv: string, plan?: PlanId): Promise<StartedImport> {
  const rows = parseImportCsv(csv);
  const importId = crypto.randomUUID();
  const batches: ImportLine[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_ROWS) batches.push(rows.slice(i, i + BATCH_ROWS));

  await withTenantDb(
    env,
    tenant,
    (db) =>
      db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, batch_count) VALUES ($1, $2, $3, $4, $5)", [
        tenant.orgId,
        importId,
        tenant.userId,
        rows.length,
        batches.length,
      ]),
    { write: true },
  );

  const envelope = tenantEnvelope(tenant);
  const messages = batches.map((batch, i) => ({
    body: { kind: "order-import", tenant: envelope, importId, batch: i + 1, rows: batch, plan } satisfies ImportMessage,
    contentType: "json" as const,
  }));
  let sent = 0;
  try {
    for (let i = 0; i < messages.length; i += SEND_CHUNK) {
      const chunk = messages.slice(i, i + SEND_CHUNK);
      await withSpan("queue.send order-imports", { "queue.binding": "ORDER_IMPORTS", "queue.messages": chunk.length, "tenant.org_id": tenant.orgId }, () => env.ORDER_IMPORTS.sendBatch(chunk));
      sent += chunk.length;
    }
  } catch (error) {
    logError("import queue send failed", { orgId: tenant.orgId, requestId: tenant.requestId, importId, sent, error: errorText(error) });
    const unsent = batches.slice(sent).flat().map((r) => r.line);
    await withTenantDb(
      env,
      tenant,
      async (db) => {
        await recordLines(db, tenant.orgId, importId, unsent, "failed", "Couldn't be queued for import (the queue didn't answer). Import these lines again.");
        await finishIfComplete(db, tenant.orgId, importId);
      },
      { write: true },
    );
    return { importId, totalRows: rows.length, batches: batches.length, notQueued: unsent.length };
  }
  return { importId, totalRows: rows.length, batches: batches.length, notQueued: 0 };
}

// ── The consumer ──

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Records lines that weren't imported. A line already recorded keeps its first outcome. */
async function recordLines(db: Client, orgId: string, importId: string, lines: number[], outcome: "failed" | "refused", reason: string) {
  if (lines.length === 0) return;
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, line, outcome, reason)
     SELECT $1, $2, line, $4, $5 FROM unnest($3::int[]) AS line
     ON CONFLICT (org_id, import_id, line) DO NOTHING`,
    [orgId, importId, lines, outcome, clean(reason, 300)],
  );
}

/** Marks a running import done once every line has an outcome. */
async function finishIfComplete(db: Client, orgId: string, importId: string) {
  await db.query(
    `UPDATE imports i SET status = 'done', finished_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2 AND i.status = 'running'
       AND (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows`,
    [orgId, importId],
  );
}

/** The import this message belongs to, if it is this company's and was started by the envelope's user. */
async function findImport(db: Client, message: ImportMessage) {
  const { rows } = await db.query("SELECT status, started_by, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [
    message.tenant.orgId,
    message.importId,
  ]);
  const head = rows[0] as { status: string; started_by: string; refused_reason: string | null } | undefined;
  return head && head.started_by === message.tenant.userId ? head : null;
}

export type BatchOutcome = "imported" | "refused" | "not-found";

/**
 * Writes one batch for its company, after re-checking the user's right to
 * import. One transaction: either every line of the batch gets its outcome
 * (an order, or a reason), or nothing is written and the message is retried.
 */
export async function runImportBatch(env: Env, message: ImportMessage): Promise<BatchOutcome> {
  const { orgId, userId, requestId } = message.tenant;
  const lines = message.rows.map((r) => r.line);

  // Authority at run time: membership and role NOW, from D1, not when the import began.
  const resolved = await resolveTenant(env.DB, { sub: userId, org_id: orgId }, requestId);
  // Step 20: and the company's plan NOW: a cancellation since the import was
  // queued stops it here, at its next batch, instead of finishing on a plan
  // the company no longer has.
  const refusal = !resolved.ok
    ? "The person who started this import is no longer a member of the company, so the remaining rows were not imported."
    : !mayImport(resolved.tenant.role)
      ? "The person who started this import is no longer a company admin, so the remaining rows were not imported."
      : await planDroppedReason(env, orgId, message.plan);

  if (refusal || !resolved.ok) {
    // Only bookkeeping for the company's own import: no order is written.
    const route: TenantContext = { orgId, userId, requestId, role: "member", ...(await tenantRoute(env.DB, orgId)) };
    return withTenantDb(
      env,
      route,
      async (db) => {
        if (!(await findImport(db, message))) return "not-found" as const;
        const reason = refusal ?? "Refused.";
        await db.query(
          "UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2 AND status = 'running'",
          [orgId, message.importId, reason],
        );
        await recordLines(db, orgId, message.importId, lines, "refused", reason);
        return "refused" as const;
      },
      { write: true },
    );
  }

  const tenant = resolved.tenant;
  return withTenantDb(
    env,
    tenant,
    async (db) => {
      // One batch per company at a time (create_order takes the same lock for
      // order numbers), so the "already handled?" check below can't race a
      // second delivery of the same batch.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [orgId]);
      const head = await findImport(db, message);
      if (!head) return "not-found" as const;
      if (head.status === "refused") {
        await recordLines(db, orgId, message.importId, lines, "refused", head.refused_reason ?? "The import was stopped.");
        return "refused" as const;
      }
      const handled = new Set(
        (await db.query("SELECT line FROM import_rows WHERE org_id = $1 AND import_id = $2 AND line = ANY($3::int[])", [orgId, message.importId, lines])).rows.map(
          (r) => r.line as number,
        ),
      );
      for (const row of message.rows) {
        if (handled.has(row.line)) continue; // a repeated delivery: this line already has its outcome
        const check = checkRow(row);
        if (!check.ok) {
          await recordLines(db, orgId, message.importId, [row.line], "failed", check.reason);
          continue;
        }
        // A savepoint per line: a line the catalog rejects fails alone.
        await db.query("SAVEPOINT import_line");
        try {
          const order = await createOrder(db, orgId, {
            customerEmail: check.value.customer_email,
            orderDate: check.value.order_date,
            items: [{ product: check.value.product, quantity: check.value.quantity }],
            importRow: { importId: message.importId, line: row.line },
          });
          await db.query("RELEASE SAVEPOINT import_line");
          await db.query("INSERT INTO import_rows (org_id, import_id, line, outcome, order_number) VALUES ($1, $2, $3, 'done', $4)", [
            orgId,
            message.importId,
            row.line,
            order.orderNumber,
          ]);
        } catch (error) {
          await db.query("ROLLBACK TO SAVEPOINT import_line");
          // Anything but a fixable input mistake (a database error) retries the whole batch.
          if (!(error instanceof OrderInputError)) throw error;
          // Only the first sentence: the rest lists the catalog, too long to keep per line.
          await recordLines(db, orgId, message.importId, [row.line], "failed", error.message.split(/(?<=\.)\s/)[0]!);
        }
      }
      await finishIfComplete(db, orgId, message.importId);
      return "imported" as const;
    },
    { write: true },
  );
}

/**
 * A message that ran out of retries: mark its lines failed, so the import
 * finishes instead of waiting forever. Writes no order, so it needs no
 * membership, only the company's route; lines already handled keep their outcome.
 */
export async function deadLetterBatch(env: Env, message: ImportMessage, attempts: number): Promise<BatchOutcome> {
  const { orgId, userId, requestId } = message.tenant;
  const route: TenantContext = { orgId, userId, requestId, role: "member", ...(await tenantRoute(env.DB, orgId)) };
  return withTenantDb(
    env,
    route,
    async (db) => {
      if (!(await findImport(db, message))) return "not-found" as const;
      const reason = "Not imported: this batch kept failing (the database didn't answer) and ran out of retries. Import these lines again.";
      await recordLines(db, orgId, message.importId, message.rows.map((r) => r.line), "failed", reason);
      await finishIfComplete(db, orgId, message.importId);
      logError("import batch dead-lettered", { orgId, requestId, importId: message.importId, batch: message.batch, attempts });
      return "imported" as const;
    },
    { write: true },
  );
}

/**
 * The Worker's queue() handler, for both queues. Each message is acked or
 * retried on its own:
 * - not a valid import message, or not this company's import: ack and log
 *   (retrying can't fix it);
 * - refused, or lines that failed their checks: ack (recorded in Neon);
 * - anything else (Neon or Hyperdrive down, a timeout): retry with a growing
 *   delay; after max_retries the message goes to the dead-letter queue.
 */
export async function handleImportQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  // The dead-letter queue is named after the main queue plus "-dlq" (wrangler.jsonc).
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    let parsed: ImportMessage;
    try {
      parsed = parseImportMessage(message.body);
    } catch (error) {
      logError("import message dropped: not a valid import message", { queue: batch.queue, id: message.id, error: errorText(error) });
      message.ack();
      continue;
    }
    const log = { orgId: parsed.tenant.orgId, requestId: parsed.tenant.requestId, importId: parsed.importId, batch: parsed.batch };
    try {
      const outcome = deadLetters ? await deadLetterBatch(env, parsed, message.attempts) : await runImportBatch(env, parsed);
      if (outcome === "not-found") logError("import message dropped: no such import for this company and user", log);
      message.ack();
    } catch (error) {
      logError("import batch failed, will retry", { ...log, queue: batch.queue, attempts: message.attempts, error: errorText(error) });
      message.retry({ delaySeconds: Math.min(60, 10 * message.attempts) });
    }
  }
}

// ── get_import_status ──

/** How many failed lines are listed one by one; past that, they are summarised by reason. */
export const FAILURES_LISTED = 20;

/** One import of this user in this company (the newest if no ID is given), or null. */
export async function importStatus(db: Client, orgId: string, userId: string, importId?: string) {
  const { rows } = await db.query(
    `SELECT import_id, status, total_rows, refused_reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
            to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
     FROM imports
     WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
     ORDER BY created_at DESC LIMIT 1`,
    [orgId, userId, importId ?? null],
  );
  const head = rows[0] as
    | { import_id: string; status: "running" | "done" | "refused"; total_rows: number; refused_reason: string | null; started_at: string; finished_at: string | null }
    | undefined;
  if (!head) return null;
  const counts = Object.fromEntries(
    (
      await db.query("SELECT outcome, count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2 GROUP BY outcome", [orgId, head.import_id])
    ).rows.map((r) => [r.outcome as string, r.n as number]),
  );
  const done = counts.done ?? 0;
  const failed = counts.failed ?? 0;
  const refused = counts.refused ?? 0;
  const failures = (
    await db.query(
      "SELECT line, outcome, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND outcome <> 'done' ORDER BY line LIMIT $3",
      [orgId, head.import_id, FAILURES_LISTED],
    )
  ).rows as { line: number; outcome: string; reason: string }[];
  const notImported = failed + refused;
  const summary =
    notImported > FAILURES_LISTED
      ? ((
          await db.query(
            `SELECT reason, count(*)::int AS lines, min(line) AS "firstLine" FROM import_rows
             WHERE org_id = $1 AND import_id = $2 AND outcome <> 'done' GROUP BY reason ORDER BY lines DESC, reason LIMIT 10`,
            [orgId, head.import_id],
          )
        ).rows as { reason: string; lines: number; firstLine: number }[])
      : undefined;
  return {
    importId: head.import_id,
    status: head.status,
    finished: head.status !== "running",
    totalRows: head.total_rows,
    rowsDone: done,
    rowsFailed: failed,
    rowsRefused: refused,
    rowsPending: Math.max(0, head.total_rows - done - failed - refused),
    refusedReason: head.refused_reason,
    startedAt: head.started_at,
    finishedAt: head.finished_at,
    failures,
    moreFailures: Math.max(0, notImported - failures.length),
    ...(summary ? { failureSummary: summary } : {}),
  };
}
