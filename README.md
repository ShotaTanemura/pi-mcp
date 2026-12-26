# pi-mcp

A local MCP server that lets an orchestrator agent delegate tasks to Pi coding agent workers. It speaks MCP over stdio and runs one server per MCP client.

Each worker is an addressable Pi session in a configured workspace root. The orchestrator can start work, read concise status, steer a running worker, answer extension dialogs, follow up after a worker yields, stop a turn, and close the worker.

## Requirements

- Node.js 22.19 or newer.
- The `pi` CLI on `PATH`, or pass its path with `--pi`.
- Pi credentials and settings for the account that runs the server.

Build the package before use:

```sh
bun install
bun run build
```

## MCP configuration

Start the server with a workspace root and the Pi extensions the workers should load.

```json
{
  "mcpServers": {
    "pi": {
      "command": "node",
      "args": [
        "/path/to/pi-mcp/dist/main.js",
        "--root",
        "/path/to/project",
        "--extension",
        "/home/shota/shota/workspace/me-stack",
        "--exclusive-extensions",
        "--rpc-dialogs"
      ]
    }
  }
}
```

`--exclusive-extensions` passes `--no-extensions` to Pi and loads only the listed extension paths. Use it when the local me-stack checkout should replace an installed me-stack package. Do not load me-stack and pi-extensions as separate extensions. Me-stack already registers pi-claude-compat, so loading both registers the compatibility tools twice.

`--rpc-dialogs` passes Pi's `--rpc-dialogs` flag to workers. Enable it when the loaded extension supports RPC plan approval, such as a me-stack checkout that supports RPC plan approval. Without the flag, plan approval reports unavailable instead of opening a dialog.

### Options

- `--root <path>` is required. It is the workspace root for every task.
- `--max-workers <n>` sets the maximum live workers, including idle ones. The default is 4.
- `--pi <executable>` sets the Pi executable. The default is `pi`.
- `--extension <path>` adds a Pi extension path. It is repeatable. Use `builtin:<name>` to pass a builtin extension name through unresolved.
- `--exclusive-extensions` loads only the explicit extension paths.
- `--rpc-dialogs` passes `--rpc-dialogs` to Pi.

## Tools

- `start_task({ prompt, cwd? })` starts a worker and returns its status. `prompt` is passed verbatim. `cwd` resolves inside the workspace root.
- `get_task({ taskId, waitSeconds? })` returns status. `waitSeconds` waits up to 30 seconds for a state change, a completed turn, or a new dialog.
- `list_tasks()` lists all tasks, including failed ones.
- `send_message({ taskId, message, delivery? })` sends input. While running, `delivery` is `steer` or `follow_up`. From idle, it starts a new turn. Extension commands such as `/plan` pass through to Pi.
- `respond_to_task({ taskId, interactionId, response })` answers a pending dialog. Use `{ "kind": "value", "value": "..." }` for select, input, or editor dialogs, `{ "kind": "confirm", "confirmed": true }` for confirm dialogs, or `{ "kind": "cancel" }`.
- `stop_task({ taskId })` cancels pending dialogs, clears queued messages, and aborts the active turn. The worker stays alive and becomes idle.
- `close_task({ taskId })` ends a worker, terminates its Pi process group, and deletes its managed session. Closing frees a worker slot.

Status contains the task ID, state, relative working directory, timestamps, queue position, active tools or activity, pending dialogs, the last completed turn, and a terminal error. It does not include the transcript, tool arguments, or tool output.

## Lifecycle

A task is `queued`, `running`, `idle`, or `failed`.

A settled Pi turn is a yield. The worker becomes idle and keeps its Pi process. Read `lastTurn`, then send a follow-up or close the worker. A worker question and a final report both appear as a completed turn.

Idle workers hold a worker slot so background extension agents can finish and notify later. Close workers you no longer need to free capacity. Workers do not expire automatically.

Extension dialogs such as `AskUserQuestion` and plan approval appear in `pendingDialogs`. Answer them with `respond_to_task`. A pending dialog keeps the worker running and holds its slot until answered, stopped, or closed.

The server keeps task state in memory. Server shutdown cancels workers and removes their managed sessions. A restart starts with no tasks.

## Security

The workspace root controls which project a worker targets. It is not a sandbox. Pi runs with the permissions of the user that started the server, and its shell and file tools can reach paths outside the root. Use a container, VM, or dedicated account when you need confinement.

## Not included

Streamable HTTP, task persistence or restart recovery, container sandboxing, per-call model or tool selection, full transcript access, an OTel exporter, automatic idle expiry, and MCP progress notifications or subscriptions.
