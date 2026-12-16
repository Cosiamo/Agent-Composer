import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const TOPIC_BRANCH_RE = /^(feature|fix|tooling|refactor|docs|test|chore|hotfix)\/[a-z0-9_]+$/;
const RELEASE_BRANCH_RE = /^release\/(\d+)\.(\d+)$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

const FORBIDDEN_PATH_PATTERNS = [
  /^dist\//,
  /^out\//,
  /^node_modules\//,
  /^\.vscode-test\//,
  /^\.superpowers\//,
  /\.vsix$/i,
];

const DOCS_ONLY_PATTERNS = [/\.md$/i, /^docs\//, /^\.agents\//, /^LICENSE(\.[^/]+)?$/i];

const MERGE_OR_REVERT_SUBJECT_RE = /^(Merge |Back-merge |Revert )/;

/**
 * Classifies and validates a branch name against `.agents/rules/git.md`.
 * @param {string} branch
 */
export function classifyBranch(branch) {
  if (branch === 'master') return { valid: true, kind: 'master' };
  if (branch === 'canary') return { valid: true, kind: 'canary' };

  const relMatch = RELEASE_BRANCH_RE.exec(branch);
  if (relMatch) {
    return {
      valid: true,
      kind: 'release',
      line: `${relMatch[1]}.${relMatch[2]}`,
    };
  }

  const topicMatch = TOPIC_BRANCH_RE.exec(branch);
  if (topicMatch) {
    return { valid: true, kind: 'topic', type: topicMatch[1] };
  }

  return {
    valid: false,
    kind: 'invalid',
    error:
      `Branch '${branch}' does not match .agents/rules/git.md naming conventions. ` +
      'Expected master, canary, release/<MAJOR>.<MINOR>, or ' +
      '<type>/<snake_case> (feature|fix|tooling|refactor|docs|test|chore|hotfix).',
  };
}

/**
 * Validates allowed PR promotion/back-merge paths between `headRef` and `baseRef`.
 * @param {string} baseRef
 * @param {string} headRef
 */
export function validatePromotionFlow(baseRef, headRef) {
  const errors = [];
  const notices = [];

  const base = classifyBranch(baseRef);
  const head = classifyBranch(headRef);

  if (!base.valid) errors.push(`Base branch invalid: ${base.error}`);
  if (!head.valid) errors.push(`Head branch invalid: ${head.error}`);
  if (errors.length > 0) return { errors, notices };

  if (base.kind === 'master') {
    const allowed = head.kind === 'release' || (head.kind === 'topic' && head.type === 'hotfix');
    if (!allowed) {
      errors.push(
        `Cannot merge '${headRef}' directly into 'master'. ` +
          'Only release/<MAJOR>.<MINOR> or hotfix/<snake_case> branches may target master ' +
          '(standard flow: <topic> -> canary -> release/<MAJOR>.<MINOR> -> master).',
      );
    } else if (head.kind === 'release') {
      notices.push(
        `Release promotion (${headRef} -> master): use "Create a merge commit" (preserve merge commits), ` +
          `create an annotated v${head.line}.<PATCH> tag matching package.json on master, ` +
          `back-merge master into canary, and retain ${headRef} as a maintenance branch.`,
      );
    } else {
      notices.push(
        `Hotfix (${headRef} -> master): use "Create a merge commit", tag the new patch version, ` +
          'and back-merge master into any active release/* branch and canary.',
      );
    }
    return { errors, notices };
  }

  if (base.kind === 'release') {
    const allowed =
      head.kind === 'canary' ||
      head.kind === 'master' ||
      (head.kind === 'topic' && (head.type === 'fix' || head.type === 'chore'));
    if (!allowed) {
      errors.push(
        `Cannot merge '${headRef}' into '${baseRef}'. ` +
          'Release branches only accept canary, fix/<snake_case>, chore/<snake_case>, or master (hotfix back-merge).',
      );
    } else if (head.kind === 'canary' || head.kind === 'master') {
      notices.push(
        `Promotion/back-merge (${headRef} -> ${baseRef}): use "Create a merge commit" (do not squash) per .agents/rules/git.md.`,
      );
    }
    return { errors, notices };
  }

  if (base.kind === 'canary') {
    if (head.kind === 'topic' && head.type === 'hotfix') {
      errors.push(
        `Cannot merge '${headRef}' directly into 'canary'. ` +
          'Hotfix branches must merge into master first, then back-merge master into canary.',
      );
    } else if (head.kind === 'master' || head.kind === 'release') {
      notices.push(
        `Back-merge (${headRef} -> canary): use "Create a merge commit" (do not squash) per .agents/rules/git.md.`,
      );
    }
    return { errors, notices };
  }

  return { errors, notices };
}

/**
 * Validates a single commit message against `.agents/rules/git.md`.
 * Merge and revert commits are exempt from subject-length and body rules.
 * @param {{ sha: string, parents: string[], subject: string, body: string }} commit
 */
export function validateCommitMessage(commit) {
  const errors = [];
  const shortSha = commit.sha.slice(0, 7);
  const subject = commit.subject.trimEnd();

  if (commit.parents.length > 1 || MERGE_OR_REVERT_SUBJECT_RE.test(subject)) {
    return errors;
  }

  if (!subject.trim()) {
    errors.push(`Commit ${shortSha} has an empty subject line.`);
    return errors;
  }

  if (subject.length > 72) {
    errors.push(
      `Commit ${shortSha} subject exceeds 72 characters (${subject.length}): "${subject}".`,
    );
  }

  if (subject.endsWith('.')) {
    errors.push(`Commit ${shortSha} subject must not end with a trailing period: "${subject}".`);
  }

  if (!commit.body.trim()) {
    errors.push(
      `Commit ${shortSha} ("${subject}") is missing a commit body explaining what changed and why.`,
    );
  }

  return errors;
}

/**
 * Ensures no generated or local scratch artifacts are tracked in the PR.
 * @param {string[]} addedOrModifiedFiles
 */
export function validateChangedFiles(addedOrModifiedFiles) {
  const errors = [];
  for (const rawFile of addedOrModifiedFiles) {
    const file = rawFile.replace(/\\/g, '/');
    if (FORBIDDEN_PATH_PATTERNS.some((re) => re.test(file))) {
      errors.push(
        `Tracked generated/local artifact '${file}' is forbidden by .agents/rules/git.md.`,
      );
    }
  }
  return errors;
}

/**
 * Compares two SemVer strings (`MAJOR.MINOR.PATCH`). Returns > 0 if `a > b`.
 * @param {string} a
 * @param {string} b
 */
function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return NaN;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Validates that `package-lock.json` top-level and root package versions match `expectedVersion`.
 * @param {{ version?: string, packages?: Record<string, { version?: string }> } | null | undefined} headLockJson
 * @param {string} expectedVersion
 * @param {string[]} errors
 */
function validateLockfileVersion(headLockJson, expectedVersion, errors) {
  if (!headLockJson) return;
  if (headLockJson.version !== expectedVersion) {
    errors.push(
      `package-lock.json version ('${headLockJson.version ?? 'missing'}') must match package.json version '${expectedVersion}'.`,
    );
  }
  const rootPkgVer = headLockJson.packages?.['']?.version;
  if (rootPkgVer !== undefined && rootPkgVer !== expectedVersion) {
    errors.push(
      `package-lock.json packages[""].version ('${rootPkgVer}') must match package.json version '${expectedVersion}'.`,
    );
  }
}

/**
 * Validates `package.json` / `package-lock.json` versions on PRs targeting `master`.
 * @param {{
 *   baseRef: string,
 *   headRef: string,
 *   headPackageJson?: { version?: string } | null,
 *   headLockJson?: { version?: string, packages?: Record<string, { version?: string }> } | null,
 *   basePackageJson?: { version?: string } | null,
 * }} input
 */
export function validateReleaseVersion({
  baseRef,
  headRef,
  headPackageJson,
  headLockJson,
  basePackageJson,
}) {
  const errors = [];
  if (baseRef !== 'master') return errors;

  const head = classifyBranch(headRef);
  const pkgVersion = headPackageJson?.version;
  const baseVer = basePackageJson?.version;

  if (head.kind === 'release') {
    const pkgMatch = pkgVersion ? SEMVER_RE.exec(pkgVersion) : null;
    if (!pkgMatch) {
      errors.push(
        `Release branch '${headRef}' requires a valid SemVer version (${head.line}.<PATCH>) in package.json (found '${pkgVersion ?? 'missing'}').`,
      );
      return errors;
    }

    const pkgLine = `${pkgMatch[1]}.${pkgMatch[2]}`;
    if (pkgLine !== head.line) {
      errors.push(
        `Release branch '${headRef}' requires package.json version matching '${head.line}.*' (found '${pkgVersion}').`,
      );
    }

    if (baseVer && SEMVER_RE.test(baseVer)) {
      const cmp = compareSemver(pkgVersion, baseVer);
      if (!(cmp > 0)) {
        errors.push(
          `Release '${headRef}' into master must bump package.json version above master's '${baseVer}' (found '${pkgVersion}').`,
        );
      }
    }

    validateLockfileVersion(headLockJson, pkgVersion, errors);
    return errors;
  }

  if (head.kind === 'topic' && head.type === 'hotfix') {
    if (!pkgVersion || !SEMVER_RE.test(pkgVersion)) {
      errors.push(`Hotfix requires a valid SemVer version in package.json (found '${pkgVersion ?? 'missing'}').`);
    } else {
      if (baseVer && SEMVER_RE.test(baseVer)) {
        const cmp = compareSemver(pkgVersion, baseVer);
        if (!(cmp > 0)) {
          errors.push(
            `Hotfix into master must bump package.json version above '${baseVer}' (found '${pkgVersion}').`,
          );
        }
      }
      validateLockfileVersion(headLockJson, pkgVersion, errors);
    }
  }

  return errors;
}

/**
 * Returns true if any changed file requires code verification (typecheck/tests/build).
 * Pure docs/rules PRs and zero-diff back-merge PRs return false per `.agents/rules/git.md`.
 * @param {string[]} changedFiles
 */
export function needsCodeVerification(changedFiles) {
  if (changedFiles.length === 0) return false;
  return changedFiles.some((rawFile) => {
    const file = rawFile.replace(/\\/g, '/');
    return !DOCS_ONLY_PATTERNS.some((re) => re.test(file));
  });
}

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function readJsonAtRef(ref, filePath) {
  try {
    const raw = git('show', `${ref}:${filePath}`);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readCommits(baseSha, headSha) {
  const RECORD_SEP = '\x1e';
  const FIELD_SEP = '\x1f';
  const raw = git(
    'log',
    `--format=${RECORD_SEP}%H${FIELD_SEP}%P${FIELD_SEP}%s${FIELD_SEP}%b`,
    `${baseSha}..${headSha}`,
  );
  if (!raw.trim()) return [];
  return raw
    .split(RECORD_SEP)
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [sha = '', parentStr = '', subject = '', body = ''] = entry.split(FIELD_SEP);
      return {
        sha: sha.trim(),
        parents: parentStr.trim() ? parentStr.trim().split(/\s+/) : [],
        subject: subject.replace(/\r?\n$/, ''),
        body: body.trim(),
      };
    });
}

function readChangedFiles(baseSha, headSha, diffFilter) {
  const args = ['diff', '--name-only'];
  if (diffFilter) args.push(`--diff-filter=${diffFilter}`);
  args.push(`${baseSha}...${headSha}`);
  const out = git(...args);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function main() {
  const baseSha = process.env.PR_BASE_SHA || '';
  const headSha = process.env.PR_HEAD_SHA || '';
  const baseRef = process.env.PR_BASE_REF || '';
  const headRef = process.env.PR_HEAD_REF || '';

  if (process.argv.includes('--check-code-changes')) {
    if (!baseSha || !headSha) {
      console.log('code_changed=true');
      return;
    }
    const allChanged = readChangedFiles(baseSha, headSha);
    const codeChanged = needsCodeVerification(allChanged);
    console.log(`code_changed=${codeChanged ? 'true' : 'false'}`);
    return;
  }

  if (!baseRef || !headRef || !baseSha || !headSha) {
    console.error('Missing required environment variables: PR_BASE_REF, PR_HEAD_REF, PR_BASE_SHA, PR_HEAD_SHA.');
    process.exit(1);
  }

  const errors = [];
  const notices = [];

  const flow = validatePromotionFlow(baseRef, headRef);
  errors.push(...flow.errors);
  notices.push(...flow.notices);

  const commits = readCommits(baseSha, headSha);
  for (const commit of commits) {
    errors.push(...validateCommitMessage(commit));
  }

  const addedOrModified = readChangedFiles(baseSha, headSha, 'ACMR');
  errors.push(...validateChangedFiles(addedOrModified));

  errors.push(
    ...validateReleaseVersion({
      baseRef,
      headRef,
      headPackageJson: readJsonAtRef(headSha, 'package.json'),
      headLockJson: readJsonAtRef(headSha, 'package-lock.json'),
      basePackageJson: readJsonAtRef(baseSha, 'package.json'),
    }),
  );

  for (const notice of notices) {
    console.log(`::notice::${notice}`);
  }

  if (errors.length > 0) {
    console.error('Git policy check failed (.agents/rules/git.md):');
    for (const err of errors) {
      console.error(`::error::${err}`);
    }
    process.exit(1);
  }

  console.log(
    `Git policy check passed for ${headRef} -> ${baseRef} (${commits.length} commit(s), ${addedOrModified.length} added/modified file(s)).`,
  );
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main();
}
