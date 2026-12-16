// Telemetría de punta a punta: el CLI construido (dist/, ver `npm test`), un
// receptor OTLP/HTTP falso en 127.0.0.1 y JSON-RPC de verdad entremedio.
//
// Lo que estos tests verifican y los unitarios no pueden: que el span salga
// del PROCESO, con el transporte correcto en cada modo, y — lo más
// importante — que el texto que quien llama puso en los argumentos no aparece
// en ninguna parte del payload. Cada test manda una cadena única e
// inconfundible como argumento y después la busca en todo lo que se exportó.
//
// Nada de red real ni de credenciales: el adaptador es el de memoria y el
// único destino es un puerto efímero local.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'src', 'cli', 'cli.js');
const baseEnv = { ...process.env, CATALOG_ADAPTER: 'memory' };
delete baseEnv.MCP_SECRET;
delete baseEnv.MCP_TELEMETRY;
delete baseEnv.MCP_TELEMETRY_MODE;
delete baseEnv.MCP_TELEMETRY_SAMPLE;
delete baseEnv.OTEL_EXPORTER_OTLP_ENDPOINT;
delete baseEnv.OTEL_EXPORTER_OTLP_HEADERS;

/** Receptor OTLP/HTTP falso. Guarda ruta, cabeceras y cuerpo de cada envío. */
async function otlpReceiver() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* se guarda crudo igual */ }
      requests.push({ url: req.url, headers: req.headers, raw, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    /** Espera hasta `n` envíos, o se rinde: el exportador es fire-and-forget. */
    async wait(n, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (requests.length < n && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
      assert.ok(requests.length >= n, `llegaron ${requests.length} spans de ${n} esperados`);
      return requests;
    },
    /** Confirma que en 300 ms no llegó nada. */
    async expectSilence() {
      await new Promise(r => setTimeout(r, 300));
      assert.deepEqual(requests, [], 'no debía llegar ningún span');
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

/** Los spans de todos los envíos, aplanados. */
function spansOf(requests) {
  return requests.flatMap(r =>
    (r.body?.resourceSpans ?? []).flatMap(rs => (rs.scopeSpans ?? []).flatMap(ss => ss.spans ?? [])),
  );
}

function attributesOf(span) {
  const out = {};
  for (const a of span.attributes ?? []) {
    const v = a.value;
    out[a.key] = 'stringValue' in v ? v.stringValue : 'boolValue' in v ? v.boolValue : v.intValue;
  }
  return out;
}

function resourceOf(request) {
  const out = {};
  for (const a of request.body.resourceSpans[0].resource.attributes ?? []) out[a.key] = a.value.stringValue;
  return out;
}

/** Cliente stdio mínimo sobre el CLI, que además guarda TODO lo que sale por stdout. */
function stdioClient(extraEnv = {}) {
  const child = spawn(process.execPath, [CLI], { env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const stdoutLines = [];
  const stderrChunks = [];
  let nextId = 1;
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return;
    stdoutLines.push(line);
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  });
  child.stderr.on('data', c => stderrChunks.push(String(c)));
  const call = (method, params) =>
    new Promise(resolve => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return { call, stdoutLines, stderr: () => stderrChunks.join(''), close: () => child.kill() };
}

/** El CLI en modo --http, listo para recibir POSTs. */
async function httpServer(extraEnv = {}) {
  const port = 18900 + Math.floor(Math.random() * 600);
  const child = spawn(process.execPath, [CLI, '--http', String(port)], {
    env: { ...baseEnv, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}/`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { await (await fetch(base)).json(); up = true; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  assert.ok(up, 'el servidor --http levantó');
  let id = 0;
  const call = (method, params, headers = {}) =>
    fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }).then(r => r.json());
  return { call, close: () => child.kill() };
}

// Una cadena que sólo puede venir de los argumentos de la llamada. Si aparece
// en el payload exportado, se filtró un valor de argumento.
const CANARIO = 'canario-de-argumento-7f3a9b2c';

test('stdio: un span por tools/call, con los atributos de la convención y sin valores de argumento', async () => {
  const rx = await otlpReceiver();
  const c = stdioClient({ MCP_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: rx.base });
  try {
    const res = await c.call('tools/call', {
      name: 'search_products',
      arguments: { query: CANARIO, limit: 3 },
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1' } },
    });
    assert.ok(res.result, 'la tool respondió normalmente');

    const [req] = await rx.wait(1);
    assert.equal(req.url, '/v1/traces');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.deepEqual(resourceOf(req), { 'service.name': 'storefront-mcp', 'service.version': '2.1.0' });

    const spans = spansOf([req]);
    assert.equal(spans.length, 1, 'exactamente un span por llamada');
    const span = spans[0];
    assert.equal(span.name, 'tools/call search_products');
    assert.equal(span.kind, 1, 'stdio es INTERNAL');
    assert.deepEqual(span.status, { code: 1 }, 'OK');
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.match(span.startTimeUnixNano, /^\d{19}$/);
    assert.ok(BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano));

    const attrs = attributesOf(span);
    assert.equal(attrs['mcp.server'], 'storefront-mcp');
    assert.equal(attrs['mcp.method'], 'tools/call');
    assert.equal(attrs['mcp.tool'], 'search_products');
    assert.equal(attrs['mcp.transport'], 'stdio');
    assert.equal(attrs['mcp.tool.kind'], 'read');
    assert.equal(attrs['mcp.caller'], 'claude');
    assert.equal(attrs['mcp.args.count'], '2');
    assert.ok(Number(attrs['mcp.response.bytes']) > 0, 'se midió el tamaño de la respuesta');

    // Lo que NO está.
    assert.ok(!req.raw.includes(CANARIO), 'el valor del argumento no viajó');
    assert.ok(!req.raw.includes('query'), 'ni siquiera la clave del argumento');
    assert.ok(!req.raw.includes('claude-code'), 'el nombre crudo del cliente se normalizó a familia');

    // Y stdout siguió siendo sólo el protocolo.
    for (const line of c.stdoutLines) JSON.parse(line);
    assert.ok(!c.stdoutLines.some(l => l.includes('resourceSpans') || l.includes('"span"')), 'nada de telemetría en stdout');
  } finally {
    c.close();
    await rx.close();
  }
});

test('stdio: una tool bloqueada por la guardia se registra como bloqueo, y una desconocida como error JSON-RPC', async () => {
  const rx = await otlpReceiver();
  const c = stdioClient({ MCP_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: rx.base });
  try {
    // Sin MCP_SECRET el back office está cerrado: la llamada no llega a ningún adaptador.
    const blocked = await c.call('tools/call', { name: 'get_sales_summary', arguments: { days: 30 } });
    assert.equal(blocked.error?.code, -32001);
    const unknown = await c.call('tools/call', { name: 'no_existe_esta_tool', arguments: {} });
    assert.equal(unknown.error?.code, -32601);

    const spans = spansOf(await rx.wait(2));
    assert.equal(spans.length, 2);

    const guard = spans.find(s => s.name === 'tools/call get_sales_summary');
    assert.ok(guard, 'el bloqueo también genera span');
    assert.deepEqual(guard.status, { code: 2 }, 'ERROR');
    const g = attributesOf(guard);
    assert.equal(g['mcp.guard.blocked'], true);
    assert.equal(g['rpc.jsonrpc.error_code'], '-32001');
    assert.equal(g['mcp.error.class'], 'jsonrpc');
    assert.equal(g['mcp.tool.kind'], 'admin');

    const missing = spans.find(s => s.name === 'tools/call no_existe_esta_tool');
    assert.ok(missing, 'una tool desconocida es un nombre válido y se registra tal cual');
    const m = attributesOf(missing);
    assert.equal(m['rpc.jsonrpc.error_code'], '-32601');
    assert.equal(m['mcp.error.class'], 'jsonrpc');
    assert.equal(m['mcp.tool.kind'], 'unknown');
  } finally {
    c.close();
    await rx.close();
  }
});

test('http: el mismo span es SERVER, con la sesión hasheada y el user-agent reducido a familia', async () => {
  const rx = await otlpReceiver();
  const s = await httpServer({ MCP_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: rx.base });
  try {
    const res = await s.call(
      'tools/call',
      { name: 'get_product', arguments: { slug: CANARIO } },
      { 'mcp-session-id': `sesion-${CANARIO}`, 'user-agent': 'MCPJam-Inspector/0.4 (macOS 15.1)' },
    );
    assert.ok(res.result, 'la tool respondió normalmente');

    const [req] = await rx.wait(1);
    const span = spansOf([req])[0];
    assert.equal(span.name, 'tools/call get_product');
    assert.equal(span.kind, 2, 'HTTP es SERVER');
    const attrs = attributesOf(span);
    assert.equal(attrs['mcp.transport'], 'http');
    assert.equal(attrs['mcp.caller'], 'mcpjam');
    assert.match(attrs['mcp.session.id'], /^[0-9a-f]{12}$/, 'el id de sesión viaja hasheado y truncado');
    assert.equal(attrs['mcp.args.count'], '1');

    assert.ok(!req.raw.includes(CANARIO), 'ni el slug ni el id de sesión crudo viajaron');
    assert.ok(!req.raw.includes('MCPJam-Inspector/0.4'), 'ni el user-agent crudo');
    assert.ok(!req.raw.includes('macOS'), 'ni el sistema operativo que venía en él');
  } finally {
    s.close();
    await rx.close();
  }
});

test('el servidor funciona igual con la bandera apagada: ni un byte al endpoint', async () => {
  const rx = await otlpReceiver();
  // Endpoint configurado, bandera ausente: eso tiene que bastar para que no pase nada.
  const c = stdioClient({ OTEL_EXPORTER_OTLP_ENDPOINT: rx.base });
  try {
    const res = await c.call('tools/call', { name: 'search_products', arguments: { query: CANARIO } });
    assert.ok(res.result, 'la tool responde exactamente igual');
    await rx.expectSilence();
    assert.ok(!c.stderr().includes('resourceSpans'), 'tampoco una línea en stderr');
  } finally {
    c.close();
    await rx.close();
  }
});

test('un exportador caído no cambia ni atrasa la respuesta del MCP', async () => {
  // Puerto 1: nadie escucha. Si la telemetría esperara al exportador, esto se
  // notaría en el tiempo de respuesta o en un error que no debería existir.
  const c = stdioClient({ MCP_TELEMETRY: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' });
  try {
    const started = Date.now();
    const res = await c.call('tools/call', { name: 'search_products', arguments: { query: 'marker' } });
    const elapsed = Date.now() - started;
    assert.ok(res.result, 'respondió');
    assert.ok(elapsed < 2000, `y no esperó al exportador (${elapsed}ms)`);
    // Y sigue viva para la siguiente.
    assert.ok((await c.call('tools/call', { name: 'search_products', arguments: { query: 'marker' } })).result);
    assert.ok((await c.call('tools/list', {})).result.tools.length > 0);
  } finally {
    c.close();
  }
});

test('modo log en stdio: una línea JSON por llamada en stderr, y stdout intacto', async () => {
  const c = stdioClient({ MCP_TELEMETRY: '1', MCP_TELEMETRY_MODE: 'log' });
  try {
    await c.call('tools/call', { name: 'search_products', arguments: { query: CANARIO, limit: 2 } });
    // La línea se escribe de forma síncrona al terminar la tool, pero la
    // respuesta puede llegar antes de que el stderr del padre se drene.
    const deadline = Date.now() + 3000;
    let lines = [];
    while (Date.now() < deadline && lines.length === 0) {
      lines = c.stderr().split('\n').filter(l => l.includes('"span"'));
      if (lines.length === 0) await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(lines.length, 1, 'exactamente una línea de telemetría');

    const line = JSON.parse(lines[0]);
    assert.equal(line.span, 'tools/call search_products');
    assert.equal(line.kind, 'INTERNAL');
    assert.equal(line.status, 'OK');
    assert.match(line.trace_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(line.service, { name: 'storefront-mcp', version: '2.1.0' });
    assert.equal(line.attributes['mcp.tool'], 'search_products');
    assert.equal(line.attributes['mcp.args.count'], 2);
    assert.ok(!lines[0].includes(CANARIO), 'tampoco acá viaja el valor del argumento');

    for (const l of c.stdoutLines) JSON.parse(l);
    assert.ok(!c.stdoutLines.some(l => l.includes('"span"')), 'stdout sigue siendo sólo JSON-RPC');
  } finally {
    c.close();
  }
});
