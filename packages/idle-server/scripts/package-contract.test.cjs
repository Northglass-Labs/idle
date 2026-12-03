'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const tar = require('tar');
const {
  MAX_WINDOWS_PRISMA_ATTEMPTS,
  isRetryableWindowsPrismaLock,
  runPrismaGeneratorWithRetry,
} = require('./generate-prisma.cjs');

const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..', '..');
const agentRoot = path.join(repoRoot, 'packages', 'idle-agent');
const appRoot = path.join(repoRoot, 'packages', 'idle-app');
const cliRoot = path.join(repoRoot, 'packages', 'idle-cli');
const e2eRoot = path.join(repoRoot, 'packages', 'idle-e2e');
const wireRoot = path.join(repoRoot, 'packages', 'idle-wire');
const packedRuntimeDependencyPatch = path.join(
  repoRoot,
  'patches',
  'patch-packed-runtime-dependencies.cjs',
);
const upstreamLicenseNotice = 'Copyright (c) 2026 Happy Coder Contributors';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const read = file => fs.readFileSync(file, 'utf8');

function resolveNpmInvocation({
  env = process.env,
  execPath = process.execPath,
  existsSync = fs.existsSync,
  platform = process.platform,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const lifecycleCli = env.npm_execpath;
  const candidates = [
    typeof lifecycleCli === 'string'
      && pathApi.basename(lifecycleCli).toLowerCase() === 'npm-cli.js'
      ? lifecycleCli
      : null,
    pathApi.join(pathApi.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  const npmCli = candidates.find(candidate => existsSync(candidate));

  if (npmCli) {
    return { file: execPath, args: [npmCli] };
  }
  if (platform === 'win32') {
    throw new Error('Unable to locate npm-cli.js for shell-free package inspection on Windows');
  }
  return { file: 'npm', args: [] };
}

test('npm package inspection executes the npm JavaScript CLI through Node on Windows', () => {
  const npmCli = 'C:\\node\\node_modules\\npm\\bin\\npm-cli.js';
  const invocation = resolveNpmInvocation({
    env: { npm_execpath: npmCli },
    execPath: 'C:\\node\\node.exe',
    existsSync: candidate => candidate === npmCli,
    platform: 'win32',
  });

  assert.deepEqual(invocation, {
    args: [npmCli],
    file: 'C:\\node\\node.exe',
  });
});

function listFiles(root, current = root) {
  const files = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(root, absolute));
    } else if (entry.isFile()) {
      files.push(path.relative(root, absolute).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

async function packAndExtract(
  packageRoot,
  tempRoot,
  label,
  { reviewedDependencyProfile } = {},
) {
  const packDir = path.join(tempRoot, `${label}-pack`);
  const extractDir = path.join(tempRoot, `${label}-extract`);
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  if (reviewedDependencyProfile) {
    execFileSync(process.execPath, [
      packedRuntimeDependencyPatch,
      path.join(packageRoot, 'node_modules'),
      reviewedDependencyProfile,
    ], {
      stdio: 'inherit',
    });
  }
  const packEnv = { ...process.env, npm_config_loglevel: 'silent' };
  for (const key of Object.keys(packEnv)) {
    if (key.toLowerCase() === 'npm_config_dry_run') {
      delete packEnv[key];
    }
  }
  const npm = resolveNpmInvocation();
  const output = execFileSync(npm.file, [
    ...npm.args,
    'pack',
    '--ignore-scripts',
    '--json',
    '--pack-destination',
    packDir,
  ], {
    cwd: packageRoot,
    encoding: 'utf8',
    env: packEnv,
    maxBuffer: 64 * 1024 * 1024,
  });
  const metadata = JSON.parse(output)[0];
  const tarball = path.join(packDir, metadata.filename);
  await tar.x({ file: tarball, cwd: extractDir, strict: true });
  const extractedPackage = path.join(extractDir, 'package');
  return {
    metadata,
    files: listFiles(extractedPackage),
    root: extractedPackage,
    tarball,
  };
}

// npm audit counts vulnerable packages, not advisories, and a package that is
// vulnerable only through one it depends on counts too. Name each, so a
// failure says which package to fix.
function assertNoHighOrCriticalAudit(audit, label) {
  assert.equal(audit.error, undefined, `${label} audit must launch`);
  assert.ok(
    audit.status === 0 || audit.status === 1,
    `${label} audit exited unexpectedly: ${audit.stderr}`,
  );

  const output = audit.stdout ?? '';
  const jsonEnd = output.lastIndexOf('}');
  assert.notEqual(jsonEnd, -1, `${label} audit must return JSON`);
  const report = JSON.parse(output.slice(0, jsonEnd + 1));
  const findings = Object.values(report.vulnerabilities ?? {})
    .filter(entry => entry.severity === 'critical' || entry.severity === 'high')
    .map(entry => `${entry.name} (${entry.severity}, via ${entry.via
      .map(via => (typeof via === 'string' ? via : via.url ?? via.title))
      .join(', ')})`)
    .sort();
  assert.equal(report.metadata?.vulnerabilities?.critical, 0, `${label}: ${findings.join('; ')}`);
  assert.equal(report.metadata?.vulnerabilities?.high, 0, `${label}: ${findings.join('; ')}`);
}

function auditPackedConsumer({ consumerRoot, tarballs }) {
  fs.mkdirSync(consumerRoot, { recursive: true });
  fs.writeFileSync(
    path.join(consumerRoot, 'package.json'),
    `${JSON.stringify({ name: 'idle-packed-consumer', private: true }, null, 2)}\n`,
  );

  const npm = resolveNpmInvocation();
  const npmOptions = {
    cwd: consumerRoot,
    encoding: 'utf8',
    env: { ...process.env, npm_config_loglevel: 'error' },
    maxBuffer: 64 * 1024 * 1024,
  };
  execFileSync(npm.file, [
    ...npm.args,
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    ...tarballs,
  ], npmOptions);

  const audit = spawnSync(npm.file, [
    ...npm.args,
    'audit',
    '--omit=dev',
    '--json',
  ], npmOptions);
  assertNoHighOrCriticalAudit(audit, 'packed consumer');
}

function installedPackageDirectories(nodeModulesRoot, found = []) {
  if (!fs.existsSync(nodeModulesRoot)) return found;
  for (const entry of fs.readdirSync(nodeModulesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.bin') continue;
    const entryPath = path.join(nodeModulesRoot, entry.name);
    if (entry.name.startsWith('@')) {
      installedPackageDirectories(entryPath, found);
      continue;
    }
    if (fs.existsSync(path.join(entryPath, 'package.json'))) found.push(entryPath);
    installedPackageDirectories(path.join(entryPath, 'node_modules'), found);
  }
  return found;
}

// The CLI bundles its relay socket client (packages/idle-cli/scripts/
// inlined-runtime.cjs). The installed graph must hold no copy of it, whose ws
// range a consumer's npm would resolve, and the CLI's own ws must be a fixed
// release; the bundled code imports that one.
function assertPackedSocketClient(consumerRoot) {
  const installed = installedPackageDirectories(path.join(consumerRoot, 'node_modules'))
    .map(directory => readJson(path.join(directory, 'package.json')).name);
  for (const name of ['socket.io-client', 'engine.io-client']) {
    assert.equal(installed.includes(name), false, `the packed consumer must not install ${name}`);
  }
  const cliRootInConsumer = path.join(consumerRoot, 'node_modules', 'idle-coder');
  const ws = readJson(require.resolve('ws/package.json', { paths: [cliRootInConsumer] }));
  const [major, minor] = ws.version.split('.').map(Number);
  assert.ok(major === 8 && minor >= 23, `the CLI's ws must be 8.23 or later, found ${ws.version}`);
  return ws.version;
}

// Bundled code is outside the graph npm audits in a consumer, so audit the
// exact versions the CLI build bundles, with the ws the bundle runs on.
function auditInlinedCliRuntime({ auditRoot, wsVersion }) {
  const { inlinedRuntimePackages } = require(path.join(cliRoot, 'scripts', 'inlined-runtime.cjs'));
  const bundled = inlinedRuntimePackages(cliRoot);
  assert.ok(bundled.length > 0, 'the CLI must report what it bundles');
  const exact = Object.fromEntries(bundled.map(({ name, version }) => [name, version]));
  fs.mkdirSync(auditRoot, { recursive: true });
  fs.writeFileSync(
    path.join(auditRoot, 'package.json'),
    `${JSON.stringify({
      name: 'idle-cli-bundled-runtime',
      private: true,
      dependencies: exact,
      overrides: { ...exact, ws: wsVersion },
    }, null, 2)}\n`,
  );
  const npm = resolveNpmInvocation();
  const npmOptions = {
    cwd: auditRoot,
    encoding: 'utf8',
    env: { ...process.env, npm_config_loglevel: 'error' },
    maxBuffer: 64 * 1024 * 1024,
  };
  execFileSync(npm.file, [
    ...npm.args,
    'install',
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ], npmOptions);
  const lock = readJson(path.join(auditRoot, 'package-lock.json'));
  for (const [name, version] of Object.entries(exact)) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version, `${name} must be audited at the bundled version`);
  }
  const audit = spawnSync(npm.file, [
    ...npm.args,
    'audit',
    '--package-lock-only',
    '--omit=dev',
    '--json',
  ], npmOptions);
  assertNoHighOrCriticalAudit(audit, 'bundled CLI runtime');
}

function assertOnlyAllowedPaths(files, allowed, label) {
  const unexpected = files.filter(file => !allowed.some(rule =>
    typeof rule === 'string' ? file === rule : rule.test(file),
  ));
  assert.deepEqual(unexpected, [], `${label} packed unexpected files`);
}

function readPackedTextFiles(packed, include = () => true) {
  return packed.files
    .filter(include)
    .map(file => {
      const contents = fs.readFileSync(path.join(packed.root, file));
      return contents.includes(0) ? '' : contents.toString('utf8');
    })
    .join('\n');
}

function assertPackedNativeZod4(server, cli) {
  for (const [packed, packageName, relativePaths] of [
    [cli, '@anthropic-ai/sandbox-runtime', [
      'dist/sandbox/sandbox-config.js',
      'dist/sandbox/sandbox-config.d.ts',
    ]],
    [server, 'privacy-kit', [
      'dist/index.mjs',
      'dist/index.cjs',
      'dist/index.d.mts',
      'dist/index.d.cts',
    ]],
  ]) {
    for (const relativePath of relativePaths) {
      const source = read(path.join(
        packed.root,
        'node_modules',
        ...packageName.split('/'),
        relativePath,
      ));
      assert.doesNotMatch(source, /['"]zod\/v3['"]/, `${packageName}/${relativePath}`);
      assert.match(source, /['"]zod\/v4['"]/, `${packageName}/${relativePath}`);
    }
  }
}

function resolvePackedDependencyRoot(consumerRoot, packageName, parents) {
  const packageSegments = packageName.split('/');
  const candidates = [
    path.join(consumerRoot, 'node_modules', ...packageSegments),
    ...parents.map(parent => path.join(
      consumerRoot,
      'node_modules',
      ...parent.split('/'),
      'node_modules',
      ...packageSegments,
    )),
  ];
  const matches = candidates.filter(candidate => {
    const manifest = path.join(candidate, 'package.json');
    return fs.existsSync(manifest) && readJson(manifest).name === packageName;
  });
  assert.equal(
    matches.length,
    1,
    `${packageName} must have one expected installed consumer location`,
  );
  return matches[0];
}

function assertPackedTypeConsumer(consumerRoot) {
  const sandboxRoot = resolvePackedDependencyRoot(
    consumerRoot,
    '@anthropic-ai/sandbox-runtime',
    ['idle-coder'],
  );
  const privacyRoot = resolvePackedDependencyRoot(
    consumerRoot,
    'privacy-kit',
    ['@northglass/idle-server', 'idle-coder'],
  );
  const packedSpecifier = (packageRoot, relativePath) => {
    const relative = path.relative(
      consumerRoot,
      path.join(packageRoot, relativePath),
    ).split(path.sep).join('/');
    return relative.startsWith('.') ? relative : `./${relative}`;
  };
  const sandboxSpecifier = packedSpecifier(
    sandboxRoot,
    'dist/sandbox/sandbox-config.js',
  );
  const privacyEsmSpecifier = packedSpecifier(privacyRoot, 'dist/index.mjs');
  const privacyCjsSpecifier = packedSpecifier(privacyRoot, 'dist/index.cjs');
  const esmConsumer = path.join(consumerRoot, 'packed-types.mts');
  const cjsConsumer = path.join(consumerRoot, 'packed-types.cts');
  fs.writeFileSync(esmConsumer, `
import { z } from 'zod/v4';
import {
  NetworkConfigSchema,
  SandboxRuntimeConfigSchema,
  type SandboxRuntimeConfig,
} from '${sandboxSpecifier}';
import { request } from '${privacyEsmSpecifier}';

const config: SandboxRuntimeConfig = {
  network: { allowedDomains: ['example.com'], deniedDomains: [] },
  filesystem: { denyRead: ['/private'], allowWrite: ['/tmp'], denyWrite: ['/.ssh'] },
};
SandboxRuntimeConfigSchema.parse(config);
NetworkConfigSchema.shape.allowedDomains.parse(['example.com']);
void request.decodeRequest(new Uint8Array(), z.object({ accepted: z.boolean() }));
`);
  fs.writeFileSync(cjsConsumer, `
import z = require('zod/v4');
import privacy = require('${privacyCjsSpecifier}');

void privacy.request.decodeRequest(
  new Uint8Array(),
  z.object({ accepted: z.boolean() }),
);
`);
  const tsconfig = path.join(consumerRoot, 'tsconfig.packed-types.json');
  fs.writeFileSync(tsconfig, `${JSON.stringify({
    compilerOptions: {
      baseUrl: consumerRoot,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      noEmit: true,
      skipLibCheck: false,
      strict: true,
      target: 'ES2022',
      typeRoots: [path.join(repoRoot, 'node_modules/@types')],
      types: ['node'],
    },
    files: [esmConsumer, cjsConsumer],
  }, null, 2)}\n`);
  const tsc = require.resolve('typescript/bin/tsc', { paths: [repoRoot] });
  const result = spawnSync(process.execPath, [tsc, '--project', tsconfig], {
    cwd: consumerRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `packed declaration consumer failed with skipLibCheck=false:\n${result.stdout}\n${result.stderr}`,
  );
}

function assertPackedScriptDependencies(packed, label) {
  const files = new Set(packed.files);
  for (const file of packed.files.filter(candidate => /^scripts\/.*\.cjs$/.test(candidate))) {
    const source = read(path.join(packed.root, file));
    for (const match of source.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      const candidates = [base, `${base}.cjs`, `${base}.js`, `${base}/index.cjs`];
      assert.ok(
        candidates.some(candidate => files.has(candidate)),
        `${label} tarball is missing the local dependency ${match[1]} required by ${file}`,
      );
    }
  }
}

const serverPackage = readJson(path.join(serverRoot, 'package.json'));
const rootPackage = readJson(path.join(repoRoot, 'package.json'));
const agentPackage = readJson(path.join(agentRoot, 'package.json'));
const appPackage = readJson(path.join(appRoot, 'package.json'));
const cliPackage = readJson(path.join(cliRoot, 'package.json'));
const e2ePackage = readJson(path.join(e2eRoot, 'package.json'));
const wirePackage = readJson(path.join(wireRoot, 'package.json'));

test('every workspace Wire consumer tracks the current contract version', () => {
  assert.equal(agentPackage.dependencies['@northglass/idle-wire'], wirePackage.version);
  assert.equal(appPackage.dependencies['@northglass/idle-wire'], `^${wirePackage.version}`);
  assert.equal(cliPackage.devDependencies['@northglass/idle-wire'], wirePackage.version);
  assert.equal(e2ePackage.devDependencies['@northglass/idle-wire'], `^${wirePackage.version}`);
  assert.equal(serverPackage.devDependencies['@northglass/idle-wire'], wirePackage.version);
});

test('public package identity and runtime requirements stay aligned', () => {
  assert.deepEqual(rootPackage.engines, { node: '>=22.12.0' });

  for (const [label, packageJson] of [
    ['server', serverPackage],
    ['agent', agentPackage],
    ['CLI', cliPackage],
    ['Wire', wirePackage],
  ]) {
    assert.equal(packageJson.author, 'Northglass', `${label} author`);
    assert.deepEqual(packageJson.engines, { node: '>=22.12.0' }, `${label} Node engine`);
  }

  assert.match(cliPackage.description, /Claude Code/);
  assert.match(cliPackage.description, /Codex/);
  assert.match(cliPackage.description, /Gemini/);
  assert.match(cliPackage.description, /OpenClaw/);
  assert.match(cliPackage.description, /ACP/);
  assert.doesNotMatch(cliPackage.description, /Mobile and Web client|Idle Coder/i);
  assert.doesNotMatch(agentPackage.description, /Idle Coder/i);
});

test('embedded database adapter stays on the Prisma 6 compatible line', () => {
  assert.equal(serverPackage.dependencies['@prisma/client'], '6.19.3');
  assert.equal(serverPackage.dependencies.prisma, '6.19.3');
  assert.equal(serverPackage.dependencies['pglite-prisma-adapter'], '0.6.1');
});

test('published runtimes bundle their reviewed dependency compatibility graph', () => {
  assert.deepEqual(serverPackage.bundleDependencies, [
    'minio',
    'privacy-kit',
    'prisma',
  ]);
  assert.deepEqual(cliPackage.bundleDependencies, [
    '@anthropic-ai/sandbox-runtime',
  ]);
  // The relay socket client is compiled into the CLI's dist instead, so npm
  // never resolves engine.io-client's ws range for a consumer.
  assert.equal(cliPackage.dependencies['socket.io-client'], undefined);
  assert.equal(cliPackage.devDependencies['socket.io-client'], '^4.8.1');
  assert.equal(cliPackage.dependencies.ws, '^8.23.0');
  assert.match(
    serverPackage.scripts.prepack,
    /patch-packed-runtime-dependencies\.cjs \.\/node_modules server/,
  );
  assert.equal(
    cliPackage.scripts.prepack,
    'node ../../patches/patch-packed-runtime-dependencies.cjs ./node_modules cli && npm run build',
  );
});

test('server postinstall invokes Prisma through Node without a platform shim', () => {
  assert.equal(serverPackage.scripts.generate, 'node scripts/generate-prisma.cjs');
  assert.equal(serverPackage.scripts.postinstall, 'node scripts/generate-prisma.cjs');
  assert.ok(serverPackage.files.includes('scripts/generate-prisma.cjs'));
  assert.ok(rootPackage.workspaces.nohoist.includes('**/@prisma/client'));
  assert.ok(rootPackage.workspaces.nohoist.includes('**/@prisma/client/**'));
  assert.equal(serverPackage.dependencies['prisma-json-types-generator'], undefined);
  assert.equal(serverPackage.devDependencies['prisma-json-types-generator'], '^3.5.1');

  const generator = read(path.join(serverRoot, 'scripts', 'generate-prisma.cjs'));
  assert.match(generator, /require\.resolve\(['"]prisma\/build\/index\.js['"]/);
  assert.match(generator, /resolveOptional\(['"]prisma-json-types-generator\/index\.js['"]\)/);
  assert.match(generator, /mkdtempSync/);
  assert.match(generator, /prisma-json-types-generator/);
  assert.match(generator, /generatorArgs\.push\(['"]--generator=client['"]\)/);
  assert.match(generator, /spawn\s*=\s*spawnSync/);
  assert.match(generator, /spawn\(process\.execPath/);
  assert.match(generator, /shell:\s*false/);
  assert.match(generator, /isRetryableWindowsPrismaLock/);
  assert.match(generator, /runPrismaGeneratorWithRetry/);
  assert.match(generator, /MAX_WINDOWS_PRISMA_ATTEMPTS\s*=\s*3/);
  assert.match(generator, /Atomics\.wait/);
  assert.doesNotMatch(generator, /spawnSync\(['"]prisma(?:\.cmd)?['"]/);
});

test('server postinstall recognizes only bounded Windows Prisma engine locks as retryable', () => {
  const locked = {
    error: undefined,
    status: 1,
    stderr: Buffer.from(
      "Error: EPERM: operation not permitted, rename 'schema-engine-windows.exe.tmp' -> 'schema-engine-windows.exe'",
    ),
  };

  assert.equal(isRetryableWindowsPrismaLock(locked, 'win32'), true);
  assert.equal(isRetryableWindowsPrismaLock(locked, 'linux'), false);
  assert.equal(
    isRetryableWindowsPrismaLock(
      { error: undefined, status: 1, stderr: Buffer.from('Schema validation failed') },
      'win32',
    ),
    false,
  );
});

test('server postinstall recognizes the observed Windows query-engine DLL rename lock', () => {
  const diagnostic = "Error: EPERM: operation not permitted, rename 'C:\\fixture\\query_engine-windows.dll.node.tmp1496' -> 'C:\\fixture\\query_engine-windows.dll.node'";
  const locked = { status: 1, stderr: Buffer.from(diagnostic) };

  assert.equal(isRetryableWindowsPrismaLock(locked, 'win32'), true);
  assert.equal(isRetryableWindowsPrismaLock(locked, 'linux'), false);
  assert.equal(isRetryableWindowsPrismaLock(locked, 'darwin'), false);

  for (const stderr of [
    'Error: EPERM while replacing unrelated-windows.dll.node',
    'Error: EBUSY while replacing another-engine.dll.node',
    'Error: query_engine-windows.dll.node failed schema validation',
    `Error: EPERM ${'x'.repeat(8193)} query_engine-windows.dll.node`,
  ]) {
    assert.equal(isRetryableWindowsPrismaLock({ status: 1, stderr }, 'win32'), false);
  }
});

test('server postinstall retries the observed Windows query-engine DLL rename lock', () => {
  const results = [
    {
      status: 1,
      stderr: Buffer.from("Error: EPERM: operation not permitted, rename 'C:\\fixture\\query_engine-windows.dll.node.tmp1496' -> 'C:\\fixture\\query_engine-windows.dll.node'"),
    },
    { status: 0, stderr: Buffer.alloc(0) },
  ];
  const delays = [];
  const output = [];
  let attempts = 0;

  const result = runPrismaGeneratorWithRetry({
    prismaCli: 'prisma-cli.js',
    generatorArgs: ['generate'],
    environment: {},
    platform: 'win32',
    spawn: () => {
      attempts += 1;
      return results.shift();
    },
    sleep: delay => delays.push(delay),
    stderr: { write: value => output.push(String(value)) },
  });

  assert.equal(result.status, 0);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [500]);
  assert.match(output.join(''), /temporarily locked; retrying client generation \(1\/3\)/);
  assert.doesNotMatch(output.join(''), /fixture|query_engine-windows/);
});

test('server postinstall preserves a persistent Windows query-engine DLL lock failure', () => {
  const failure = {
    status: 1,
    stderr: Buffer.from('Error: EBUSY while replacing query_engine-windows.dll.node'),
  };
  const delays = [];
  const output = [];
  let attempts = 0;

  const result = runPrismaGeneratorWithRetry({
    prismaCli: 'prisma-cli.js',
    generatorArgs: ['generate'],
    environment: {},
    platform: 'win32',
    spawn: () => {
      attempts += 1;
      return failure;
    },
    sleep: delay => delays.push(delay),
    stderr: { write: value => output.push(String(value)) },
  });

  assert.equal(result, failure);
  assert.equal(attempts, MAX_WINDOWS_PRISMA_ATTEMPTS);
  assert.deepEqual(delays, [500, 1000]);
  assert.equal(output.at(-1), failure.stderr.toString('utf8'));
});

test('server postinstall retries a transient Windows engine lock and suppresses its raw path', () => {
  const results = [
    {
      error: undefined,
      status: 1,
      stderr: Buffer.from(
        "Error: EPERM: rename 'C:\\sensitive\\schema-engine-windows.exe.tmp' -> 'schema-engine-windows.exe'",
      ),
    },
    { error: undefined, status: 0, stderr: Buffer.alloc(0) },
  ];
  const delays = [];
  const output = [];

  const result = runPrismaGeneratorWithRetry({
    prismaCli: 'prisma-cli.js',
    generatorArgs: ['generate'],
    environment: {},
    platform: 'win32',
    spawn: () => results.shift(),
    sleep: delay => delays.push(delay),
    stderr: { write: value => output.push(String(value)) },
  });

  assert.equal(result.status, 0);
  assert.deepEqual(delays, [500]);
  assert.match(output.join(''), /temporarily locked; retrying client generation \(1\/3\)/);
  assert.doesNotMatch(output.join(''), /sensitive/);
});

test('server postinstall bounds Windows engine-lock retries and preserves the final failure', () => {
  let attempts = 0;
  const delays = [];
  const output = [];
  const failure = {
    error: undefined,
    status: 1,
    stderr: Buffer.from('Error: EBUSY while replacing schema-engine-windows.exe'),
  };

  const result = runPrismaGeneratorWithRetry({
    prismaCli: 'prisma-cli.js',
    generatorArgs: ['generate'],
    environment: {},
    platform: 'win32',
    spawn: () => {
      attempts += 1;
      return failure;
    },
    sleep: delay => delays.push(delay),
    stderr: { write: value => output.push(String(value)) },
  });

  assert.equal(MAX_WINDOWS_PRISMA_ATTEMPTS, 3);
  assert.equal(attempts, MAX_WINDOWS_PRISMA_ATTEMPTS);
  assert.deepEqual(delays, [500, 1000]);
  assert.equal(result.status, 1);
  assert.match(output.at(-1), /EBUSY/);
});

test('repository and package licenses use the legal entity name', () => {
  for (const licensePath of [
    path.join(repoRoot, 'LICENSE'),
    path.join(appRoot, 'LICENSE'),
    path.join(agentRoot, 'LICENSE'),
    path.join(cliRoot, 'LICENSE'),
    path.join(serverRoot, 'LICENSE'),
    path.join(wireRoot, 'LICENSE'),
  ]) {
    const license = read(licensePath);
    assert.match(license, /Copyright \(c\) 2026 Northglass LLC/);
    assert.doesNotMatch(license, /Copyright \(c\) 2026 Northglass Labs/);
  }
});

test('server package is a publishable Northglass runtime with a strict allowlist', () => {
  assert.equal(serverPackage.name, '@northglass/idle-server');
  assert.notEqual(serverPackage.private, true);
  assert.equal(serverPackage.author, 'Northglass');
  assert.deepEqual(serverPackage.bin, {
    'idle-server': 'bin/idle-server.cjs',
  });
  assert.deepEqual(serverPackage.files, [
    'LICENSE',
    'bin/idle-server.cjs',
    'dist/standalone.mjs',
    'index.cjs',
    'prisma/migrations',
    'prisma/schema.prisma',
    'README.md',
    'scripts/generate-prisma.cjs',
  ]);
});

test('idle-coder installs the exact matching server runtime', () => {
  assert.equal(
    cliPackage.dependencies['@northglass/idle-server'],
    serverPackage.version,
  );
  assert.equal(cliPackage.author, 'Northglass');
  assert.deepEqual(cliPackage.engines, { node: '>=22.12.0' });
  assert.deepEqual(cliPackage.files, [
    'LICENSE',
    'dist',
    'bin/idle.mjs',
    'bin/idle-mcp.mjs',
    'scripts/claude_local_launcher.cjs',
    'scripts/claude_version_utils.cjs',
    'scripts/ripgrep_launcher.cjs',
  ]);
  assert.equal(cliPackage.scripts.postinstall, undefined);
  assert.equal(cliPackage.dependencies.tar, undefined);
  assert.equal(cliPackage.dependencies['@northglass/idle-wire'], undefined);
  assert.equal(cliPackage.devDependencies['@northglass/idle-wire'], wirePackage.version);
  assert.equal(serverPackage.dependencies['@northglass/idle-wire'], undefined);
  assert.equal(serverPackage.devDependencies['@northglass/idle-wire'], wirePackage.version);
  assert.equal(wirePackage.author, 'Northglass');
  assert.deepEqual(wirePackage.engines, { node: '>=22.12.0' });
  assert.deepEqual(wirePackage.files, ['LICENSE', 'dist', 'README.md']);
});

test('agent package is a publishable Northglass client with a strict allowlist', () => {
  assert.equal(agentPackage.name, '@northglass/agent');
  assert.notEqual(agentPackage.private, true);
  assert.equal(agentPackage.author, 'Northglass');
  assert.deepEqual(agentPackage.engines, { node: '>=22.12.0' });
  assert.deepEqual(agentPackage.files, [
    'LICENSE',
    'README.md',
    'dist',
    'bin/idle-agent.mjs',
  ]);
  assert.equal(agentPackage.dependencies['@northglass/idle-wire'], wirePackage.version);

  const readme = read(path.join(agentRoot, 'README.md'));
  assert.match(readme, /yarn workspace @northglass\/agent build/);
  assert.doesNotMatch(readme, /yarn workspace idle-agent\b/);
});

test('wire package README covers every public entrypoint module', () => {
  const index = read(path.join(wireRoot, 'src', 'index.ts'));
  const readme = read(path.join(wireRoot, 'README.md'));
  const modules = [...index.matchAll(/export \* from ['"]\.\/([^'"]+)['"]/g)]
    .map(match => match[1]);

  assert.ok(modules.length > 0);
  for (const module of modules) {
    assert.match(readme, new RegExp(`src/${module}\\.ts`));
  }
});

test('runtime build and public command boundary do not depend on Bun or Happy branding', () => {
  const build = read(path.join(serverRoot, 'scripts', 'build-runtime.cjs'));
  const bin = read(path.join(serverRoot, 'bin', 'idle-server.cjs'));
  const cliServer = read(path.join(cliRoot, 'src', 'commands', 'server.ts'));

  assert.doesNotMatch(build, /spawnSync\(['"]bun['"]/);
  assert.doesNotMatch(bin, /\bhappy\b|happy[-_]/i);
  assert.doesNotMatch(cliServer, /happy-server-self-host|packages\/happy-server|packages\/happy-app/i);

  const compatibilityNamesRemoved = cliServer
    .replaceAll('HAPPY_STATIC_DIR', '')
    .replaceAll('HAPPY_INJECT_HTML_CONFIG', '');
  assert.doesNotMatch(compatibilityNamesRemoved, /\bhappy\b|happy[-_]/i);
});

test('published server launcher runs the runtime in-process without a secret-bearing parent', () => {
  const bin = read(path.join(serverRoot, 'bin', 'idle-server.cjs'));

  assert.match(bin, /import\(pathToFileURL\(/);
  assert.doesNotMatch(bin, /\bspawn\(/);
  assert.doesNotMatch(bin, /node:child_process/);
});

test('published CLI launcher does not retain a long-lived wrapper process', () => {
  const bin = read(path.join(cliRoot, 'bin', 'idle.mjs'));

  assert.match(bin, /import\(/);
  assert.doesNotMatch(bin, /execFileSync/);
  assert.doesNotMatch(bin, /child_process/);
});

test('self-host configuration uses Idle names at every public boundary', () => {
  const standalone = read(path.join(serverRoot, 'sources', 'standalone.ts'));
  const bootSecret = read(path.join(serverRoot, 'sources', 'utils', 'validateBootSecret.ts'));
  const api = read(path.join(serverRoot, 'sources', 'app', 'api', 'api.ts'));
  const inlineConfig = read(path.join(serverRoot, 'sources', 'app', 'api', 'inlineConfig.ts'));
  const serverConfig = read(path.join(repoRoot, 'packages', 'idle-app', 'sources', 'sync', 'serverConfig.ts'));

  assert.match(standalone, /consumeBootSecret/);
  assert.match(bootSecret, /IDLE_MASTER_SECRET/);
  assert.match(bootSecret, /IDLE_MASTER_SECRET_FILE/);
  assert.doesNotMatch(standalone, /HANDY_MASTER_SECRET/);
  assert.match(standalone, /process\.env\.IDLE_STATIC_DIR/);
  assert.match(standalone, /process\.env\.IDLE_INJECT_HTML_CONFIG/);
  assert.doesNotMatch(standalone, /["']happy-server(?:\.exe)?["']/i);
  assert.match(api, /createInlineConfigScript/);
  assert.match(inlineConfig, /window\.__IDLE_CONFIG__/);
  assert.match(serverConfig, /__IDLE_CONFIG__\?\.serverUrl/);
});

test('retired AI-provider credentials are removed from the runtime and upgrade path', () => {
  const schema = read(path.join(serverRoot, 'prisma', 'schema.prisma'));
  const connectRoutes = read(path.join(serverRoot, 'sources', 'app', 'api', 'routes', 'connectRoutes.ts'));
  const accountRoutes = read(path.join(serverRoot, 'sources', 'app', 'api', 'routes', 'accountRoutes.ts'));
  const apiDocs = read(path.join(repoRoot, 'docs', 'api.md'));
  const retirementMigration = read(path.join(
    serverRoot,
    'prisma',
    'migrations',
    '20260713060000_drop_service_account_tokens',
    'migration.sql',
  ));

  assert.doesNotMatch(schema, /\bServiceAccountToken\b/);
  assert.doesNotMatch(connectRoutes, /serviceAccountToken|\/v1\/connect\/:vendor/);
  assert.doesNotMatch(accountRoutes, /serviceAccountToken|connectedServices/);
  assert.doesNotMatch(apiDocs, /\/v1\/connect\/:vendor|\/v1\/connect\/tokens/);
  assert.match(retirementMigration, /^DROP TABLE IF EXISTS "ServiceAccountToken";$/m);
});

test('nested package inspection materializes tarballs during an outer npm dry-run', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-package-dry-run-contract-'));
  const previousDryRun = process.env.npm_config_dry_run;
  const previousUpperDryRun = process.env.NPM_CONFIG_DRY_RUN;
  t.after(() => {
    if (previousDryRun === undefined) {
      delete process.env.npm_config_dry_run;
    } else {
      process.env.npm_config_dry_run = previousDryRun;
    }
    if (previousUpperDryRun === undefined) {
      delete process.env.NPM_CONFIG_DRY_RUN;
    } else {
      process.env.NPM_CONFIG_DRY_RUN = previousUpperDryRun;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  process.env.npm_config_dry_run = 'true';
  process.env.NPM_CONFIG_DRY_RUN = 'true';
  const wire = await packAndExtract(wireRoot, tempRoot, 'wire');
  assert.ok(wire.files.includes('package.json'));
});

test('actual npm tarballs contain licenses and no private build artifacts', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-package-contract-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const server = await packAndExtract(serverRoot, tempRoot, 'server');
  const agent = await packAndExtract(agentRoot, tempRoot, 'agent');
  const cli = await packAndExtract(cliRoot, tempRoot, 'cli', {
    reviewedDependencyProfile: 'cli',
  });
  const wire = await packAndExtract(wireRoot, tempRoot, 'wire');
  const consumerRoot = path.join(tempRoot, 'consumer');
  auditPackedConsumer({
    consumerRoot,
    tarballs: [server.tarball, cli.tarball],
  });
  const wsVersion = assertPackedSocketClient(consumerRoot);
  auditInlinedCliRuntime({ auditRoot: path.join(tempRoot, 'bundled-runtime'), wsVersion });
  assertPackedNativeZod4(server, cli);
  assertPackedTypeConsumer(consumerRoot);

  assert.ok(
    cli.files.includes('scripts/claude_local_launcher.cjs'),
    'CLI tarball must include the Claude launcher used by the installed help and runtime paths',
  );
  assert.ok(
    cli.files.includes('scripts/claude_version_utils.cjs'),
    'CLI tarball must include the version/path helper required by the Claude launcher',
  );

  assertOnlyAllowedPaths(server.files, [
    'LICENSE',
    'README.md',
    'bin/idle-server.cjs',
    'dist/standalone.mjs',
    'index.cjs',
    'package.json',
    /^prisma\/migrations\/(?:[^/]+\/migration\.sql|migration_lock\.toml)$/,
    'prisma/schema.prisma',
    'scripts/generate-prisma.cjs',
    /^node_modules\//,
  ], 'server');
  assertOnlyAllowedPaths(agent.files, [
    'LICENSE',
    'README.md',
    'bin/idle-agent.mjs',
    /^dist\/[^/]+$/,
    'package.json',
  ], 'agent');
  assertOnlyAllowedPaths(cli.files, [
    'LICENSE',
    'README.md',
    'bin/idle.mjs',
    'bin/idle-mcp.mjs',
    /^dist\/[^/]+$/,
    /^dist\/codex\/[^/]+$/,
    'package.json',
    'scripts/claude_local_launcher.cjs',
    'scripts/claude_version_utils.cjs',
    'scripts/ripgrep_launcher.cjs',
    /^node_modules\//,
  ], 'cli');
  assert.deepEqual(
    cli.files.filter(file =>
      file.startsWith('tools/')
      || /(?:download|unpack)-tools/.test(file)
      || /\.(?:tar\.gz|tgz|zip)$/i.test(file),
    ),
    [],
    'CLI tarball must not embed native archives or retired tool installers',
  );
  assertOnlyAllowedPaths(wire.files, [
    'LICENSE',
    'README.md',
    /^dist\/[^/]+$/,
    'package.json',
  ], 'wire');

  assertPackedScriptDependencies(cli, 'CLI');

  for (const [label, packed] of [['server', server], ['agent', agent], ['cli', cli], ['wire', wire]]) {
    assert.ok(packed.files.includes('LICENSE'), `${label} tarball must contain LICENSE`);
    const license = read(path.join(packed.root, 'LICENSE'));
    assert.match(license, /^MIT License/m);
    assert.ok(license.includes(upstreamLicenseNotice));
    assert.match(license, /Copyright \(c\) 2026 Northglass LLC/);
    const forbiddenPaths = packed.files.filter(file =>
      !file.startsWith('node_modules/')
      && (
        /(^|\/)(?:\.env(?:\.|$)|__tests__|tests?|internal|adrs?)(?:\/|$)/i.test(file)
        || /\.(?:spec|test)\.[cm]?[jt]sx?$/i.test(file)
        || /(^|\/)sources\//i.test(file)
        || /\.map$/i.test(file)
      ),
    );
    assert.deepEqual(forbiddenPaths, [], `${label} tarball leaked private paths`);

    const text = readPackedTextFiles(packed, file => !file.startsWith('node_modules/'));
    assert.doesNotMatch(text, /[A-Z0-9._%+-]+@gmail\.com/i);
    assert.doesNotMatch(text, /\/Users\/[^/\s]+\/|\/home\/runner\/work\/|[A-Za-z]:\\Users\\/);
    assert.doesNotMatch(text, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/);
    assert.doesNotMatch(text, /github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}/);
    assert.doesNotMatch(text, /(?:client[_-]?secret|api[_-]?key)\s*[:=]\s*["'][A-Za-z0-9._-]{16,}["']/i);
  }

  const ownedPackageText = packed => readPackedTextFiles(
    packed,
    file => !file.startsWith('node_modules/'),
  );
  assert.doesNotMatch(ownedPackageText(server), /(?:from\s+|require\()["']@northglass\/idle-wire/);
  assert.doesNotMatch(ownedPackageText(cli), /(?:from\s+|require\()["']@northglass\/idle-wire/);

  let agentText = readPackedTextFiles(agent);
  for (const protocolCompatibilityToken of [upstreamLicenseNotice, 'Happy EnCoder', 'X-Happy-Client']) {
    agentText = agentText.replaceAll(protocolCompatibilityToken, '');
  }
  assert.doesNotMatch(agentText, /\bhappy\b|happy[-_]|\bhandy\b/i);

  let serverText = ownedPackageText(server);
  for (const compatibilityToken of [
    upstreamLicenseNotice,
    'HAPPY_STATIC_DIR',
    'HAPPY_INJECT_HTML_CONFIG',
    'X-Happy-Client',
    'x-happy-client',
    'happyClient',
  ]) {
    serverText = serverText.replaceAll(compatibilityToken, '');
  }
  assert.doesNotMatch(serverText, /\bhappy\b|happy[-_]|\bhandy\b/i);
});
