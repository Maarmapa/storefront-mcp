// La telemetría, probada por la propiedad que tiene que cumplir: que no se
// filtre nada. Casi todos los assert de este archivo son de la forma "esto NO
// aparece", porque el costo de un atributo de más acá no es un dashboard feo,
// es el correo de un cliente en un sistema de trazas de terceros.
//
// Nada de red real: el receptor OTLP es un node:http en 127.0.0.1 con puerto
// efímero, levantado y apagado por cada test que lo usa.

import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';

import {
  ALLOWED_ATTRIBUTE_NAMES,
  argsCount,
  awaitTelemetryIdle,
  callerFamily,
  redactAttributes,
  sampleRate,
  shortSessionId,
  shouldRecord,
  spanName,
  spanStatus,
  startToolCall,
  telemetryEnabled,
  telemetryMode,
  toolKind,
  type ToolCallInfo,
} from '../src/lib/telemetry';

const ENV_KEYS = [
  'MCP_TELEMETRY',
  'MCP_TELEMETRY_SAMPLE',
  'MCP_TELEMETRY_MODE',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
] as const;

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

const SERVICE = { name: 'storefront-mcp', version: '9.9.9' };

function info(overrides: Partial<ToolCallInfo> = {}): ToolCallInfo {
  return { service: SERVICE, transport: 'stdio', tool: 'search_products', argsCount: 2, ...overrides };
}

// ───────────────────────── andamios ─────────────────────────

interface Receiver {
  base: string;
  paths: string[];
  headers: IncomingHttpHeaders[];
  bodies: any[];
  close(): Promise<void>;
}

/** Un receptor OTLP/HTTP falso en localhost. `status` permite simular uno roto. */
async function otlpReceiver(status = 200): Promise<Receiver> {
  const paths: string[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const bodies: any[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      paths.push(req.url ?? '');
      headers.push(req.headers);
      try {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        bodies.push(null);
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    paths,
    headers,
    bodies,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** Intercepta las dos salidas del proceso para poder afirmar sobre ambas. */
function captureOutput() {
  const err: string[] = [];
  const out: string[] = [];
  const realErr = process.stderr.write.bind(process.stderr);
  const realOut = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((chunk: any) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: any) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  return {
    err,
    out,
    restore() {
      process.stderr.write = realErr;
      process.stdout.write = realOut;
    },
  };
}

/** El único span del payload OTLP recibido. */
function onlySpan(body: any) {
  const rs = body.resourceSpans;
  assert.equal(rs.length, 1);
  assert.equal(rs[0].scopeSpans.length, 1);
  assert.equal(rs[0].scopeSpans[0].spans.length, 1);
  return rs[0].scopeSpans[0].spans[0];
}

/** Los atributos OTLP de vuelta a un objeto plano, para poder compararlos. */
function flatten(attributes: Array<{ key: string; value: Record<string, unknown> }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attributes) {
    const v = a.value;
    out[a.key] = 'stringValue' in v ? v.stringValue : 'boolValue' in v ? v.boolValue : v.intValue;
  }
  return out;
}

// ───────────────────────── apagada por defecto ─────────────────────────

describe('apagada por defecto', () => {
  it('sin MCP_TELEMETRY no escribe nada ni contacta al endpoint configurado', async () => {
    const rx = await otlpReceiver();
    const cap = captureOutput();
    try {
      // El endpoint está puesto: lo único que falta es la bandera.
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      const span = startToolCall(info());
      span.finish({ responseBytes: 100 });
      await awaitTelemetryIdle();
    } finally {
      cap.restore();
      await rx.close();
    }
    assert.deepEqual(rx.bodies, [], 'no se envió ningún span');
    assert.deepEqual(cap.err, [], 'no se escribió en stderr');
    assert.deepEqual(cap.out, [], 'no se escribió en stdout');
  });

  it('un error con la bandera apagada tampoco se registra: apagada es apagada', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      startToolCall(info()).finish({ errorCode: -32603, errorClass: 'exception' });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    assert.deepEqual(rx.bodies, []);
  });

  it('solo el valor exacto "1" la enciende', () => {
    assert.equal(telemetryEnabled(), false);
    for (const raw of ['0', 'true', 'yes', 'on', '2', '1 1', '']) {
      process.env.MCP_TELEMETRY = raw;
      assert.equal(telemetryEnabled(), false, `MCP_TELEMETRY=${JSON.stringify(raw)}`);
    }
    for (const raw of ['1', ' 1 ']) {
      process.env.MCP_TELEMETRY = raw;
      assert.equal(telemetryEnabled(), true, `MCP_TELEMETRY=${JSON.stringify(raw)}`);
    }
  });
});

// ───────────────────────── la lista blanca ─────────────────────────

describe('redactAttributes (pura, deny-by-default)', () => {
  it('bota todo lo que no está en la lista', () => {
    const got = redactAttributes({
      'mcp.tool': 'get_product',
      // Todo lo que sigue es exactamente lo que este servidor no puede registrar.
      'mcp.args': { slug: 'fieldbook-sketch-a5', customer_email: 'persona@example.cl' },
      'mcp.args.keys': ['customer_email'],
      'mcp.response.body': '{"total": 19990}',
      'http.request.header.authorization': 'Bearer s3cr3t',
      'http.request.header.cookie': 'session=abc',
      'client.address': '203.0.113.7',
      'user.email': 'persona@example.cl',
      'order.short_id': 'AB-3F2K9',
      'error.message': 'ECONNREFUSED 10.0.0.3:5432',
      'code.filepath': '/home/alguien/wt/storefront-mcp/src/lib/commerce.ts',
      'mcp.session.id.raw': 'sess-123456',
    });
    assert.deepEqual(got, { 'mcp.tool': 'get_product' });
    const serialized = JSON.stringify(got);
    for (const leak of ['example.cl', 'Bearer', 's3cr3t', 'session=abc', '203.0.113.7', 'AB-3F2K9', 'ECONNREFUSED', '/home/']) {
      assert.ok(!serialized.includes(leak), `no se filtra ${leak}`);
    }
  });

  it('bota los valores con el tipo equivocado', () => {
    assert.deepEqual(
      redactAttributes({
        'mcp.args.count': '3',
        'mcp.response.bytes': 12.5,
        'mcp.guard.blocked': 'true',
        'rpc.jsonrpc.error_code': '-32001',
        'mcp.tool': 42,
        'mcp.server': { name: 'x' },
      }),
      {},
    );
  });

  it('bota los valores fuera del enum y los números negativos donde no corresponde', () => {
    assert.deepEqual(
      redactAttributes({
        'mcp.method': 'tools/list',
        'mcp.transport': 'websocket',
        'mcp.tool.kind': 'destructive',
        'mcp.caller': 'claude-desktop-3.4.1 (macOS 15.1; MacBook de alguien)',
        'mcp.error.class': 'ETIMEDOUT',
        'mcp.args.count': -1,
        'mcp.response.bytes': -5,
      }),
      {},
    );
    // El código de error sí puede ser negativo: todos los de JSON-RPC lo son.
    assert.deepEqual(redactAttributes({ 'rpc.jsonrpc.error_code': -32001 }), { 'rpc.jsonrpc.error_code': -32001 });
  });

  it('solo acepta un mcp.session.id ya hasheado', () => {
    assert.deepEqual(redactAttributes({ 'mcp.session.id': 'sess_7f3a-usuario@example.cl' }), {});
    assert.deepEqual(redactAttributes({ 'mcp.session.id': 'ABCDEF012345' }), {}, 'hex en mayúscula no es el formato');
    assert.deepEqual(redactAttributes({ 'mcp.session.id': 'abcdef0123456789' }), {}, 'más de 12 no es truncado');
    assert.deepEqual(redactAttributes({ 'mcp.session.id': 'abcdef012345' }), { 'mcp.session.id': 'abcdef012345' });
  });

  it('un nombre de tool que es texto libre no viaja', () => {
    // Quien llama escribe params.name. Si no parece un identificador de tool,
    // es texto de un desconocido y no entra.
    for (const hostile of [
      'search_products; DROP TABLE orders',
      'tool con espacios',
      'Search_Products',
      '../../etc/passwd',
      'a'.repeat(100),
      '',
    ]) {
      assert.deepEqual(redactAttributes({ 'mcp.tool': hostile }), {}, JSON.stringify(hostile));
    }
    assert.deepEqual(redactAttributes({ 'mcp.tool': 'create_checkout' }), { 'mcp.tool': 'create_checkout' });
  });

  it('deja pasar exactamente la lista blanca, y nada más, cuando todo es válido', () => {
    const got = redactAttributes({
      'mcp.server': 'storefront-mcp',
      'mcp.method': 'tools/call',
      'mcp.tool': 'create_checkout',
      'mcp.transport': 'http',
      'mcp.tool.kind': 'write',
      'mcp.session.id': 'abcdef012345',
      'mcp.caller': 'claude',
      'mcp.args.count': 3,
      'mcp.response.bytes': 1024,
      'mcp.guard.blocked': false,
      'rpc.jsonrpc.error_code': -32005,
      'mcp.error.class': 'tool_error',
      'extra.que.alguien.agregó': 'hola',
    });
    assert.deepEqual(Object.keys(got), [...ALLOWED_ATTRIBUTE_NAMES]);
  });

  it('saca los caracteres de control, que es como se inyecta una línea falsa en el modo log', () => {
    const got = redactAttributes({ 'mcp.server': 'tienda\n{"span":"falso"}' });
    assert.equal(got['mcp.server'], 'tienda {"span":"falso"}');
    assert.ok(!String(got['mcp.server']).includes('\n'));
  });
});

// ───────────────────────── normalizadores ─────────────────────────

describe('normalizadores', () => {
  it('shortSessionId: 12 hex, estable, y nunca el valor crudo', () => {
    const raw = 'mcp-session-7f3a9b2c-persona@example.cl';
    const hashed = shortSessionId(raw);
    assert.match(hashed, /^[0-9a-f]{12}$/);
    assert.equal(hashed, shortSessionId(raw), 'la misma sesión agrupa igual');
    assert.notEqual(hashed, shortSessionId(`${raw}x`));
    assert.ok(!raw.includes(hashed));
  });

  it('callerFamily normaliza a familia y no conserva el user-agent', () => {
    assert.equal(callerFamily('Claude Code/2.1 (darwin)'), 'claude');
    assert.equal(callerFamily('claude-desktop'), 'claude');
    assert.equal(callerFamily('MCPJam Inspector 0.4'), 'mcpjam');
    assert.equal(callerFamily('Cursor/0.42.3'), 'cursor');
    assert.equal(callerFamily('curl/8.7.1'), 'otro');
    assert.equal(callerFamily(''), 'otro');
  });

  it('toolKind usa la clasificación que ya tenía el código', () => {
    assert.equal(toolKind('create_checkout'), 'write');
    assert.equal(toolKind('subscribe_stock_alert'), 'write');
    assert.equal(toolKind('get_recent_orders'), 'admin');
    assert.equal(toolKind('get_sales_summary'), 'admin');
    assert.equal(toolKind('search_products'), 'read');
    assert.equal(toolKind('get_variant_chart'), 'read');
    assert.equal(toolKind('get_quote'), 'read');
    assert.equal(toolKind('lo_que_sea'), 'unknown');
  });

  it('argsCount cuenta los argumentos sin mirarlos', () => {
    assert.equal(argsCount({ email: 'persona@example.cl', slug: 'x', sku: 'y' }), 3);
    assert.equal(argsCount({}), 0);
    assert.equal(argsCount(undefined), 0);
    assert.equal(argsCount([1, 2, 3]), 0);
    assert.equal(argsCount('texto'), 0);
  });

  it('spanName es "tools/call <tool>" y no deja pasar un nombre inventado', () => {
    assert.equal(spanName('search_products'), 'tools/call search_products');
    assert.equal(spanName('tool rara con espacios'), 'tools/call unknown');
  });

  it('spanStatus: error JSON-RPC, isError o excepción son ERROR; el resto OK', () => {
    assert.equal(spanStatus({}), 'OK');
    assert.equal(spanStatus({ responseBytes: 10 }), 'OK');
    assert.equal(spanStatus({ errorCode: -32001 }), 'ERROR');
    assert.equal(spanStatus({ isError: true }), 'ERROR');
    assert.equal(spanStatus({ errorClass: 'exception' }), 'ERROR');
  });
});

// ───────────────────────── muestreo ─────────────────────────

describe('muestreo', () => {
  it('shouldRecord: 0 no registra, 1 registra, y en medio decide el dado', () => {
    assert.equal(shouldRecord(false, 0, 0), false);
    assert.equal(shouldRecord(false, 1, 0.99), true);
    assert.equal(shouldRecord(false, 0.5, 0.49), true);
    assert.equal(shouldRecord(false, 0.5, 0.5), false);
    assert.equal(shouldRecord(false, 0.5, 0.51), false);
  });

  it('shouldRecord: un error o un bloqueo se registra con cualquier tasa', () => {
    assert.equal(shouldRecord(true, 0, 0.99), true);
    assert.equal(shouldRecord(true, 0.01, 0.99), true);
  });

  it('sampleRate: vacío o inválido vuelve a 1, nunca apaga en silencio', () => {
    assert.equal(sampleRate(), 1);
    for (const raw of ['', 'medio', '2', '-1', 'NaN']) {
      process.env.MCP_TELEMETRY_SAMPLE = raw;
      assert.equal(sampleRate(), 1, `MCP_TELEMETRY_SAMPLE=${JSON.stringify(raw)}`);
    }
    process.env.MCP_TELEMETRY_SAMPLE = '0';
    assert.equal(sampleRate(), 0);
    process.env.MCP_TELEMETRY_SAMPLE = '0.25';
    assert.equal(sampleRate(), 0.25);
  });

  it('con MCP_TELEMETRY_SAMPLE=0 se pierde el éxito pero nunca el error ni el bloqueo', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.MCP_TELEMETRY_SAMPLE = '0';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;

      startToolCall(info()).finish({ responseBytes: 10 });
      await awaitTelemetryIdle();
      assert.equal(rx.bodies.length, 0, 'una llamada OK con sample=0 no viaja');

      startToolCall(info()).finish({ errorCode: -32603, errorClass: 'exception' });
      startToolCall(info({ tool: 'get_recent_orders' })).finish({ blocked: true, errorCode: -32001, errorClass: 'jsonrpc' });
      await awaitTelemetryIdle();
      assert.equal(rx.bodies.length, 2, 'el error y el bloqueo viajan igual');
    } finally {
      await rx.close();
    }
  });
});

// ───────────────────────── formato OTLP ─────────────────────────

describe('exportación OTLP', () => {
  it('ids hex 32/16, tiempos en nanosegundos como string, kind y status numéricos', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `${rx.base}/`; // la barra sobrante se normaliza
      assert.equal(telemetryMode(), 'otlp');

      startToolCall(info({ transport: 'http', sessionId: 'sesion-cruda-123', caller: 'Claude Code/2.1' })).finish({
        responseBytes: 2048,
      });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }

    assert.deepEqual(rx.paths, ['/v1/traces'], 'el endpoint base recibe /v1/traces');
    const body = rx.bodies[0];
    const resource = flatten(body.resourceSpans[0].resource.attributes);
    assert.deepEqual(resource, { 'service.name': 'storefront-mcp', 'service.version': '9.9.9' });

    const span = onlySpan(body);
    assert.equal(span.name, 'tools/call search_products');
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.equal(typeof span.startTimeUnixNano, 'string');
    assert.equal(typeof span.endTimeUnixNano, 'string');
    assert.match(span.startTimeUnixNano, /^\d{19}$/, 'nanosegundos desde epoch, no milisegundos');
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.equal(span.kind, 2, 'http es SERVER');
    assert.deepEqual(span.status, { code: 1 }, 'OK');

    assert.deepEqual(flatten(span.attributes), {
      'mcp.server': 'storefront-mcp',
      'mcp.method': 'tools/call',
      'mcp.tool': 'search_products',
      'mcp.transport': 'http',
      'mcp.tool.kind': 'read',
      'mcp.session.id': shortSessionId('sesion-cruda-123'),
      'mcp.caller': 'claude',
      'mcp.args.count': '2',
      'mcp.response.bytes': '2048',
    });
    // Un int64 en la codificación JSON de protobuf viaja como string.
    const count = span.attributes.find((a: any) => a.key === 'mcp.args.count');
    assert.deepEqual(count.value, { intValue: '2' });
    // Y el id de sesión crudo no aparece en ninguna parte del payload.
    assert.ok(!JSON.stringify(body).includes('sesion-cruda-123'));
    assert.ok(!JSON.stringify(body).includes('Claude Code/2.1'), 'tampoco el user-agent crudo');
  });

  it('stdio es INTERNAL y sin sesión no inventa un id', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      startToolCall(info({ transport: 'stdio' })).finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    const span = onlySpan(rx.bodies[0]);
    assert.equal(span.kind, 1, 'stdio es INTERNAL');
    const attrs = flatten(span.attributes);
    assert.ok(!('mcp.session.id' in attrs), 'sin sesión el atributo se omite, no se rellena');
    assert.ok(!('mcp.caller' in attrs), 'sin pista de cliente tampoco se inventa una familia');
  });

  it('una llamada bloqueada lleva mcp.guard.blocked, su código y status ERROR', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      startToolCall(info({ tool: 'get_sales_summary' })).finish({
        blocked: true,
        errorCode: -32001,
        errorClass: 'jsonrpc',
      });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    const span = onlySpan(rx.bodies[0]);
    assert.deepEqual(span.status, { code: 2 }, 'ERROR');
    const attrs = flatten(span.attributes);
    assert.equal(attrs['mcp.guard.blocked'], true);
    assert.equal(attrs['rpc.jsonrpc.error_code'], '-32001');
    assert.equal(attrs['mcp.error.class'], 'jsonrpc');
    assert.equal(attrs['mcp.tool.kind'], 'admin');
    assert.ok(!('mcp.response.bytes' in attrs), 'no hubo respuesta que medir');
  });

  it('OTEL_EXPORTER_OTLP_HEADERS viaja en la petición y no en el span', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-api-key=clave-de-prueba, x-tenant = tienda ';
      startToolCall(info()).finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    assert.equal(rx.headers[0]['x-api-key'], 'clave-de-prueba');
    assert.equal(rx.headers[0]['x-tenant'], 'tienda');
    assert.equal(rx.headers[0]['content-type'], 'application/json');
    assert.ok(!JSON.stringify(rx.bodies[0]).includes('clave-de-prueba'), 'la credencial no entra al span');
  });

  it('la duración del span es el tiempo real de la tool', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      const span = startToolCall(info());
      await new Promise(r => setTimeout(r, 40));
      span.finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    const s = onlySpan(rx.bodies[0]);
    const ms = Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6;
    assert.ok(ms >= 35, `la duración (${ms}ms) refleja la espera real`);
    assert.ok(ms < 5000, `y no es un reloj roto (${ms}ms)`);
  });

  it('finish es idempotente: un span no se exporta dos veces', async () => {
    const rx = await otlpReceiver();
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      const span = startToolCall(info());
      span.finish({ responseBytes: 1 });
      span.finish({ errorCode: -32603, errorClass: 'exception' });
      await awaitTelemetryIdle();
    } finally {
      await rx.close();
    }
    assert.equal(rx.bodies.length, 1);
    assert.deepEqual(onlySpan(rx.bodies[0]).status, { code: 1 });
  });
});

// ───────────────────────── el exportador no puede romper nada ─────────────────────────

describe('un exportador que falla no rompe la llamada', () => {
  it('un receptor que responde 500 no lanza ni deja un rechazo sin manejar', async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => rejections.push(r);
    process.on('unhandledRejection', onRejection);
    const rx = await otlpReceiver(500);
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      startToolCall(info()).finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
      await new Promise(r => setImmediate(r));
    } finally {
      process.off('unhandledRejection', onRejection);
      await rx.close();
    }
    assert.equal(rx.bodies.length, 1, 'el intento se hizo');
    assert.deepEqual(rejections, [], 'y su fracaso no se escapó a ninguna parte');
  });

  it('un endpoint muerto no lanza: la llamada al MCP ya respondió', async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => rejections.push(r);
    process.on('unhandledRejection', onRejection);
    try {
      process.env.MCP_TELEMETRY = '1';
      // Puerto 1: nadie escucha ahí, la conexión se rechaza de inmediato.
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:1';
      startToolCall(info()).finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
      await new Promise(r => setImmediate(r));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    assert.deepEqual(rejections, []);
  });

  it('un endpoint que no es una URL http cae a modo log en vez de reventar', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'no-es-una-url';
    assert.equal(telemetryMode(), 'log');
  });
});

// ───────────────────────── modo log ─────────────────────────

describe('modo log', () => {
  it('una línea JSON por llamada, en stderr y JAMÁS en stdout', async () => {
    const cap = captureOutput();
    let err: string[] = [];
    let out: string[] = [];
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.MCP_TELEMETRY_MODE = 'log';
      startToolCall(info({ transport: 'stdio', caller: 'Cursor/0.42' })).finish({ responseBytes: 77 });
      await awaitTelemetryIdle();
    } finally {
      err = [...cap.err];
      out = [...cap.out];
      cap.restore();
    }

    assert.deepEqual(out, [], 'stdout es el canal del protocolo: no se toca');
    assert.equal(err.length, 1, 'exactamente una línea');
    assert.ok(err[0].endsWith('\n'));
    const line = JSON.parse(err[0]);
    assert.equal(line.span, 'tools/call search_products');
    assert.equal(line.kind, 'INTERNAL');
    assert.equal(line.status, 'OK');
    assert.match(line.trace_id, /^[0-9a-f]{32}$/);
    assert.match(line.span_id, /^[0-9a-f]{16}$/);
    assert.match(line.start_unix_nano, /^\d{19}$/);
    assert.deepEqual(line.service, { name: 'storefront-mcp', version: '9.9.9' });
    assert.deepEqual(line.attributes, {
      'mcp.server': 'storefront-mcp',
      'mcp.method': 'tools/call',
      'mcp.tool': 'search_products',
      'mcp.transport': 'stdio',
      'mcp.tool.kind': 'read',
      'mcp.caller': 'cursor',
      'mcp.args.count': 2,
      'mcp.response.bytes': 77,
    });
  });

  it('MCP_TELEMETRY_MODE=log gana aunque haya endpoint configurado', async () => {
    const rx = await otlpReceiver();
    const cap = captureOutput();
    let lines: string[] = [];
    try {
      process.env.MCP_TELEMETRY = '1';
      process.env.MCP_TELEMETRY_MODE = 'log';
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = rx.base;
      startToolCall(info()).finish({ responseBytes: 1 });
      await awaitTelemetryIdle();
    } finally {
      lines = [...cap.err];
      cap.restore();
      await rx.close();
    }
    assert.equal(lines.length, 1);
    assert.deepEqual(rx.bodies, [], 'no se contactó el endpoint');
  });

  it('sin endpoint el modo por defecto ya es log, sin pedir nada más', () => {
    assert.equal(telemetryMode(), 'log');
    process.env.MCP_TELEMETRY_MODE = 'otlp';
    assert.equal(telemetryMode(), 'log', 'otlp sin endpoint cae a log en vez de perder todo');
  });
});
