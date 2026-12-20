# Phase 3 verification — worker-first router attachment

Date: 2026-12-20

## What changed

The router-first mode (`router_dispatch` managing multiple workers) was removed.
The project now implements one mode: a worker session exists first, and a router
session is created for a chat and attached to that worker.

```
group chat -> router session (IM-facing layer) -> attached worker session
worker normal reply -> router -> outbox -> group chat
```

- `/router-attach <chatId-or-name>` (run inside a worker session): creates a
  hidden/archived router session with the `router` agent, writes the binding,
  and leaves the worker untouched.
- `/router-detach` (run inside the attached worker): deletes the binding and
  removes the router session. The worker session is preserved.
- Router agent has only `router_forward_to_worker`; all other tools are denied
  by session permissions and by the `execute.before` hook.
- Workers are normal sessions. The router tool is removed from their model
  context by a `session.hook("context")` callback, so they do not see or need
  any router-specific tool. The `execute.before` hook still rejects misuse.
- Worker output is captured at the end of a successful execution and injected
  into the router as a synthetic `[worker reply]` message. Worker failures are
  injected as `[worker failed]`.
- The router's final assistant text (on execution success) is written to the
  outbox as `router_reply` with idempotency key `router_reply:<messageID>`.
  A router turn that produces no text (for example after forwarding a message)
  writes no outbox row.
- Database schema version is 2. Opening a v1 database drops the removed
  `tasks` table and old bindings/outbox tables and recreates the new schema.
- OpenChamber panel lists chat, router session, attached worker session,
  directory, last activity, and pending outbox count; clicking a row opens the
  router session. `/tasks` is no longer served.

## Environment

- OpenCode 2.6.6, isolated HOME/config under `/tmp/opencode/phase3`.
- Fake OpenAI-compatible provider at `http://127.0.0.1:43222/v1`.
- OpenChamber 2.10.3 on port 34680 with the extension installed and
  `sessions`, `service`, `opencodePlugin` granted.
- Headless Chromium (CDP) for panel verification.

## Results

1. `/router-attach chat:test:3` via `POST /api/session/:id/command`:
   binding created with `workerSessionId` = existing worker and a new
   `routerSessionId`. Worker remained `metadata: null`, `permissions: null`.
2. Router session: `agent: "router"`, `metadata.agentRouter = { version: 1,
   role: "router", bindingId, chatId }`, `archived` set, permissions deny `*`
   and allow `router_forward_to_worker`.
3. Direct router answer: inbound `DIRECT_QUESTION` produced one
   `router_reply` outbox row (`Direct router answer.`). Router model request
   exposed only `["router_forward_to_worker"]`.
4. Full chain: inbound `HELLO_WORKER` -> router called
   `router_forward_to_worker({ text: "Please answer normally." })` -> worker
   received the plain text and returned `NORMAL_WORKER_REPLY: all done.` ->
   plugin injected `[worker reply] NORMAL_WORKER_REPLY: all done.` into the
   router -> router replied `Router summary: NORMAL_WORKER_REPLY: all done.`
   -> `router_reply` outbox row. Router's post-forward empty turn wrote no
   outbox row.
5. Worker model request tools: `["edit","glob","grep","question","read","shell",
   "skill","subagent","webfetch","websearch","write","execute"]` — no router
   tool. Router model request tools: `["router_forward_to_worker"]`.
6. Hook backstop: after PATCHing router session permissions to allow all,
   inbound `TRY_SHELL` still produced `Router session cannot execute tool
   "shell"` and no shell-ran file was created.
7. Panel: listed `chat:test:3` with `local · worker ses_d6c4ada3…` and
   `4 pending`; clicking opened
   `http://127.0.0.1:34680/?session=<routerSessionId>` and rendered router
   history. Sidebar contained only `Worker main`, not the router session.
8. `/router-detach`: binding list empty, router session GET returned 404,
   worker session still existed with `metadata: null`, `permissions: null`.
9. `bun run build`, `bun run typecheck`, `bun test tests` pass (4 tests:
   database/outbox, v1->v2 migration, metadata merge, extension service).

## Known limits

- There is no real IM channel adapter yet; `inboundMessage`, `drainOutbox` and
  `ackOutbox` are exposed through the plugin RPC surface.
- Router session creation is silent in the worker UI; the slash command returns
  success without an explicit user-facing confirmation message.
- The router tool is hidden per session via the context hook; the tool remains
  registered globally and is still blocked by the `execute.before` hook.
- Workers use OpenCode's default build agent.
