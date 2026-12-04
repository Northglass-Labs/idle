import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scanner = path.join(repoRoot, 'scripts', 'check-public-git-metadata.mjs');

function git(cwd, args, env = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function run(cwd, args) {
  return spawnSync(process.execPath, [scanner, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      LC_ALL: 'C',
    },
  });
}

function writeObject(cwd, type, contents, { literally = false } = {}) {
  const result = spawnSync('git', ['hash-object', '-t', type, '-w', ...(literally ? ['--literally'] : []), '--stdin'], {
    cwd,
    encoding: 'utf8',
    input: contents,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function put(root, relativePath, contents) {
  const destination = path.join(root, relativePath);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

function commit(root, message, {
  authorName = 'Northglass',
  authorEmail = 'hello@northglass.io',
  committerName = 'Northglass',
  committerEmail = 'hello@northglass.io',
} = {}) {
  return git(root, ['commit', '-qm', message], {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: committerName,
    GIT_COMMITTER_EMAIL: committerEmail,
  });
}

function withRepo(callback) {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-public-metadata-'));
  try {
    git(root, ['init', '-q']);
    put(root, 'README.md', 'fixture\n');
    git(root, ['add', '.']);
    commit(root, 'chore: fixture base');
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('range scan accepts corporate and GitHub-noreply public identities', () => {
  withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    put(root, 'safe.txt', 'safe\n');
    git(root, ['add', '.']);
    commit(root, 'feat: safe public change', {
      authorName: 'Public Contributor',
      authorEmail: '12345+contributor@users.noreply.github.com',
      committerName: 'GitHub',
      committerEmail: 'noreply@github.com',
    });
    const head = git(root, ['rev-parse', 'HEAD']);

    const result = run(root, ['--range', base, head]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});

// Built from parts so the public delta scanner does not read these fixture
// addresses as new external identities.
const GITHUB_SERVICE_EMAIL = ['noreply', 'github.com'].join('@');
const DEPENDABOT_NAME = 'dependabot[bot]';
const DEPENDABOT_EMAIL = ['49699333+dependabot[bot]', 'users.noreply.github.com'].join('@');
const SIGN_OFF_ADDRESS = ['support', 'github.com'].join('@');
const DEPENDABOT_SIGN_OFF = `Signed-off-by: ${DEPENDABOT_NAME} <${SIGN_OFF_ADDRESS}>`;
const DEPENDABOT_IDENTITY = {
  authorName: DEPENDABOT_NAME,
  authorEmail: DEPENDABOT_EMAIL,
  committerName: 'GitHub',
  committerEmail: GITHUB_SERVICE_EMAIL,
};

function dependabotMessage(...trailers) {
  return [
    'chore(deps): bump fixture-package from 1.0.0 to 1.0.1',
    '',
    'Bumps fixture-package from 1.0.0 to 1.0.1.',
    '',
    '---',
    'updated-dependencies:',
    '- dependency-name: fixture-package',
    '  dependency-version: 1.0.1',
    '  dependency-type: indirect',
    '...',
    '',
    ...trailers,
  ].join('\n');
}

function scanSingleCommit(message, identity) {
  return withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    put(root, 'dependency.txt', `${message.length}\n`);
    git(root, ['add', '.']);
    commit(root, message, identity);
    const head = git(root, ['rev-parse', 'HEAD']);
    const result = run(root, ['--range', base, head]);
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  });
}

test('range scan accepts the exact Dependabot sign-off trailer on Dependabot-authored commits', () => {
  const pullRequestCommit = scanSingleCommit(dependabotMessage(DEPENDABOT_SIGN_OFF), DEPENDABOT_IDENTITY);
  assert.equal(pullRequestCommit.status, 0, pullRequestCommit.output);

  // A squash merge keeps Dependabot as author and can repeat the trailer.
  const squashMerge = scanSingleCommit(dependabotMessage(
    DEPENDABOT_SIGN_OFF,
    '',
    DEPENDABOT_SIGN_OFF,
    `Co-authored-by: ${DEPENDABOT_NAME} <${DEPENDABOT_EMAIL}>`,
  ), DEPENDABOT_IDENTITY);
  assert.equal(squashMerge.status, 0, squashMerge.output);
});

test('range scan rejects the Dependabot sign-off address outside its exact trailer and author', () => {
  const contributor = {
    authorName: 'Public Contributor',
    authorEmail: '12345+contributor@users.noreply.github.com',
    committerName: 'GitHub',
    committerEmail: GITHUB_SERVICE_EMAIL,
  };
  const cases = [
    ['non-Dependabot author', dependabotMessage(DEPENDABOT_SIGN_OFF), contributor],
    ['Dependabot name with another address', dependabotMessage(DEPENDABOT_SIGN_OFF), {
      ...DEPENDABOT_IDENTITY,
      authorEmail: '12345+impostor@users.noreply.github.com',
    }],
    ['address in body prose', dependabotMessage(`Contact ${SIGN_OFF_ADDRESS} for help.`), DEPENDABOT_IDENTITY],
    ['address under another signer', dependabotMessage(`Signed-off-by: Someone Else <${SIGN_OFF_ADDRESS}>`), DEPENDABOT_IDENTITY],
    ['trailer with trailing text', dependabotMessage(`${DEPENDABOT_SIGN_OFF} PRIVATE_SUFFIX_MARKER`), DEPENDABOT_IDENTITY],
    ['indented trailer', dependabotMessage(`  ${DEPENDABOT_SIGN_OFF}`), DEPENDABOT_IDENTITY],
    ['exact trailer beside another unapproved address', dependabotMessage(
      DEPENDABOT_SIGN_OFF,
      `Reported-by: PRIVATE_REPORTER_MARKER <${['owner', '@', 'personal.invalid'].join('')}>`,
    ), DEPENDABOT_IDENTITY],
  ];

  for (const [label, message, identity] of cases) {
    const result = scanSingleCommit(message, identity);
    assert.notEqual(result.status, 0, label);
    assert.match(result.output, /commit-metadata:unapproved-email/, label);
    assert.doesNotMatch(result.output, /PRIVATE_(?:SUFFIX|REPORTER)_MARKER|personal\.invalid|support@/i, label);
  }
});

const GITHUB_SERVICE_IDENTITY = `GitHub <${GITHUB_SERVICE_EMAIL}>`;
const DEPENDABOT_AUTHOR = `${DEPENDABOT_NAME} <${DEPENDABOT_EMAIL}>`;
const CONTRIBUTOR = 'Public Contributor <12345+contributor@users.noreply.github.com>';

// Writes an exact commit object, so whitespace, line endings and repeated
// headers reach the scanner byte for byte.
function scanRawCommit({
  authors = [DEPENDABOT_AUTHOR],
  committers = [GITHUB_SERVICE_IDENTITY],
  extraHeaders = [],
  message,
}) {
  return withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
    const head = writeObject(root, 'commit', [
      `tree ${tree}`,
      `parent ${base}`,
      ...authors.map((author) => `author ${author} 1700000000 +0000`),
      ...committers.map((committer) => `committer ${committer} 1700000000 +0000`),
      ...extraHeaders,
      '',
      message,
    ].join('\n'), { literally: true });
    const result = run(root, ['--range', base, head]);
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  });
}

test('Dependabot sign-off edge cases are accepted only in their exact shape', () => {
  const bump = (...trailers) => ['chore(deps): bump x from 1 to 2', '', 'Bumps x.', '', ...trailers, ''].join('\n');
  const accepted = [
    ['exact Dependabot commit', {}, bump(DEPENDABOT_SIGN_OFF)],
    ['repeated exact sign-off, as a squash merge writes it', {}, bump(DEPENDABOT_SIGN_OFF, '', DEPENDABOT_SIGN_OFF)],
    ['message that is only the sign-off', {}, `${DEPENDABOT_SIGN_OFF}\n`],
  ];
  for (const [label, headers, message] of accepted) {
    const result = scanRawCommit({ ...headers, message });
    assert.equal(result.status, 0, `${label}\n${result.output}`);
  }

  const supportPrefix = SIGN_OFF_ADDRESS.split('@')[0];
  const supportDomain = SIGN_OFF_ADDRESS.split('@')[1];
  const rejected = [
    ['forged Dependabot author header with a human committer', { committers: [CONTRIBUTOR] }, bump(DEPENDABOT_SIGN_OFF)],
    ['copied sign-off in a human commit', { authors: [CONTRIBUTOR] }, bump(DEPENDABOT_SIGN_OFF)],
    ['human author with a Dependabot committer', { authors: [CONTRIBUTOR], committers: [DEPENDABOT_AUTHOR] }, bump(DEPENDABOT_SIGN_OFF)],
    ['lower-case trailer key', {}, bump(DEPENDABOT_SIGN_OFF.replace('Signed-off-by', 'signed-off-by'))],
    ['upper-case address', {}, bump(DEPENDABOT_SIGN_OFF.replace(SIGN_OFF_ADDRESS, SIGN_OFF_ADDRESS.toUpperCase()))],
    ['capitalised signer name', {}, bump(DEPENDABOT_SIGN_OFF.replace('dependabot[bot]', 'Dependabot[bot]'))],
    ['author address case variant', { authors: [DEPENDABOT_AUTHOR.replace('+dependabot', '+Dependabot')] }, bump(DEPENDABOT_SIGN_OFF)],
    ['trailing space', {}, bump(`${DEPENDABOT_SIGN_OFF} `)],
    ['trailing tab', {}, bump(`${DEPENDABOT_SIGN_OFF}\t`)],
    ['CRLF line endings', {}, bump(DEPENDABOT_SIGN_OFF).replaceAll('\n', '\r\n')],
    ['vertical tab after the sign-off', {}, bump(`${DEPENDABOT_SIGN_OFF}\u000b`)],
    ['line separator glued before the sign-off', {}, bump(`x\u2028${DEPENDABOT_SIGN_OFF}`)],
    ['look-alike local part', {}, bump(`Signed-off-by: ${DEPENDABOT_NAME} <\u0455${supportPrefix.slice(1)}@${supportDomain}>`)],
    ['second sign-off with an unapproved address', {}, bump(DEPENDABOT_SIGN_OFF, `Signed-off-by: PRIVATE_SIGNER_MARKER <${['owner', '@', 'personal.invalid'].join('')}>`)],
    ['two Dependabot author headers', { authors: [DEPENDABOT_AUTHOR, DEPENDABOT_AUTHOR] }, bump(DEPENDABOT_SIGN_OFF)],
    ['two GitHub committer headers', { committers: [GITHUB_SERVICE_IDENTITY, GITHUB_SERVICE_IDENTITY] }, bump(DEPENDABOT_SIGN_OFF)],
    ['sign-off inside an auxiliary header', { extraHeaders: ['mergetag object 0000000000000000000000000000000000000000', ` ${DEPENDABOT_SIGN_OFF}`] }, bump('Plain body.')],
  ];
  for (const [label, headers, message] of rejected) {
    const result = scanRawCommit({ ...headers, message });
    assert.notEqual(result.status, 0, label);
    assert.match(result.output, /commit-metadata/, label);
    assert.doesNotMatch(result.output, /PRIVATE_SIGNER_MARKER|personal\.invalid|support@/i, label);
  }
});

test('the Dependabot sign-off address is never an approved identity or tag message', () => {
  for (const identity of [
    { ...DEPENDABOT_IDENTITY, authorEmail: SIGN_OFF_ADDRESS },
    { ...DEPENDABOT_IDENTITY, committerEmail: SIGN_OFF_ADDRESS },
  ]) {
    const result = scanSingleCommit(dependabotMessage(DEPENDABOT_SIGN_OFF), identity);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /commit-metadata:unapproved-email/);
  }

  withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    put(root, 'tagged.txt', 'tagged\n');
    git(root, ['add', '.']);
    commit(root, dependabotMessage(DEPENDABOT_SIGN_OFF), DEPENDABOT_IDENTITY);
    const head = git(root, ['rev-parse', 'HEAD']);
    git(root, ['tag', '-a', 'release/dependency-fixture', '-m', dependabotMessage(DEPENDABOT_SIGN_OFF)], {
      GIT_COMMITTER_NAME: DEPENDABOT_NAME,
      GIT_COMMITTER_EMAIL: DEPENDABOT_EMAIL,
    });

    const result = run(root, ['--range', base, head]);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0);
    assert.match(output, /tag-metadata:unapproved-email/);
    assert.doesNotMatch(output, /commit-metadata/);
  });
});

test('range scan rejects unapproved author, committer, and message identities without echoing them', () => {
  withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    const privateEmail = ['owner', '@', 'personal.invalid'].join('');
    put(root, 'unsafe.txt', 'unsafe\n');
    git(root, ['add', '.']);
    commit(root, `feat: PRIVATE_MESSAGE_MARKER ${privateEmail}`, {
      authorName: 'PRIVATE_AUTHOR_MARKER',
      authorEmail: privateEmail,
      committerName: 'PRIVATE_COMMITTER_MARKER',
      committerEmail: privateEmail,
    });
    const head = git(root, ['rev-parse', 'HEAD']);

    const result = run(root, ['--range', base, head]);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0);
    assert.match(output, /commit-metadata/);
    assert.doesNotMatch(output, /PRIVATE_(?:MESSAGE|AUTHOR)_MARKER|personal\.invalid/i);
  });
});

test('range scan rejects locally visible ref and annotated-tag metadata for range commits', () => {
  withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    put(root, 'tagged.txt', 'tagged\n');
    git(root, ['add', '.']);
    commit(root, 'feat: tagged change');
    const head = git(root, ['rev-parse', 'HEAD']);
    const privateEmail = ['tagger', '@', 'personal.invalid'].join('');
    git(root, ['tag', '-a', 'release/PRIVATE_REF_MARKER', '-m', `PRIVATE_TAG_MARKER ${privateEmail}`], {
      GIT_COMMITTER_NAME: 'PRIVATE_TAGGER_MARKER',
      GIT_COMMITTER_EMAIL: privateEmail,
    });

    const result = run(root, ['--range', base, head]);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0);
    assert.match(output, /ref-metadata|tag-metadata/);
    assert.doesNotMatch(output, /PRIVATE_(?:REF|TAG|TAGGER)_MARKER|personal\.invalid/i);
  });
});

test('refs and tags outside the selected range do not contaminate a clean delta', () => {
  withRepo((root) => {
    const outside = git(root, ['rev-parse', 'HEAD']);
    git(root, ['tag', 'legacy/PRIVATE_OUTSIDE_MARKER', outside]);
    put(root, 'safe.txt', 'safe\n');
    git(root, ['add', '.']);
    commit(root, 'fix: clean delta');
    const head = git(root, ['rev-parse', 'HEAD']);

    const result = run(root, ['--range', outside, head]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});

test('root mode scans the first commit when no push base exists', () => {
  withRepo((root) => {
    const head = git(root, ['rev-parse', 'HEAD']);
    const result = run(root, ['--root', head]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});

test('range scan rejects identity data hidden in auxiliary commit headers', () => {
  withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
    const privateEmail = ['header', '@', 'personal.invalid'].join('');
    const commit = writeObject(root, 'commit', [
      `tree ${tree}`,
      `parent ${base}`,
      'author Northglass <hello@northglass.io> 1700000000 +0000',
      'committer Northglass <hello@northglass.io> 1700000000 +0000',
      'mergetag object 0000000000000000000000000000000000000000',
      ' type commit',
      ' tag PRIVATE_HEADER_REF',
      ` tagger PRIVATE_HEADER_AUTHOR <${privateEmail}> 1700000000 +0000`,
      '',
      'feat: safe visible message',
      '',
    ].join('\n'));

    const result = run(root, ['--range', base, commit]);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0);
    assert.match(output, /commit-metadata/);
    assert.doesNotMatch(output, /PRIVATE_HEADER|personal\.invalid/i);
  });
});

// Writes a chain of exact commit objects on the fixture base, so each header
// reaches the scanner byte for byte, and runs one mode over base..last.
function runRawChain(mode, commits) {
  return withRepo((root) => {
    const base = git(root, ['rev-parse', 'HEAD']);
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
    let head = base;
    for (const {
      authors = [DEPENDABOT_AUTHOR],
      committers = [GITHUB_SERVICE_IDENTITY],
      extraParents = [],
      message,
    } of commits) {
      head = writeObject(root, 'commit', [
        `tree ${tree}`,
        `parent ${head}`,
        ...extraParents.map(() => `parent ${base}`),
        ...authors.map((author) => `author ${author} 1700000000 +0000`),
        ...committers.map((committer) => `committer ${committer} 1700000000 +0000`),
        '',
        message,
      ].join('\n'), { literally: true });
    }
    const result = run(root, [mode, base, head]);
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  });
}

// Dependabot's message for a single update, as it writes it: the title, the
// "Bumps" line, the updated-dependencies block and its sign-off.
function updateMessage({ name = 'x', from = '1.0.0', to = '1.0.1', yamlName = name, yamlVersion = to, extraBumps = [], links = [] } = {}) {
  return [
    `chore(deps): bump ${name} from ${from} to ${to}`,
    '',
    `Bumps [${name}](https://github.com/example/${name}) from ${from} to ${to}.`,
    ...extraBumps,
    '- [Release notes](https://github.com/example/x/releases)',
    ...links,
    '',
    '---',
    'updated-dependencies:',
    `- dependency-name: ${yamlName}`,
    `  dependency-version: ${yamlVersion}`,
    '  dependency-type: indirect',
    '...',
    '',
    DEPENDABOT_SIGN_OFF,
    '',
  ].join('\n');
}

test('only one Dependabot commit describing a patch or minor update counts as a Dependabot update', () => {
  for (const update of [
    {},
    { name: '@scope/pkg', from: '2.3.4', to: '2.4.0' },
    { name: 'engine.io', from: '6.6.11', to: '6.6.13' },
    { from: '0.4.1', to: '0.4.2' },
  ]) {
    const result = runRawChain('--dependabot-only', [{ message: updateMessage(update) }]);
    assert.equal(result.status, 0, `${JSON.stringify(update)}\n${result.output}`);
    assert.match(result.output, /Dependabot's own/);
  }

  const own = { message: updateMessage() };
  const privateEmail = ['owner', '@', 'personal.invalid'].join('');
  const rejected = [
    ['an empty range', []],
    ['two commits', [own, own]],
    ['a person\'s commit after Dependabot\'s', [own, { authors: [CONTRIBUTOR], committers: [CONTRIBUTOR], message: 'fix: adjust the lock\n' }]],
    ['Dependabot\'s author with a person as committer', [{ ...own, committers: [CONTRIBUTOR] }]],
    ['GitHub\'s committer with a person as author', [{ ...own, authors: [CONTRIBUTOR] }]],
    ['no Dependabot sign-off', [{ message: updateMessage().replace(`${DEPENDABOT_SIGN_OFF}\n`, '') }]],
    ['a merge commit', [{ ...own, extraParents: [1] }]],
    ['a major version', [{ message: updateMessage({ from: '7.5.22', to: '8.0.2' }) }]],
    ['a 0.x minor version', [{ message: updateMessage({ from: '0.4.1', to: '0.5.0' }) }]],
    ['a 0.0.x version', [{ message: updateMessage({ from: '0.0.3', to: '0.0.4' }) }]],
    ['a downgrade', [{ message: updateMessage({ from: '1.2.0', to: '1.1.9' }) }]],
    ['a prerelease', [{ message: updateMessage({ to: '1.0.1-rc.1' }) }]],
    ['two updates', [{ message: updateMessage({ extraBumps: ['Bumps [y](https://github.com/example/y) from 1.0.0 to 1.0.1.'] }) }]],
    ['a block naming another package', [{ message: updateMessage({ yamlName: 'y' }) }]],
    ['a block with another version', [{ message: updateMessage({ yamlVersion: '1.0.2' }) }]],
    ['no updated-dependencies block', [{ message: `chore(deps): bump x from 1.0.0 to 1.0.1\n\nBumps [x](https://github.com/example/x) from 1.0.0 to 1.0.1.\n\n${DEPENDABOT_SIGN_OFF}\n` }]],
    ['an unapproved address beside the sign-off', [{ message: `${updateMessage()}Reported-by: PRIVATE_MARKER <${privateEmail}>\n` }]],
  ];
  for (const [label, commits] of rejected) {
    const result = runRawChain('--dependabot-only', commits);
    assert.notEqual(result.status, 0, label);
    assert.doesNotMatch(result.output, /PRIVATE_MARKER|personal\.invalid/i, label);
  }
});

test('a compare link between two package tags is not read as an address, and an address beside one still is', () => {
  // Dependabot links the commits between two tags. A monorepo's tags carry
  // the package name, so the link reads name@old...name@new.
  for (const [update, link] of [
    [{ name: 'engine.io', from: '6.6.11', to: '6.6.13' }, '- [Commits](https://github.com/example/socket.io/compare/engine.io@6.6.11...engine.io@6.6.13)'],
    [{ name: '@scope/pkg', from: '2.3.4', to: '2.4.0' }, '- [Commits](https://github.com/example/pkg/compare/@scope/pkg@2.3.4...@scope/pkg@2.4.0)'],
    [{ name: 'x', from: '1.0.0', to: '1.0.1' }, '- [Commits](https://github.com/example/x/compare/x@v1.0.0...x@v1.0.1)'],
  ]) {
    for (const mode of ['--range', '--dependabot-only']) {
      const result = runRawChain(mode, [{ message: updateMessage({ ...update, links: [link] }) }]);
      assert.equal(result.status, 0, `${mode} ${link}\n${result.output}`);
    }
  }

  const privateEmail = ['owner', '@', 'personal.invalid'].join('');
  for (const link of [
    `- [Commits](https://github.com/example/x/compare/x@1.0.0...${privateEmail})`,
    `- [Commits](https://github.com/example/x/compare/x@1.0.0...x@1.0.1) ${privateEmail}`,
    `- [Commits](https://github.com/example/x/compare/x@1.0.0...x@1.0.1)${privateEmail}`,
  ]) {
    for (const mode of ['--range', '--dependabot-only']) {
      const result = runRawChain(mode, [{ message: updateMessage({ links: [link] }) }]);
      assert.notEqual(result.status, 0, `${mode}: an address beside a compare link`);
      assert.match(result.output, /commit-metadata:unapproved-email|not one Dependabot commit/);
      assert.doesNotMatch(result.output, /personal\.invalid/i);
    }
  }
});
