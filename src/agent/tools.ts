import type { AgentRunner } from './runner';
import type { Tool } from './server';

const DEFAULT_SECONDS = 30;
const MAX_SECONDS = 120;

export const INSTRUCTIONS =
    "Runs PHP inside the user's Laravel app, like `artisan tinker`, to check how their code and data really behave. Database changes are always rolled back; mail, notifications, jobs and Laravel HTTP client calls are always faked and reported. Code edited since the last run is picked up. Each run starts fresh, so variables do not carry over.";

export function agentTools(runner: AgentRunner): Tool[] {
    return [
        {
            name: 'run_php',
            title: 'Run PHP in the Laravel app',
            description: [
                "Run PHP in the user's booted Laravel app and get each statement's value, output, SQL, errors, and the rows and messages it would have changed or sent.",
                'Database changes are rolled back after the run. Mail, notifications, jobs and calls through the Http facade are faked: nothing is sent, and faked HTTP calls return an empty 200 response.',
                "Not undone: anything the app's own code does to files, the cache, or other services through their own SDKs. Do not call code that does that.",
                'Refused: shell commands, file and cache writes, Artisan, schema changes, raw statements, and dynamic calls. Only works where APP_ENV is local.',
                "Write top-level statements, each ending in a semicolon. Use full class names or `use` lines. A statement's value is returned without echo.",
            ].join('\n'),
            inputSchema: {
                type: 'object',
                properties: {
                    code: {
                        type: 'string',
                        description:
                            'PHP statements, for example: App\\Models\\User::latest()->take(3)->get();',
                    },
                    timeout_seconds: {
                        type: 'integer',
                        minimum: 1,
                        maximum: MAX_SECONDS,
                        description: `Stop the run after this long. ${DEFAULT_SECONDS} by default.`,
                    },
                },
                required: ['code'],
                additionalProperties: false,
            },
            // Honest hints, so clients ask first: app code can reach things nobody can undo.
            annotations: {
                title: 'Run PHP in the Laravel app',
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: true,
            },
            call: async (args, signal) => {
                if (typeof args.code !== 'string' || !args.code.trim())
                    return { text: 'Pass the PHP to run as "code".', isError: true };
                const asked = Number(args.timeout_seconds ?? DEFAULT_SECONDS);
                const seconds = Number.isFinite(asked)
                    ? Math.min(MAX_SECONDS, Math.max(1, asked))
                    : DEFAULT_SECONDS;
                return runner.run(args.code, seconds * 1000, signal);
            },
        },
        {
            name: 'describe_app',
            title: 'Describe the Laravel app',
            description:
                "Get the app's Laravel and PHP versions, environment, and its Eloquent models with their columns, casts and relations.",
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: {
                title: 'Describe the Laravel app',
                readOnlyHint: true,
                openWorldHint: false,
            },
            call: () => runner.describe(),
        },
    ];
}
