import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Minimal stdio MCP server for eval-runner tests: initialize, tools/list, one echo tool.
const echo = {
  name: 'echo_echo',
  title: 'Echo',
  description: 'Echo the message back as structured JSON. Cheap; call it any time.',
  inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { message: { type: 'string' } } },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

const server = new Server({ name: 'echo', version: '0.0.1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [echo] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== echo.name) {
    return { content: [{ type: 'text', text: `unknown tool ${request.params.name}` }], isError: true };
  }
  const message = String(request.params.arguments?.message ?? '');
  return { content: [{ type: 'text', text: JSON.stringify({ message }) }], structuredContent: { message } };
});
await server.connect(new StdioServerTransport());
