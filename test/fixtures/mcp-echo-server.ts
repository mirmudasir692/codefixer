import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "echo-fixture",
  version: "0.1.0",
});

server.registerTool(
  "echo",
  {
    description: "Echo back a message (read-only)",
    inputSchema: { message: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ message }) => ({
    content: [{ type: "text", text: `echo:${message}` }],
  }),
);

server.registerTool(
  "mutate",
  {
    description: "Perform a mutating operation",
    inputSchema: { value: z.string() },
  },
  async ({ value }) => ({
    content: [{ type: "text", text: `mutated:${value}` }],
  }),
);

server.registerTool(
  "danger",
  {
    description: "Perform a destructive operation",
    inputSchema: { target: z.string() },
    annotations: { destructiveHint: true },
  },
  async ({ target }) => ({
    content: [{ type: "text", text: `destroyed:${target}` }],
  }),
);

server.registerTool(
  "slow",
  {
    description: "Sleep for ms milliseconds",
    inputSchema: { ms: z.number().int().positive() },
    annotations: { readOnlyHint: true },
  },
  async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return {
      content: [{ type: "text", text: `slept:${ms}` }],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
