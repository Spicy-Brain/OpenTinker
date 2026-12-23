import { describe, expect, it } from 'vitest';
import { runCommand } from '../src/session/transport';

const node = (script: string, input?: string, timeoutMs?: number): Promise<void> =>
    runCommand(process.execPath, ['-e', script], process.cwd(), input, timeoutMs);

describe('runCommand', () => {
    const large = 'x'.repeat(2_000_000);

    it('passes the input and resolves on a clean exit', async () => {
        await node(
            "let n = 0; process.stdin.on('data', (d) => (n += d.length)).on('end', () => process.exit(n === 2000000 ? 0 : 1));",
            large,
        );
    });

    it('says why a command refused, even when it never read its input', async () => {
        // What ssh does with a host key it does not know.
        await expect(
            node("console.error('Host key verification failed.'); process.exit(255);", large),
        ).rejects.toThrow('Host key verification failed.');
    });

    it('does not call it a success when the input was not read', async () => {
        await expect(node('process.exit(0);', large)).rejects.toThrow(/EPIPE|ECONNRESET|EOF/);
    });

    it('reports a missing command and a slow one', async () => {
        await expect(runCommand('opentinker-no-such-command', [], '/')).rejects.toThrow('ENOENT');
        await expect(node('setTimeout(() => {}, 60000);', undefined, 200)).rejects.toThrow(
            'timed out',
        );
    });
});
