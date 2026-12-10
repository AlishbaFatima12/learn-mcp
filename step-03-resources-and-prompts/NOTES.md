# Step 03: Resources and Prompts: My Notes

**Live MCP URL:** https://learn-mcp-step-03.alishbafatima25.workers.dev/mcp

The Step 02 notes server, now offering the same notes **three ways**:
- four **tools** (unchanged);
- every note as a **resource** at `note://{id}`;
- one **prompt**, `summarize_notes`, with an optional `tag`.

Deployed 1 Dec 2026. Checked live: `resources/list` shows the notes, `resources/read` returns a note as markdown, and `prompts/get` builds the prompt for `tag: "call"`.

It has its own KV namespace, `learn-mcp-step-03-notes`. At first it shared step 2's `NOTES` namespace; on 4 December I gave it its own (each step must have its own resources) and copied the two notes across, so they still appear here as resources.

## The three MCP primitives, and who controls each

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| **Tool** | **The model**, in the middle of a conversation | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | **The app or the user**, who attaches it as context (like attaching a file) | `note://{id}`: each note's full text as `text/markdown` |
| **Prompt** | **The user**, who picks it from a menu to start a task | `summarize_notes` (`tag` optional: call, meeting, email, task, other) |

## What I built

- **Resource template** `note://{id}`:
  - Its `list` callback powers `resources/list`. It shows up to 50 notes with title and description, so a client can show a picker.
  - Its read callback powers `resources/read`. It returns a markdown header plus the note text.
  - An unknown or malformed id raises `ResourceNotFoundError`, which is the protocol's own "not found" error, not a crash.
- **Prompt** `summarize_notes`:
  - Its message tells the model to page through `list_notes`, filter by kind, read notes with `get_note` or the attached `note://` resource, group the summary by customer with dated follow-ups, and treat note text as data, not instructions.
  - The `tag` argument has **completion**: typing `m` suggests `meeting`.
- **List-changed notification:** `create_note` and `delete_note` call `notify.resourcesChanged()`, so clients that listen learn that the list of `note://` resources changed.

**Bug I hit:** completion returned "Method not found" until I moved `completable()` **inside** `.optional()`. The SDK unwraps `.optional()` first and only then looks for the completion callback, so it never saw a completable on the outside.

## Why the notification only reaches clients with an open `subscriptions/listen` stream, and why that's fine

- **No sessions to push to.** The server is stateless: the 2026-07-28 spec removed sessions, so there is no list of "connected clients" to push to.
- **How a client listens.** A client that wants change notifications opens a long-lived `subscriptions/listen` request. The handler keeps that stream open and, when `notify.resourcesChanged()` is called, writes the notification into every open stream **on the same handler**: the same Worker isolate.
- **The limit.** A note created through a different isolate (another Cloudflare location, or after a restart) notifies only the listeners on *that* isolate. To reach everyone you'd need a shared fan-out (a Durable Object, step 11, or the Events extension, step 15).
- **Why it's fine here.** The notification is only a hint ("your list may be stale"), never the data itself. A client that misses it still gets the right answer the next time it calls `resources/list`, and today's Claude and ChatGPT re-list resources when you open the picker anyway.

## Why MCP prompts are rarely used today, and how a skill (step 10) differs

| | MCP prompt (`summarize_notes`) | Skill served over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The **user**, by finding it in a menu | The **model**, when the task matches the skill's description, or the user by name |
| **When it loads** | Once, at the start, as a fixed message template | When needed: the short description is always visible, and the full instructions (and any files) load only when used |
| **What it can hold** | A few messages built from arguments | Instructions, examples, reference files and scripts: a whole procedure |
| **Across clients** | Prompt menus differ by client and many don't show them (ChatGPT has no prompt picker) | Works wherever the model can read the skill, with no special UI needed |

So prompts stay in the spec, and I built one to learn the primitive. But reusable procedures belong in skills, which the model can find by itself.

## Tool, resource or prompt? A review of every feature

| Feature | Is | Why | Move it? |
| --- | --- | --- | --- |
| List notes | Tool | The model needs it mid-conversation ("what notes do I have?") | Stays. It's also mirrored by `resources/list` for pickers |
| Read one note | Tool **and** resource | The model fetches it itself (tool); a user can attach it as context (resource) | Keep both: the same data with a different controller |
| Create note | Tool | It changes data, and only tools may do that | Stays a tool, never a resource |
| Delete note | Tool (`destructiveHint`) | It changes data permanently | Stays. Step 16 adds a server-side confirmation |
| Summarize notes | Prompt | A user-started procedure | **Should become a skill in step 10**, so the model can use it without a menu and it works in ChatGPT too |

## How to test in each client

- **claude.ai / Claude Desktop:**
  1. Add a connector: name `learn-mcp-step-03`, the URL above.
  2. **Resource:** in a chat, click **+**, choose the connector and pick a note to attach it. Ask "What does this note say?". Claude answers from the attached text without calling a tool.
  3. **Prompt:** click **+**, choose the connector and pick **Summarize my account notes**. Optionally choose `call`, then send it.
- **ChatGPT** (custom MCP server plugin): ChatGPT uses **tools only**. It doesn't show MCP resources or prompts yet, so ask "Summarize my account notes" and it will call `list_notes` and `get_note`.
- **MCP Inspector** (for any client that doesn't show resources or prompts):
  1. Run `npx @modelcontextprotocol/inspector@latest`.
  2. Choose transport **Streamable HTTP** and paste the URL, then **Connect**.
  3. Open the **Resources** tab: List Templates, List Resources, then click one to read it.
  4. Open the **Prompts** tab: List Prompts, choose `summarize_notes`, then fill `tag` (completion suggests values) and **Get Prompt**.

## Run, test, deploy

```powershell
cd step-03-resources-and-prompts
npm install
npm run typecheck
npm test            # 9 tests: the 5 from step 02 plus resources list/read, not-found, prompt list/get, tag completion
npm run deploy
```

## Known limits

- Still no sign-in: anyone with the URL shares one notebook (fixed in step 04).
- `resources/list` shows the first 50 notes only; `list_notes` pages through all of them.

## Reflection

- **What I learned:** MCP has three primitives, each controlled by someone different: tools by the model, resources by the app, and prompts by the user.
- **What was hard, and how I got past it:** In step 3, I found it difficult to connect companies: every user still shared the same notes. I got past it by writing it down as a known limit, because step 4 adds sign-in and companies so each company's notes stay separate.
- **What I will learn next on my own:** Next I will learn sign-in with Better Auth, and companies (tenants) with roles (step 4).

## Checklist

- [x] Code in `step-03-resources-and-prompts/`, type-check and 9 tests pass
- [x] No secrets committed
- [x] Deployed; live URL at the top
- [x] Works in Claude: `claude.png` (a note attached as a resource and answered from it), `claude-prompt-form.png` and `claude-prompt.png` (the `summarize_notes` prompt with `tag = call`)
- [x] Works in ChatGPT: `chatgpt.png` (tools only: it called `list_notes` and `get_note`, grouped the call notes by customer with the Friday follow-up, and noticed the duplicate note without deleting it)
- [ ] Committed, tagged `step-03-done`, pushed
- [ ] Form updated to Step 03
