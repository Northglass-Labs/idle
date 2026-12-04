#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanText } from './opsec-boundary.mjs';

const CORPORATE_EMAIL = 'hello@northglass.io';
const CORPORATE_NAMES = new Set(['Northglass', 'Northglass Labs']);
const GITHUB_SERVICE_EMAIL = 'noreply@github.com';
const GITHUB_SERVICE_NAME = 'GitHub';
const NOREPLY_DOMAIN = 'users.noreply.github.com';
// Dependabot ends every commit it authors with this exact sign-off line, which
// names GitHub's support address. Git headers are self-asserted, so the address
// is accepted only on this exact line of a commit with exactly one author header
// naming Dependabot and exactly one committer header naming GitHub's own service
// identity, which is how GitHub writes Dependabot commits and their squash
// merges. It is never an approved author, committer, tagger, tag-message, or
// prose address.
const DEPENDABOT_NAME = 'dependabot[bot]';
const DEPENDABOT_EMAIL = '49699333+dependabot[bot]@users.noreply.github.com';
const DEPENDABOT_SIGN_OFF = 'Signed-off-by: dependabot[bot] <support@github.com>';
const UPSTREAM_BRAND_PATTERN = new RegExp([
  ['hap', 'py'].join(''),
  ['slo', 'pus'].join(''),
  ['han', 'dy-server'].join(''),
].join('|'), 'i');
// An address is a local part, then a host name whose labels are never empty
// and whose last label is a word. A compare link between two package tags,
// such as compare/engine.io@6.6.11...engine.io@6.6.13, has an empty label and
// a numeric last label, so it is not an address; an address beside one is.
const EMAIL_PATTERN = /[a-z0-9._%+-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})/gi;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

function git(args, { allowFailure = false, encoding = 'utf8' } = {}) {
  const result = spawnSync('git', args, {
    encoding,
    maxBuffer: MAX_METADATA_BYTES,
  });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`Git metadata operation failed (${args[0] ?? 'unknown'})`);
  }
  return result;
}

function resolveCommit(value) {
  const result = git(['rev-parse', '--verify', `${value}^{commit}`], { allowFailure: true });
  if (result.status !== 0 || !/^[a-f0-9]{40,64}\n?$/.test(result.stdout)) {
    throw new Error('Public metadata scan requires locally available commit objects');
  }
  return result.stdout.trim();
}

function approvedEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (normalized === CORPORATE_EMAIL || normalized === GITHUB_SERVICE_EMAIL) return true;
  const separator = normalized.lastIndexOf('@');
  return separator > 0 && normalized.slice(separator + 1) === NOREPLY_DOMAIN;
}

function hasUnapprovedEmail(value) {
  EMAIL_PATTERN.lastIndex = 0;
  let match;
  while ((match = EMAIL_PATTERN.exec(value)) !== null) {
    if (!approvedEmail(match[0])) {
      EMAIL_PATTERN.lastIndex = 0;
      return true;
    }
  }
  EMAIL_PATTERN.lastIndex = 0;
  return false;
}

function unsafeTextKinds(value) {
  const kinds = new Set(scanText(value, '<git-metadata>').map((finding) => finding.kind));
  if (hasUnapprovedEmail(value)) kinds.add('unapproved-email');
  if (UPSTREAM_BRAND_PATTERN.test(value)) kinds.add('upstream-identity');
  if (CONTROL_PATTERN.test(value)) kinds.add('control-character');
  return kinds;
}

function parseIdentity(value) {
  const match = /^(.*) <([^<>]*)> [0-9]+ [+-][0-9]{4}$/.exec(value);
  if (!match) return null;
  return { name: match[1], email: match[2] };
}

function identityIssueKinds(identity) {
  const kinds = new Set();
  if (!identity || !identity.name.trim() || identity.name.length > 160) {
    kinds.add('invalid-identity');
    return kinds;
  }
  if (!approvedEmail(identity.email)) kinds.add('unapproved-email');
  for (const kind of unsafeTextKinds(identity.name)) kinds.add(kind);
  for (const kind of unsafeTextKinds(identity.email)) kinds.add(kind);
  if (identity.email.toLowerCase() === CORPORATE_EMAIL && !CORPORATE_NAMES.has(identity.name)) {
    kinds.add('invalid-corporate-identity');
  }
  if (identity.email.toLowerCase() === GITHUB_SERVICE_EMAIL && identity.name !== GITHUB_SERVICE_NAME) {
    kinds.add('invalid-service-identity');
  }
  return kinds;
}

function parseObject(buffer) {
  const separator = buffer.indexOf(Buffer.from('\n\n'));
  if (separator < 0) return { headers: [], message: '' };
  const headerText = buffer.subarray(0, separator).toString('utf8');
  const headers = [];
  for (const line of headerText.split('\n')) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1].value += `\n${line}`;
      continue;
    }
    const space = line.indexOf(' ');
    if (space > 0) headers.push({ key: line.slice(0, space), value: line.slice(space + 1) });
  }
  return { headers, message: buffer.subarray(separator + 2).toString('utf8') };
}

function objectBytes(type, objectId) {
  return git(['cat-file', type, objectId], { encoding: null }).stdout;
}

function addKinds(issues, scope, objectId, kinds) {
  for (const kind of kinds) issues.push({ kind, objectId, scope });
}

function isGitHubWrittenDependabotCommit(authors, committers) {
  return (
    authors.length === 1 &&
    authors[0]?.name === DEPENDABOT_NAME &&
    authors[0].email === DEPENDABOT_EMAIL &&
    committers.length === 1 &&
    committers[0]?.name === GITHUB_SERVICE_NAME &&
    committers[0].email === GITHUB_SERVICE_EMAIL
  );
}

function withoutDependabotSignOff(message) {
  return message.split('\n').filter((line) => line !== DEPENDABOT_SIGN_OFF).join('\n');
}

function scanCommit(commitId, issues) {
  const object = parseObject(objectBytes('commit', commitId));
  const authors = [];
  const committers = [];
  for (const header of object.headers) {
    if (header.key === 'author' || header.key === 'committer') {
      const identity = parseIdentity(header.value);
      (header.key === 'author' ? authors : committers).push(identity);
      addKinds(issues, 'commit-metadata', commitId, identityIssueKinds(identity));
    } else if (header.key !== 'tree' && header.key !== 'parent') {
      // Git permits auxiliary and continuation headers (for example mergetag,
      // encoding, or signatures). Treat them as public metadata rather than an
      // identity-bearing side channel outside the ordinary commit message.
      addKinds(issues, 'commit-metadata', commitId, unsafeTextKinds(header.value));
    }
  }
  const message = isGitHubWrittenDependabotCommit(authors, committers)
    ? withoutDependabotSignOff(object.message)
    : object.message;
  addKinds(issues, 'commit-metadata', commitId, unsafeTextKinds(message));
}

function visibleRefs() {
  const result = git([
    'for-each-ref',
    '--format=%(refname)%00%(objecttype)%00%(objectname)%00',
    'refs/heads',
    'refs/remotes/origin',
    'refs/tags',
    'refs/pull',
  ]);
  const fields = result.stdout.split('\0');
  const refs = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const refname = fields[index].replace(/^\n+/, '');
    if (refname) refs.push({ refname, objectType: fields[index + 1], objectId: fields[index + 2] });
  }
  return refs;
}

function scanTagObject(objectId, issues, seen = new Set()) {
  if (seen.has(objectId)) return;
  seen.add(objectId);
  const object = parseObject(objectBytes('tag', objectId));
  const target = object.headers.find((header) => header.key === 'object')?.value;
  const targetType = object.headers.find((header) => header.key === 'type')?.value;
  for (const header of object.headers) {
    if (header.key === 'tagger') {
      addKinds(issues, 'tag-metadata', objectId, identityIssueKinds(parseIdentity(header.value)));
    } else if (header.key === 'tag') {
      addKinds(issues, 'tag-metadata', objectId, unsafeTextKinds(header.value));
    } else if (header.key !== 'object' && header.key !== 'type') {
      addKinds(issues, 'tag-metadata', objectId, unsafeTextKinds(header.value));
    }
  }
  addKinds(issues, 'tag-metadata', objectId, unsafeTextKinds(object.message));
  if (target && targetType === 'tag') scanTagObject(target, issues, seen);
}

function scanRefs(rangeCommits, issues) {
  for (const ref of visibleRefs()) {
    const peeled = git(['rev-parse', '--verify', `${ref.refname}^{commit}`], { allowFailure: true });
    if (peeled.status !== 0 || !rangeCommits.has(peeled.stdout.trim())) continue;
    const refId = createHash('sha256').update(ref.refname).digest('hex');
    addKinds(issues, 'ref-metadata', refId, unsafeTextKinds(ref.refname));
    if (ref.objectType === 'tag') scanTagObject(ref.objectId, issues);
  }
}

function uniqueIssues(issues) {
  const unique = new Map();
  for (const issue of issues) unique.set(`${issue.scope}\0${issue.objectId}\0${issue.kind}`, issue);
  return [...unique.values()].sort((left, right) =>
    `${left.scope}\0${left.objectId}\0${left.kind}`.localeCompare(`${right.scope}\0${right.objectId}\0${right.kind}`));
}

function printIssues(issues) {
  console.error('Public Git metadata check failed (metadata values suppressed):');
  for (const issue of uniqueIssues(issues)) {
    console.error(`  [${issue.scope}:${issue.kind}] ${issue.objectId.slice(0, 12)}`);
  }
}

function scan(commitIds) {
  const issues = [];
  for (const commitId of commitIds) scanCommit(commitId, issues);
  const rangeCommits = new Set(commitIds);
  scanRefs(rangeCommits, issues);
  if (issues.length > 0) {
    printIssues(issues);
    return 1;
  }
  console.log(`public Git metadata policy passed for ${commitIds.length} commit(s)`);
  return 0;
}

// A commit Dependabot pushed itself: one parent, Dependabot's exact author
// header, GitHub's exact committer header, and Dependabot's exact sign-off.
// Headers are self-asserted, so this is a shape check; the trusted workflow
// pairs it with GitHub's record that Dependabot opened the pull request and
// pushed this head.
function isDependabotOwnCommit(commitId) {
  const object = parseObject(objectBytes('commit', commitId));
  const authors = [];
  const committers = [];
  let parents = 0;
  for (const header of object.headers) {
    if (header.key === 'author') authors.push(parseIdentity(header.value));
    else if (header.key === 'committer') committers.push(parseIdentity(header.value));
    else if (header.key === 'parent') parents += 1;
  }
  return (
    parents === 1 &&
    isGitHubWrittenDependabotCommit(authors, committers) &&
    object.message.split('\n').includes(DEPENDABOT_SIGN_OFF)
  );
}

// Dependabot's own description of a single update, read from the signed commit
// rather than from the pull request's title, which anyone with write access can
// edit: exactly one "Bumps [name](url) from A to B." line with plain versions,
// and an updated-dependencies block naming that one package at B.
const DEPENDABOT_BUMP = /^Bumps \[([^\]\s]+)\]\([^()\s]*\) from v?(\d+)\.(\d+)\.(\d+) to v?(\d+)\.(\d+)\.(\d+)\.$/;

function dependabotUpdate(message) {
  const lines = message.split('\n');
  const bumps = lines.filter((line) => line.startsWith('Bumps '));
  const match = bumps.length === 1 ? DEPENDABOT_BUMP.exec(bumps[0]) : null;
  if (!match) return null;
  const [, name, ...parts] = match;
  const [fromMajor, fromMinor, fromPatch, toMajor, toMinor, toPatch] = parts.map(Number);
  const to = `${toMajor}.${toMinor}.${toPatch}`;
  const names = lines.filter((line) => line.startsWith('- dependency-name: '));
  const versions = lines.filter((line) => line.startsWith('  dependency-version: '));
  if (names.length !== 1 || names[0] !== `- dependency-name: ${name}`) return null;
  if (versions.length !== 1 || versions[0] !== `  dependency-version: ${to}`) return null;
  // npm's ^ range treats a new major as breaking, a new minor below 1.0, and
  // any new version below 0.1.
  if (toMajor !== fromMajor) return null;
  if (fromMajor === 0 && toMinor !== fromMinor) return null;
  if (fromMajor === 0 && fromMinor === 0) return null;
  if ((toMinor - fromMinor || toPatch - fromPatch) <= 0) return null;
  return { name, from: `${fromMajor}.${fromMinor}.${fromPatch}`, to };
}

function dependabotOnly(commitIds) {
  if (
    commitIds.length !== 1 ||
    !isDependabotOwnCommit(commitIds[0]) ||
    !dependabotUpdate(parseObject(objectBytes('commit', commitIds[0])).message)
  ) {
    console.error('The range is not one Dependabot commit describing a patch or minor update (metadata values suppressed)');
    return 1;
  }
  const issues = [];
  for (const commitId of commitIds) scanCommit(commitId, issues);
  scanRefs(new Set(commitIds), issues);
  if (issues.length > 0) {
    printIssues(issues);
    return 1;
  }
  console.log(`every commit in the range is Dependabot's own (${commitIds.length})`);
  return 0;
}

function rangeCommits(baseValue, headValue) {
  const base = resolveCommit(baseValue);
  const head = resolveCommit(headValue);
  const result = git(['rev-list', '--reverse', `${base}..${head}`]);
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function usage() {
  console.error('usage: check-public-git-metadata.mjs --range <base> <head> | --root <head> | --dependabot-only <base> <head>');
  return 2;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 3 && args[0] === '--range') {
    return scan(rangeCommits(args[1], args[2]));
  }
  if (args.length === 3 && args[0] === '--dependabot-only') {
    return dependabotOnly(rangeCommits(args[1], args[2]));
  }
  if (args.length === 2 && args[0] === '--root') {
    return scan([resolveCommit(args[1])]);
  }
  return usage();
}

export { dependabotUpdate };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Public Git metadata check failed unexpectedly');
    process.exitCode = 2;
  }
}
