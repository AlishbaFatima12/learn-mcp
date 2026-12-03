/**
 * Notes storage in Workers KV, one private notebook per user per company.
 *
 * Why KV and not memory: Cloudflare runs many copies (isolates) of this Worker
 * and may start or stop one at any moment, so a note kept in a variable would
 * be lost. KV is shared by every copy. It is eventually consistent (a new
 * note can take up to about a minute to appear in other regions), which is
 * fine for notes; business data moves to Postgres in step 5.
 *
 * Tenant isolation: every key starts with the company and the user,
 *   org:<orgId>:user:<userId>:note:<noteId>
 * and every read, list and delete builds its key from the *verified* caller
 * (see index.ts), never from tool input. A note ID alone can't reach another
 * user's note, because the lookup always happens inside the caller's prefix.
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

/** Whose notebook this is. Comes only from the verified access token. */
export interface Owner {
  orgId: string;
  userId: string;
}

/** Note IDs are UUIDs; checked before any KV read so a bad ID fails clearly. */
export const NOTE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The key prefix for one user's notes in one company. */
export function notePrefix(owner: Owner): string {
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

/** The notes operations, already scoped to one owner. */
export function noteStore(kv: KVNamespace, owner: Owner) {
  const prefix = notePrefix(owner);

  return {
    async create(input: { title: string; body: string; kind: NoteKind; customer?: string }): Promise<Note> {
      const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
      const summary: NoteSummary = {
        id: note.id,
        title: note.title,
        kind: note.kind,
        customer: note.customer,
        createdAt: note.createdAt,
      };
      await kv.put(prefix + note.id, JSON.stringify(note), { metadata: summary });
      return note;
    },

    async get(id: string): Promise<Note | null> {
      return kv.get<Note>(prefix + id, "json");
    },

    /** Returns one page of summaries plus a cursor for the next page, if any. */
    async list(options: { limit: number; cursor?: string }): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
      const page = await kv.list<NoteSummary>({ prefix, limit: options.limit, cursor: options.cursor });
      const notes = page.keys
        .map((key) => key.metadata)
        .filter((meta): meta is NoteSummary => meta !== undefined);
      return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
    },

    /** Returns false if there was no such note, so the tool can say so. */
    async delete(id: string): Promise<boolean> {
      const existing = await kv.get(prefix + id);
      if (existing === null) return false;
      await kv.delete(prefix + id);
      return true;
    },
  };
}

export type NoteStore = ReturnType<typeof noteStore>;
