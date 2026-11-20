# Answer Panel

A BB plugin that adds an **Answer** tab to the side panel of every thread. The tab shows the thread's current answer and updates by itself when the agent rewrites it.

## Answer file

The agent writes its answer to the thread's storage folder (`$BB_THREAD_STORAGE` inside the thread):

- `answer.md`: shown with BB's chat Markdown renderer.
- `answer.html`: shown in a sandboxed frame that can run scripts. Relative links and assets resolve against the storage folder. BB's theme CSS variables (`--foreground`, `--background`, `--border`, `--muted-foreground`, and others) are available, and the frame uses `--background` and `--foreground` by default. Use these variables or translucent colors; hard-coded light colors are unreadable in the dark theme.

When both files exist, the tab shows the one written last. Files larger than 5 MiB are refused.

## Updates

While the tab is open and the window is visible, it asks the server once a second for the file's SHA-256 and reloads only when it changes. An HTML answer reloads its frame, so its scroll position resets.

The plugin does not tell agents to write the answer file. Put that rule in your agent instructions.

## Development

```bash
npm install
npm run typecheck
bb plugin types --check .
bb plugin build .
bb plugin install . --yes
```
