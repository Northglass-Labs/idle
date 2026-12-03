import { readFileSync, readdirSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cliRoot = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const { INLINED_RUNTIME_ROOTS, inlinedRuntimePackages } = require('./inlined-runtime.cjs') as {
    INLINED_RUNTIME_ROOTS: string[];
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

// pkgroll bundles any package the CLI imports without declaring it as a
// runtime dependency, so an undeclared import would ship unaudited third-party
// code inside dist. Shipped source may import only Node's built-ins, its
// runtime dependencies, the Idle wire package (bundled, our own code), and the
// roots inlined-runtime.cjs lists (bundled, audited, credited). Type-only
// imports are erased by the build and import nothing.
const SHIPPED_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_SOURCE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)(?:__tests__|testing)\/|(?:^|\/)test-setup\.[cm]?[jt]s$/;
const RUNTIME_IMPORT = /(?:^|[^.\w$])(?:import(?!\s+type\b)(?:\s*\(\s*|\s+(?:[^'"`;]*?\s+from\s+)?)|export(?!\s+type\b)\s+[^'"`;]*?\s+from\s+|require\s*\(\s*)(['"])([^'"]+)\1/g;

function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) return sourceFiles(entryPath);
        return SHIPPED_SOURCE.test(entry.name) ? [entryPath] : [];
    });
}

function packageName(specifier: string): string {
    const parts = specifier.split('/');
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

describe('what the CLI build may bundle', () => {
    it('imports only built-ins, runtime dependencies, the wire package, and listed bundled roots', () => {
        const allowed = new Set([
            ...Object.keys({ ...packageJson.dependencies, ...packageJson.optionalDependencies, ...packageJson.peerDependencies }),
            '@northglass/idle-wire',
            ...INLINED_RUNTIME_ROOTS,
        ]);
        const builtins = new Set(builtinModules);
        const unexpected: string[] = [];
        let imports = 0;
        for (const file of sourceFiles(path.join(cliRoot, 'src'))) {
            const relative = path.relative(cliRoot, file).split(path.sep).join('/');
            if (TEST_SOURCE.test(relative)) continue;
            for (const match of readFileSync(file, 'utf8').matchAll(RUNTIME_IMPORT)) {
                const specifier = match[2];
                if (specifier.startsWith('.') || specifier.startsWith('@/')) continue;
                imports += 1;
                const name = packageName(specifier);
                if (specifier.startsWith('node:') || builtins.has(name) || allowed.has(name)) continue;
                unexpected.push(`${relative}: ${specifier}`);
            }
        }
        expect(imports).toBeGreaterThan(50);
        expect(unexpected).toEqual([]);
    });

    it('reads type-only imports as importing nothing, and every other form as an import', () => {
        const found = (source: string) => [...source.matchAll(RUNTIME_IMPORT)].map(match => match[2]);
        expect(found("import type { A } from 'erased';\nexport type { B } from 'erased-too';")).toEqual([]);
        expect(found([
            "import x from 'a';",
            "import { y } from 'b';",
            "import * as z from 'c';",
            "import 'd';",
            "export { w } from 'e';",
            "export * from 'f';",
            "const g = await import('g');",
            "const h = require('h');",
        ].join('\n'))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    });
});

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
