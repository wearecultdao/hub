import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

for (const page of ['delegation', 'portfolio', 'burn']) {
    test(`${page}: shared wallet actions use the header's Copy, Etherscan and Disconnect hooks`, () => {
        const html = read(`../${page}/index.html`);
        const widget = html.match(/<div class="wallet-widget" data-wallet-owner="shared">[\s\S]*?<\/div>/)?.[0];
        assert.ok(widget, 'missing shared wallet widget');
        assert.match(html, /shared\/header-shell\.js/);
        assert.match(widget, /<button[^>]*data-shared-wallet-copy[^>]*>Copy Address<\/button>/);
        assert.match(widget, /<a[^>]*data-shared-wallet-explorer[^>]*>View on Etherscan<\/a>/);
        assert.match(widget, /<button[^>]*data-shared-wallet-disconnect[^>]*>Disconnect<\/button>/);
        assert.match(widget, /app\.uniswap\.org/);
    });
}
