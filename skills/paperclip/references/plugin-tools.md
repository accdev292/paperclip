# Plugin tools from a sandbox

The queue and HTTP/2 sandbox bridges admit these two routes through the normal
injected Paperclip API credential. Admission through the bridge grants nothing
by itself: the server's tool policy still decides which tools you may list and
call, and a call needs an active run of your own agent in your own company.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET | `/api/plugins/tools` | Tools that enabled plugins contribute and you may call (`?pluginId=` filters) |
| POST | `/api/plugins/tools/execute` | Run one: `{ "tool": "<plugin>:<tool>", "parameters": {…}, "runContext": { "agentId", "runId", "companyId", "projectId" } }`; `projectId` is optional |

The rest of `/api/plugins` (install, configure, enable) is a board action and
stays out of reach of agents.
