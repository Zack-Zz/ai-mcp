# Background worker adapters

English | [简体中文](README.zh-CN.md)

These templates require a local build containing `worker mcp` and `worker sidecar`.
Replace every example path and identity with an explicitly configured binding.
The executable never changes global host configuration. Import templates using the
host's supported configuration flow and remove the trial configuration afterward.

ZCode uses a dedicated desktop conversation with the worker MCP server enabled.
Start it once with the complete task group objective and ask it to call
`bridge_worker_wait`. The wait runs locally. A fully stopped conversation cannot
be restarted by this MCP endpoint. Set the host's MCP timeout above the requested
wait (default 45 seconds, maximum 300000 ms, with local renewals). Only one bound session can receive its task. The model organizes
implementation, tests and internal review as one complete outcome.

Antigravity runs `sidecar.json` inside its native Sidecar environment, where
`agentapi` is provided by the App. Enable it through the native host settings.
It uses an existing, explicitly bound conversation ID. It never creates a new
conversation or changes the foreground view. The same conversation must have
its worker MCP endpoint configured with `worker mcp` and the Antigravity worker
identity. That endpoint exposes status, report and finish tools only.

The Sidecar takes one persisted job, sends the complete prompt with
`agentapi send-message`, then waits for worker progress.
Only the worker reports `running` using `bridge_worker_report`. A command timeout or ambiguous
failure is recorded as unknown and terminates that worker process. Restarting
must not replay a previously claimed job. Reconcile the original conversation
before creating another delivery.

At work boundaries call `bridge_worker_status` with actionId and marker. If cancelling,
stop new work and drain all tools and pending edits. Reconcile an interrupted round
with the original controller. Use the original wait for pending corrections.

Both workers call `bridge_worker_finish` only when all other tools have ended
and the pending input queue is empty. Pass the exact action ID, marker and a stable
request ID, with `queueEmpty: true` and `toolsIdle: true`. Emit a final answer
starting with the exact `[slot marker]`, then end the round. Finish is a worker
assertion. Native Stop evidence and independent verification remain necessary.

No adapter activates applications, sends system keyboard/mouse events, reads or
writes the clipboard, or takes a phone remote-control connection. ZCode Remote
Control is deliberately absent from automatic fallback. Enable and pair that
channel separately if needed, after checking whether a phone owns the connection.

Native protocol references are [ZCode MCP](https://zcode.z.ai/cn/docs/mcp-services)
and [Antigravity Sidecars](https://antigravity.google/docs/sidecars/).
Native host loading and quota-consuming runs need separate evidence. Mock tests
do not establish that an installed host has loaded these templates.
