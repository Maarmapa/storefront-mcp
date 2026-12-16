#!/usr/bin/env node
// Standalone entrypoint: `npx storefront-mcp`.
//
// Default mode speaks MCP over **stdio** using the official
// @modelcontextprotocol/sdk — the transport MCP clients (Claude Desktop,
// Claude Code, the official MCP Registry) expect from an npx-runnable package.
// `--http [port]` serves the same protocol as plain JSON-RPC over HTTP on
// localhost instead (handy for curl), with the same contract as the Next.js
// route in src/app/api/mcp/route.ts — plus the opt-in confirmation page,
// because a package that can send confirmation emails has to be able to serve
// the link inside them.
//
// This file is TRANSPORT ONLY. Tool definitions, the privilege boundary and
// dispatch all come from src/lib — the exact same code the Next route runs.
//
// Privilege boundary per transport:
//   - stdio: there is no Authorization header. The process env IS the trust
//     boundary: whoever can set MCP_SECRET in the env owns the machine the
//     server runs on. So sensitive tools unlock when MCP_SECRET is set (any
//     non-empty value) and stay invisible/blocked when it is not.
//   - HTTP (--http, and the Next route): remote callers are untrusted, so the
//     real check applies — `Authorization: Bearer <MCP_SECRET>`, constant-time
//     compared, fail-closed when the env var is unset.

import { createServer as createHttpServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, McpError, type ServerResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getAdapters } from '../lib/adapters';
import { resolveCallerFromNode, trustedProxyHeader } from '../lib/client-ip';
import { RATE_LIMITED_CODE } from '../lib/errors';
import { confirmUrlBase, signingSecretState } from '../lib/optin';
import { confirmSubscriptionPage, renderConfirmPage, tokenFromBody } from '../lib/optin-page';
import {
  callTool,
  discoveryDescriptor,
  getServerDescription,
  getServerName,
  isAuthorizedHeader,
  PROTOCOL_VERSION,
  rpcError,
  SERVER_INSTRUCTIONS,
  SERVER_VERSION,
  cacheable,
  discoverResult,
  acceptsEventStream,
  CURSOR_MESSAGE,
  handleHttpBody,
  hasCursor,
  metaClientName,
  metaProblemOf,
  metaVersionOf,
  RESOURCE_TTL_MS,
  skillContext,
  ToolCallError,
  UnknownToolError,
  visibleTools,
} from '../lib/protocol';
import { readSkillResource, SKILL_URI, SKILLS_EXTENSION, skillEntry, skillResourceList } from '../lib/skills';
import { argsCount, otlpTracesUrl, sampleRate, startToolCall, telemetryEnabled, telemetryMode } from '../lib/telemetry';
import { SENSITIVE_TOOLS } from '../lib/tools';
import { checkoutMode, stockAlertMode, unreservedCheckoutPolicy } from '../lib/write-mode';

/** Path the confirmation page is served from in --http mode. */
const CONFIRM_PATH = '/api/stock-alert/confirm';

const HELP = `storefront-mcp v${SERVER_VERSION} — e-commerce storefront MCP server

Usage:
  storefront-mcp                MCP over stdio (for Claude Desktop / Claude Code / MCP clients)
  storefront-mcp --http [port]  plain JSON-RPC over HTTP (default 127.0.0.1:8787).
                                Also serves ${CONFIRM_PATH} (GET renders, POST writes).
  storefront-mcp --host <addr>  bind address for --http (default 127.0.0.1)
  storefront-mcp --help | --version

Environment:
  CATALOG_ADAPTER   "memory" (default: toy catalog + fake back office, inventory,
                    checkout and alerts) | "woocommerce" (catalog only)
  MCP_SECRET        unlocks the sensitive back-office tools, when the adapter has any.
                    stdio: presence of the variable unlocks them (no header exists).
                    HTTP:  callers must send "Authorization: Bearer <MCP_SECRET>".
  MCP_SERVER_NAME / MCP_SERVER_DESCRIPTION   override the advertised identity.
  TRUSTED_PROXY_HEADER   name of the header YOUR edge writes with the client IP
                    (x-vercel-forwarded-for, cf-connecting-ip, ...). Unset means
                    forwarding headers are ignored, because a caller can write them.

Telemetry (one span per tools/call — OFF unless turned on):
  MCP_TELEMETRY     "1" turns it on. Unset: no clock, no socket, no output.
  MCP_TELEMETRY_MODE   otlp | log. Default otlp when an endpoint is set, else log.
                    log writes one JSON line per call to STDERR, never stdout.
  MCP_TELEMETRY_SAMPLE  0..1 (default 1), fraction of SUCCESSFUL calls recorded.
                    Errors and blocked calls are always recorded.
  OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_HEADERS   collector base URL
                    (the exporter appends /v1/traces) and optional headers.
  Spans carry the tool name, argument COUNT, response SIZE and error code —
  never argument values, response content, headers, emails or order data.

Write tools (public but guarded — both DRY unless turned on by name):
  CHECKOUT_MODE     off | dry (default) | live   create_checkout
  STOCK_ALERT_MODE  off | dry (default) | live   subscribe_stock_alert
  CHECKOUT_UNRESERVED  refuse (default) | allow. In live mode, what to do when the
                    inventory adapter cannot HOLD units: refuse the order, or accept
                    that two simultaneous calls can sell the same stock twice.
  STOCK_ALERT_SIGNING_SECRET   HMAC key for double opt-in links, min 32 chars.
                    Without it no confirmation link can be issued and the alert
                    tool refuses (it never subscribes anyone without confirmation).
  STOCK_ALERT_CONFIRM_URL      public URL of the confirmation page. Required in
                    live mode: no URL, no email.
  STOCK_ALERT_PAGE_LOCALE      en (default) | es — language of that page.
  A write tool is only announced when the active adapter can honor it.
`;

// stdout is the protocol channel in stdio mode — humans get stderr.
function log(msg: string): void {
  process.stderr.write(`[storefront-mcp] ${msg}\n`);
}

/**
 * Say out loud, at startup, whether the write tools exist and whether they do
 * anything. An operator should never have to call a tool to find out if it is
 * armed.
 */
function writeToolStatus(tools: Array<{ name: string }>): string {
  const has = (n: string) => tools.some(t => t.name === n);
  // A missing tool has two very different causes and the operator needs the
  // right one: "you switched it off" is not "your adapter cannot do it".
  // Capability is reported FIRST, because an operator told "kill switch" will
  // set the mode to dry, see the tool still missing, and go looking in the
  // wrong file.
  const describe = (name: string, mode: string, capable: boolean, missingCapability: string) => {
    if (has(name)) return `${name}=${mode}`;
    if (!capable) return `${name}=absent (${missingCapability})`;
    return `${name}=off (kill switch)`;
  };
  const { catalog, inventory, checkout, notify } = getAdapters();
  return [
    describe(
      'create_checkout',
      checkoutMode(),
      !!checkout && !!inventory && typeof catalog.getQuote === 'function',
      'needs checkout + inventory adapters and catalog.getQuote',
    ),
    describe('subscribe_stock_alert', stockAlertMode(), !!notify, 'needs notify adapter'),
  ].join(', ');
}

/**
 * Say at startup whether telemetry is on and where it goes — printed only
 * when it IS on. A feature that is silent when off and silent when on gives an
 * operator no way to tell "the flag did not take" from "no calls yet". The
 * endpoint URL is printed; OTEL_EXPORTER_OTLP_HEADERS never is, because that
 * is where the collector credential lives.
 */
function telemetryStatus(): string | null {
  if (!telemetryEnabled()) return null;
  const mode = telemetryMode();
  const where = mode === 'otlp' ? otlpTracesUrl() : 'stderr (one JSON line per call)';
  const sample = sampleRate();
  return (
    `telemetry ON — mode=${mode} → ${where}` +
    (sample < 1 ? `, sampling ${sample} of successful calls (errors and blocks always recorded)` : '')
  );
}

/**
 * Configuration that is not wrong yet but will be the moment someone flips a
 * switch. Printed once, at startup, where an operator can still act on it.
 */
function startupWarnings(): string[] {
  const warnings: string[] = [];
  const { inventory } = getAdapters();

  const secret = signingSecretState();
  if (stockAlertMode() === 'live') {
    if (secret === 'missing') {
      warnings.push(
        'STOCK_ALERT_MODE=live but STOCK_ALERT_SIGNING_SECRET is not set: the alert tool will ' +
          'refuse every call. Generate one with `openssl rand -hex 32`.',
      );
    } else if (secret === 'too_short') {
      warnings.push(
        'STOCK_ALERT_SIGNING_SECRET is shorter than 32 characters and is being treated as absent. ' +
          'A guessable signing key lets anyone mint a confirmation token for any address.',
      );
    }
    if (!confirmUrlBase()) {
      warnings.push(
        'STOCK_ALERT_MODE=live but no confirmation URL is configured (STOCK_ALERT_CONFIRM_URL or ' +
          `NEXT_PUBLIC_SITE_URL): the alert tool will refuse rather than mail a dead link. In ` +
          `--http mode this process serves that page at ${CONFIRM_PATH}.`,
      );
    }
  }

  if (checkoutMode() === 'live' && inventory && typeof inventory.reserve !== 'function') {
    warnings.push(
      unreservedCheckoutPolicy() === 'allow'
        ? 'CHECKOUT_MODE=live with CHECKOUT_UNRESERVED=allow and an inventory adapter that cannot ' +
          'reserve: concurrent calls CAN oversell. Every receipt says so.'
        : 'CHECKOUT_MODE=live but this inventory adapter cannot reserve units, so live orders will ' +
          'be refused. Implement InventoryAdapter.reserve, or set CHECKOUT_UNRESERVED=allow to ' +
          'accept the oversell risk deliberately.',
    );
  }

  return warnings;
}

// ───────────────────────── stdio mode (default) ─────────────────────────

async function runStdio(): Promise<void> {
  // The env is the trust boundary on stdio: see the header comment.
  const authorized = !!process.env.MCP_SECRET;

  const server = new Server(
    { name: getServerName(), version: SERVER_VERSION, description: getServerDescription() },
    // `resources` + the skills extension: the server ships its own instructions
    // as a skill (SEP-2640, src/lib/skills.ts), same as the HTTP transports.
    {
      capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // 2026-07-28 `_meta` on stdio too: a version this server does not serve is
  // refused with the list it does, a modern request without clientCapabilities
  // is malformed. Same function the HTTP transports run.
  const checkMeta = (params: unknown) => {
    const problem = metaProblemOf(params);
    if (problem) throw new McpError(problem.code, problem.message, problem.data);
  };

  // Request schemas with `method` fixed and `params` any object: a missing or
  // mistyped field is OUR -32602 with a message, not the SDK's -32603 wrapping
  // a zod dump, so stdio answers the same request the same way HTTP does.
  const loose = <M extends string>(method: M) =>
    z.object({ method: z.literal(method), params: z.object({}).passthrough().optional() });
  const rejectCursor = (params: unknown) => {
    if (hasCursor(params)) throw new McpError(ErrorCode.InvalidParams, CURSOR_MESSAGE);
  };

  server.setRequestHandler(loose('tools/list'), async req => {
    checkMeta(req.params);
    rejectCursor(req.params);
    return {
      // Same boundary as the HTTP route: unauthorized callers never even see
      // the sensitive tools.
      resultType: 'complete',
      ...cacheable(authorized),
      tools: visibleTools(authorized) as unknown as Tool[],
    } as unknown as ServerResult;
  });

  server.setRequestHandler(CallToolRequestSchema, async req => {
    checkMeta(req.params);
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    // The same span the HTTP transports open (src/lib/protocol.ts), with the
    // transport this one actually is. Off unless MCP_TELEMETRY=1, and when it
    // is on it writes to stderr or to the OTLP endpoint — never to stdout,
    // which on this transport is the protocol channel.
    //
    // There is no session on stdio: one process, one client, and no id to
    // hash. The caller hint is whatever the client calls itself.
    const span = startToolCall({
      service: { name: getServerName(), version: SERVER_VERSION },
      transport: 'stdio',
      tool: name,
      argsCount: argsCount(args),
      caller: metaClientName(req.params) ?? server.getClientVersion()?.name,
    });
    if (SENSITIVE_TOOLS.has(name) && !authorized) {
      span.finish({ blocked: true, errorCode: -32001, errorClass: 'jsonrpc' });
      throw new McpError(-32001, `Tool '${name}' requires authentication (set MCP_SECRET in the env)`);
    }
    try {
      // One local process talking to one client on one machine: the caller IS
      // identified, and it is this process.
      const result = await callTool(name, args, {
        clientKey: 'stdio',
        attributed: true,
      });
      const text = JSON.stringify(result, null, 2);
      span.finish({ responseBytes: Buffer.byteLength(text, 'utf8') });
      return { resultType: 'complete', content: [{ type: 'text', text }] };
    } catch (e) {
      // Same code the HTTP transports answer, and what this server has always answered.
      if (e instanceof UnknownToolError) {
        span.finish({ errorCode: ErrorCode.MethodNotFound, errorClass: 'jsonrpc' });
        throw new McpError(ErrorCode.MethodNotFound, e.message);
      }
      if (e instanceof ToolCallError) {
        span.finish({ errorCode: e.code, errorClass: 'tool_error', blocked: e.code === RATE_LIMITED_CODE });
        throw new McpError(e.code, e.message);
      }
      span.finish({ errorCode: ErrorCode.InternalError, errorClass: 'exception' });
      throw new McpError(ErrorCode.InternalError, `Tool error: ${(e as Error).message}`);
    }
  });

  // ───────── Skills over MCP (SEP-2640) ─────────
  // The SDK's result union does not know the extension's two methods, so their
  // results are cast; the wire shape is the one the extension specifies.
  // The SDK itself still negotiates up to 2025-11-25 through `initialize`.
  // server/discover is answered here so a 2026-07-28 client (the revision the
  // Skills extension needs) can pick that version and go stateless; the
  // handlers below are the same code on either path.
  const ServerDiscoverRequestSchema = z.object({
    method: z.literal('server/discover'),
    params: z.object({}).passthrough().optional(),
  });
  server.setRequestHandler(ServerDiscoverRequestSchema, async req => {
    checkMeta(req.params);
    return discoverResult() as unknown as ServerResult;
  });
  server.setRequestHandler(loose('resources/list'), async req => {
    checkMeta(req.params);
    rejectCursor(req.params);
    return { resultType: 'complete', ...cacheable(authorized), resources: skillResourceList() } as unknown as ServerResult;
  });
  server.setRequestHandler(loose('resources/templates/list'), async req => {
    checkMeta(req.params);
    rejectCursor(req.params);
    return { resultType: 'complete', ...cacheable(false), resourceTemplates: [] } as unknown as ServerResult;
  });
  server.setRequestHandler(loose('resources/read'), async req => {
    checkMeta(req.params);
    const uri = req.params?.uri;
    if (typeof uri !== 'string') throw new McpError(ErrorCode.InvalidParams, 'Invalid params: resources/read requires params.uri');
    const file = readSkillResource(uri, skillContext(authorized));
    if (!file) {
      // -32602 since 2026-07-28, -32002 before: pick by the version the caller stamped.
      const modern = metaVersionOf(req.params) === '2026-07-28';
      throw new McpError(modern ? -32602 : -32002, `Resource not found: ${uri}`);
    }
    return { resultType: 'complete', ...cacheable(authorized, RESOURCE_TTL_MS), contents: [file] } as unknown as ServerResult;
  });
  const SkillsGetRequestSchema = loose('skills/get');
  server.setRequestHandler(loose('skills/list'), async req => {
    checkMeta(req.params);
    rejectCursor(req.params);
    return {
      resultType: 'complete',
      ...cacheable(authorized),
      skills: [skillEntry(skillContext(authorized))],
    } as unknown as ServerResult;
  });
  server.setRequestHandler(SkillsGetRequestSchema, async req => {
    checkMeta(req.params);
    const uri = req.params?.uri;
    if (typeof uri !== 'string') {
      throw new McpError(ErrorCode.InvalidParams, 'Invalid params: skills/get requires params.uri (the SKILL.md URI)');
    }
    if (uri !== SKILL_URI) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown skill: ${uri}. This server serves ${SKILL_URI}.`);
    }
    return {
      resultType: 'complete',
      ...cacheable(authorized),
      skill: skillEntry(skillContext(authorized)),
    } as unknown as ServerResult;
  });

  await server.connect(new StdioServerTransport());
  const tools = visibleTools(authorized);
  log(
    `stdio ready — adapter=${process.env.CATALOG_ADAPTER || 'memory'}, ` +
      `tools=${tools.length} (sensitive ${authorized ? 'unlocked via MCP_SECRET' : 'hidden: MCP_SECRET not set'}` +
      `; write tools: ${writeToolStatus(tools)})`,
  );
  const telemetry = telemetryStatus();
  if (telemetry) log(telemetry);
  for (const w of startupWarnings()) log(`WARNING: ${w}`);
}

// ───────────────────────── --http mode ─────────────────────────

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB is plenty for JSON-RPC

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function runHttp(port: number, host: string): void {
  const server = createHttpServer(async (req, res) => {
    const sendJson = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const sendPage = (page: { status: number; headers: Record<string, string>; html: string }) => {
      res.writeHead(page.status, page.headers);
      res.end(page.html);
    };

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // ── The double opt-in confirmation page.
    //
    // It lives here, and not only in the Next.js app, because the npm package
    // ships lib + cli and nothing else. An operator who installs via npx, sets
    // a signing secret and goes live would otherwise be mailing real people a
    // link that nothing they installed can serve.
    if (path === CONFIRM_PATH) {
      if (req.method === 'GET') {
        sendPage(await renderConfirmPage(url.searchParams.get('token') ?? ''));
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req).catch(() => '');
        sendPage(await confirmSubscriptionPage(tokenFromBody(req.headers['content-type'] ?? '', body)));
        return;
      }
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Use GET to view the confirmation page and POST to confirm.');
      return;
    }

    if (req.method === 'GET') {
      // A 2025-revision client asking for text/event-stream is opening the
      // server→client stream; this server opens none, and the transport's
      // answer for that is 405. Anyone else gets the discovery descriptor.
      if (acceptsEventStream(req.headers.accept)) {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
        res.end(JSON.stringify(rpcError(null, -32600, 'This server opens no server-to-client stream; POST JSON-RPC requests instead')));
        return;
      }
      sendJson(200, discoveryDescriptor('http'));
      return;
    }
    if (req.method !== 'POST') {
      sendJson(405, rpcError(null, -32600, 'Use POST for JSON-RPC (GET returns the descriptor)'));
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(400, rpcError(null, -32700, 'Parse error'));
      return;
    }

    // Real Bearer auth here — HTTP callers are untrusted, exactly like the
    // Next.js route.
    const authorized = isAuthorizedHeader(req.headers.authorization);
    // Same resolver as the Next.js route. On this transport there IS a socket,
    // so the peer address identifies the caller even with no proxy in front —
    // and forwarding headers are ignored unless the operator declared one,
    // because with no proxy they are just text the caller typed.
    const ctx = resolveCallerFromNode(req.headers, req.socket.remoteAddress);

    // Shape check, 2026-07-28 header validation (MCP-Protocol-Version,
    // Mcp-Method, Mcp-Name), dispatch and HTTP status, shared with the Next
    // route so the two cannot disagree. Node lowercases header names.
    const header = (name: string) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const reply = await handleHttpBody(body, header, authorized, ctx);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(reply.status, reply.payload);
  });

  server.listen(port, host, () => {
    log(`HTTP ready on http://${host}:${port} — protocol ${PROTOCOL_VERSION} (and 2026-07-28 via server/discover)`);
    log(`opt-in confirmation page: http://${host}:${port}${CONFIRM_PATH}`);
    log(
      `adapter=${process.env.CATALOG_ADAPTER || 'memory'}, sensitive tools ` +
        (process.env.MCP_SECRET
          ? 'enabled with "Authorization: Bearer <MCP_SECRET>"'
          : 'blocked for everyone (MCP_SECRET not set — fail-closed)'),
    );
    const trusted = trustedProxyHeader();
    log(
      trusted
        ? `caller identity: "${trusted}" (declared via TRUSTED_PROXY_HEADER). Make sure only your ` +
          'edge can reach this port, or that header is just text a caller can write.'
        : 'caller identity: socket address (no TRUSTED_PROXY_HEADER set, so forwarding headers are ' +
          'ignored). Behind a proxy, set TRUSTED_PROXY_HEADER or every caller looks like the proxy.',
    );
    log(`write tools: ${writeToolStatus(visibleTools(false))}`);
    const telemetry = telemetryStatus();
    if (telemetry) log(telemetry);
    for (const w of startupWarnings()) log(`WARNING: ${w}`);
  });
}

// ───────────────────────── arg parsing ─────────────────────────

function main(): void {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const hostIdx = args.indexOf('--host');
  const host = hostIdx !== -1 && args[hostIdx + 1] && !args[hostIdx + 1].startsWith('-')
    ? args[hostIdx + 1]
    : '127.0.0.1';

  const httpIdx = args.indexOf('--http');
  if (httpIdx !== -1) {
    const portArg = args[httpIdx + 1];
    const port = portArg && /^\d+$/.test(portArg) ? Number(portArg) : 8787;
    if (port < 1 || port > 65535) {
      log(`invalid port: ${portArg}`);
      process.exit(1);
    }
    runHttp(port, host);
    return;
  }

  const known = new Set(['--http', '--host']);
  const unknown = args.filter((a, i) => a.startsWith('-') && !known.has(a) && args[i - 1] !== '--host');
  if (unknown.length > 0) {
    log(`unknown option: ${unknown[0]}`);
    process.stdout.write(HELP);
    process.exit(1);
  }

  runStdio().catch(e => {
    log(`fatal: ${(e as Error).message}`);
    process.exit(1);
  });
}

main();
