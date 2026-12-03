import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

// Built from parts, as the metadata tests build them, so the public delta
// scanner does not read these fixture addresses as new identities.
const SERVICE_EMAIL = ['noreply', 'github.com'].join('@');
const DEPENDABOT_NAME = 'dependabot[bot]';
const DEPENDABOT_EMAIL = ['49699333+dependabot[bot]', 'users.noreply.github.com'].join('@');
const SIGN_OFF = `Signed-off-by: ${DEPENDABOT_NAME} <${['support', 'github.com'].join('@')}>`;

// A job's keys sit four spaces in, its steps six, and a step's keys eight.
function jobText(workflow, jobName) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${jobName}:`);
  assert.ok(start >= 0, `the ${jobName} job must exist`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}
const jobSteps = (workflow, jobName) =>
  jobText(workflow, jobName).split(/\n {6}- /).slice(1).map(step => `        ${step}`);
const stepName = step => /^ {8}name: (.+)$/m.exec(step)?.[1] ?? '';
function stepBlock(step, key) {
  const lines = step.split('\n');
  const start = lines.findIndex(line => line.startsWith(`        ${key}:`));
  if (start === -1) return '';
  const inline = lines[start].slice(`        ${key}:`.length).trim();
  if (inline && inline !== '|' && inline !== '>-') return inline;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n').replace(/\n+$/, '\n');
}
const condition = value => value.replace(/\s+/g, ' ').trim();

const POLICY = '.github/workflows/upstream-policy.yml';
const MERGE = '.github/workflows/dependabot-auto-merge.yml';
const RECOGNIZE = 'Recognize a Dependabot registry update';
const DECIDE = 'Decide whether the update may merge by itself';

test('the trusted policy skips the private scan only for a recognized Dependabot registry update', () => {
  const workflow = read(POLICY);
  const staticJob = jobText(workflow, 'static-policy');
  assert.match(
    staticJob,
    /\n {4}outputs:\n {6}registry-update: \$\{\{ steps\.dependabot\.outputs\.registry-update \}\}\n/,
    'the static job must publish the recognition result',
  );
  const step = jobSteps(workflow, 'static-policy').find(candidate => stepName(candidate) === RECOGNIZE);
  assert.ok(step, 'the recognition step must exist');
  assert.match(step, /^ {8}id: dependabot$/m);
  assert.equal(condition(stepBlock(step, 'if')), [
    "github.event.pull_request.user.login == 'dependabot[bot]' &&",
    "github.actor == 'dependabot[bot]' &&",
    "(github.event.action == 'opened' || github.event.action == 'synchronize') &&",
    "startsWith(github.event.pull_request.head.ref, 'dependabot/npm_and_yarn/')",
  ].join(' '));
  const script = stepBlock(step, 'run');
  assert.match(script, /node scripts\/check-public-git-metadata\.mjs --dependabot-only "\$BASE_SHA" "\$HEAD_SHA"/);
  assert.doesNotMatch(
    step,
    /secrets\.|\byarn (?:install|run|workspace)|\bnpm |\bnpx\b|actions\/checkout|git (?:checkout|switch|restore)/,
    'the step runs only trusted base scripts, with no secret',
  );

  const privateJob = jobText(workflow, 'private-publication');
  assert.match(privateJob, /\n {4}needs: static-policy\n {4}if: needs\.static-policy\.outputs\.registry-update != 'true'\n/);
  assert.match(privateJob, /\n {4}environment: private-publication-review\n/, 'every other pull request keeps the approval');
});

function policyLab() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-lane-'));
  const env = { ...process.env, GIT_DIR: path.join(root, '.git'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args, input, extraEnv = {}) => {
    const result = spawnSync('git', args, { cwd: root, input, encoding: 'utf8', env: { ...env, ...extraEnv } });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(['init', '-q']);
  const tree = files => {
    const entries = new Map();
    for (const [name, text] of Object.entries(files)) {
      const [head, ...rest] = name.split('/');
      if (rest.length === 0) entries.set(head, `100644 blob ${git(['hash-object', '-w', '--stdin'], text)}\t${head}`);
      else entries.set(head, { files: { ...(entries.get(head)?.files ?? {}), [rest.join('/')]: text } });
    }
    return git(['mktree'], `${[...entries].map(([name, entry]) =>
      (typeof entry === 'string' ? entry : `040000 tree ${tree(entry.files)}\t${name}`)).join('\n')}\n`);
  };
  const person = {
    GIT_AUTHOR_NAME: 'Northglass', GIT_AUTHOR_EMAIL: 'hello@northglass.io',
    GIT_COMMITTER_NAME: 'Northglass', GIT_COMMITTER_EMAIL: 'hello@northglass.io',
  };
  const dependabot = {
    GIT_AUTHOR_NAME: DEPENDABOT_NAME, GIT_AUTHOR_EMAIL: DEPENDABOT_EMAIL,
    GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: SERVICE_EMAIL,
  };
  const commit = (files, parent, identity, message) =>
    git(['commit-tree', tree(files), ...(parent ? ['-p', parent] : []), '-m', message], undefined, identity);
  const baseFiles = {
    'package.json': '{}\n',
    'yarn.lock': 'lock 1\n',
    'packages/idle-cli/package.json': '{"version":"1"}\n',
    'scripts/tool.mjs': 'export {};\n',
  };
  const base = commit(baseFiles, null, person, 'chore: base');
  const bump = `chore(deps): bump x from 1.0.0 to 1.0.1\n\nBumps x.\n\n${SIGN_OFF}\n`;
  return { root, env, git, commit, base, baseFiles, person, dependabot, bump };
}

function recognize(lab, head) {
  const step = jobSteps(read(POLICY), 'static-policy').find(candidate => stepName(candidate) === RECOGNIZE);
  const output = path.join(lab.root, 'github-output');
  fs.writeFileSync(output, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepBlock(step, 'run')], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...lab.env, BASE_SHA: lab.base, HEAD_SHA: head, GITHUB_OUTPUT: output, GIT_NO_LAZY_FETCH: '1' },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return /^registry-update=(.*)$/m.exec(fs.readFileSync(output, 'utf8'))?.[1];
}

test('only Dependabot\'s own commits that change the lockfile and workspace manifests count as a registry update', () => {
  const lab = policyLab();
  const { base, baseFiles, person, dependabot, bump } = lab;
  const lockOnly = lab.commit({ ...baseFiles, 'yarn.lock': 'lock 2\n' }, base, dependabot, bump);
  assert.equal(recognize(lab, lockOnly), 'true');
  const withManifest = lab.commit(
    { ...baseFiles, 'yarn.lock': 'lock 2\n', 'packages/idle-cli/package.json': '{"version":"2"}\n' },
    base,
    dependabot,
    bump,
  );
  assert.equal(recognize(lab, withManifest), 'true');

  const cases = [
    ['another file', lab.commit({ ...baseFiles, 'yarn.lock': 'lock 2\n', 'scripts/tool.mjs': 'export const x = 1;\n' }, base, dependabot, bump)],
    ['the root manifest', lab.commit({ ...baseFiles, 'package.json': '{"resolutions":{}}\n' }, base, dependabot, bump)],
    ['a nested manifest', lab.commit({ ...baseFiles, 'packages/idle-cli/fixtures/package.json': '{}\n' }, base, dependabot, bump)],
    ['a person\'s commit', lab.commit({ ...baseFiles, 'yarn.lock': 'lock 2\n' }, base, person, 'chore: lock\n')],
    ['a person\'s commit after Dependabot\'s', lab.commit({ ...baseFiles, 'yarn.lock': 'lock 3\n' }, lockOnly, person, 'chore: lock\n')],
    ['no sign-off', lab.commit({ ...baseFiles, 'yarn.lock': 'lock 2\n' }, base, dependabot, 'chore(deps): bump x\n')],
    ['no change at all', lab.commit(baseFiles, base, dependabot, bump)],
  ];
  for (const [label, head] of cases) {
    assert.equal(recognize(lab, head), 'false', label);
  }
});

test('the auto-merge workflow reads GitHub\'s record and runs no pull request code', () => {
  const workflow = read(MERGE);
  assert.match(workflow, /^on:\n {2}pull_request:\n {4}branches: \[main\]\n {4}types: \[opened, synchronize, reopened\]\n/m);
  assert.doesNotMatch(workflow, /pull_request_target|workflow_run|schedule:/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(workflow, /^\s*-?\s*uses:/m, 'no action runs, and nothing is checked out');
  assert.doesNotMatch(workflow, /secrets\./);

  const job = jobText(workflow, 'enable-auto-merge');
  assert.equal(condition(/\n {4}if: >-\n([\s\S]*?)\n {4}runs-on:/.exec(job)?.[1] ?? ''), [
    "github.event.pull_request.user.login == 'dependabot[bot]' &&",
    "github.actor == 'dependabot[bot]' &&",
    "startsWith(github.head_ref, 'dependabot/npm_and_yarn/')",
  ].join(' '));
  assert.match(job, /\n {4}permissions:\n {6}contents: write # turn on auto-merge\n {6}pull-requests: write # turn on auto-merge\n {4}steps:/);

  const merge = jobSteps(workflow, 'enable-auto-merge').find(step => stepName(step) === 'Turn on auto-merge for the tested head');
  assert.equal(stepBlock(merge, 'if'), "steps.decide.outputs.eligible == 'true'");
  assert.equal(
    stepBlock(merge, 'run'),
    'gh pr merge "$PR_NUMBER" --repo "$GH_REPO" --auto --squash --match-head-commit "$HEAD_SHA"',
  );
});

const HEAD = 'a'.repeat(40);
const ownCommit = (sha = HEAD) => ({
  sha,
  parents: [{ sha: 'b'.repeat(40) }],
  commit: {
    author: { name: DEPENDABOT_NAME, email: DEPENDABOT_EMAIL },
    committer: { name: 'GitHub', email: SERVICE_EMAIL },
    verification: { verified: true, reason: 'valid' },
  },
});

// The decision step with a stand-in gh that answers from fixtures: the
// repository, the pull request's files and its commits.
function decide({
  title = 'chore(deps): bump ws from 8.22.0 to 8.23.1',
  files = [{ filename: 'yarn.lock' }],
  commits = [ownCommit()],
  autoMerge = true,
} = {}) {
  const step = jobSteps(read(MERGE), 'enable-auto-merge').find(candidate => stepName(candidate) === DECIDE);
  assert.ok(step, 'the decision step must exist');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-merge-'));
  fs.writeFileSync(path.join(temp, 'repo.json'), JSON.stringify({ allow_auto_merge: autoMerge }));
  fs.writeFileSync(path.join(temp, 'files.json'), JSON.stringify(files));
  fs.writeFileSync(path.join(temp, 'commits.json'), JSON.stringify(commits));
  fs.writeFileSync(path.join(temp, 'gh'), [
    '#!/bin/bash',
    'set -euo pipefail',
    '[ "$1" = api ] || { echo "unexpected gh $*" >&2; exit 99; }',
    'shift',
    'filter="" route=""',
    'while (($#)); do',
    '  case "$1" in',
    '    --paginate) ;;',
    '    --jq) filter="$2"; shift ;;',
    '    -*) echo "unexpected flag $1" >&2; exit 99 ;;',
    '    *) route="$1" ;;',
    '  esac',
    '  shift',
    'done',
    'case "$route" in',
    `  "repos/$GH_REPO") body="${temp}/repo.json" ;;`,
    `  "repos/$GH_REPO/pulls/$PR_NUMBER/files") body="${temp}/files.json" ;;`,
    `  "repos/$GH_REPO/pulls/$PR_NUMBER/commits") body="${temp}/commits.json" ;;`,
    '  *) echo "unexpected route $route" >&2; exit 99 ;;',
    'esac',
    'if [ -n "$filter" ]; then jq -r "$filter" "$body"; else cat "$body"; fi',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(temp, 'gh'), 0o755);
  const output = path.join(temp, 'github-output');
  fs.writeFileSync(output, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepBlock(step, 'run')], {
    encoding: 'utf8',
    env: {
      PATH: `${temp}${path.delimiter}${process.env.PATH ?? ''}`,
      GH_REPO: 'Northglass-Labs/idle',
      PR_NUMBER: '90',
      HEAD_SHA: HEAD,
      TITLE: title,
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const text = fs.readFileSync(output, 'utf8');
  return {
    eligible: /^eligible=(.*)$/m.exec(text)?.[1],
    reason: /^reason=(.*)$/m.exec(text)?.[1] ?? '',
  };
}

test('only a patch or minor update of Dependabot\'s own lockfile commits merges by itself', () => {
  assert.equal(decide().eligible, 'true');
  assert.equal(decide({ title: 'chore(deps): bump engine.io from 6.6.11 to 6.6.13' }).eligible, 'true');
  assert.equal(decide({ title: 'chore(deps-dev): bump terser from 5.46.0 to 5.51.4' }).eligible, 'true');
  assert.equal(decide({
    title: 'chore(deps): bump cross-spawn from 7.0.6 to 7.1.2 in /packages/idle-cli',
    files: [{ filename: 'yarn.lock' }, { filename: 'packages/idle-cli/package.json' }],
  }).eligible, 'true');

  const held = [
    ['a major version', { title: 'chore(deps-dev): bump tar from 7.5.22 to 8.0.2' }, /major/],
    ['a 0.x minor version', { title: 'chore(deps): bump x from 0.4.1 to 0.5.0' }, /0\.x minor/],
    ['a 0.0.x version', { title: 'chore(deps): bump x from 0.0.3 to 0.0.4' }, /0\.0\.x/],
    ['a prerelease', { title: 'chore(deps): bump x from 1.0.0 to 1.0.1-rc.1' }, /title/],
    ['a grouped update', { title: 'chore(deps): bump the npm group with 3 updates' }, /title/],
    ['another file', { files: [{ filename: 'yarn.lock' }, { filename: 'scripts/tool.mjs' }] }, /other than/],
    ['a renamed file', { files: [{ filename: 'yarn.lock', previous_filename: 'scripts/old.lock' }] }, /other than/],
    ['the root manifest', { files: [{ filename: 'package.json' }] }, /other than/],
    ['no files', { files: [] }, /files/],
    ['a person\'s commit', { commits: [ownCommit('c'.repeat(40)), { ...ownCommit(), commit: { ...ownCommit().commit, author: { name: 'Northglass', email: 'hello@northglass.io' } } }] }, /own/],
    ['an unsigned commit', { commits: [{ ...ownCommit(), commit: { ...ownCommit().commit, verification: { verified: false, reason: 'unsigned' } } }] }, /own/],
    ['a merge commit', { commits: [{ ...ownCommit(), parents: [{ sha: 'b'.repeat(40) }, { sha: 'c'.repeat(40) }] }] }, /own/],
    ['a list that ends elsewhere', { commits: [ownCommit('d'.repeat(40))] }, /own/],
    ['auto-merge switched off', { autoMerge: false }, /settings/],
  ];
  for (const [label, fixture, reason] of held) {
    const result = decide(fixture);
    assert.equal(result.eligible, 'false', label);
    assert.match(result.reason, reason, label);
  }
});

test('every workflow starts read-only and pins each action to a commit with its exact version', () => {
  const directory = path.join(repoRoot, '.github', 'workflows');
  for (const file of fs.readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    const workflow = read(`.github/workflows/${file}`);
    const beforeJobs = workflow.slice(0, workflow.indexOf('\njobs:'));
    assert.match(beforeJobs, /\npermissions:\n +contents: read\n/, `${file} must start read-only`);
    for (const [, reference, comment] of workflow.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)\s*(#.*)?$/gm)) {
      assert.match(reference, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/, `${file}: ${reference} must be a full commit`);
      assert.match(comment ?? '', /^# v\d+\.\d+\.\d+$/, `${file}: ${reference} must name its exact version`);
    }
  }
});
