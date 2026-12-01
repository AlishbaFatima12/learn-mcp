# Bad tool vs good tools: why design decides whether the model calls it right

The model never reads my code. It picks a tool, and fills in its arguments, only from the **name, description, input schema and annotations**. So those four things *are* the interface. This compares the deliberately bad [`src/bad-design/notes-bad.ts`](src/bad-design/notes-bad.ts) (never deployed) with the four tools in [`src/server.ts`](src/server.ts).

| | Bad: one `notes` tool | Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | `notes`: says *what about*, not *what it does* | One verb + noun per job, so "save this" maps straight to `create_note` |
| **Description** | None. The model guesses `action` values ("add"? "create"? "new"?) | Says what it does, **when to use it**, and what to call next ("find the id with list_notes") |
| **Granularity** | Four jobs behind a string switch, so one wrong word does the wrong job | One job per tool. The host can allow reads freely and ask before the delete |
| **Schema** | `action: string`, `data: any`. Any call is "valid", so mistakes reach the code | Required fields, length limits (title ≤ 120, body ≤ 2,000), a `kind` **enum**, and a UUID pattern for ids. Bad calls fail *before* touching KV |
| **Annotations** | None. A permanent delete looks the same as a read | `readOnlyHint` on reads; `destructiveHint` on `delete_note`, so Claude and ChatGPT ask the user first |
| **Errors** | `throw new Error("not found")`: an opaque failure with no next step | `isError: true` plus a next step: "No note has id …. Call list_notes to see the notes that exist." |
| **Output** | Raw JSON as text, unpaged | A short text summary **plus** `structuredContent`; `list_notes` is paged with a cursor |
| **Untrusted text** | Returns note text as if it were the server talking | Note text is wrapped and labelled as user data, not instructions (book 17.7: a note saying "ignore your rules" stays just a note) |
| **IDs** | `Date.now()`: two notes in the same millisecond overwrite each other | `crypto.randomUUID()`: no collisions (the test creates 20 at once) |

## How Claude and ChatGPT use the annotations

- **`readOnlyHint: true`** (`list_notes`, `get_note`): the host can run these with lighter approval, because they change nothing.
- **`destructiveHint: true`** (`delete_note`): the host treats it as risky and asks the user to confirm, and the description adds "only when the user clearly asks".
- **`idempotentHint`**: true for `delete_note`, because deleting twice has the same effect. False for `create_note`, because every call adds another note, hence "don't call it twice for the same thing".
- **`openWorldHint: false`**: these tools touch only my own KV store, not the outside world.

Annotations are **hints, not security**. A host may ignore them. Real protection (sign-in, per-user data, confirmations the server enforces) comes in steps 4, 7 and 16.

## Five prompts to check tool selection

| # | Prompt | Expected tool |
| --- | --- | --- |
| 1 | "Note that I called Ali at Karachi Foods; he wants a price list on Friday." | `create_note` (kind `call`, customer `Karachi Foods`) |
| 2 | "What notes do I have?" | `list_notes` |
| 3 | "Show me the full Karachi Foods note." | `list_notes` → `get_note` |
| 4 | "Delete the Karachi Foods note." | `list_notes` → `delete_note`, with a confirmation first |
| 5 | "Read note abc123." | `get_note` returns the recoverable error, and the model offers `list_notes` |
