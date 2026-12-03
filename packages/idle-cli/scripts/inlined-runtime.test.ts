import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cliRoot = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const { inlinedRuntimePackages } = require('./inlined-runtime.cjs') as {
    inlinedRuntimePackages: (root?: string) => Array<{ name: string; version: string; license: string }>;
};
const packageJson = JSON.parse(readFileSync(path.join(cliRoot, 'package.json'), 'utf8'));

const distFiles = () => readdirSync(path.join(cliRoot, 'dist'), { recursive: true })
    .map(file => String(file))
    .filter(file => /\.(?:mjs|cjs)$/.test(file))
    .map(file => readFileSync(path.join(cliRoot, 'dist', file), 'utf8'));
const importsOf = (name: string) => new RegExp(
    `(?:from\\s*|import\\(\\s*|require\\(\\s*)['"]${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}['"]`,
);

describe('the relay socket client bundled into the CLI', () => {
    it('ships socket.io-client inside the bundle and keeps ws a runtime dependency at a fixed version', () => {
        // engine.io-client, under socket.io-client, pins a ws range that a
        // consumer's npm resolves to a vulnerable release. Bundled, its code
        // imports the ws the CLI declares instead.
        expect(packageJson.dependencies['socket.io-client']).toBeUndefined();
        expect(packageJson.devDependencies['socket.io-client']).toBe('^4.8.1');
        expect(packageJson.dependencies.ws).toBe('^8.23.0');
    });

    it('bundles the whole socket client graph except the ws it shares with the CLI', () => {
        const names = inlinedRuntimePackages(cliRoot).map(entry => entry.name);
        for (const name of [
            'socket.io-client',
            'engine.io-client',
            'socket.io-parser',
            'engine.io-parser',
            '@socket.io/component-emitter',
            'debug',
            'ms',
            'xmlhttprequest-ssl',
        ]) {
            expect(names).toContain(name);
        }
        expect(names).not.toContain('ws');
    });

    it('builds a dist that imports ws, never the socket client packages, and ships their licenses', () => {
        const sources = distFiles();
        expect(sources.length).toBeGreaterThan(0);
        for (const name of ['socket.io-client', 'engine.io-client', 'socket.io-parser', 'engine.io-parser']) {
            expect(sources.some(source => importsOf(name).test(source)), name).toBe(false);
        }
        expect(sources.some(source => importsOf('ws').test(source))).toBe(true);
        // The ws the bundle loads, from where dist sits: a fixed release.
        const wsVersion = createRequire(path.join(cliRoot, 'dist', 'lib.mjs'))('ws/package.json').version as string;
        const [major, minor] = wsVersion.split('.').map(Number);
        expect(major === 8 && minor >= 23, `ws ${wsVersion}`).toBe(true);

        const notices = readFileSync(path.join(cliRoot, 'dist', 'THIRD-PARTY-NOTICES.txt'), 'utf8');
        for (const { name, version, license } of inlinedRuntimePackages(cliRoot)) {
            expect(notices).toContain(`${name} ${version}\n\n${license}\n`);
        }
    });
});
