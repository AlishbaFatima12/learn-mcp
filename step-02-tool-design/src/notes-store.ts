/**
 * Notes storage in Workers KV.
 *
 * Why KV and not memory: Cloudflare runs many copies (isolates) of this Worker
 * and may start or stop one at any moment. A note kept in a variable would
 * exist only in the copy that created it, so the next call, answered by
 * another copy, would not find it. KV is shared by every copy.
 *
 * KV is eventually consistent: a new note can take up to about a minute to
 * appear in other regions. That is fine for notes; business data moves to
 * Postgres in step 5.
 */

export const NOTE_KINDS = ["call", "meeting", "email", "task", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export interface Note {
  id: string;
  title: string;
  body: string;
  kind: NoteKind;
  customer?: string;
  createdAt: string;
}

/** Stored as KV metadata, so list_notes can show titles without reading every note. */
export interface NoteSummary {
  id: string;
  title: string;
  kind: NoteKind;
  customer?: string;
  createdAt: string;
}

// Step 02 has no sign-in yet, so every caller shares one notebook. Step 04
// adds users, and the key gains the user (later the company) as a prefix.
const PREFIX = "note:";

/** Note IDs are UUIDs; checked before any KV read so a bad ID fails clearly. */
export const NOTE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function createNote(
  kv: KVNamespace,
  input: { title: string; body: string; kind: NoteKind; customer?: string },
): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
  const summary: NoteSummary = {
    id: note.id,
    title: note.title,
    kind: note.kind,
    customer: note.customer,
    createdAt: note.createdAt,
  };
  await kv.put(PREFIX + note.id, JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return kv.get<Note>(PREFIX + id, "json");
}

/** Returns one page of summaries plus a cursor for the next page, if any. */
export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await kv.list<NoteSummary>({ prefix: PREFIX, limit: options.limit, cursor: options.cursor });
  const notes = page.keys
    .map((key) => key.metadata)
    .filter((meta): meta is NoteSummary => meta !== undefined);
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}

/** Returns false if there was no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const existing = await kv.get(PREFIX + id);
  if (existing === null) return false;
  await kv.delete(PREFIX + id);
  return true;
}
