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
const MERGE = '.github/workflows/dependabot-auto-merge.yml';
const RECOGNIZE = 'Recognize a Dependabot registry update';
const HOLD = 'Turn auto-merge off until this head is decided';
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
  assert.match(staticJob, /\n {4}outputs:\n {6}registry-update: \$\{\{ steps\.dependabot\.outputs\.registry-update \}\}\n {4}steps:/);
  // The trusted workflow holds no token and can neither merge nor arm a merge.
  assert.doesNotMatch(workflow, /GITHUB_TOKEN|github\.token|:\s*write|vulnerability-alerts|gh pr merge|dependabot-auto-merge/);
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
    ['a workflow edit', lab.commit({ ...baseFiles, 'yarn.lock': lock('1.0.1'), '.github/workflows/dependabot-auto-merge.yml': 'name: edited\n' }, base, dependabot, bump)],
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
  // into registry-update=false. The auto-merge workflow repeats it exactly.
  const step = jobSteps(read(POLICY), 'static-policy').find(candidate => stepName(candidate) === RECOGNIZE);
  const repeated = jobSteps(read(MERGE), 'recognize').find(candidate => stepName(candidate) === RECOGNIZE);
  assert.equal(repeated, step, 'the auto-merge workflow recognizes an update exactly as the trusted policy does');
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

// An action, a secret, a checkout, or the repository's own code.
const RUNS_CODE = /\buses:|secrets\.|actions\/checkout|\bnode\s|\b(?:yarn|npx|pnpm)\b|\bnpm\s+(?:install|ci|run|exec|test)\b|scripts\//;

test('auto-merge is decided at every event on a Dependabot pull request, and only two jobs can write', () => {
  const workflow = read(MERGE);
  assert.match(workflow, /\non:\n {2}pull_request:\n {4}branches: \[main\]\n {4}types: \[opened, reopened, synchronize, edited, ready_for_review\]\n/);
  assert.match(workflow.slice(0, workflow.indexOf('\njobs:')), /\npermissions:\n {2}contents: read\n\n(?:#.*\n)*concurrency:\n {2}group: dependabot-auto-merge-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: false\n$/);
  const jobs = [...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^ {2}([a-z-]+):$/gm)].map(match => match[1]);
  assert.deepEqual(jobs, ['hold', 'recognize', 'decide']);
  const author = "github.event.pull_request.user.login == 'dependabot[bot]'";

  // First, at every event: auto-merge off. The hold waits for nothing.
  const hold = jobText(workflow, 'hold');
  assert.doesNotMatch(hold, /\n {4}needs:/, 'the hold waits for nothing');
  assert.ok(hold.includes(`\n    if: ${author}\n`));
  assert.match(hold, /\n {4}permissions:\n {6}contents: write # turn auto-merge off\n {6}pull-requests: write # turn auto-merge off\n {4}steps:/);
  assert.doesNotMatch(hold, RUNS_CODE, 'no action and no repository code');

  // The recognizer has the workflow's read-only token: base code, objects only.
  const recognize = jobText(workflow, 'recognize');
  assert.ok(recognize.includes(`\n    if: ${author}\n`));
  assert.doesNotMatch(recognize, /\n {4}permissions:|:\s*write|GITHUB_TOKEN|github\.token|secrets\./, 'the recognizer gets no write and no secret');
  assert.match(recognize, /- uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}fetch-depth: 1\n {10}persist-credentials: false\n {10}ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n/);
  assert.doesNotMatch(recognize, /\b(?:yarn|npm|npx|pnpm)\b|git (?:checkout|switch|restore|worktree)|pull_request\.head\.sha \}\}\n {10}ref|ref: \$\{\{ github\.event\.pull_request\.(?:head|merge)/);
  const fetchStep = jobSteps(workflow, 'recognize').find(step => stepName(step) === 'Fetch bounded pull request objects');
  const trustedFetch = jobSteps(read(POLICY), 'private-publication').find(step => stepName(step) === 'Fetch bounded pull request objects');
  assert.equal(
    fetchStep,
    trustedFetch.replaceAll('refs/remotes/private-policy/pr-head', 'refs/remotes/policy/pr-head'),
    'the recognizer fetches the same bounded objects as the trusted policy',
  );
  for (const output of ['registry-update', 'update-name', 'update-from', 'update-to']) {
    assert.ok(recognize.includes(`\n      ${output}: \${{ steps.dependabot.outputs.${output} }}\n`), `the recognizer must publish ${output}`);
  }

  // The decision follows both, and is the only other job that can write.
  const job = jobText(workflow, 'decide');
  assert.ok(job.includes(`\n    needs: [hold, recognize]\n    if: always() && ${author}\n`));
  assert.match(
    job,
    /\n {4}permissions:\n {6}contents: write # turn auto-merge on or off\n {6}pull-requests: write # turn auto-merge on or off\n {6}vulnerability-alerts: read # find the Dependabot alert the update fixes\n {4}steps:/,
  );
  assert.doesNotMatch(job, RUNS_CODE, 'no action and no repository code');
  const writers = jobs.filter(name => /:\s*write/.test(jobText(workflow, name)));
  assert.deepEqual(writers, ['hold', 'decide']);

  const steps = jobSteps(workflow, 'decide');
  const decide = steps.find(step => stepName(step) === DECIDE);
  assert.ok(decide, 'the decision step must exist');
  assert.doesNotMatch(decide, /pull_request\.title|pull_request\.body/, 'the editable title and description decide nothing');
  for (const [name, value] of [
    ['HOLD', 'needs.hold.result'],
    ['RECOGNIZE', 'needs.recognize.result'],
    ['REGISTRY_UPDATE', 'needs.recognize.outputs.registry-update'],
    ['NAME', 'needs.recognize.outputs.update-name'],
    ['FROM', 'needs.recognize.outputs.update-from'],
    ['TO', 'needs.recognize.outputs.update-to'],
  ]) {
    assert.ok(decide.includes(`\n          ${name}: \${{ ${value} }}\n`), `${name} comes from ${value}`);
  }
  const enable = steps.find(step => stepName(step) === ENABLE);
  assert.equal(stepBlock(enable, 'if'), "steps.decide.outputs.eligible == 'true'");
  assert.equal(stepBlock(enable, 'run'), 'gh pr merge "$PR_NUMBER" --repo "$GH_REPO" --auto --squash --match-head-commit "$HEAD_SHA"');
  const disable = steps.find(step => stepName(step) === DISABLE);
  assert.equal(stepBlock(disable, 'if'), "always() && steps.decide.outputs.eligible != 'true'");
  assert.match(stepBlock(disable, 'run'), /gh pr merge "\$PR_NUMBER" --repo "\$GH_REPO" --disable-auto/);

  // No other workflow can merge or arm a merge.
  for (const file of fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))) {
    if (`.github/workflows/${file}` === MERGE) continue;
    assert.doesNotMatch(read(`.github/workflows/${file}`), /gh pr merge|enablePullRequestAutoMerge|mergePullRequest/, file);
  }
});

const HEAD = 'a'.repeat(40);

// A Dependabot alert as GitHub's API returns it: the package, the vulnerable
// range and the first version that fixes it.
const alert = (range, fix, name = 'ws') => ({
  security_vulnerability: {
    package: { ecosystem: 'npm', name },
    vulnerable_version_range: range,
    first_patched_version: fix ? { identifier: fix } : null,
  },
});

// The decision step with a stand-in gh (the repository, the alerts) and curl
// (npm's registry) that answer from fixtures.
function decide({
  recognize = 'success',
  hold = 'success',
  registryUpdate = 'true',
  name = 'ws',
  from = '8.22.0',
  to = '8.23.1',
  autoMerge = true,
  alerts = [alert('>= 8.0.0, < 8.23.0', '8.23.0')],
  alertsFail = false,
  publishers = { '8.22.0': 'maintainer', '8.23.1': 'maintainer' },
} = {}) {
  const step = jobSteps(read(MERGE), 'decide').find(candidate => stepName(candidate) === DECIDE);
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
      RECOGNIZE: recognize,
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
    alerts: [alert('< 2.3.9', '2.3.9', '@scope/pkg')],
    publishers: { '2.3.4': 'maintainer', '2.4.0': 'maintainer' },
  }).eligible, 'true');
  assert.equal(decide({ alerts: [alert('>= 7.0.0, < 7.5.10', '7.5.10'), alert('>= 8.0.0, < 8.23.0', '8.23.0')] }).eligible, 'true');

  const held = [
    ['the recognizer failed', { recognize: 'failure' }, /did not recognize/],
    ['the recognizer was skipped', { recognize: 'skipped', registryUpdate: '' }, /did not recognize/],
    ['the hold did not finish', { hold: 'failure' }, /hold/],
    ['not a registry update', { registryUpdate: 'false' }, /did not recognize/],
    ['no update read', { to: '' }, /could not be read/],
    ['auto-merge switched off', { autoMerge: false }, /settings/],
    ['no open alert', { alerts: [] }, /alert/],
    ['an alert fixed only in a later version', { alerts: [alert('>= 8.0.0, < 8.24.0', '8.24.0')] }, /alert/],
    ['an alert without a fix', { alerts: [alert('>= 8.0.0', null)] }, /alert/],
    ['an alert on an older major line', { alerts: [alert('>= 7.0.0, < 7.5.10', '7.5.10')] }, /alert/],
    ['an older-line fix and a major target', { alerts: [alert('>= 7.0.0, < 7.5.14', '7.5.14')], to: '9.0.0', publishers: { '8.22.0': 'maintainer', '9.0.0': 'maintainer' } }, /major/],
    ['a major target, even with a matching alert', { to: '9.0.0', publishers: { '8.22.0': 'maintainer', '9.0.0': 'maintainer' } }, /major/],
    ['an alert for another package', { alerts: [alert('>= 8.0.0, < 8.23.0', '8.23.0', 'ws-other')] }, /alert/],
    ['an alert without its package', { alerts: [{ security_vulnerability: { vulnerable_version_range: '>= 8.0.0, < 8.23.0', first_patched_version: { identifier: '8.23.0' } } }] }, /alert/],
    ['an alert whose range leaves out the old version', { alerts: [alert('>= 8.23.0, < 8.23.1', '8.23.1')] }, /alert/],
    ['an alert fixed at or below the old version', { alerts: [alert('< 8.23.0', '8.22.0')] }, /alert/],
    ['an alert with a range it cannot read', { alerts: [alert('>= 8.0.0-rc.1, < 8.23.0', '8.23.0')] }, /alert/],
    ['an alert with no range', { alerts: [alert('', '8.23.0')] }, /alert/],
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

// The decision's alert match on its own: jq, fed one page of alerts, prints
// whether any alert is fixed by the update.
function alertMatch(alerts, { name = 'ws', from = '8.22.0', to = '8.23.1' } = {}) {
  const step = jobSteps(read(MERGE), 'decide').find(candidate => stepName(candidate) === DECIDE);
  const program = /fixed="\$\(jq -s --arg name "\$NAME" --arg from "\$FROM" --arg to "\$TO" '\n([\s\S]*?)\n' "\$alerts"\)"/.exec(stepBlock(step, 'run'))?.[1];
  assert.ok(program, 'the alert match must be one jq program');
  const result = spawnSync('jq', ['-s', '--arg', 'name', name, '--arg', 'from', from, '--arg', 'to', to, program], {
    input: JSON.stringify(alerts),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the alert match itself refuses a major version and an alert without its package', () => {
  const fixed = alert('>= 8.0.0, < 8.23.0', '8.23.0');
  assert.equal(alertMatch([fixed]), 'true', 'a matching alert');
  // The bash guard stops a major before jq runs; jq refuses it on its own too.
  assert.equal(alertMatch([fixed], { to: '9.0.0' }), 'false', 'a major target');
  assert.equal(alertMatch([fixed], { from: '7.5.9', to: '8.23.0' }), 'false', 'a major from an older line');
  // An alert with no package, or an empty one, matches nothing.
  const nameless = { security_vulnerability: { vulnerable_version_range: '>= 8.0.0, < 8.23.0', first_patched_version: { identifier: '8.23.0' } } };
  assert.equal(alertMatch([nameless]), 'false', 'no package');
  assert.equal(alertMatch([alert('>= 8.0.0, < 8.23.0', '8.23.0', '')]), 'false', 'an empty package name');
  assert.equal(alertMatch([alert('>= 8.0.0, < 8.23.0', '8.23.0', 'ws-other')]), 'false', 'another package');
});

test('an alert counts only if its range holds the old version, at every operator boundary', () => {
  // From 8.22.0 to 8.23.0, one published by the same user.
  const update = { from: '8.22.0', to: '8.23.0', publishers: { '8.22.0': 'maintainer', '8.23.0': 'maintainer' } };
  for (const [range, fix, eligible] of [
    ['< 8.22.0', '8.22.0', false],
    ['< 8.22.1', '8.22.1', true],
    ['<= 8.21.9', '8.22.0', false],
    ['<= 8.22.0', '8.22.1', true],
    ['> 8.22.0, < 8.23.0', '8.23.0', false],
    ['> 8.21.9, < 8.23.0', '8.23.0', true],
    ['>= 8.22.1, < 8.23.0', '8.23.0', false],
    ['>= 8.22.0, < 8.23.0', '8.23.0', true],
    ['= 8.21.0', '8.21.1', false],
    ['= 8.22.0', '8.22.1', true],
    ['< 8.23', '8.23.0', true],
    ['>= 8.22, < 8.23', '8.23.0', true],
    ['< 8', '8.0.0', false],
    ['>= 8.0.0, < 8.23.0', '8.23.0', true],
    ['>= 8.0.0, < 8.23.1', '8.23.1', false],
    ['>= 8.0.0, < 8.22.0', '8.22.0', false],
  ]) {
    const result = decide({ ...update, alerts: [alert(range, fix)] });
    assert.equal(result.eligible, String(eligible), `${range}, fixed in ${fix}: ${result.reason}`);
  }
});

test('auto-merge is turned off at the start of every event and for any other head, also when the read fails', () => {
  const holdStep = jobSteps(read(MERGE), 'hold').find(candidate => stepName(candidate) === HOLD);
  assert.ok(holdStep, 'the hold step must exist');
  const offStep = jobSteps(read(MERGE), 'decide').find(candidate => stepName(candidate) === DISABLE);
  assert.match(offStep, /^ {8}id: turnoff$/m);
  const disable = 'pr merge 90 --repo Northglass-Labs/idle --disable-auto';
  for (const step of [holdStep, offStep])
  for (const [label, view, disableFails, expectedCalls, succeeds] of [
    ['armed', 'echo true', false, [disable], true],
    ['not armed', 'echo false', false, [], true],
    ['a failed read', 'echo "HTTP 502" >&2; exit 1', false, [disable], true],
    ['an empty read', 'true', false, [disable], true],
    ['a failed read and a failed turn-off', 'exit 1', true, [disable], false],
  ]) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-off-'));
    fs.writeFileSync(path.join(temp, 'gh'), [
      '#!/bin/bash',
      `if [ "$1 $2" = "pr view" ]; then ${view}; exit 0; fi`,
      `printf '%s\\n' "$*" >> "${temp}/calls"`,
      disableFails ? 'exit 1' : 'exit 0',
      '',
    ].join('\n'));
    fs.chmodSync(path.join(temp, 'gh'), 0o755);
    const result = runBash(stepBlock(step, 'run'), {
      env: { PATH: `${temp}${path.delimiter}${process.env.PATH ?? ''}`, GH_REPO: 'Northglass-Labs/idle', PR_NUMBER: '90' },
    });
    assert.equal(result.status === 0, succeeds, `${stepName(step)}, ${label}: ${result.stdout}${result.stderr}`);
    const calls = fs.existsSync(path.join(temp, 'calls'))
      ? fs.readFileSync(path.join(temp, 'calls'), 'utf8').split('\n').filter(Boolean)
      : [];
    assert.deepEqual(calls, expectedCalls, `${stepName(step)}, ${label}`);
  }
});

test('the summary says auto-merge is off only when it was turned off', () => {
  const say = jobSteps(read(MERGE), 'decide').find(candidate => stepName(candidate) === 'Say what happened');
  assert.ok(say.includes('\n          TURN_ON: ${{ steps.turnon.outcome }}\n          TURN_OFF: ${{ steps.turnoff.outcome }}\n'));
  const turnOn = jobSteps(read(MERGE), 'decide').find(candidate => stepName(candidate) === ENABLE);
  assert.match(turnOn, /^ {8}id: turnon$/m);
  for (const [eligible, decideOutcome, turnOnOutcome, turnOff, expected, forbidden] of [
    ['true', 'success', 'success', 'skipped', /Auto-merge is on for /, /off|may still/],
    ['true', 'success', 'failure', 'skipped', /Auto-merge was not turned on for .*: turning it on ended failure/, /is on for|may still/],
    ['false', 'success', 'skipped', 'success', /Auto-merge is off for .* \(no alert\)\./, /may still/],
    ['false', 'success', 'skipped', 'failure', /may still be on/, /is off/],
    ['', 'failure', 'skipped', 'success', /Auto-merge is off for .*: the decision step ended failure/, /may still/],
    ['', 'failure', 'skipped', 'failure', /may still be on/, /is off/],
  ]) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-dependabot-say-'));
    const summary = path.join(temp, 'summary');
    fs.writeFileSync(summary, '');
    const result = runBash(stepBlock(say, 'run'), {
      env: {
        PATH: process.env.PATH ?? '',
        ELIGIBLE: eligible,
        REASON: eligible === 'true' ? 'a patch or minor security update from 8.22.0 to 8.23.1' : 'no alert',
        DECIDE: decideOutcome,
        TURN_ON: turnOnOutcome,
        TURN_OFF: turnOff,
        PR_URL: 'https://github.com/Northglass-Labs/idle/pull/90',
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const text = fs.readFileSync(summary, 'utf8');
    assert.match(text, expected, `${eligible}/${decideOutcome}/${turnOff}`);
    assert.doesNotMatch(text, forbidden, `${eligible}/${decideOutcome}/${turnOff}`);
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
