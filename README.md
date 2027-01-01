# Answer Panel

A BB plugin that adds an **Answer** tab to the side panel of every thread. The tab shows the thread's current answer and updates by itself when the agent rewrites it.

## Answer file

The agent writes its answer to the thread's storage folder (`$BB_THREAD_STORAGE` inside the thread):

- `answer.md`: shown with BB's chat Markdown renderer.
- `answer.html`: rendered as normal BB page content, not in a frame. The plugin styles plain semantic HTML (headings, lists, tables, code, `<hr>`, links) in BB's theme. The answer's own `<style>` applies only inside the pane, and BB's theme CSS variables (`--foreground`, `--border`, and others) are available. Inline SVG works. Scripts, frames, forms, and event attributes are removed. Relative image paths resolve against the storage folder.

Links in an HTML answer become BB links, with BB's right-click menu:

- `https://…`: BB's URL link.
- `thread:<thread id>`: opens the thread.
- An absolute file path: BB's file link for the file on the thread's machine (Open preview, Open with, Copy file path, and the rest).
- A relative path: BB's file link for the file in the thread's storage folder.
- Local `.html` and `.htm` links (in both `answer.html` and `answer.md`): ordinary left-click opens the served file directly in the external browser via BB's file endpoint, while right-click keeps BB's file menu (including Open preview and Copy file path).
- `#id`: scrolls inside the pane.

Tables in an HTML answer always fit the pane width, and their cell text always wraps; the pane's table rules override the answer's own CSS for width, layout, `white-space`, `min-width`, and word breaking. Words break between letters only when a table cannot fit otherwise. Each column has a drag handle on the right edge of its first-row cell (not on the last column): dragging it moves width between that column and the next one. The pane keeps the widths of a table, by its first-row text, when the agent rewrites the answer, until the tab closes.

Section headings (`<h2>` and `<h3>`) in an HTML answer that have content beneath them are collapsible: clicking a heading or its chevron collapses or expands the content beneath it while keeping the heading (and any `Done` button) visible. Collapse state is kept per thread across live answer rewrites and thread switches during the session.

When both files exist, the tab shows the one written last. Files larger than 5 MiB are refused.

## Done button

In an HTML answer, each `<h3>` topic of the "For you" section (from `<h2>For you</h2>` to the next `<h2>` or `<hr>`) has a Done button. A click hides the topic and shows an Undo bar for 5 seconds. After 5 seconds the server removes the topic directly from `answer.html`: the `<h3>` and everything after it up to the next `<h2>`, `<h3>`, or `<hr>`; also the "For you" heading and one `<hr>` when no topic is left. The server edits the file text in place, so the rest of the file keeps its formatting.

The write checks the SHA-256 that was read and reads again when the agent changed the file at the same time. The plugin sends no message to the agent.

## Artifacts section

In an HTML answer, list items (`<li>`) inside `<h2>Artifacts</h2>` render as compact single-line rows with a file icon and a `×` dismiss button on the right. Clicking `×` hides the row and shows the same 5-second Undo bar with the link label. After 5 seconds the server removes the matching `<li>` in place from `answer.html` (and removes `<h2>Artifacts</h2>` and its adjacent `<hr>` when no item is left). Removal is scoped to `<h2>Artifacts</h2>`, so links to the same file in `Answer` or `For you` remain untouched.

## Answer history

For non-empty HTML answers, the server saves up to the latest 999 full snapshots in the plugin's SQLite database, including the entire `answer.html` content, the capture time, and the first line of the latest user message. It captures updates during active turns, on `thread.idle`, on `thread.failed`, and on reads, keeps every `Answer`, `For you`, `Specs`, and `<style>` revision, skips `Running`-only updates and `Done` clicks, and removes a thread's history when the thread is deleted.

When more than one snapshot exists, a fixed bar at the top of the pane shows `‹`, the current position, `›`, and `All`. Stepping with `‹` and `›` renders the full historical snapshot read-only (including `Specs`, `Answer`, `For you`, `Running`, without `Done` buttons) along with a compact timestamp and prompt preview banner. `All` renders a newest-first feed of past snapshots in the pane's scroll area. Older rows captured before full snapshots show an `Answer only` badge. If a new snapshot arrives while browsing history, the pane keeps your current view and shows a `New answer` button to jump to latest.

## Updates

While the tab is open and the window is visible, the pane refreshes via realtime events and a fallback poll for changes to the answer file's SHA-256. The pane keeps its scroll position when the answer changes.

The plugin does not tell agents to write the answer file. Put that rule in your agent instructions.

## Development

```bash
npm install
npm run typecheck
bb plugin types --check .
bb plugin build .
bb plugin install . --yes
```
