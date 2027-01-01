# Outside agents

To let another app control T3 Code, run **Use T3 Code in another app (MCP)** from the command palette. For the reverse direction see [MCP servers and skills](./tools.md).

**Access covers the environment.** A project ID selects a target without restricting access to it. Don't authorize a client that should only see one project.

Enable [T3 Connect](./remote-access.md) for cloud assistants. Copy **MCP URL** in **Settings → Sharing & access** or run `t3 mcp url` on the host. OAuth needs HTTPS or localhost.

## CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

Call `t3_thread_launch` with a `title`, a `message` and either `projectId` or `scratch: true`. Include a unique `clientRequestId` for recovery. Follow up with `t3_thread_wait` or `t3_thread_read`. Outside agents can't be woken automatically.

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** T3 Code.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- For fresh local Codex, Claude, or Antigravity work, pass `family` and `model` inside `t3_thread_launch.modelSelection`, or `driverKind` and `model` inside `delegate_task.target`, to let the server choose the account. Optional model options go in the same object.
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread settle "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- Use `--family` with `codex`, `claudeAgent`, or `antigravity` and pass `--model <slug>` to choose an account automatically. You can combine this with `--worktree <base-branch>`. The older `--account-routing auto --provider <id> --model <slug>` form uses the provider ID as a family hint.
- Use `t3 routing status codex` to read the policy revision and `t3 routing preview codex . <slug>` to see the account the policy would choose for that project and model. The `burn`, `phases`, `exclude`, `off`, and `rearm` commands require the current `--expected-revision` from status.
  Baseline Auto prioritizes eligible accounts whose weekly quota resets within 24 hours, starting with the earliest reset. For Claude, only weekly windows resetting within 24 hours can use their reserve. The five-hour session and other weekly limits still apply.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when a person has to act: the thread is waiting for user input, or its queue is held and the message has not started. Add `--json` for structured output including the thread ID. A held message reports `"status":"held"` with `hold.reason` and `hold.heldAt`.
- A message sent from the CLI counts as automated, because an agent's shell can run the same command. If it stays held, the server cancels it after 24 hours by default. Choose **Resume** in the thread before then, or send from the app, where your messages never expire.
- `configure` changes the next turn's model. Wait for idle before switching providers.
- `send` answers a pending question. Use `--fresh` for a new session after answering. Literal `/clear` here sends text.
- Use `t3 thread unsettle` or send a message to reopen.
