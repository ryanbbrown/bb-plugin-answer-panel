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
- `#id`: scrolls inside the pane.

When both files exist, the tab shows the one written last. Files larger than 5 MiB are refused.

## Done button

In an HTML answer, each `<h3>` topic of the "For you" section (from `<h2>For you</h2>` to the next `<h2>` or `<hr>`) has a Done button. A click hides the topic and shows an Undo bar for 5 seconds. After 5 seconds the server removes the topic from `answer.html` (the `<h3>` and everything after it up to the next `<h2>`, `<h3>`, or `<hr>`; also the "For you" heading and one `<hr>` when no topic is left), and queues this message to the thread:

`[Answer pane] Ryan marked the topic "<heading>" as done and removed it from the pane. Do not add it back.`

The server edits the file text in place, so the rest of the file keeps its formatting. When the topic is no longer in the file, it sends the message and does not write.

## Updates

While the tab is open and the window is visible, it asks the server once a second for the file's SHA-256 and reloads only when it changes. The pane keeps its scroll position when the answer changes.

The plugin does not tell agents to write the answer file. Put that rule in your agent instructions.

## Development

```bash
npm install
npm run typecheck
bb plugin types --check .
bb plugin build .
bb plugin install . --yes
```
