import { readFileSync, readdirSync, statSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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

// What the CLI package may carry, and what each check below guards.
//
// pkgroll inlines into dist every package that the CLI's source, or the wire
// package's source that it bundles, imports without the CLI declaring it as a
// runtime dependency. Such code ships inside idle-coder where npm audit cannot
// see it. Bundled source may therefore import only Node's built-ins, the CLI's
// runtime dependencies, the wire package (from the CLI's own source), and the
// roots inlined-runtime.cjs lists, which the package contract audits and
// dist/THIRD-PARTY-NOTICES.txt credits.
//
// npm installs only the CLI's runtime dependencies. The files the package ships
// and runs (dist, the bin launchers and the shipped scripts) may therefore import
// only Node's built-ins and those dependencies. Anything else would be missing for
// users, or would mean something meant to be inlined was not.
//
// Imports are read from TypeScript's syntax tree, so comments, strings and
// regular expressions never count. Type-only imports (`import type`, or every
// named specifier marked `type`) do not count either: the build erases them,
// because the CLI's tsconfig enables neither verbatimModuleSyntax nor
// preserveValueImports, which the last test pins. Declaration files (.d.ts,
// .d.mts, .d.cts) are types for TypeScript users and run nothing.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const TEST_SOURCE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)(?:__tests__|testing)\/|(?:^|\/)test-setup\.[cm]?[jt]s$/;
const repoRoot = path.resolve(cliRoot, '..', '..');
const wireRoot = path.join(repoRoot, 'packages', 'idle-wire');

function scriptKind(fileName: string): ts.ScriptKind {
    if (/\.[cm]?tsx$/.test(fileName)) return ts.ScriptKind.TSX;
    if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS;
    if (/\.[cm]?jsx$/.test(fileName)) return ts.ScriptKind.JSX;
    return ts.ScriptKind.JS;
}

// Every module a file loads at run time: static imports and re-exports that are
// not type-only, side-effect imports, `import x = require()`, `import()`,
// `require()` and `require.resolve()` with a literal specifier.
function runtimeModuleSpecifiers(fileName: string, text: string): string[] {
    const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, scriptKind(fileName));
    const found: string[] = [];
    const literal = (node: ts.Node | undefined) =>
        node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause;
            const typeOnly = clause !== undefined && (
                clause.isTypeOnly
                || (clause.name === undefined
                    && clause.namedBindings !== undefined
                    && ts.isNamedImports(clause.namedBindings)
                    && clause.namedBindings.elements.length > 0
                    && clause.namedBindings.elements.every(element => element.isTypeOnly))
            );
            const specifier = literal(node.moduleSpecifier);
            if (!typeOnly && specifier !== undefined) found.push(specifier);
        } else if (ts.isExportDeclaration(node)) {
            const clause = node.exportClause;
            const typeOnly = node.isTypeOnly || (
                clause !== undefined
                && ts.isNamedExports(clause)
                && clause.elements.length > 0
                && clause.elements.every(element => element.isTypeOnly)
            );
            const specifier = literal(node.moduleSpecifier);
            if (!typeOnly && specifier !== undefined) found.push(specifier);
        } else if (ts.isImportEqualsDeclaration(node)) {
            if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
                const specifier = literal(node.moduleReference.expression);
                if (specifier !== undefined) found.push(specifier);
            }
        } else if (ts.isCallExpression(node)) {
            const callee = node.expression;
            const loads = callee.kind === ts.SyntaxKind.ImportKeyword
                || (ts.isIdentifier(callee) && callee.text === 'require')
                || (ts.isPropertyAccessExpression(callee)
                    && ts.isIdentifier(callee.expression)
                    && callee.expression.text === 'require'
                    && callee.name.text === 'resolve');
            const specifier = literal(node.arguments[0]);
            if (loads && specifier !== undefined) found.push(specifier);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
}

function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) return sourceFiles(entryPath);
        return SOURCE_FILE.test(entry.name) && !DECLARATION_FILE.test(entry.name) ? [entryPath] : [];
    });
}

function packageName(specifier: string): string {
    const parts = specifier.split('/');
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// The imports of these files that load a package outside `allowed`.
function importsOutside(files: string[], allowed: Set<string>, base: string): { checked: number; outside: string[] } {
    const builtins = new Set(builtinModules);
    const outside: string[] = [];
    let checked = 0;
    for (const file of files) {
        const relative = path.relative(base, file).split(path.sep).join('/');
        if (TEST_SOURCE.test(relative)) continue;
        for (const specifier of runtimeModuleSpecifiers(file, readFileSync(file, 'utf8'))) {
            if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('@/')) continue;
            checked += 1;
            const name = packageName(specifier);
            if (specifier.startsWith('node:') || builtins.has(name) || allowed.has(name)) continue;
            outside.push(`${relative}: ${specifier}`);
        }
    }
    return { checked, outside };
}

const runtimeDependencies = () =>
    Object.keys({ ...packageJson.dependencies, ...packageJson.optionalDependencies, ...packageJson.peerDependencies });

describe('what the CLI build may bundle and the package may ship', () => {
    it('bundled source imports only built-ins, runtime dependencies, the wire package and listed bundled roots', () => {
        const cli = importsOutside(
            sourceFiles(path.join(cliRoot, 'src')),
            new Set([...runtimeDependencies(), '@northglass/idle-wire', ...INLINED_RUNTIME_ROOTS]),
            cliRoot,
        );
        expect(cli.checked).toBeGreaterThan(50);
        expect(cli.outside).toEqual([]);
        // The wire package is a development dependency of the CLI, so pkgroll
        // inlines its source too; its imports must resolve the same way.
        const wire = importsOutside(
            sourceFiles(path.join(wireRoot, 'src')),
            new Set([...runtimeDependencies(), ...INLINED_RUNTIME_ROOTS]),
            wireRoot,
        );
        expect(wire.checked).toBeGreaterThan(0);
        expect(wire.outside).toEqual([]);
    });

    it('the shipped dist, bin launchers and scripts import only built-ins and runtime dependencies', () => {
        const shipped = (packageJson.files as string[])
            .filter(entry => SOURCE_FILE.test(entry) || statSync(path.join(cliRoot, entry)).isDirectory())
            .flatMap(entry => {
                const full = path.join(cliRoot, entry);
                return statSync(full).isDirectory() ? sourceFiles(full) : [full];
            });
        expect(shipped.filter(file => file.startsWith(path.join(cliRoot, 'dist') + path.sep)).length).toBeGreaterThan(0);
        expect(shipped).toContain(path.join(cliRoot, 'bin', 'idle.mjs'));
        const result = importsOutside(shipped, new Set(runtimeDependencies()), cliRoot);
        expect(result.checked).toBeGreaterThan(20);
        expect(result.outside).toEqual([]);
    });

    it('reads imports from the syntax tree, never from comments, strings or type-only imports', () => {
        const found = (text: string, fileName = 'probe.ts') => runtimeModuleSpecifiers(fileName, text);
        expect(found([
            "import type { A } from 'erased';",
            "export type { B } from 'erased';",
            "import { type C } from 'erased';",
            "import { type D, type E } from 'erased';",
            "export { type F } from 'erased';",
            "// import x from 'left-pad';",
            "/* import y from 'left-pad'; */",
            "const s = \"import z from 'left-pad'\";",
            "const t = `export { w } from 'left-pad'`;",
            "const r = /import q from 'left-pad'/;",
            "type T = import('erased').T;",
        ].join('\n'))).toEqual([]);
        expect(found([
            "import x from 'a';",
            "import{ y } from 'b';",
            "import * as z from 'c';",
            "import 'd';",
            "export{ w } from 'e';",
            "export * from 'f';",
            "import { type G, h } from 'g';",
            "import i = require('i');",
            "const j = await import('j');",
            "const k = require('k');",
            "const l = require.resolve('l');",
        ].join('\n'))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'i', 'j', 'k', 'l']);
        expect(found("const x = require('m'); import('n');", 'probe.cjs')).toEqual(['m', 'n']);
    });

    it('keeps the build erasing type-only imports', () => {
        // Resolve `extends` the way the build does, then read the two options.
        const file = ts.readConfigFile(path.join(cliRoot, 'tsconfig.json'), ts.sys.readFile);
        expect(file.error).toBeUndefined();
        const { options } = ts.parseJsonConfigFileContent(file.config, ts.sys, cliRoot);
        expect(options.verbatimModuleSyntax).not.toBe(true);
        expect(options.preserveValueImports).not.toBe(true);
    });
});

describe('the import reader, on the cases review found', () => {
    it('reads imports with no space after the keyword, and ignores comments, strings and inline type-only imports', () => {
        const found = (source: string) => runtimeModuleSpecifiers('probe.ts', source);
        expect(found("import{ X } from 'tight-import';")).toEqual(['tight-import']);
        expect(found("export{ X } from 'tight-export';")).toEqual(['tight-export']);
        expect(found("// import x from 'left-pad';")).toEqual([]);
        expect(found("const s = \"import y from 'left-pad'\";")).toEqual([]);
        expect(found("import { type A } from 'types-only';")).toEqual([]);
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
