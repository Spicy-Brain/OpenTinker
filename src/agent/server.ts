/**
 * The part of the Model Context Protocol this extension needs: tools over
 * standard input and output, one JSON message per line. It answers clients
 * that open with `initialize` (up to 2025-11-25) and clients that send their
 * version with every request (2026-07-28).
 * https://modelcontextprotocol.io/specification
 */
const MODERN = '2026-07-28';
const HANDSHAKE = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo';
const TOOLS_TTL_MS = 3_600_000;

export interface Tool {
    name: string;
    title: string;
    description: string;
    inputSchema: object;
    annotations: object;
    call(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolAnswer>;
}

export interface ToolAnswer {
    text: string;
    isError: boolean;
}

type Id = string | number;
interface Message {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: Record<string, unknown>;
}

export class McpServer {
    private readonly running = new Map<Id, AbortController>();
    /** Tool calls wait for each other: there is one app, and it runs one thing at a time. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly info: { name: string; title: string; version: string },
        private readonly instructions: string,
        private readonly tools: Tool[],
        private readonly send: (message: object) => void,
    ) {}

    /** Handles one line of input. */
    receive(line: string): void {
        if (!line.trim()) return;
        let message: Message;
        try {
            message = JSON.parse(line) as Message;
        } catch {
            this.fail(null, -32700, 'Parse error');
            return;
        }
        if (typeof message !== 'object' || message === null || Array.isArray(message)) {
            this.fail(null, -32600, 'Invalid request');
            return;
        }
        const { method, params } = message;
        const id =
            typeof message.id === 'string' || typeof message.id === 'number'
                ? message.id
                : undefined;
        if (typeof method !== 'string') {
            // Answers to requests are not expected: this server sends none.
            if (id !== undefined && !('result' in message) && !('error' in message))
                this.fail(id, -32600, 'Invalid request');
            return;
        }
        if (id === undefined) {
            if (method === 'notifications/cancelled') {
                const target = params?.requestId;
                if (typeof target === 'string' || typeof target === 'number')
                    this.running.get(target)?.abort();
            }
            return;
        }
        this.request(id, method, params ?? {});
    }

    private request(id: Id, method: string, params: Record<string, unknown>): void {
        const meta = params._meta as Record<string, unknown> | undefined;
        const version = meta?.[VERSION_KEY];
        const modern = version !== undefined;
        if (modern && version !== MODERN) {
            this.fail(id, -32022, 'Unsupported protocol version', {
                supported: [MODERN],
                requested: String(version),
            });
            return;
        }
        const reply = (result: object, cache = false): void =>
            this.send({
                jsonrpc: '2.0',
                id,
                result: {
                    ...(modern ? { resultType: 'complete' } : {}),
                    ...result,
                    ...(modern && cache ? { ttlMs: TOOLS_TTL_MS, cacheScope: 'public' } : {}),
                },
            });

        switch (method) {
            case 'initialize': {
                const wanted = String(params.protocolVersion ?? '');
                reply({
                    protocolVersion: HANDSHAKE.includes(wanted) ? wanted : HANDSHAKE[0],
                    capabilities: { tools: {} },
                    serverInfo: this.info,
                    instructions: this.instructions,
                });
                return;
            }
            case 'server/discover':
                reply(
                    {
                        supportedVersions: [MODERN],
                        capabilities: { tools: {} },
                        instructions: this.instructions,
                        _meta: { [SERVER_KEY]: this.info },
                    },
                    true,
                );
                return;
            case 'ping':
                reply({});
                return;
            case 'tools/list':
                reply(
                    {
                        tools: this.tools.map(
                            ({ name, title, description, inputSchema, annotations }) => ({
                                name,
                                title,
                                description,
                                inputSchema,
                                annotations,
                            }),
                        ),
                    },
                    true,
                );
                return;
            case 'tools/call':
                this.call(id, params, reply);
                return;
            default:
                this.fail(id, -32601, `Method not found: ${method}`);
        }
    }

    private call(id: Id, params: Record<string, unknown>, reply: (result: object) => void): void {
        const tool = this.tools.find((item) => item.name === params.name);
        if (!tool) {
            this.fail(id, -32602, `Unknown tool: ${String(params.name)}`);
            return;
        }
        const controller = new AbortController();
        this.running.set(id, controller);
        this.queue = this.queue.then(async () => {
            try {
                if (controller.signal.aborted) return;
                const answer = await tool
                    .call((params.arguments ?? {}) as Record<string, unknown>, controller.signal)
                    .catch((error: unknown) => ({
                        text: error instanceof Error ? error.message : String(error),
                        isError: true,
                    }));
                // The client said it no longer wants this.
                if (controller.signal.aborted) return;
                reply({
                    content: [{ type: 'text', text: answer.text }],
                    isError: answer.isError,
                });
            } finally {
                this.running.delete(id);
            }
        });
    }

    private fail(id: Id | null, code: number, message: string, data?: object): void {
        this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
    }
}
