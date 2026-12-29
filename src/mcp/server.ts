import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { ChatScope } from '../types.ts';

const MAX_BODY_BYTES = 1024 * 1024;

export interface McpToolHandlers {
  onReply(input: {
    request_id?: string;
    scope?: ChatScope;
    target_id?: string;
    markdown: string;
  }): Promise<unknown>;
  onRecent(input: { limit?: number }): Promise<unknown>;
  onStatus(): Promise<unknown>;
}

export interface DingTalkMcpServerOptions {
  port?: number;
  token: string;
  handlers: McpToolHandlers;
  log?: (msg: string) => void;
}

const MCP_TOOLS = [
  {
    name: 'dingtalk_reply',
    description: '将处理结果回复给钉钉原单聊或原群聊。提供 request_id 时会自动填充会话目标；在 confirm 模式下会生成待确认草稿，在 auto 模式下会直接发送。',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: '来信消息中提供的 request_id（推荐优先传递）' },
        scope: { type: 'string', enum: ['direct', 'group'], description: '会话类型（未传 request_id 时必填）' },
        target_id: { type: 'string', description: '钉钉会话 ID（群聊为 conversation_id，单聊为 sender_open_dingtalk_id）' },
        markdown: { type: 'string', description: '要发回钉钉的 Markdown 回复正文' }
      },
      required: ['markdown']
    }
  },
  {
    name: 'dingtalk_recent',
    description: '查询最近从钉钉转发给 Orca Bot 的消息记录与回复状态。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 10' }
      }
    }
  },
  {
    name: 'dingtalk_status',
    description: '查看当前 oneinone 钉钉监听状态、绑定 Bot、回复模式及待确认草稿数量。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
] as const;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function tokenMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Payload too large') as Error & { statusCode?: number };
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body') as Error & { statusCode?: number };
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

export class DingTalkMcpServer {
  private readonly preferredPort: number;
  private readonly token: string;
  private readonly handlers: McpToolHandlers;
  private readonly log?: (msg: string) => void;
  private server: Server | null = null;
  private actualPort = 0;

  constructor(options: DingTalkMcpServerOptions) {
    this.preferredPort = options.port ?? 19831;
    this.token = options.token;
    this.handlers = options.handlers;
    this.log = options.log;
  }

  isRunning(): boolean {
    return this.server !== null && this.actualPort > 0;
  }

  getPort(): number {
    return this.actualPort;
  }

  getUrl(): string {
    if (!this.actualPort) return '';
    return `http://127.0.0.1:${this.actualPort}/mcp/${this.token}`;
  }

  async start(): Promise<string> {
    if (this.server && this.actualPort > 0) {
      return this.getUrl();
    }

    try {
      await this.listenOn(this.preferredPort);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (this.preferredPort !== 0 && code === 'EADDRINUSE') {
        this.log?.(`MCP port ${this.preferredPort} in use, retrying ephemeral port`);
        await this.listenOn(0);
      } else {
        throw err;
      }
    }
    return this.getUrl();
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.actualPort = 0;
    if (!srv) return;
    await new Promise<void>(resolve => {
      srv.close(() => resolve());
    });
  }

  private listenOn(port: number): Promise<void> {
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        srv.close();
        reject(err);
      };
      srv.once('error', onError);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', onError);
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          srv.close();
          reject(new Error('Failed to bind MCP server address'));
          return;
        }
        this.server = srv;
        this.actualPort = addr.port;
        resolve();
      });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? '';

    if (!pathname.startsWith('/mcp/')) {
      writeJson(res, 404, { error: 'not_found' });
      return;
    }

    const reqToken = pathname.slice('/mcp/'.length);
    if (!reqToken || reqToken.includes('/') || !tokenMatches(reqToken, this.token)) {
      writeJson(res, 403, { error: 'forbidden' });
      return;
    }

    const method = (req.method ?? '').toUpperCase();
    if (method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'GET') {
      writeJson(res, 405, { error: 'method_not_allowed', message: 'Use HTTP POST for JSON-RPC requests' });
      return;
    }
    if (method !== 'POST') {
      writeJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      writeJson(res, status, { error: err instanceof Error ? err.message : 'bad_request' });
      return;
    }

    if (!isPlainObject(body)) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request object' }
      });
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(body, 'id') && body.id !== undefined;
    const rpcMethod = typeof body.method === 'string' ? body.method : '';

    // Notifications (no id) return 202 with empty body per Streamable HTTP MCP spec
    if (!hasId || rpcMethod.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }

    const id = body.id;
    const response = await this.dispatchJsonRpc(id, rpcMethod, body.params);
    writeJson(res, 200, response);
  }

  private async dispatchJsonRpc(
    id: unknown,
    method: string,
    rawParams: unknown
  ): Promise<Record<string, unknown>> {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'oneinone-dingtalk',
            version: '0.2.4'
          }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS }
      };
    }

    if (method === 'tools/call') {
      const params = isPlainObject(rawParams) ? rawParams : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args = isPlainObject(params.arguments) ? params.arguments : {};

      try {
        let output: unknown;
        if (toolName === 'dingtalk_reply') {
          const markdown = typeof args.markdown === 'string' ? args.markdown : '';
          const requestId = typeof args.request_id === 'string' && args.request_id.trim() ? args.request_id.trim() : undefined;
          const scope: ChatScope | undefined =
            args.scope === 'direct' || args.scope === 'group' ? args.scope : undefined;
          const targetId = typeof args.target_id === 'string' && args.target_id.trim() ? args.target_id.trim() : undefined;
          output = await this.handlers.onReply({
            request_id: requestId,
            scope,
            target_id: targetId,
            markdown
          });
        } else if (toolName === 'dingtalk_recent') {
          const rawLimit = args.limit !== undefined ? Number(args.limit) : undefined;
          const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.round(rawLimit))) : undefined;
          output = await this.handlers.onRecent({ limit });
        } else if (toolName === 'dingtalk_status') {
          output = await this.handlers.onStatus();
        } else {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }) }]
            }
          };
        }

        const isError = isPlainObject(output) && output.ok === false;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...(isError ? { isError: true } : {}),
            content: [{ type: 'text', text: JSON.stringify(output) }]
          }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err)
                })
              }
            ]
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }
}
