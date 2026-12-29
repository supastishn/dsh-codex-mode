# Codex Mode for DSH Web

Select **Codex Mode** in a new DSH Web session and choose an Astra Responses route. The development web profile already links this directory. Restart the web service to pick up a changed bundle. To install elsewhere, extract the npm archive, run `dsh plugin --profile web add /absolute/path/to/package`, and restart DSH Web.

## Requirements

The interactive comparison uses Linux, Node 24, DSH 0.3.0-rc.4, the npm installation of Codex CLI 0.180.0 on PATH, Python 3 for the test PTY, and a Responses route for `gpt-6.3-astra`. DSH handles account sign-in, credentials, model selection and permissions. The plugin reads the installed CLI's bundled model catalog once per process using `codex debug models --bundled` with an isolated temporary home. It uses no app-server or captured request snapshots. Public declarations and grammar are adapted from source. Changes to the CLI may require schema updates.

## Instructions and identifiers

On Astra code-mode turns the plugin uses the installed catalog's Codex base instructions, multi-agent role and delegation rules. It removes the preset's built-in persona and named native tool guidance before serialization. Custom sections, project instructions and user messages remain in the conversation. The skills section lists locally installed Codex system skills. The environment reflects the working directory, date, time zone and current file policy. Worker capacity comes from the live host. Title generation and other auxiliary requests keep their existing DSH behavior.

The plugin maps the local session ID and creation time to a stable UUIDv7 for each thread. Workers share the root session identifier and retain their own thread and parent identifiers. The window counter changes after compaction. A separate installation UUID is stored in `.codex-mode-installation-id` under the DSH home with owner-only permissions. A read-only home falls back to process lifetime. The plugin never reads Codex credentials or borrows a running CLI session.

## Interactive tools

For Astra code mode the plugin projects the available DSH tools into three namespaces. The parent has 12 declarations in the tested profile. A worker receives ten because it omits the two async user-contact tools. The tool bridge also rejects undeclared direct calls.

| Namespace | Tools |
| --- | --- |
| functions | exec, wait, list_agent_models, request_user_input_async and send_message_to_user_async |
| clock | sleep |
| collaboration | followup_task, interrupt_agent, list_agents, send_message, spawn_agent and wait_agent |

The tested preset provides 21 nested bindings. These cover commands, PTYs, patching, image viewing, resource discovery and reading, the clock, blocking questions, nine thread operations and three worktree operations. JavaScript runs in DSH's managed program runtime. The projected list describes the model interface. DSH guards, runtime limits and service availability still govern execution. Only the current conversation tree and threads created through this bridge can be addressed. Agent model discovery reports permitted models on the active provider.

Other model families, Chat Completions, missing CLI catalog entries or a missing program service can use the ordinary DSH function bridge. That fallback has a different tool inventory. Other presets and auxiliary calls keep their original adapters.

## Verification

Run these commands inside the plugin directory with the host dependencies installed.

| Command | Coverage |
| --- | --- |
| `npm test` | Adapter lifecycle, SSE and WebSocket serialization, routing, tool filtering, cells and permissions |
| `npm run test:web` | Temporary web profile with commands, patch, PTY, jobs, worker mail, forks and Chat Completions |
| `npm run test:interactive -- /tmp/interactive.json` | Model discovery, HTTP header names, order and stable values, UUID relationships, context differences, complete namespace schemas and input roles |
| `DSH_TEST_PROGRAM=inventory npm run test:interactive -- /tmp/inventory.json` | Runtime discovery of nested names and descriptions on both clients |
| `DSH_TEST_PROGRAM=1 npm run test:interactive -- /tmp/program.json` | Run a local printf command through functions.exec |
| `DSH_TEST_PROGRAM=yield npm run test:interactive -- /tmp/yield.json` | Yield a JavaScript cell and resume through functions.wait |
| `DSH_TEST_CHILD=1 npm run test:interactive -- /tmp/worker.json` | Worker declarations, nested names, parent and thread identifiers and agent messages |

The interactive tests launch the installed CLI in a PTY and a temporary DSH Web profile. Both use synthetic credentials, a loopback HTTP SSE fixture and full file access in a temporary workspace. They execute scripted tool calls without a live model. Reports exclude authorization values and full request bodies.

## Limits

The requests remain distinguishable. The available skills, permission guidance, agent capacity, workspace facts, session-specific identifiers and analytics setting can vary. The CLI can send a separate title-generation request. DSH reports its own provider catalog and sends plaintext agent text as text. Client authentication, remote TLS, proxy defaults and hosted WebSocket behavior may differ from the local comparison.

A matching declaration does not guarantee identical behavior. The DSH runtime differs from a fresh Codex isolate. The pragma and wait support timed yields. Mid-script yield_control and immediate notification streaming are unavailable. Output limits are approximate. Media, PTY, approvals, worktree lifecycle, thread pagination and plan-mode behavior depend on the host. Worktrees use local Git. DSH does not register them with Codex. Persistent approval prefixes are unsupported. The program wrapper is a compatibility layer and provides no additional sandbox boundary.

## Sources

The Apache-2.0 [Codex repository](https://github.com/openai/codex) supplies protocol references, model metadata, handler descriptions, grammar, code-mode templates and TUI schemas. See LICENSE and NOTICE. The preset adapts the MIT-licensed DSH web composition covered by LICENSE-DSH.
