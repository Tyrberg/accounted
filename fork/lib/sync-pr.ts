/**
 * The sync-PR step of the weekly run: build the sync branch, prove it, push it
 * to our fork, and make sure one PR for it is open.
 *
 * The branch is built in a scratch worktree outside the checkout, so the
 * checkout's HEAD and every branch the human works on stay untouched. Each run
 * starts from the branch's own tip on origin when there is one, so a fix that
 * someone pushed to the branch after a red week is kept, and the routine only
 * ever adds commits: our main is merged in, then upstream, both with `--no-ff`.
 * Only when the branch does not exist yet is it started from our main.
 *
 * The push is a plain fast-forward. It never forces, so a remote tip that
 * moved while this run was building is refused rather than overwritten.
 *
 * The PR is opened or refreshed only when every gate passed IN THAT BRANCH: a
 * red sync is never pushed, so the PR that a merge sweep may later pick up is
 * always one that was green. A red run still reports the open PR, if there is
 * one, at whatever tip it has; it never edits it. Merging the PR is not done
 * here. It is a separate decision, and this routine has no way to make it.
 */

import { formatCommand, PLUMBING_TIMEOUT_MS, type CommandResult, type Runner } from './exec'
import { GATES, runGates, SYNC_BRANCH_GATES, tail, type FsProbe, type GateResult } from './gates'
import {
  readRemoteUrl,
  remoteMatchesRepo,
  runGit,
  SYNC_BASE,
  SYNC_BRANCH,
  SYNC_REMOTE,
} from './git'

/** Our fork. The sync PR is opened here and nowhere else. */
export const FORK_REPO = 'Tyrberg/accounted'
/** The PR's base branch in the fork. */
export const FORK_BASE_BRANCH = 'main'
/** The gate name of the migration upgrade step, as it appears in the report. */
export const MIGRATION_GATE_ID = 'migrations upgrade (new to this branch, on the scratch copy)'
/** Where the scratch copy's migration bookkeeping lives. */
const MIGRATION_LEDGER = 'supabase_migrations.schema_migrations'
const MIGRATION_DIR = 'supabase/migrations/'

/**
 * The only `gh` invocations the sync-PR step may make: list the open sync PR,
 * create it, or edit it. Pinned to FORK_REPO, the sync branch and the base, so
 * a `gh` call can never reach upstream or another branch.
 */
export function isAllowedGhInvocation(args: readonly string[]): boolean {
  if (args[0] === 'pr' && args[1] === 'list') {
    return (
      args.length === 12 &&
      args[2] === '--repo' &&
      args[3] === FORK_REPO &&
      args[4] === '--head' &&
      args[5] === SYNC_BRANCH &&
      args[6] === '--base' &&
      args[7] === FORK_BASE_BRANCH &&
      args[8] === '--state' &&
      args[9] === 'open' &&
      args[10] === '--json' &&
      args[11] === 'url'
    )
  }
  if (args[0] === 'pr' && args[1] === 'create') {
    return (
      args.length === 12 &&
      args[2] === '--repo' &&
      args[3] === FORK_REPO &&
      args[4] === '--base' &&
      args[5] === FORK_BASE_BRANCH &&
      args[6] === '--head' &&
      args[7] === SYNC_BRANCH &&
      args[8] === '--title' &&
      args[10] === '--body'
    )
  }
  if (args[0] === 'pr' && args[1] === 'edit') {
    return (
      args.length === 9 &&
      args[3] === '--repo' &&
      args[4] === FORK_REPO &&
      args[5] === '--title' &&
      args[7] === '--body'
    )
  }
  return false
}

export function runGh(runner: Runner, cwd: string, args: readonly string[]): CommandResult {
  if (!isAllowedGhInvocation(args)) {
    throw new Error(`refusing to run "${formatCommand('gh', args)}": not on the sync-PR allowlist`)
  }
  return runner('gh', args, { cwd, timeoutMs: PLUMBING_TIMEOUT_MS })
}

export interface SyncBranchOptions {
  /** The checkout the routine runs in. Its remotes and git dir are used. */
  root: string
  /** Scratch worktree location. Must be outside `root`. */
  scratchDir: string
  runner: Runner
  fs: FsProbe
  resolve: (base: string, relative: string) => string
  env: Record<string, string | undefined>
  /** The upstream ref already fetched by the run, e.g. "upstream/main". */
  upstreamRef: string
  upstreamSha: string
}

export interface SyncBranchResult {
  /**
   * The sync PR's URL when one is open after this run, otherwise null. After a
   * red run this is the PR that is open at whatever tip it has, which may be
   * older than the upstream tip this run read.
   */
  prUrl: string | null
  /**
   * Reasons this run is red that are not gate results: the fetch failed, the
   * merge conflicted, the install failed, the push or the PR call failed.
   * Gate results come back in `gates`, so the caller classifies them like any
   * other gate.
   */
  problems: string[]
  /** The gates that ran in the sync branch. Empty when the branch was never built. */
  gates: GateResult[]
}

function prBody(upstreamSha: string): string {
  return [
    `Automated weekly sync of the fork with upstream (erp-mafia/accounted at ${upstreamSha}).`,
    '',
    'Built by `fork/cli.ts sync --sync-pr`: upstream is merged into the sync branch with `--no-ff`,',
    'and every gate passed in this branch. The migrations that are new to this branch were applied',
    'to a scratch copy of the production database, and the pg-real suite ran against that copy.',
    'Only green branches are pushed.',
    '',
    'Not checked by this PR: the VAT, income statement and balance sheet comparison for closed periods.',
    '',
    'This PR is not merged by the routine. Merging is a separate decision.',
  ].join('\n')
}

/** Open PR URL for the sync branch, or null when there is none. */
export function findOpenSyncPr(runner: Runner, root: string): { url: string | null; problem?: string } {
  const listed = runGh(runner, root, [
    'pr',
    'list',
    '--repo',
    FORK_REPO,
    '--head',
    SYNC_BRANCH,
    '--base',
    FORK_BASE_BRANCH,
    '--state',
    'open',
    '--json',
    'url',
  ])
  if (listed.code !== 0) return { url: null, problem: `gh pr list failed: ${tail(listed)}` }
  try {
    const parsed = JSON.parse(listed.stdout) as unknown
    if (Array.isArray(parsed) && parsed.length > 0) {
      const first = parsed[0] as { url?: unknown }
      if (typeof first.url === 'string') return { url: first.url }
    }
    return { url: null }
  } catch {
    return { url: null, problem: 'gh pr list returned output that is not JSON' }
  }
}

/**
 * The sync branch's tip on origin, or null when the branch does not exist yet.
 * Read after the fetch, so the sha is one this run can build on.
 */
function readRemoteSyncTip(runner: Runner, root: string): { sha: string | null; problem?: string } {
  const listed = runGit(runner, root, ['ls-remote', SYNC_REMOTE, `refs/heads/${SYNC_BRANCH}`])
  if (listed.code !== 0) return { sha: null, problem: `git ls-remote ${SYNC_REMOTE} failed: ${tail(listed)}` }
  const sha = listed.stdout.trim().split(/\s+/)[0] ?? ''
  if (sha === '') return { sha: null }
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return { sha: null, problem: `git ls-remote ${SYNC_REMOTE} returned an unreadable sha for ${SYNC_BRANCH}` }
  }
  return { sha }
}

interface PendingMigration {
  version: string
  name: string
  path: string
}

/**
 * The migrations in the sync branch's tree, in apply order. Only the direct
 * children of supabase/migrations are migrations: the __tests__ folder is not.
 * A file that is a migration but does not follow `<version>_<name>.sql` is an
 * error, because it could not be recorded in the migration ledger.
 */
export function parseMigrationList(lsTree: string): { migrations: PendingMigration[]; problem?: string } {
  const migrations: PendingMigration[] = []
  for (const line of lsTree.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (!line.startsWith(MIGRATION_DIR) || line.slice(MIGRATION_DIR.length).includes('/')) continue
    if (!line.endsWith('.sql')) continue
    const match = /^(\d+)_([a-z0-9_]+)\.sql$/.exec(line.slice(MIGRATION_DIR.length))
    if (match === null) {
      return { migrations: [], problem: `migration file ${line} does not follow <version>_<name>.sql` }
    }
    migrations.push({ version: match[1], name: match[2], path: line })
  }
  migrations.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
  return { migrations }
}

/**
 * The migration upgrade step: apply, to the scratch copy of production, every
 * migration in the sync branch that the copy's ledger does not record yet, in
 * version order, each with ON_ERROR_STOP, and record it. This is the upgrade
 * test: it runs the new migrations against real existing data, the way the
 * deploy does. A fresh-database replay is what pg-real covers, and the report
 * comparison for closed periods is not done here (see fork/README.md, section 10).
 *
 * The copy keeps what was applied, so next week only newer migrations run. A
 * failure part-way leaves the copy partly migrated; the gate says so, and the
 * copy has to be re-provisioned before the next run can be trusted.
 *
 * The URL is passed as psql's connection argument, as the CI workflow does,
 * because psql reads no URL from the environment. It is never logged by this
 * step, and a missing URL skips the step rather than falling back to anything.
 */
export function runMigrationUpgrade(options: {
  runner: Runner
  scratchDir: string
  scratchDatabaseUrl: string | undefined
}): GateResult {
  const { runner, scratchDir } = options
  const tree = 'sync branch' as const
  const url = options.scratchDatabaseUrl?.trim() ?? ''
  if (url === '') {
    return {
      gate: MIGRATION_GATE_ID,
      tree,
      status: 'skipped',
      detail: `not run in the ${tree}: FORK_SYNC_SCRATCH_DATABASE_URL is not set, so there is no scratch copy of the production database to migrate`,
    }
  }
  const fail = (detail: string): GateResult => ({ gate: MIGRATION_GATE_ID, tree, status: 'fail', detail })

  const listed = runGit(runner, scratchDir, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'supabase/migrations'])
  if (listed.code !== 0) return fail(`could not list supabase/migrations in the ${tree}: ${tail(listed)}`)
  const parsed = parseMigrationList(listed.stdout)
  if (parsed.problem !== undefined) return fail(parsed.problem)

  const ledger = runner(
    'psql',
    [url, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', `select version from ${MIGRATION_LEDGER}`],
    { cwd: scratchDir, timeoutMs: PLUMBING_TIMEOUT_MS },
  )
  if (ledger.code !== 0) {
    return fail(`could not read ${MIGRATION_LEDGER} on the scratch copy: ${tail(ledger)}`)
  }
  const applied = new Set(ledger.stdout.split('\n').map((v) => v.trim()).filter(Boolean))
  const pending = parsed.migrations.filter((m) => !applied.has(m.version))

  for (const migration of pending) {
    const ran = runner(
      'psql',
      [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', migration.path],
      { cwd: scratchDir, timeoutMs: PLUMBING_TIMEOUT_MS },
    )
    if (ran.code !== 0) {
      return fail(
        `${migration.path} failed on the scratch copy (exit ${ran.code}): ${tail(ran)}. The copy is now partly migrated and must be re-provisioned before the next run`,
      )
    }
    const recorded = runner(
      'psql',
      [
        url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c',
        `insert into ${MIGRATION_LEDGER} (version, name) values ('${migration.version}', '${migration.name}')`,
      ],
      { cwd: scratchDir, timeoutMs: PLUMBING_TIMEOUT_MS },
    )
    if (recorded.code !== 0) {
      return fail(`${migration.path} applied, but recording it in ${MIGRATION_LEDGER} failed: ${tail(recorded)}`)
    }
  }

  const versions = pending.map((m) => m.version).join(', ')
  return {
    gate: MIGRATION_GATE_ID,
    tree,
    status: 'pass',
    detail:
      pending.length === 0
        ? `green in the ${tree}: the scratch copy already records all ${parsed.migrations.length} migration(s) of this branch`
        : `green in the ${tree}: applied ${pending.length} new migration(s) to the scratch copy (${versions})`,
  }
}

/** Merge `ref` into the sync branch in the scratch worktree, or record why not. */
function mergeIntoSyncBranch(runner: Runner, scratchDir: string, ref: string, problems: string[]): boolean {
  const merged = runGit(runner, scratchDir, ['merge', '--no-ff', '--no-edit', ref])
  if (merged.code === 0) return true
  const unmerged = runGit(runner, scratchDir, ['diff', '--name-only', '--diff-filter=U'])
    .stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  runGit(runner, scratchDir, ['merge', '--abort'])
  problems.push(
    unmerged.length > 0
      ? `merging ${ref} conflicts in ${unmerged.length} file(s): ${unmerged.join(', ')}`
      : `merging ${ref} failed: ${tail(merged)}`,
  )
  return false
}

function buildAndPush(
  options: SyncBranchOptions,
  remoteTip: string | null,
  problems: string[],
): { gates: GateResult[]; pushed: boolean } {
  const { scratchDir, runner, upstreamRef } = options

  // Our main first, so fixes merged to main since the branch was last built
  // reach the PR. A fresh branch starts from main, so there is nothing to merge.
  if (remoteTip !== null && !mergeIntoSyncBranch(runner, scratchDir, SYNC_BASE, problems)) {
    return { gates: [], pushed: false }
  }
  if (!mergeIntoSyncBranch(runner, scratchDir, upstreamRef, problems)) {
    return { gates: [], pushed: false }
  }

  const install = runner('npm', ['ci'], { cwd: scratchDir, timeoutMs: PLUMBING_TIMEOUT_MS })
  if (install.code !== 0) {
    problems.push(`${formatCommand('npm', ['ci'])} failed in the sync branch: ${tail(install)}`)
    return { gates: [], pushed: false }
  }

  const migration = runMigrationUpgrade({
    runner,
    scratchDir,
    scratchDatabaseUrl: options.env.FORK_SYNC_SCRATCH_DATABASE_URL,
  })
  // A pg-real run against a copy that failed to migrate would prove nothing
  // about this branch, so it is not run, and the skip says why.
  const migrationFailed = migration.status === 'fail'
  const gates: GateResult[] = [migration]
  gates.push(
    ...runGates({
      runner,
      fs: options.fs,
      cwd: scratchDir,
      tree: 'sync branch',
      resolve: options.resolve,
      gates: migrationFailed ? GATES : SYNC_BRANCH_GATES,
      env: options.env,
    }),
  )
  if (migrationFailed) {
    gates.push({
      gate: 'npm run test:pg',
      tree: 'sync branch',
      status: 'skipped',
      detail: "not run in the sync branch: the migration upgrade failed, so the scratch copy is not at this branch's schema",
    })
  }
  if (gates.some((gate) => gate.status !== 'pass')) {
    return { gates, pushed: false }
  }

  // A plain fast-forward. The branch was built on its own remote tip, so a
  // rejection means the remote moved while this run was building, and the run
  // is red rather than a silent overwrite.
  const pushed = runGit(runner, scratchDir, ['push', SYNC_REMOTE, SYNC_BRANCH])
  if (pushed.code !== 0) {
    problems.push(`push of ${SYNC_BRANCH} to ${SYNC_REMOTE} failed: ${tail(pushed)}`)
    return { gates, pushed: false }
  }
  return { gates, pushed: true }
}

/** Fetch, build, prove and push. Returns the PR only when this run opened or refreshed it. */
function publish(options: SyncBranchOptions, problems: string[]): { prUrl: string | null; gates: GateResult[] } {
  const { root, scratchDir, runner } = options

  const fetched = runGit(runner, root, ['fetch', '--no-tags', SYNC_REMOTE])
  if (fetched.code !== 0) {
    problems.push(`git fetch ${SYNC_REMOTE} failed: ${tail(fetched)}`)
    return { prUrl: null, gates: [] }
  }

  const tip = readRemoteSyncTip(runner, root)
  if (tip.problem !== undefined) {
    problems.push(tip.problem)
    return { prUrl: null, gates: [] }
  }

  // A worktree left behind by a crashed run would make `worktree add` fail on
  // "already exists". Removing a path that is not a worktree fails harmlessly.
  runGit(runner, root, ['worktree', 'remove', '--force', scratchDir])

  const base = tip.sha ?? SYNC_BASE
  const added = runGit(runner, root, ['worktree', 'add', '-B', SYNC_BRANCH, scratchDir, base])
  if (added.code !== 0) {
    problems.push(`could not create the sync branch at ${base}: ${tail(added)}`)
    return { prUrl: null, gates: [] }
  }

  let built: { gates: GateResult[]; pushed: boolean }
  try {
    built = buildAndPush(options, tip.sha, problems)
  } finally {
    // Always removed: a leaked worktree breaks the next run on "already exists".
    runGit(runner, root, ['worktree', 'remove', '--force', scratchDir])
  }

  if (!built.pushed) return { prUrl: null, gates: built.gates }

  const existing = findOpenSyncPr(runner, root)
  if (existing.problem !== undefined) {
    problems.push(existing.problem)
    return { prUrl: null, gates: built.gates }
  }

  const title = `Sync fork with upstream ${options.upstreamSha.slice(0, 7)}`
  const body = prBody(options.upstreamSha)
  if (existing.url !== null) {
    const edited = runGh(runner, root, ['pr', 'edit', existing.url, '--repo', FORK_REPO, '--title', title, '--body', body])
    if (edited.code !== 0) {
      problems.push(`gh pr edit failed: ${tail(edited)}`)
      return { prUrl: null, gates: built.gates }
    }
    return { prUrl: existing.url, gates: built.gates }
  }

  const created = runGh(runner, root, [
    'pr',
    'create',
    '--repo',
    FORK_REPO,
    '--base',
    FORK_BASE_BRANCH,
    '--head',
    SYNC_BRANCH,
    '--title',
    title,
    '--body',
    body,
  ])
  const url = created.stdout.trim().split('\n').filter(Boolean).pop() ?? ''
  if (created.code !== 0 || url === '') {
    problems.push(`gh pr create failed: ${tail(created)}`)
    return { prUrl: null, gates: built.gates }
  }
  return { prUrl: url, gates: built.gates }
}

/**
 * Build, prove and publish the sync branch. Never throws for an ordinary
 * failure: every failure is a problem line, and the scratch worktree is removed
 * on every path.
 *
 * `prUrl` is the sync PR open after the run. When this run did not open or
 * refresh it, the open PR is looked up, so a red week still shows the PR that
 * is waiting at an older tip. The two refusals below touch nothing, so they
 * look up nothing either.
 */
export function runSyncBranch(options: SyncBranchOptions): SyncBranchResult {
  const { root, scratchDir, runner } = options

  if (scratchDir.startsWith(`${root}/`) || scratchDir === root) {
    return { prUrl: null, problems: [`refusing to build the sync branch inside the checkout (${scratchDir})`], gates: [] }
  }

  // The remote's name is not its identity: a repointed "origin" would receive a
  // push. The URL must name our fork before anything is pushed.
  const remoteUrl = readRemoteUrl(runner, root, SYNC_REMOTE)
  if (remoteUrl === null || !remoteMatchesRepo(remoteUrl, FORK_REPO)) {
    return {
      prUrl: null,
      problems: [`the "${SYNC_REMOTE}" remote is not ${FORK_REPO}, so the sync branch was not built or pushed`],
      gates: [],
    }
  }

  const problems: string[] = []
  const published = publish(options, problems)
  if (published.prUrl !== null) return { prUrl: published.prUrl, problems, gates: published.gates }

  const open = findOpenSyncPr(runner, root)
  if (open.problem !== undefined) problems.push(open.problem)
  return { prUrl: open.url, problems, gates: published.gates }
}
