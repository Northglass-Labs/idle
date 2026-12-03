#!/usr/bin/env node

// Decides, from Git objects alone, whether a pull request range is a Dependabot
// npm registry update: exactly one commit that is Dependabot's own and
// describes a single patch or minor update of one package (the metadata
// guard), changing only yarn.lock and workspace package.json files, whose lock
// resolves every package from the npm registry and whose changed manifests
// name only registry versions. Prints the update as one JSON line and exits 0,
// or names the reason category and exits 1. It reads the range's objects and
// never checks out or runs pull request code.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependabotUpdate } from './check-public-git-metadata.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const metadataGuard = path.join(scriptDirectory, 'check-public-git-metadata.mjs');
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MANIFEST = /^packages\/[^/]+\/package\.json$/;
const REGISTRY_RESOLVED = /^ {2}resolved "https:\/\/registry\.(?:yarnpkg\.com|npmjs\.org)\/[^"\s]+"$/;
// A dependency that is not a registry version: a URL, a Git or file source, a
// link, a workspace or alias protocol, or a GitHub shorthand.
const NON_REGISTRY_SPEC = /^(?:[a-z][a-z0-9+.-]*:|git\b|github\b|file\b|link\b|\.{0,2}\/|~\/)|^[^@\s/][^\s/]*\/[^\s/]+$/i;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const MAX_OBJECT_BYTES = 64 * 1024 * 1024;

function git(args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: MAX_OBJECT_BYTES });
  if (result.status !== 0 && !allowFailure) throw new Error(`Git operation failed (${args[0] ?? 'unknown'})`);
  return result;
}

function refuse(reason) {
  console.error(`not a Dependabot registry update: ${reason}`);
  return 1;
}

function check(base, head) {
  if (!OBJECT_ID.test(base) || !OBJECT_ID.test(head)) return refuse('the range is not two full commit ids');
  const guard = spawnSync(process.execPath, [metadataGuard, '--dependabot-only', base, head], { encoding: 'utf8' });
  if (guard.status !== 0) return refuse('the range is not one Dependabot commit describing a patch or minor update');

  const update = dependabotUpdate(git(['log', '-1', '--format=%B', head]).stdout.replace(/\n$/, ''));
  if (!update) return refuse('the commit does not describe one patch or minor update');

  const changed = git(['diff', '--name-only', '-z', '--no-renames', base, head, '--']).stdout.split('\0').filter(Boolean);
  if (changed.length === 0) return refuse('the range changes nothing');
  for (const changedPath of changed) {
    if (changedPath !== 'yarn.lock' && !MANIFEST.test(changedPath)) {
      return refuse('the range changes a file other than yarn.lock and workspace package.json files');
    }
  }

  const lock = git(['show', `${head}:yarn.lock`], { allowFailure: true });
  if (lock.status !== 0) return refuse('the lockfile could not be read');
  const resolved = lock.stdout.split('\n').filter((line) => line.startsWith('  resolved '));
  if (resolved.length === 0 || !resolved.every((line) => REGISTRY_RESOLVED.test(line))) {
    return refuse('the lockfile resolves a package from outside the npm registry');
  }

  for (const manifestPath of changed.filter((changedPath) => MANIFEST.test(changedPath))) {
    const shown = git(['show', `${head}:${manifestPath}`], { allowFailure: true });
    let manifest;
    try {
      manifest = JSON.parse(shown.stdout);
    } catch {
      return refuse('a changed manifest could not be read');
    }
    for (const field of DEPENDENCY_FIELDS) {
      for (const spec of Object.values(manifest?.[field] ?? {})) {
        if (typeof spec !== 'string' || NON_REGISTRY_SPEC.test(spec.trim())) {
          return refuse('a changed manifest names a dependency outside the npm registry');
        }
      }
    }
  }

  console.log(JSON.stringify({ registryUpdate: true, ...update }));
  return 0;
}

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error('usage: check-dependabot-update.mjs <base> <head>');
  process.exitCode = 2;
} else {
  try {
    process.exitCode = check(args[0], args[1]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Dependabot update check failed unexpectedly');
    process.exitCode = 2;
  }
}
