import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
const mustMatch = (value, pattern, message) => {
  assert.ok(pattern.test(value), message);
};
const mustNotMatch = (value, pattern, message) => {
  assert.equal(pattern.test(value), false, message);
};

// The steps of one job, each as its own text: a job's keys sit four spaces in,
// its steps six, and a step's keys eight.
function jobSteps(workflow, jobName) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${jobName}:`);
  assert.ok(start >= 0, `the ${jobName} job must exist`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  const job = lines.slice(start, end === -1 ? undefined : end).join('\n');
  return job.split(/\n {6}- /).slice(1).map(step => `        ${step}`);
}
const stepName = step => /^ {8}name: (.+)$/m.exec(step)?.[1] ?? '';
const stepUses = step => /^ {8}uses: (\S+)/m.exec(step)?.[1] ?? '';
function stepBlock(step, key) {
  const lines = step.split('\n');
  const start = lines.findIndex(line => line.startsWith(`        ${key}:`));
  if (start === -1) return '';
  const inline = lines[start].slice(`        ${key}:`.length).trim();
  if (inline && inline !== '|') return inline;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n').replace(/\n+$/, '\n');
}
// The environment a step sets with literal values, as the runner passes it.
function literalEnv(step) {
  return Object.fromEntries(
    stepBlock(step, 'env')
      .split('\n')
      .map(line => /^([A-Z][A-Z0-9_]*): *(.*)$/.exec(line))
      .filter(match => match && !match[2].includes('${{'))
      .map(([, key, value]) => [key, value.replace(/^(['"])(.*)\1$/, '$2')]),
  );
}

const hygieneSteps = () => jobSteps(read('.github/workflows/public-hygiene.yml'), 'hygiene');
const INSTALL_STEP = 'Install pinned Gitleaks';
const SCAN_STEP = 'Scan committed tree and fetched Git history for secrets';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

test('public CI scans the exact committed tree and complete fetched history with a pinned Gitleaks binary', () => {
  const workflow = read('.github/workflows/public-hygiene.yml');

  mustMatch(workflow, /GITLEAKS_VERSION:\s*['"]?8\.30\.1['"]?/, 'Gitleaks version must be fixed');
  mustMatch(
    workflow,
    /GITLEAKS_LINUX_X64_SHA256:\s*['"]?551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb['"]?/,
    'the Linux release checksum must be fixed',
  );
  mustMatch(
    workflow,
    /gitleaks_\$\{GITLEAKS_VERSION\}_linux_x64\.tar\.gz/,
    'the pinned Linux release must be downloaded',
  );
  mustMatch(workflow, /curl --proto ['"]=https['"] --tlsv1\.2 --fail --silent --show-error --location/, 'download must require modern HTTPS and fail closed');
  mustMatch(workflow, /sha256sum --check --strict/, 'the archive must be verified before extraction');
  mustMatch(workflow, /tar -xzf "\$archive" -C "\$bin_dir" gitleaks/, 'only the scanner binary must be extracted');
  mustNotMatch(workflow, /GITHUB_PATH/, 'the scanner must be run by its full path, never found on a PATH');

  const scanStep = hygieneSteps().find(step => stepName(step) === SCAN_STEP) ?? '';
  const scan = stepBlock(scanStep, 'run');
  assert.ok(scan, 'the scan step must exist');
  // Every attribute source Git reads, emptied: the checkout and index (an
  // empty tree), the system file, and the global file. The system file cannot
  // be planted in a test, so this pin is its only guard.
  const env = literalEnv(scanStep);
  assert.equal(env.GIT_ATTR_SOURCE, EMPTY_TREE);
  assert.equal(env.GIT_ATTR_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.attributesFile');
  assert.equal(env.GIT_CONFIG_VALUE_0, '/dev/null');
  mustMatch(scan, /rm -f "\$\(git rev-parse --git-path info\/attributes\)"/, 'the repository\'s own attributes file must go');
  mustNotMatch(scan, /git archive/, 'git archive applies export-ignore, so it cannot materialize the exact tree');
  const treeIndex = scan.indexOf('checkout-index --all --force');
  const treeScanIndex = scan.indexOf('"$gitleaks" dir');
  const historyScanIndex = scan.indexOf('"$gitleaks" git');
  assert.ok(treeIndex >= 0, 'CI must materialize the exact committed tree without ignored runner files');
  assert.ok(treeScanIndex > treeIndex, 'the exact committed tree must be scanned');
  assert.ok(historyScanIndex > treeScanIndex, 'fetched Git history must be scanned after the tree');

  mustMatch(scan, /--redact=100/, 'scanner output must be fully redacted');
  mustMatch(scan, /--no-banner/, 'scanner output must omit the banner');
  mustMatch(scan, /--no-color/, 'scanner output must be stable and uncolored');
  mustMatch(scan, /--config "\$rules\/\.gitleaks\.toml"/, 'the reviewed policy must be explicit');
  mustMatch(scan, /--gitleaks-ignore-path "\$rules"/, 'the reviewed ignore list must be explicit');
  mustMatch(scan, /--max-archive-depth=0/, 'opaque archives must not be expanded by CI');
  mustMatch(scan, /--max-target-megabytes=64/, 'per-file work must be bounded');
  mustMatch(scan, /--timeout=120/, 'scanner work must be bounded');
  mustMatch(
    scan,
    /--log-opts="--all --text"/,
    'all fetched history must be scanned, as text: Git\'s binary detection (a NUL byte) is no attribute',
  );

  mustNotMatch(workflow, /gitleaks\/gitleaks-action@/, 'CI must not depend on the separately licensed action wrapper');
  mustMatch(workflow, /scripts\/secret-scanning-boundary\.test\.mjs/, 'CI must test its own scanner boundary');
});

test('the secret scan runs before anything the pull request controls can run', () => {
  const steps = hygieneSteps();
  const names = steps.map(step => stepName(step) || stepUses(step));
  const checkout = names.findIndex(name => name.startsWith('actions/checkout@'));
  const install = names.indexOf(INSTALL_STEP);
  const scan = names.indexOf(SCAN_STEP);
  const firstNode = names.findIndex(name => name.startsWith('actions/setup-node@'));
  const firstYarn = steps.findIndex(step => /\byarn\b/.test(stepBlock(step, 'run')));
  assert.equal(checkout, 0, 'the checkout comes first');
  assert.ok(install > checkout && scan === install + 1, 'the checked scanner, then the scan');
  assert.ok(firstNode > scan, 'no Node toolchain or cache is set up before the scan');
  assert.ok(firstYarn > scan, 'no install, and so no install script, runs before the scan');
});

test('trusted pull-request policy protects secret-scanner controls and inline suppressions', () => {
  const policy = read('scripts/check-upstream-cruft.mjs');
  const trustedWorkflow = read('.github/workflows/upstream-policy.yml');

  mustMatch(policy, /['"]\.gitleaks\.toml['"]/, 'scanner configuration must be protected');
  mustMatch(policy, /['"]\.gitleaksignore['"]/, 'scanner ignore files must be protected');
  mustMatch(policy, /['"]scripts\/opsec-boundary\.mjs['"]/, 'the private-policy scanner must be protected');
  mustMatch(policy, /['"]scripts\/publication-policy\.mjs['"]/, 'the authenticated policy loader must be protected');
  mustMatch(policy, /['"]scripts\/publication-policy\.encrypted\.json['"]/, 'the authenticated policy payload must be protected');
  mustMatch(policy, /['"]scripts\/publication-policy-keychain\.swift['"]/, 'the Keychain helper must be protected');
  mustMatch(policy, /gitleaks\s*\\s\*:\\s\*allow|gitleaks:allow/i, 'inline scanner suppressions must be rejected');
  mustMatch(trustedWorkflow, /pull_request_target:/, 'policy must run from the trusted base branch');
  mustMatch(trustedWorkflow, /verify-upstream-import\.mjs --ci-range/, 'trusted code must inspect the PR object delta');

  const privateJobStart = trustedWorkflow.indexOf('\n  private-publication:');
  assert.ok(privateJobStart >= 0, 'private matching must run in a separately approved job');
  const staticJob = trustedWorkflow.slice(0, privateJobStart);
  const privateJob = trustedWorkflow.slice(privateJobStart);
  const privateScanStepStart = privateJob.indexOf('- name: Inspect candidate tree with private publication policy');
  assert.ok(privateScanStepStart >= 0, 'private matching must have one explicit key-bearing scanner step');
  const privatePreparation = privateJob.slice(0, privateScanStepStart);
  const privateScanStep = privateJob.slice(privateScanStepStart);
  mustNotMatch(staticJob, /secrets\.|IDLE_PUBLICATION_POLICY_KEY/, 'automatic public PR inspection must remain secret-free');
  mustNotMatch(privatePreparation, /secrets\.|IDLE_PUBLICATION_POLICY_KEY/, 'fetch and validation must remain secret-free');
  assert.equal(trustedWorkflow.match(/secrets\.IDLE_PUBLICATION_POLICY_KEY/g)?.length, 1);
  mustMatch(privateJob, /needs:\s*static-policy/, 'private matching must wait for the bounded generic policy gate');
  mustMatch(privateJob, /environment:\s*private-publication-review/, 'private matching must require protected-environment approval');
  mustMatch(privateJob, /ref:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/, 'scanner code must be checked out from the trusted base commit');
  mustMatch(privateJob, /refs\/pull\/\$\{PR_NUMBER\}\/head:refs\/remotes\/private-policy\/pr-head/, 'the candidate must be fetched only as bounded Git objects');
  mustMatch(privatePreparation, /timeout 60s git fetch[\s\S]{0,220}--depth=4098[\s\S]{0,120}--filter=blob:limit=16777217/, 'the approved job must repeat the bounded candidate fetch');
  mustMatch(privatePreparation, /git merge-base --is-ancestor "\$BASE_SHA" "\$HEAD_SHA"/, 'the approved job must verify candidate ancestry');
  mustMatch(privatePreparation, /rev-list --count --max-count=4097/, 'the approved job must bound candidate commit count');
  mustMatch(privateScanStep, /IDLE_PUBLICATION_POLICY_KEY:\s*\$\{\{\s*secrets\.IDLE_PUBLICATION_POLICY_KEY\s*\}\}/, 'only the exact scanner step may receive the private key');
  mustMatch(privateScanStep, /node scripts\/opsec-boundary\.mjs --require-private-policy --tree "\$HEAD_SHA"/, 'the exact OPSEC tree scanner must be required');
  mustMatch(privateScanStep, /node scripts\/check-upstream-cruft\.mjs --require-private-policy --tree "\$HEAD_SHA"/, 'the exact upstream tree scanner must be required');
  mustNotMatch(privateJob, /git (?:checkout|switch|restore)[^\n]*HEAD_SHA|actions\/checkout@[\s\S]{0,250}head\.sha/, 'the candidate tree must never be checked out or executed');
});

test('ordinary push and pull-request hygiene remains entirely private-key free', () => {
  const workflow = read('.github/workflows/public-hygiene.yml');
  mustNotMatch(workflow, /private-policy:|secrets\.|IDLE_PUBLICATION_POLICY_KEY/, 'ordinary push and PR automation must never receive the private policy key');
  mustMatch(
    workflow,
    /name: Verify generic publication boundary[\s\S]{0,100}run: bash scripts\/check-docs-hygiene\.sh/,
    'ordinary pull requests and pushes must retain the generic secret-free publication scan',
  );
});

// The scan step, run as the runner runs it, in a scratch repository built with
// Git plumbing (so no commit hook runs). The base commit holds the reviewed
// rules; each pull request brings a finding together with something that would
// hide it from a scan that trusted the pull request.
const SCAN_FINDING = 'idle-scan-finding-0123';
const REVIEWED_CONFIG = '[extend]\nuseDefault = true\n';
const REVIEWED_IGNORE = 'reviewed0123:docs/example.md:generic-api-key:1\n';
const PR_CONFIG = '[extend]\nuseDefault = true\n\n[allowlist]\npaths = [".*"]\n';
const PR_IGNORE = 'own4567:src/leak.ts:generic-api-key:1\n';

function scanLab() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-repo-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-home-'));
  const gitEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Idle guard',
    GIT_AUTHOR_EMAIL: 'idle-guard@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'Idle guard',
    GIT_COMMITTER_EMAIL: 'idle-guard@users.noreply.github.com',
  };
  const git = (args, input) => {
    const result = spawnSync('git', args, { cwd: repo, input, encoding: 'utf8', env: gitEnv });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  // A tree from { 'path/to/file': text }, nested directories included.
  const tree = files => {
    const entries = new Map();
    for (const [name, text] of Object.entries(files)) {
      const [head, ...rest] = name.split('/');
      if (rest.length === 0) {
        entries.set(head, `100644 blob ${git(['hash-object', '-w', '--stdin'], text)}\t${head}`);
      } else {
        const nested = entries.get(head)?.files ?? {};
        nested[rest.join('/')] = text;
        entries.set(head, { files: nested });
      }
    }
    const lines = [...entries].map(([name, entry]) =>
      typeof entry === 'string' ? entry : `040000 tree ${tree(entry.files)}\t${name}`);
    return git(['mktree'], `${lines.join('\n')}\n`);
  };
  const commit = (files, parent, message) =>
    git(['commit-tree', tree(files), ...(parent ? ['-p', parent] : []), '-m', message]);
  git(['init', '-q']);
  return { repo, home, git, commit };
}

function writeFakeScanner(runnerTemp, record) {
  // The checked binary where the install step puts it. It records the rules
  // Gitleaks 8.30.1 would load (cmd/root.go): the --config file, or else
  // <source>/.gitleaks.toml; the --gitleaks-ignore-path file, or the
  // .gitleaksignore in that directory (default "."), and always
  // <source>/.gitleaksignore. With FAKE_LEAK it reads what each mode reads
  // (the files under the source; git -C <source> log -p -U0 <log-opts>) and
  // exits 1, Gitleaks' leak status, when the finding shows.
  const binary = path.join(runnerTemp, 'gitleaks-bin', 'gitleaks');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, [
    '#!/bin/bash',
    'set -u',
    'mode="$1"; shift',
    'config="" ignore_path="." log_opts="" source="."',
    'while (($#)); do',
    '  case "$1" in',
    '    --config | -c) config="$2"; shift 2; continue ;;',
    '    --config=*) config="${1#--config=}" ;;',
    '    --gitleaks-ignore-path | -i) ignore_path="$2"; shift 2; continue ;;',
    '    --gitleaks-ignore-path=*) ignore_path="${1#*=}" ;;',
    '    --log-opts=*) log_opts="${1#--log-opts=}" ;;',
    '    -s | --source* | --baseline-path* | --report* | --enable-rule* | --ignore-gitleaks-allow*) echo "not modelled: $1" >&2; exit 99 ;;',
    '    -*) ;;',
    '    *) source="$1" ;;',
    '  esac',
    '  shift',
    'done',
    `out="${record}/$mode"`,
    'mkdir -p "$out"',
    'printf "%s\\n" "$source" > "$out/source"',
    'if [ -n "$config" ]; then cat "$config" > "$out/config";',
    'elif [ -f "$source/.gitleaks.toml" ]; then cat "$source/.gitleaks.toml" > "$out/config"; fi',
    ': > "$out/ignore"',
    'if [ -f "$ignore_path" ]; then cat "$ignore_path" >> "$out/ignore";',
    'elif [ -f "$ignore_path/.gitleaksignore" ]; then cat "$ignore_path/.gitleaksignore" >> "$out/ignore"; fi',
    'if [ -f "$source/.gitleaksignore" ]; then cat "$source/.gitleaksignore" >> "$out/ignore"; fi',
    'if [ -n "${FAKE_LEAK:-}" ]; then',
    '  if [ "$mode" = dir ]; then',
    '    [ -z "${FAKE_SKIP_DIR:-}" ] && grep -rqF -- "$FAKE_LEAK" "$source" && exit 1',
    '  else',
    '    read -r -a opts <<< "$log_opts"',
    '    git -C "$source" log -p -U0 "${opts[@]}" | grep -qF -- "$FAKE_LEAK" && exit 1',
    '  fi',
    'fi',
    'exit "${FAKE_EXIT:-0}"',
    '',
  ].join('\n'));
  fs.chmodSync(binary, 0o755);
}

function runScan(lab, { headSha, rulesSha, checkoutSha = headSha, checkout = {}, extraEnv = {}, prepare } = {}) {
  const steps = hygieneSteps();
  const scanStep = steps.find(step => stepName(step) === SCAN_STEP);
  assert.ok(scanStep, 'the scan step must exist');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-runner-'));
  const record = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-record-'));
  const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-decoy-'));
  fs.writeFileSync(path.join(decoy, 'gitleaks'), `#!/bin/bash\ntouch "${record}/decoy"\nexit 0\n`);
  fs.chmodSync(path.join(decoy, 'gitleaks'), 0o755);
  writeFakeScanner(runnerTemp, record);

  // The checkout, as actions/checkout leaves it: the head commit's files, with
  // anything else the case adds on top.
  lab.git(['read-tree', '--reset', '-u', checkoutSha]);
  for (const [name, text] of Object.entries(checkout)) {
    fs.mkdirSync(path.dirname(path.join(lab.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(lab.repo, name), text);
  }
  prepare?.(lab);
  const before = Object.fromEntries(
    ['.gitleaks.toml', '.gitleaksignore'].map(name => {
      const file = path.join(lab.repo, name);
      return [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null];
    }),
  );

  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepBlock(scanStep, 'run')], {
    cwd: lab.repo,
    encoding: 'utf8',
    env: {
      PATH: `${decoy}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: lab.home,
      XDG_CONFIG_HOME: path.join(lab.home, '.config'),
      RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: lab.repo,
      ...literalEnv(scanStep),
      HEAD_SHA: headSha,
      RULES_SHA: rulesSha,
      ...extraEnv,
    },
  });
  const kept = (mode, name) => {
    const file = path.join(record, mode, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  const after = Object.fromEntries(
    Object.keys(before).map(name => {
      const file = path.join(lab.repo, name);
      return [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null];
    }),
  );
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    ran: mode => fs.existsSync(path.join(record, mode)),
    config: mode => kept(mode, 'config'),
    ignore: mode => kept(mode, 'ignore'),
    decoy: fs.existsSync(path.join(record, 'decoy')),
    checkoutRulesUnchanged: JSON.stringify(before) === JSON.stringify(after),
  };
}

function pullRequestLab(headExtras = {}, baseExtras = {}) {
  const lab = scanLab();
  const base = lab.commit(
    { '.gitleaks.toml': REVIEWED_CONFIG, 'README.md': 'base\n', ...baseExtras },
    null,
    'base',
  );
  const head = lab.commit(
    {
      '.gitleaks.toml': PR_CONFIG,
      '.gitleaksignore': PR_IGNORE,
      'README.md': 'base\n',
      'src/leak.ts': `export const token = '${SCAN_FINDING}';\n`,
      ...baseExtras,
      ...headExtras,
    },
    base,
    'pull request',
  );
  lab.git(['update-ref', 'refs/heads/main', base]);
  lab.git(['update-ref', 'refs/pull/1/head', head]);
  return { lab, base, head };
}

test('a pull request is scanned with its base commit\'s rules, so it cannot allowlist its own finding', () => {
  const { lab, base, head } = pullRequestLab();
  const run = runScan(lab, { headSha: head, rulesSha: base });
  assert.equal(run.status, 0, run.output);
  for (const mode of ['dir', 'git']) {
    assert.equal(run.config(mode), REVIEWED_CONFIG, `${mode}: the base's configuration, not the pull request's`);
    assert.equal(run.ignore(mode), '', `${mode}: the base has no ignore list, so none applies`);
  }
  assert.equal(run.checkoutRulesUnchanged, true, 'later steps still see the pull request\'s own files');

  const reviewed = pullRequestLab({}, { '.gitleaksignore': REVIEWED_IGNORE });
  const withIgnore = runScan(reviewed.lab, { headSha: reviewed.head, rulesSha: reviewed.base });
  assert.equal(withIgnore.status, 0, withIgnore.output);
  for (const mode of ['dir', 'git']) {
    assert.equal(withIgnore.ignore(mode), REVIEWED_IGNORE, `${mode}: only the base's reviewed ignore list`);
  }

  // The checkout's own ignore list, outside the commit, is never read either.
  const planted = runScan(lab, {
    headSha: head,
    rulesSha: base,
    checkout: { '.gitleaksignore': PR_IGNORE },
  });
  assert.equal(planted.status, 0, planted.output);
  assert.equal(planted.ignore('git'), '');
  assert.equal(planted.ignore('dir'), '');
});

test('no attribute from the commit, the checkout or the runner hides a finding from either scan', () => {
  const cases = [
    { label: 'a root -diff rule', head: { '.gitattributes': '*.ts -diff\n' } },
    { label: 'a binary rule', head: { '.gitattributes': 'src/** binary\n' } },
    { label: 'a nested rule', head: { 'src/.gitattributes': '* -diff\n' } },
    { label: 'export-ignore', head: { '.gitattributes': 'src/leak.ts export-ignore\n' } },
    {
      label: 'the repository\'s info/attributes',
      prepare: lab => fs.writeFileSync(path.join(lab.repo, '.git', 'info', 'attributes'), '* -diff\n'),
    },
    {
      label: 'a global attributes file',
      prepare: lab => {
        fs.mkdirSync(path.join(lab.home, '.config', 'git'), { recursive: true });
        fs.writeFileSync(path.join(lab.home, '.config', 'git', 'attributes'), '* -diff\n');
      },
    },
  ];
  for (const { label, head: headExtras = {}, prepare } of cases) {
    const { lab, base, head } = pullRequestLab(headExtras);
    fs.mkdirSync(path.join(lab.repo, '.git', 'info'), { recursive: true });
    // The tree scan first; then the history scan alone, the tree scan told
    // to see nothing.
    const tree = runScan(lab, { headSha: head, rulesSha: base, prepare, extraEnv: { FAKE_LEAK: SCAN_FINDING } });
    assert.notEqual(tree.status, 0, `${label}: the tree scan must report the finding\n${tree.output}`);
    assert.equal(tree.ran('git'), false, `${label}: the tree scan stopped the step`);
    const history = runScan(lab, {
      headSha: head,
      rulesSha: base,
      prepare,
      extraEnv: { FAKE_LEAK: SCAN_FINDING, FAKE_SKIP_DIR: '1' },
    });
    assert.notEqual(history.status, 0, `${label}: the history scan must report the finding\n${history.output}`);
    assert.equal(history.ran('git'), true, `${label}: the history scan ran`);
  }
});

test('the history scan finds a finding on its own, whatever the attributes say', () => {
  for (const headExtras of [{}, { '.gitattributes': '*.ts -diff\n' }, { 'src/.gitattributes': '* binary\n' }]) {
    const { lab, base, head } = pullRequestLab(headExtras);
    // The finding is gone from the head's tree: only the history holds it.
    const removed = lab.commit({ '.gitleaks.toml': PR_CONFIG, 'README.md': 'base\n', ...headExtras }, head, 'remove it');
    lab.git(['update-ref', 'refs/pull/1/head', removed]);
    const run = runScan(lab, { headSha: removed, rulesSha: base, extraEnv: { FAKE_LEAK: SCAN_FINDING } });
    assert.notEqual(run.status, 0, `${JSON.stringify(headExtras)}: ${run.output}`);
    assert.equal(run.ran('git'), true, 'the history scan reported it');
  }
});

test('a NUL byte does not hide a finding from the history scan', () => {
  // Git decides a change is binary from its bytes as well as from attributes:
  // a NUL byte turns the diff into "Binary files differ" unless git log is
  // told to read every change as text.
  const { lab, base, head } = pullRequestLab({
    'src/leak.ts': `\u0000binary-looking\nexport const token = '${SCAN_FINDING}';\n`,
  });
  const removed = lab.commit({ '.gitleaks.toml': PR_CONFIG, 'README.md': 'base\n' }, head, 'remove it');
  lab.git(['update-ref', 'refs/pull/1/head', removed]);
  const run = runScan(lab, { headSha: removed, rulesSha: base, extraEnv: { FAKE_LEAK: SCAN_FINDING } });
  assert.notEqual(run.status, 0, run.output);
  assert.equal(run.ran('git'), true, 'the history scan reported it');
});

test('the scan stops, without scanning, where Git ignores GIT_ATTR_SOURCE', () => {
  const { lab, base, head } = pullRequestLab({ '.gitattributes': '*.ts -diff\n' });
  const older = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-scan-older-git-'));
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(older, 'git'), `#!/bin/bash\nunset GIT_ATTR_SOURCE\nexec "${real}" "$@"\n`);
  fs.chmodSync(path.join(older, 'git'), 0o755);
  const run = runScan(lab, {
    headSha: head,
    rulesSha: base,
    extraEnv: { PATH: `${older}${path.delimiter}${process.env.PATH ?? ''}` },
  });
  assert.notEqual(run.status, 0, run.output);
  assert.equal(run.ran('dir'), false, 'nothing was scanned');
  assert.equal(run.ran('git'), false, 'nothing was scanned');
  assert.match(run.output, /GIT_ATTR_SOURCE/);
});

test('the scan runs the checked binary by its full path and fails closed', () => {
  const { lab, base, head } = pullRequestLab();
  const run = runScan(lab, { headSha: head, rulesSha: base });
  assert.equal(run.status, 0, run.output);
  assert.equal(run.decoy, false, 'a gitleaks earlier on the PATH never runs');

  assert.notEqual(runScan(lab, { headSha: head, rulesSha: base, extraEnv: { FAKE_EXIT: '1' } }).status, 0);
  assert.notEqual(runScan(lab, { headSha: head, rulesSha: base, extraEnv: { FAKE_EXIT: '2' } }).status, 0);

  const notACommit = head.replace(/.$/, last => (last === '0' ? '1' : '0'));
  for (const [headSha, rulesSha] of [['', base], [head, ''], ['abc', base], [head, 'not a commit'], [notACommit, base], [head, notACommit]]) {
    const refused = runScan(lab, { headSha, rulesSha, checkoutSha: head });
    assert.notEqual(refused.status, 0, `${headSha} with rules ${rulesSha}: ${refused.output}`);
    assert.equal(refused.ran('dir') || refused.ran('git'), false, 'nothing was scanned');
  }

  // A base without the reviewed configuration: no rules to trust, so no scan.
  const bare = scanLab();
  const noConfig = bare.commit({ 'README.md': 'base\n' }, null, 'base');
  const onIt = bare.commit({ 'README.md': 'base\n', '.gitleaks.toml': PR_CONFIG }, noConfig, 'pull request');
  const missing = runScan(bare, { headSha: onIt, rulesSha: noConfig });
  assert.notEqual(missing.status, 0, missing.output);
  assert.equal(missing.ran('dir') || missing.ran('git'), false, 'nothing was scanned');
});

test('a push to main is scanned with the rules it carries', () => {
  const lab = scanLab();
  const previous = lab.commit({ '.gitleaks.toml': REVIEWED_CONFIG, 'README.md': 'one\n' }, null, 'one');
  const pushed = lab.commit(
    { '.gitleaks.toml': REVIEWED_CONFIG, '.gitleaksignore': REVIEWED_IGNORE, 'README.md': 'two\n' },
    previous,
    'two',
  );
  lab.git(['update-ref', 'refs/heads/main', pushed]);
  const run = runScan(lab, { headSha: pushed, rulesSha: pushed });
  assert.equal(run.status, 0, run.output);
  assert.equal(run.config('git'), REVIEWED_CONFIG);
  assert.equal(run.ignore('git'), REVIEWED_IGNORE);
  assert.equal(run.ignore('dir'), REVIEWED_IGNORE);
});
