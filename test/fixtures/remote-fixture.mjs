import http from 'node:http';

// A minimal Streamable HTTP MCP surface for the remote scorer tests.
// Modes: good (2026-07-28 bar), legacy (2025-11-25), wrong-field (protocolVersions),
// error (initialize 500), hang (never answers).

const TOOLS = [
  {
    name: 'fixture_search_articles',
    title: 'Search articles',
    description: 'Search published articles by keyword. Use before fixture_get_article; returns at most `limit` short summaries, no bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Keywords' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Max results' },
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { items: { type: 'array' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'fixture_save_note',
    title: 'Save a note',
    description: 'Save a note to the local vault, replacing any note with the same id. Use only when the user asks to keep something.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[a-z0-9-]{1,64}$', description: 'Note id' },
        body: { type: 'string', maxLength: 10000, description: 'Markdown body' },
      },
      required: ['id', 'body'],
    },
    outputSchema: { type: 'object', properties: { saved: { type: 'boolean' } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'fixture_status',
    title: 'Server status',
    description: 'Report the server version and vault location. Cheap, takes no input; call it first when a tool fails unexpectedly.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: { version: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
];

const SERVER = { name: 'fixture', version: '1.0.0' };
const META = { 'io.modelcontextprotocol/serverInfo': SERVER };

function send(res, status, body) {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }).end(text);
}

function handle(mode, req, res, message) {
  const id = message.id;
  if (message.method === 'initialize') {
    if (mode === 'error') return send(res, 500, { jsonrpc: '2.0', id, error: { code: -32603, message: 'boom' } });
    if (mode === 'hang') return; // never answers
    const result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: SERVER };
    if (mode === 'good') Object.assign(result, { resultType: 'complete', _meta: META });
    return send(res, 200, { jsonrpc: '2.0', id, result });
  }
  if (message.method === 'notifications/initialized') return send(res, 202);
  if (message.method === 'server/discover') {
    if (mode === 'legacy') return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    if (mode === 'good' || mode === 'wrong-field') {
      const result = { capabilities: { tools: {} }, ttlMs: 1000, cacheScope: 'public' };
      if (mode === 'good') Object.assign(result, { resultType: 'complete', _meta: META, supportedVersions: ['2026-07-28', '2025-11-25'] });
      else result.protocolVersions = ['2026-07-28', '2025-11-25'];
      return send(res, 200, { jsonrpc: '2.0', id, result });
    }
  }
  if (message.method === 'tools/list') {
    const requested = message.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
    if (mode === 'good' && requested && requested !== '2025-11-25' && requested !== '2026-07-28') {
      return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32022, message: 'unsupported', data: { requested, supported: ['2026-07-28', '2025-11-25'] } } });
    }
    const header = req.headers['mcp-method'];
    if (mode === 'good' && header && header !== 'tools/list') {
      return send(res, 400, { jsonrpc: '2.0', id, error: { code: -32020, message: `Mcp-Method ${header} does not match tools/list` } });
    }
    const result = { tools: TOOLS };
    if (mode === 'good') Object.assign(result, { resultType: 'complete', _meta: META, ttlMs: 60000, cacheScope: 'public' });
    return send(res, 200, { jsonrpc: '2.0', id, result });
  }
  return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}

export async function startRemoteFixture(mode = 'good') {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let message;
      try { message = JSON.parse(body); } catch { return send(res, 400, { error: 'bad json' }); }
      handle(mode, req, res, message);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
