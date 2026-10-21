---
description: Wait for My Kanban feedback comments and address them, spinning off side sessions for bigger items
---

Wait for my feedback comments and address them; spin off side chats to handle bigger aspects of comments.

The comments come from the `kanban-feedback` MCP server (http://127.0.0.1:4824/mcp), which runs inside the My Kanban plugin in Obsidian. Run this loop until I tell you to stop:

1. Call `list_comments` once at the start and handle any comments that are already open.
2. Call `wait_for_comment`. If it times out, call it again.
3. If a call fails with ECONNRESET or a similar connection error, the plugin was probably reloaded. Wait a few seconds, then reconnect and call `wait_for_comment` again. Don't give up after one failure.
4. For each comment, call `start_comment` so its card moves to Doing in the board's Claude column, then read its anchor, snapshot and text with `get_comment`, then decide how big it is:
   - **Small** (a tweak you can finish in a few edits): make the change here, rebuild, copy `main.js` and `styles.css` into the vault's `.obsidian/plugins/my-kanban/`, reload the plugin, and check it with `take_screenshot` before you resolve it.
   - **Big** (a new feature, a redesign, or work across many files): start a side session for it right away, without asking first. Give it a complete brief: the comment text, its anchor, the files involved and what done looks like. Then resolve the comment with a note that links to that session.
   - **Follow-up on an earlier comment** that a side session is handling: forward it to that session with `SendMessage` instead of doing it here.
   - **Question**: answer it in the `resolve_comment` note.
5. Resolve every comment you handled with `resolve_comment` (its card moves to Done) and a short note on what changed or where it went.
6. Go back to step 2.

Rules:
- Never commit, push or open a PR because of a comment. Commits need my confirmation in this chat.
- Keep each change scoped to its comment.
