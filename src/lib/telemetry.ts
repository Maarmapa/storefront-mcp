// Telemetría por llamada: un span por cada tools/call. APAGADA por defecto.
//
// Sin MCP_TELEMETRY=1 este módulo no lee el reloj, no abre sockets y no
// escribe nada en ninguna parte: `startToolCall` devuelve un span mudo que ya
// existe y `finish()` no hace nada.
//
// ─────────────── LA REGLA QUE ESTE ARCHIVO EXISTE PARA SOSTENER ───────────────
//
// Observar una tienda es observar carritos, correos y pedidos de personas
// reales. Por eso acá no hay "registra el request y listo": hay una LISTA
// BLANCA de atributos y todo lo que no esté en ella se cae, incluso si alguien
// más arriba lo agrega por descuido. `redactAttributes` es pura y
// tests/telemetry.test.ts le pasa basura a propósito.
//
// Se registra: el NOMBRE de la tool, cuántos argumentos traía, cuántos bytes
// pesó la respuesta, si una guardia la bloqueó y con qué código terminó.
// Nunca se registra: los VALORES de esos argumentos, el contenido de la
// respuesta, headers, cookies, IPs, correos, datos de pedidos o clientes,
// tokens, rutas de archivo ni mensajes de error libres.
//
// En stdio el stdout es el canal del protocolo, así que la telemetría sale por
// stderr (modo log) o por HTTP (modo otlp) y JAMÁS por stdout. El envío es
// fire-and-forget: un exportador caído, lento o que responde 500 no cambia ni
// atrasa la respuesta del MCP.
//
// La forma del span (nombre y atributos) es una convención COMPARTIDA con los
// otros servidores MCP. Cambiarla acá los saca a todos del mismo dashboard.

import { createHash, randomBytes } from 'node:crypto';
import { CORE_TOOLS, SENSITIVE_TOOLS, WRITE_TOOLS, catalogToolDefs } from './tools';

// ───────────────────────── tipos de la convención ─────────────────────────

export type Transport = 'http' | 'stdio';
export type ToolKind = 'read' | 'write' | 'admin' | 'unknown';
export type ErrorClass = 'jsonrpc' | 'tool_error' | 'exception';
export type CallerFamily = 'claude' | 'mcpjam' | 'cursor' | 'otro';
export type TelemetryMode = 'otlp' | 'log';
export type SpanStatus = 'OK' | 'ERROR';
/** SERVER cuando el servidor es remoto (HTTP); INTERNAL en stdio. */
export type SpanKind = 'SERVER' | 'INTERNAL';

/** El único valor que un atributo puede tener después de pasar por la lista blanca. */
export type AttributeValue = string | number | boolean;
export type TelemetryAttributes = Record<string, AttributeValue>;

/** El método es siempre este: el span describe una llamada a herramienta. */
export const MCP_METHOD = 'tools/call';

/** Cuánto espera el exportador antes de rendirse. No bloquea la respuesta igual. */
export const EXPORT_TIMEOUT_MS = 2000;

// ───────────────────────── configuración (toda por env) ─────────────────────────

// Todo se lee en cada llamada, no al importar: así un test puede mover una
// variable sin reiniciar el proceso, y un operador puede confiar en que el
// valor que mira es el que está en el ambiente ahora.

/** MCP_TELEMETRY=1 y nada más la enciende. Cualquier otro valor la deja apagada. */
export function telemetryEnabled(): boolean {
  return (process.env.MCP_TELEMETRY ?? '').trim() === '1';
}

/**
 * MCP_TELEMETRY_SAMPLE en [0,1], 1 por defecto. Un valor que no sea un número
 * de ese rango vuelve a 1: una variable mal escrita no puede apagar la
 * observabilidad en silencio, que es la falla que uno descubre justo cuando
 * necesita los datos.
 */
export function sampleRate(): number {
  const raw = (process.env.MCP_TELEMETRY_SAMPLE ?? '').trim();
  if (raw === '') return 1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1;
}

/** OTEL_EXPORTER_OTLP_ENDPOINT es la base; el exportador le agrega /v1/traces. */
export function otlpTracesUrl(): string | null {
  const base = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  if (!base) return null;
  if (!/^https?:\/\//i.test(base)) return null;
  return `${base}/v1/traces`;
}

/**
 * OTEL_EXPORTER_OTLP_HEADERS, formato `clave=valor,clave2=valor2`. Se parsea
 * pero nunca se imprime: suele traer la credencial del backend de trazas.
 */
export function otlpHeaders(): Record<string, string> {
  const raw = (process.env.OTEL_EXPORTER_OTLP_HEADERS ?? '').trim();
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

/**
 * otlp si hay endpoint, log si no. MCP_TELEMETRY_MODE=log fuerza la línea
 * JSON; MCP_TELEMETRY_MODE=otlp sin endpoint cae igual a log, porque "exportar
 * a ninguna parte" sería perder todo sin avisar.
 */
export function telemetryMode(): TelemetryMode {
  const raw = (process.env.MCP_TELEMETRY_MODE ?? '').trim().toLowerCase();
  if (raw === 'log') return 'log';
  return otlpTracesUrl() ? 'otlp' : 'log';
}

// ───────────────────────── normalizadores puros ─────────────────────────

/** Los nombres de tool que este paquete puede responder, sin contar privilegios ni modos. */
const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CORE_TOOLS.map(t => t.name),
  // Con todas las capacidades prendidas: acá interesa el universo de nombres
  // de lectura que existen, no cuáles anuncia este deployment.
  ...catalogToolDefs({ promotions: true, quote: true, variantCharts: true }).map(t => t.name),
]);

/**
 * La clasificación que el código ya tenía, leída de donde ya estaba: las ops
 * tools son el back office (admin), WRITE_TOOLS son las que escriben, el resto
 * del catálogo es lectura. Un nombre que este servidor no conoce es "unknown",
 * nunca se adivina.
 */
export function toolKind(tool: string): ToolKind {
  if (SENSITIVE_TOOLS.has(tool)) return 'admin';
  if (WRITE_TOOLS.has(tool)) return 'write';
  if (READ_TOOL_NAMES.has(tool)) return 'read';
  return 'unknown';
}

/**
 * El id de sesión se guarda como sha256 truncado a 12 hex, nunca crudo: sirve
 * para agrupar llamadas de una misma sesión en el dashboard y no sirve para
 * nada más.
 */
export function shortSessionId(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

const CALLER_PATTERNS: ReadonlyArray<readonly [RegExp, CallerFamily]> = [
  [/claude|anthropic/, 'claude'],
  [/mcpjam/, 'mcpjam'],
  [/cursor/, 'cursor'],
];

/**
 * Familia del cliente, no su user-agent. El user-agent crudo trae versiones,
 * sistema operativo y a veces el nombre del equipo de alguien; la familia
 * responde la única pregunta que el dashboard hace ("¿quién llama más?") sin
 * nada de eso.
 */
export function callerFamily(raw: string): CallerFamily {
  const s = raw.toLowerCase();
  for (const [re, family] of CALLER_PATTERNS) if (re.test(s)) return family;
  return 'otro';
}

/** Cuántos argumentos traía la llamada. El número, nunca las claves ni los valores. */
export function argsCount(value: unknown): number {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).length : 0;
}

/**
 * Un nombre de tool es texto que escribe quien llama. Para las tools reales es
 * un identificador corto; cualquier otra cosa es texto libre de un
 * desconocido, y texto libre de un desconocido no entra a la telemetría.
 */
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

// ───────────────────────── la lista blanca ─────────────────────────

type AttributeSpec =
  | { kind: 'string'; values?: ReadonlySet<string>; pattern?: RegExp; maxLength?: number }
  | { kind: 'int'; min?: number }
  | { kind: 'bool' };

/**
 * Deny-by-default. Esta tabla es la lista completa de lo que puede viajar: si
 * un atributo no está acá, no sale, y si está pero con el tipo o el valor
 * equivocado, tampoco. El orden fija el orden de los atributos en el payload,
 * así dos spans iguales se ven iguales.
 */
export const ALLOWED_ATTRIBUTES: ReadonlyArray<readonly [string, AttributeSpec]> = [
  ['mcp.server', { kind: 'string', maxLength: 80 }],
  ['mcp.method', { kind: 'string', values: new Set([MCP_METHOD]) }],
  ['mcp.tool', { kind: 'string', pattern: TOOL_NAME_RE }],
  ['mcp.transport', { kind: 'string', values: new Set<string>(['http', 'stdio']) }],
  ['mcp.tool.kind', { kind: 'string', values: new Set<string>(['read', 'write', 'admin', 'unknown']) }],
  ['mcp.session.id', { kind: 'string', pattern: /^[0-9a-f]{12}$/ }],
  ['mcp.caller', { kind: 'string', values: new Set<string>(['claude', 'mcpjam', 'cursor', 'otro']) }],
  ['mcp.args.count', { kind: 'int', min: 0 }],
  ['mcp.response.bytes', { kind: 'int', min: 0 }],
  ['mcp.guard.blocked', { kind: 'bool' }],
  ['rpc.jsonrpc.error_code', { kind: 'int' }],
  ['mcp.error.class', { kind: 'string', values: new Set<string>(['jsonrpc', 'tool_error', 'exception']) }],
];

/** Los nombres de la lista blanca, para los tests y para quien lea el dashboard. */
export const ALLOWED_ATTRIBUTE_NAMES: ReadonlyArray<string> = ALLOWED_ATTRIBUTES.map(([name]) => name);

function acceptString(value: unknown, spec: Extract<AttributeSpec, { kind: 'string' }>): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Los caracteres de control no describen nada y sí pueden inyectar una línea
  // falsa en el modo log.
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  if (spec.values && !spec.values.has(clean)) return undefined;
  if (spec.pattern && !spec.pattern.test(clean)) return undefined;
  return spec.maxLength ? clean.slice(0, spec.maxLength) : clean;
}

/**
 * La función pura que decide qué viaja. Recibe lo que sea y devuelve SOLO
 * atributos de la lista blanca, con el tipo y el valor correctos. No conoce
 * env, ni red, ni reloj: se puede probar con basura hostil y se prueba.
 */
export function redactAttributes(raw: Record<string, unknown>): TelemetryAttributes {
  const out: TelemetryAttributes = {};
  for (const [name, spec] of ALLOWED_ATTRIBUTES) {
    const value = raw[name];
    if (value === undefined || value === null) continue;
    if (spec.kind === 'bool') {
      if (typeof value === 'boolean') out[name] = value;
      continue;
    }
    if (spec.kind === 'int') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) continue;
      if (spec.min !== undefined && value < spec.min) continue;
      out[name] = value;
      continue;
    }
    const s = acceptString(value, spec);
    if (s !== undefined) out[name] = s;
  }
  return out;
}

// ───────────────────────── el span ─────────────────────────

export interface ServiceInfo {
  /** service.name del Resource, y también el atributo mcp.server. */
  name: string;
  /** service.version del Resource. */
  version: string;
}

/** Lo que se sabe ANTES de ejecutar la tool. */
export interface ToolCallInfo {
  service: ServiceInfo;
  transport: Transport;
  tool: string;
  argsCount: number;
  /** Id de sesión crudo si el transporte tiene uno. Se hashea acá; nunca sale entero. */
  sessionId?: string | null;
  /** Pista del cliente (clientInfo.name o user-agent). Se normaliza a familia. */
  caller?: string | null;
}

/** Lo que se sabe DESPUÉS, y que decide el status del span. */
export interface ToolCallOutcome {
  /** Tamaño de la respuesta en bytes. El tamaño, no el contenido. */
  responseBytes?: number;
  /** La llamada fue denegada por una guardia o una allowlist antes de ejecutarse. */
  blocked?: boolean;
  /** Código del error JSON-RPC con el que se respondió, si hubo. */
  errorCode?: number;
  errorClass?: ErrorClass;
  /** El resultado venía marcado como error de herramienta (CallToolResult.isError). */
  isError?: boolean;
}

/** El span abierto. `finish` es idempotente: la segunda llamada no hace nada. */
export interface ToolCallSpan {
  finish(outcome?: ToolCallOutcome): void;
}

/** El span de cuando la telemetría está apagada: uno solo, compartido, que no hace nada. */
const NOOP_SPAN: ToolCallSpan = Object.freeze({ finish() {} });

/** Un span terminado, listo para serializar en cualquiera de los dos modos. */
export interface SpanRecord {
  name: string;
  kind: SpanKind;
  traceId: string;
  spanId: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: SpanStatus;
  service: ServiceInfo;
  attributes: TelemetryAttributes;
}

/** Nombre del span, igual en todos los servidores: "tools/call <tool>". */
export function spanName(tool: string): string {
  const clean = TOOL_NAME_RE.test(tool) ? tool : 'unknown';
  return `${MCP_METHOD} ${clean}`;
}

/**
 * Status ERROR si hubo error JSON-RPC, si el resultado venía marcado como
 * error de herramienta o si se escapó una excepción. OK en cualquier otro caso.
 */
export function spanStatus(outcome: ToolCallOutcome): SpanStatus {
  return outcome.errorCode !== undefined || outcome.isError === true || outcome.errorClass !== undefined
    ? 'ERROR'
    : 'OK';
}

/**
 * Los atributos crudos de una llamada, antes de la lista blanca. Separado de
 * `redactAttributes` a propósito: esta función arma, la otra decide. Si alguien
 * agrega acá un campo nuevo, la lista blanca lo bota igual.
 */
export function toolCallAttributes(info: ToolCallInfo, outcome: ToolCallOutcome): TelemetryAttributes {
  const raw: Record<string, unknown> = {
    'mcp.server': info.service.name,
    'mcp.method': MCP_METHOD,
    'mcp.tool': info.tool,
    'mcp.transport': info.transport,
    'mcp.tool.kind': toolKind(info.tool),
    'mcp.args.count': info.argsCount,
  };
  // Opcionales: se omiten cuando no se saben, en vez de inventar un valor.
  // Un hueco en el dashboard es honesto; un "otro" que en realidad es "no
  // llegó ninguna pista" no lo es.
  if (info.sessionId) raw['mcp.session.id'] = shortSessionId(info.sessionId);
  if (info.caller) raw['mcp.caller'] = callerFamily(info.caller);
  if (outcome.responseBytes !== undefined) raw['mcp.response.bytes'] = outcome.responseBytes;
  if (outcome.blocked) raw['mcp.guard.blocked'] = true;
  if (outcome.errorCode !== undefined) raw['rpc.jsonrpc.error_code'] = outcome.errorCode;
  if (outcome.errorClass) raw['mcp.error.class'] = outcome.errorClass;
  return redactAttributes(raw);
}

/**
 * ¿Se registra esta llamada? Los errores y las llamadas bloqueadas SIEMPRE, sin
 * importar el muestreo: son exactamente las que uno va a buscar después.
 * Pura y con el dado afuera para poder probarla.
 */
export function shouldRecord(always: boolean, rate: number, roll: number): boolean {
  if (always) return true;
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return roll < rate;
}

// ───────────────────────── serialización ─────────────────────────

function otlpValue(value: AttributeValue): Record<string, unknown> {
  if (typeof value === 'boolean') return { boolValue: value };
  // En la codificación JSON de protobuf un int64 viaja como string.
  if (typeof value === 'number') return { intValue: String(value) };
  return { stringValue: value };
}

function otlpAttributes(attributes: TelemetryAttributes): Array<Record<string, unknown>> {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: otlpValue(value) }));
}

/** Códigos de SpanKind de OTLP: 1 INTERNAL, 2 SERVER. */
const OTLP_KIND: Record<SpanKind, number> = { INTERNAL: 1, SERVER: 2 };
/** Códigos de StatusCode de OTLP: 1 OK, 2 ERROR. */
const OTLP_STATUS: Record<SpanStatus, number> = { OK: 1, ERROR: 2 };

/** El cuerpo exacto que se POSTea a /v1/traces (OTLP/HTTP, codificación JSON). */
export function toOtlpPayload(record: SpanRecord): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: otlpAttributes({
            'service.name': record.service.name,
            'service.version': record.service.version,
          }),
        },
        scopeSpans: [
          {
            scope: { name: 'storefront-mcp/telemetry' },
            spans: [
              {
                traceId: record.traceId,
                spanId: record.spanId,
                name: record.name,
                kind: OTLP_KIND[record.kind],
                startTimeUnixNano: record.startTimeUnixNano,
                endTimeUnixNano: record.endTimeUnixNano,
                attributes: otlpAttributes(record.attributes),
                status: { code: OTLP_STATUS[record.status] },
              },
            ],
          },
        ],
      },
    ],
  };
}

/** La misma información en una línea JSON, para el modo log. Mismos campos. */
export function toLogLine(record: SpanRecord): string {
  return JSON.stringify({
    span: record.name,
    kind: record.kind,
    trace_id: record.traceId,
    span_id: record.spanId,
    start_unix_nano: record.startTimeUnixNano,
    end_unix_nano: record.endTimeUnixNano,
    status: record.status,
    service: { name: record.service.name, version: record.service.version },
    attributes: record.attributes,
  });
}

// ───────────────────────── salida ─────────────────────────

const inFlight = new Set<Promise<unknown>>();

/**
 * Espera a que no queden envíos en vuelo. Es para los tests y para un apagado
 * ordenado; el camino normal NUNCA espera, porque esperar sería exactamente lo
 * que este módulo promete no hacer.
 */
export async function awaitTelemetryIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

function writeLogLine(record: SpanRecord): void {
  // stderr, nunca stdout: en stdio el stdout es el canal del protocolo y una
  // línea de más lo rompe.
  const line = `${toLogLine(record)}\n`;
  try {
    if (typeof process !== 'undefined' && process.stderr && typeof process.stderr.write === 'function') {
      process.stderr.write(line);
    } else {
      console.error(line.trimEnd());
    }
  } catch {
    // Ni siquiera un stderr cerrado puede tumbar una llamada a herramienta.
  }
}

async function postOtlp(record: SpanRecord): Promise<void> {
  const url = otlpTracesUrl();
  if (!url || typeof fetch !== 'function') return;
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...otlpHeaders() },
    body: JSON.stringify(toOtlpPayload(record)),
    signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
  });
}

function emit(record: SpanRecord): void {
  if (telemetryMode() === 'log') {
    writeLogLine(record);
    return;
  }
  // Fire-and-forget con el error ya tragado: nadie espera esta promesa y nadie
  // puede recibir un rechazo desde ella.
  const task = postOtlp(record).catch(() => {});
  inFlight.add(task);
  void task.then(() => inFlight.delete(task));
}

// ───────────────────────── la API que usan los transportes ─────────────────────────

/**
 * Abre un span para una tools/call. Con la telemetría apagada devuelve el span
 * mudo sin leer el reloj ni asignar nada.
 *
 * Cada llamada es su propia traza: este servidor no continúa un traceparent
 * entrante todavía, así que el span es raíz y no tiene padre.
 */
export function startToolCall(info: ToolCallInfo): ToolCallSpan {
  if (!telemetryEnabled()) return NOOP_SPAN;

  const startWallMs = Date.now();
  const startHr = process.hrtime.bigint();
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  let done = false;

  return {
    finish(outcome: ToolCallOutcome = {}) {
      if (done) return;
      done = true;
      try {
        const status = spanStatus(outcome);
        // Los errores y los bloqueos no se muestrean nunca.
        if (!shouldRecord(status === 'ERROR' || outcome.blocked === true, sampleRate(), Math.random())) return;
        // La duración es tiempo real medido con el reloj monótono; el inicio
        // es el reloj de pared, que es lo que el dashboard ordena.
        const durationNs = process.hrtime.bigint() - startHr;
        const startNs = BigInt(startWallMs) * 1_000_000n;
        emit({
          name: spanName(info.tool),
          kind: info.transport === 'http' ? 'SERVER' : 'INTERNAL',
          traceId,
          spanId,
          startTimeUnixNano: startNs.toString(),
          endTimeUnixNano: (startNs + durationNs).toString(),
          status,
          service: info.service,
          attributes: toolCallAttributes(info, outcome),
        });
      } catch {
        // Un bug en la telemetría no puede ser un error del MCP.
      }
    },
  };
}
