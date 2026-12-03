#!/usr/bin/env node
'use strict';

// pkgroll bundles every package the CLI imports that package.json does not
// declare as a runtime dependency. Most of that is the CLI's own source and the
// Idle wire package. The third-party packages named here ship inside dist/ as
// well, together with everything they load that the CLI does not declare; a
// package the CLI declares, such as ws, stays an import that the consumer's npm
// resolves.
//
// socket.io-client is bundled because engine.io-client, under it, pins a ws
// range that a consumer's npm resolves to a release with a known advisory;
// bundled, its code imports the ws the CLI declares.
//
// Bundled code is outside the dependency graph an npm consumer installs, so
// npm audit cannot see it there. The package contract audits these exact
// versions instead, and the build writes their licenses next to the bundle.
// The list follows each package's declared dependencies, so it can name one
// the build leaves out (socket.io's default ESM build drops its debug
// logging, and with it debug and ms). Auditing and crediting an extra package
// costs nothing; a missed one would ship unaudited.
const INLINED_RUNTIME_ROOTS = ['socket.io-client'];

const fs = require('node:fs');
const path = require('node:path');

const LICENSE_FILE = /^licen[cs]e(?:\.(?:md|txt))?$/i;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Node's own lookup: the package's node_modules, then each parent's.
function resolvePackageDirectory(name, fromDirectory) {
  let directory = fromDirectory;
  for (;;) {
    const candidate = path.join(directory, 'node_modules', ...name.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function inlinedRuntimePackages(cliRoot = path.resolve(__dirname, '..')) {
  const manifest = readJson(path.join(cliRoot, 'package.json'));
  const declared = new Set(Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  }));
  for (const root of INLINED_RUNTIME_ROOTS) {
    if (declared.has(root)) {
      throw new Error(`${root} is a runtime dependency, so the build does not bundle it`);
    }
    if (!manifest.devDependencies?.[root]) {
      throw new Error(`${root} must be a development dependency to be bundled`);
    }
  }

  const packages = new Map();
  const queue = INLINED_RUNTIME_ROOTS.map(name => ({ name, from: cliRoot, optional: false }));
  while (queue.length > 0) {
    const { name, from, optional } = queue.shift();
    const directory = resolvePackageDirectory(name, from);
    if (!directory) {
      if (optional) continue;
      throw new Error(`${name} is not installed where the build would find it`);
    }
    const packageJson = readJson(path.join(directory, 'package.json'));
    const key = `${packageJson.name}@${packageJson.version}`;
    if (packages.has(key)) continue;
    const licenseFile = fs.readdirSync(directory).find(file => LICENSE_FILE.test(file));
    if (!licenseFile) throw new Error(`${key} has no license file to ship with the bundle`);
    packages.set(key, {
      name: packageJson.name,
      version: packageJson.version,
      license: fs.readFileSync(path.join(directory, licenseFile), 'utf8').trim(),
    });

    const required = { ...packageJson.dependencies };
    // A bundler loads an optional dependency or peer whenever one is
    // installed, so each that is installed counts as bundled too.
    const optionalNames = Object.keys({
      ...packageJson.optionalDependencies,
      ...packageJson.peerDependencies,
    });
    for (const dependency of Object.keys(required)) {
      if (!declared.has(dependency)) queue.push({ name: dependency, from: directory, optional: false });
    }
    for (const dependency of optionalNames) {
      if (!declared.has(dependency) && !(dependency in required)) {
        queue.push({ name: dependency, from: directory, optional: true });
      }
    }
  }
  return [...packages.values()].sort((left, right) =>
    left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
}

function thirdPartyNotices(packages = inlinedRuntimePackages()) {
  const sections = packages.map(({ name, version, license }) =>
    `${name} ${version}\n\n${license}\n`);
  return [
    'Third-party software bundled into this package\'s dist files, with each license.',
    '',
    ...sections.flatMap(section => ['-'.repeat(72), '', section]),
  ].join('\n');
}

module.exports = {
  INLINED_RUNTIME_ROOTS,
  inlinedRuntimePackages,
  thirdPartyNotices,
};

if (require.main === module) {
  const [flag, output] = process.argv.slice(2);
  if (flag !== '--write-notices' || !output || process.argv.length !== 4) {
    console.error('usage: inlined-runtime.cjs --write-notices <file>');
    process.exit(2);
  }
  fs.writeFileSync(output, thirdPartyNotices());
}
