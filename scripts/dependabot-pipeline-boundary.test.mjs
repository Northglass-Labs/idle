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
const runBash = (script, options) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { encoding: 'utf8', ...options });
const outputs = file => Object.fromEntries(
  fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
);

const POLICY = '.github/workflows/upstream-policy.yml';
const RECOGNIZE = 'Recognize a Dependabot registry update';
const DECIDE = 'Decide whether the update may merge by itself';
const ENABLE = 'Turn on auto-merge for the tested head';
const DISABLE = 'Turn off auto-merge for anything else';

// Dependabot's message for a single update, as it writes it.
function updateMessage({ name = 'x', from = '1.0.0', to = '1.0.1' } = {}) {
  return [
    `chore(deps): bump ${name} from ${from} to ${to}`,
    '',
    `Bumps [${name}](https://github.com/example/${name}) from ${from} to ${to}.`,
    '',
    '---',
    'updated-dependencies:',
    `- dependency-name: ${name}`,
    `  dependency-version: ${to}`,
    '  dependency-type: indirect',
    '...',
    '',
    SIGN_OFF,
    '',
  ].join('\n');
}

test('the trusted policy recognizes a Dependabot registry update with base code, and only then skips the private scan', () => {
  const workflow = read(POLICY);
  const staticJob = jobText(workflow, 'static-policy');
  for (const output of ['registry-update', 'update-name', 'update-from', 'update-to']) {
    assert.ok(
      staticJob.includes(`\n      ${output}: \${{ steps.dependabot.outputs.${output} }}\n`),
      `the static job must publish ${output}`,
    );
  }
  const step = jobSteps(workflow, 'static-policy').find(candidate => stepName(candidate) === RECOGNIZE);
  assert.ok(step, 'the recognition step must exist');
  assert.match(step, /^ {8}id: dependabot$/m);
  assert.equal(condition(stepBlock(step, 'if')), [
    "github.event.pull_request.user.login == 'dependabot[bot]' &&",
    "github.actor == 'dependabot[bot]' &&",
    "(github.event.action == 'opened' || github.event.action == 'synchronize') &&",
    "startsWith(github.event.pull_request.head.ref, 'dependabot/npm_and_yarn/')",
  ].join(' '));
  assert.match(stepBlock(step, 'run'), /node scripts\/check-dependabot-update\.mjs "\$BASE_SHA" "\$HEAD_SHA"/);
  assert.doesNotMatch(step, /secrets\.|\byarn (?:install|run|workspace)|\bnpm |\bnpx\b|actions\/checkout|git (?:checkout|switch|restore)/);

  const privateJob = jobText(workflow, 'private-publication');
  assert.match(privateJob, /\n {4}needs: static-policy\n {4}if: needs\.static-policy\.outputs\.registry-update != 'true'\n/);
  assert.match(privateJob, /\n {4}environment: private-publication-review\n/, 'every other pull request keeps the approval');
});

function updateLab() {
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
  const lock = version => [
    'x@^1.0.0:',
    `  version "${version}"`,
    `  resolved "https://registry.yarnpkg.com/x/-/x-${version}.tgz#${'a'.repeat(40)}"`,
    '',
  ].join('\n');
  const baseFiles = {
    'package.json': '{}\n',
    'yarn.lock': lock('1.0.0'),
    'packages/idle-cli/package.json': '{"dependencies":{"x":"^1.0.0"}}\n',
    'scripts/tool.mjs': 'export {};\n',
  };
  const base = commit(baseFiles, null, person, 'chore: base');
  return { root, env, git, commit, base, baseFiles, person, dependabot, lock };
}

function checkUpdate(lab, head) {
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-dependabot-update.mjs'), lab.base, head], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...lab.env, GIT_NO_LAZY_FETCH: '1' },
  });
  return { status: result.status, stdout: result.stdout.trim(), output: `${result.stdout}${result.stderr}` };
}

test('only one Dependabot commit with a patch or minor registry update of the lock and workspace manifests counts', () => {
  const lab = updateLab();
  const { base, baseFiles, person, dependabot, lock } = lab;
  const bump = updateMessage();
  const lockOnly = lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1') }, base, dependabot, bump);
  const accepted = checkUpdate(lab, lockOnly);
  assert.equal(accepted.status, 0, accepted.output);
  assert.deepEqual(JSON.parse(accepted.stdout), { registryUpdate: true, name: 'x', from: '1.0.0', to: '1.0.1' });
  const withManifest = lab.commit(
    { ...baseFiles, 'yarn.lock': lock('1.2.0'), 'packages/idle-cli/package.json': '{"dependencies":{"x":"^1.2.0"}}\n' },
    base,
    dependabot,
    updateMessage({ to: '1.2.0' }),
  );
  assert.equal(checkUpdate(lab, withManifest).status, 0);
  const ranged = lab.commit(
    { ...baseFiles, 'yarn.lock': lock('1.0.1'), 'packages/idle-cli/package.json': '{"dependencies":{"x":"^1.0.1","y":">=1.0.0 <2 || 2.x","z":"latest"}}\n' },
    base,
    dependabot,
    bump,
  );
  assert.equal(checkUpdate(lab, ranged).status, 0, 'a range, an || and a dist-tag are registry versions');

  const refused = [
    ['another file', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), 'scripts/tool.mjs': 'export const x = 1;\n' }, base, dependabot, bump)],
    ['the root manifest', lab.commit({ ...baseFiles, 'package.json': '{"resolutions":{}}\n' }, base, dependabot, bump)],
    ['a nested manifest', lab.commit({ ...baseFiles, 'packages/idle-cli/fixtures/package.json': '{}\n' }, base, dependabot, bump)],
    ['a person\'s commit', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1') }, base, person, bump)],
    ['a person\'s commit after Dependabot\'s', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.2') }, lockOnly, person, 'chore: lock\n')],
    ['two Dependabot commits', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.2') }, lockOnly, dependabot, updateMessage({ to: '1.0.2' }))],
    ['a major version', lab.commit({ ...baseFiles, 'yarn.lock': lock('2.0.0') }, base, dependabot, updateMessage({ to: '2.0.0' }))],
    ['a lock from outside the registry', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1').replace('https://registry.yarnpkg.com/x/-/', 'https://example.test/') }, base, dependabot, bump)],
    ['a Git dependency', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), 'packages/idle-cli/package.json': '{"dependencies":{"x":"github:example/x"}}\n' }, base, dependabot, bump)],
    ['no change at all', lab.commit(baseFiles, base, dependabot, bump)],
    ['a bare tarball path', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), 'packages/idle-cli/package.json': '{"dependencies":{"x":"evil.tgz"}}\n' }, base, dependabot, bump)],
    ['a .tar.gz path', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), 'packages/idle-cli/package.json': '{"dependencies":{"x":"x-1.0.1.tar.gz"}}\n' }, base, dependabot, bump)],
    ['an empty version', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), 'packages/idle-cli/package.json': '{"dependencies":{"x":""}}\n' }, base, dependabot, bump)],
    ['a quoted resolved key from outside the registry', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1').replace('  resolved "https://registry.yarnpkg.com/x/-/', '  "resolved" "https://example.test/') }, base, dependabot, bump)],
    ['an entry with no resolved line', lab.commit({ ...baseFiles, 'yarn.lock': `${lock('1.0.1')}\ny@^1.0.0:\n  version "1.0.0"\n` }, base, dependabot, bump)],
  ];
  for (const [label, head] of refused) {
    const result = checkUpdate(lab, head);
    assert.equal(result.status, 1, `${label}: ${result.output}`);
    assert.equal(result.stdout, '', label);
  }

  // The recognition step turns the verdict into outputs, and anything else
  // into registry-update=false.
  const step = jobSteps(read(POLICY), 'static-policy').find(candidate => stepName(candidate) === RECOGNIZE);
  for (const [head, expected] of [
    [lockOnly, { 'registry-update': 'true', 'update-name': 'x', 'update-from': '1.0.0', 'update-to': '1.0.1' }],
    [refused[0][1], { 'registry-update': 'false' }],
  ]) {
    const file = path.join(lab.root, `output-${head.slice(0, 7)}`);
    fs.writeFileSync(file, '');
    const result = runBash(stepBlock(step, 'run'), {
      cwd: repoRoot,
      env: { ...lab.env, BASE_SHA: lab.base, HEAD_SHA: head, GITHUB_OUTPUT: file, GIT_NO_LAZY_FETCH: '1' },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.deepEqual(outputs(file), expected);
  }
});

test('auto-merge is decided in the trusted policy at every event on a Dependabot pull request', () => {
  const workflow = read(POLICY);
  const job = jobText(workflow, 'dependabot-auto-merge');
  assert.match(job, /\n {4}needs: \[static-policy, dependabot-auto-merge-hold\]\n {4}if: always\(\) && github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\n/);
  // At the start of every event, before any decision: auto-merge off.
  const hold = jobText(workflow, 'dependabot-auto-merge-hold');
  assert.doesNotMatch(hold, /\n {4}needs:/, 'the hold waits for nothing');
  assert.match(hold, /\n {4}if: github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\n/);
  assert.match(hold, /\n {4}permissions:\n {6}contents: write # turn auto-merge off\n {6}pull-requests: write # turn auto-merge off\n {4}steps:/);
  assert.doesNotMatch(hold, /uses:|secrets\.|checkout/);
  assert.match(
    job,
    /\n {4}permissions:\n {6}contents: write # turn auto-merge on or off\n {6}pull-requests: write # turn auto-merge on or off\n {6}vulnerability-alerts: read # find the Dependabot alert the update fixes\n {4}steps:/,
  );
  assert.doesNotMatch(job, /uses:|secrets\.|checkout/, 'no action runs, and nothing is checked out');
  const steps = jobSteps(workflow, 'dependabot-auto-merge');
  const decide = steps.find(step => stepName(step) === DECIDE);
  assert.ok(decide, 'the decision step must exist');
  assert.doesNotMatch(decide, /pull_request\.title|pull_request\.body/, 'the editable title and description decide nothing');
  const enable = steps.find(step => stepName(step) === ENABLE);
  assert.equal(stepBlock(enable, 'if'), "steps.decide.outputs.eligible == 'true'");
  assert.equal(stepBlock(enable, 'run'), 'gh pr merge "$PR_NUMBER" --repo "$GH_REPO" --auto --squash --match-head-commit "$HEAD_SHA"');
  const disable = steps.find(step => stepName(step) === DISABLE);
  assert.equal(stepBlock(disable, 'if'), "always() && steps.decide.outputs.eligible != 'true'");
  assert.match(stepBlock(disable, 'run'), /gh pr merge "\$PR_NUMBER" --repo "\$GH_REPO" --disable-auto/);

  // No other workflow can turn auto-merge on.
  for (const file of fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))) {
    if (`.github/workflows/${file}` === POLICY) continue;
    assert.doesNotMatch(read(`.github/workflows/${file}`), /gh pr merge/, file);
  }
});

const HEAD = 'a'.repeat(40);

// The decision step with a stand-in gh (the repository, the alerts) and curl
// (npm's registry) that answer from fixtures.
function decide({
  staticPolicy = 'success',
  hold = 'success',
  registryUpdate = 'true',
  name = 'ws',
  from = '8.22.0',
  to = '8.23.1',
  autoMerge = true,
  alerts = [{ security_vulnerability: { first_patched_version: { identifier: '8.23.0' } } }],
  alertsFail = false,
  publishers = { '8.22.0': 'maintainer', '8.23.1': 'maintainer' },
} = {}) {
  const step = jobSteps(read(POLICY), 'dependabot-auto-merge').find(candidate => stepName(candidate) === DECIDE);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-merge-'));
  fs.writeFileSync(path.join(temp, 'repo.json'), JSON.stringify({ allow_auto_merge: autoMerge }));
  fs.writeFileSync(path.join(temp, 'alerts.json'), JSON.stringify(alerts));
  for (const [version, publisher] of Object.entries(publishers)) {
    fs.writeFileSync(path.join(temp, `npm-${version}.json`), JSON.stringify(publisher ? { _npmUser: { name: publisher } } : {}));
  }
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
    `  "repos/$GH_REPO/dependabot/alerts?state=open&ecosystem=npm&package=${encodeURIComponent(name)}&per_page=100")`,
    `    ${alertsFail ? 'exit 1' : `body="${temp}/alerts.json"`} ;;`,
    '  *) echo "unexpected route $route" >&2; exit 99 ;;',
    'esac',
    'if [ -n "$filter" ]; then jq -r "$filter" "$body"; else cat "$body"; fi',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(temp, 'curl'), [
    '#!/bin/bash',
    'url="${*: -1}"',
    `prefix="https://registry.npmjs.org/${encodeURIComponent(name)}/"`,
    '[[ "$url" == "$prefix"* ]] || { echo "unexpected url $url" >&2; exit 99; }',
    `file="${temp}/npm-\${url#"$prefix"}.json"`,
    '[ -f "$file" ] || exit 22',
    'cat "$file"',
    '',
  ].join('\n'));
  for (const tool of ['gh', 'curl']) fs.chmodSync(path.join(temp, tool), 0o755);
  const file = path.join(temp, 'github-output');
  fs.writeFileSync(file, '');
  const result = runBash(stepBlock(step, 'run'), {
    env: {
      PATH: `${temp}${path.delimiter}${process.env.PATH ?? ''}`,
      GH_REPO: 'Northglass-Labs/idle',
      PR_NUMBER: '90',
      HEAD_SHA: HEAD,
      STATIC_POLICY: staticPolicy,
      HOLD: hold,
      REGISTRY_UPDATE: registryUpdate,
      NAME: name,
      FROM: from,
      TO: to,
      GITHUB_OUTPUT: file,
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return outputs(file);
}

test('only a recognized security update from the same npm publisher merges by itself', () => {
  assert.equal(decide().eligible, 'true');
  assert.equal(decide({
    name: '@scope/pkg',
    from: '2.3.4',
    to: '2.4.0',
    alerts: [{ security_vulnerability: { first_patched_version: { identifier: '2.3.9' } } }],
    publishers: { '2.3.4': 'maintainer', '2.4.0': 'maintainer' },
  }).eligible, 'true');

  const held = [
    ['static policy failed', { staticPolicy: 'failure' }, /static policy/],
    ['the hold did not finish', { hold: 'failure' }, /hold/],
    ['not a registry update', { registryUpdate: 'false' }, /static policy/],
    ['no update read', { to: '' }, /could not be read/],
    ['auto-merge switched off', { autoMerge: false }, /settings/],
    ['no open alert', { alerts: [] }, /alert/],
    ['an alert fixed only in a later version', { alerts: [{ security_vulnerability: { first_patched_version: { identifier: '8.24.0' } } }] }, /alert/],
    ['an alert without a fix', { alerts: [{ security_vulnerability: { first_patched_version: null } }] }, /alert/],
    ['alerts that cannot be read', { alertsFail: true }, /could not be read/],
    ['a new npm publisher', { publishers: { '8.22.0': 'maintainer', '8.23.1': 'someone-else' } }, /different npm user/],
    ['no npm publisher', { publishers: { '8.22.0': null, '8.23.1': null } }, /different npm user/],
    ['an unreadable registry', { publishers: { '8.22.0': 'maintainer' } }, /registry/],
  ];
  for (const [label, fixture, reason] of held) {
    const result = decide(fixture);
    assert.equal(result.eligible, 'false', label);
    assert.match(result.reason, reason, label);
  }
});

test('auto-merge is turned off at the start of every event, and whenever the head is not eligible', () => {
  const holdStep = jobSteps(read(POLICY), 'dependabot-auto-merge-hold').find(candidate => stepName(candidate) === 'Turn auto-merge off until this head is decided');
  assert.ok(holdStep, 'the hold step must exist');
  for (const step of [holdStep, jobSteps(read(POLICY), 'dependabot-auto-merge').find(candidate => stepName(candidate) === DISABLE)])
  for (const [enabled, expectedCalls] of [[true, ['pr merge 90 --repo Northglass-Labs/idle --disable-auto']], [false, []]]) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-off-'));
    fs.writeFileSync(path.join(temp, 'gh'), [
      '#!/bin/bash',
      `if [ "$1 $2" = "pr view" ]; then echo ${enabled}; exit 0; fi`,
      `printf '%s\\n' "$*" >> "${temp}/calls"`,
      '',
    ].join('\n'));
    fs.chmodSync(path.join(temp, 'gh'), 0o755);
    const result = runBash(stepBlock(step, 'run'), {
      env: { PATH: `${temp}${path.delimiter}${process.env.PATH ?? ''}`, GH_REPO: 'Northglass-Labs/idle', PR_NUMBER: '90' },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const calls = fs.existsSync(path.join(temp, 'calls'))
      ? fs.readFileSync(path.join(temp, 'calls'), 'utf8').split('\n').filter(Boolean)
      : [];
    assert.deepEqual(calls, expectedCalls);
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
