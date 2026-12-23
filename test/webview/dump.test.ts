// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { dumpView } from '../../src/webview/results/components';

describe('dump view', () => {
    it('keeps VarDumper markup and its toggles', () => {
        const view = dumpView(
            '<pre class="sf-dump"><span class="sf-dump-note">array:1</span> [<samp data-depth="1" class="sf-dump-expanded"><span class="sf-dump-key">a</span></samp>]</pre>',
        );
        expect(view.querySelector('pre.sf-dump samp[data-depth="1"]')).not.toBeNull();
        expect(view.querySelector('.dump-toggle')).not.toBeNull();
        expect(view.textContent).toContain('array:1');
    });

    it('drops everything a dump does not use', () => {
        const view = dumpView(
            '<pre class="sf-dump" style="display:none" onclick="x()">ok<img src="https://example.test/p.gif"><style>body{display:none}</style><script>x()</script><a href="https://example.test" class="sf-dump-ref">ref</a><iframe src="https://example.test"></iframe></pre>',
        );
        expect(view.querySelector('img, style, script, iframe')).toBeNull();
        expect(view.querySelector('pre')?.getAttribute('style')).toBeNull();
        expect(view.querySelector('pre')?.getAttribute('onclick')).toBeNull();
        expect(view.querySelector('a')?.getAttribute('href')).toBeNull();
        expect(view.textContent).toContain('ok');
        expect(view.textContent).toContain('ref');
    });
});
