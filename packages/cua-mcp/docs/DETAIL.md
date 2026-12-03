![An agent exchanges tool calls and results with the Cua Spaces MCP server](preview.svg)

This bundle connects the local **Cua Spaces** computer-use MCP server to DeepSeek Harness over the stdio transport.

- **Command:** `Cua Spaces.app/Contents/MacOS/cua mcp`, found in `/Applications` or `~/Applications`
- **Server name:** `cua` — its tools appear as `mcp__cua__<tool>`

The server starts automatically with the harness. If Cua Spaces is not installed, the server row switches itself off.
