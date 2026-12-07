import { describe, it, expect } from 'vitest'

import type { CommandResult, Runner, RunOptions } from '../lib/exec'
import { isAllowedGhInvocation, parseMigrationList, runMigrationUpgrade, runSyncBranch, type SyncBranchOptions } from '../lib/sync-pr'

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
const fail = (stderr: string, code = 1): CommandResult => ({ code, stdout: '', stderr })

const SCRATCH = '/tmp/sync-branch'
const SCRATCH_DB = 'postgres://scratch.example.com/copy'
const LIST_KEY =
  'gh pr list --repo Tyrberg/accounted --head fork-sync/upstream --base main --state open --json url'

interface Recorded {
  command: string
  args: string[]
  options: RunOptions
  key: string
}

/**
 * A runner that records every command with its options. `respond` decides the
 * answer; anything it does not claim succeeds with no output.
 */
function recorder(respond: (key: string) => CommandResult | undefined = () => undefined) {
  const calls: Recorded[] = []
  const runner: Runner = (command, args, options) => {
    const key = [command, ...args].join(' ')
    calls.push({ command, args: [...args], options, key })
    return respond(key) ?? ok()
  }
  return { runner, calls, keys: () => calls.map((c) => c.key) }
}

const HEALTHY_RESPONSES = (key: string): CommandResult | undefined => {
  if (key === 'git remote get-url origin') return ok('https://github.com/Tyrberg/accounted.git\n')
  if (key === LIST_KEY) return ok('[]\n')
  if (key.startsWith('gh pr create ')) return ok('https://github.com/Tyrberg/accounted/pull/42\n')
  return undefined
}

function options(overrides: Partial<SyncBranchOptions> & { runner: Runner }): SyncBranchOptions {
  const present = new Set([
    `${SCRATCH}/node_modules/vitest`,
    `${SCRATCH}/node_modules/eslint`,
    `${SCRATCH}/node_modules/typescript`,
  ])
  return {
    root: '/repo',
    scratchDir: SCRATCH,
    fs: { exists: (path) => present.has(path) },
    resolve: (base, relative) => `${base}/${relative}`,
    env: { FORK_SYNC_SCRATCH_DATABASE_URL: SCRATCH_DB },
    upstreamRef: 'upstream/main',
    upstreamSha: 'abcdef1234567890',
    ...overrides,
  }
}

describe('the gh allowlist of the sync-PR step', () => {
  it('permits exactly the list, create and edit shapes pinned to the fork, the sync branch and main', () => {
    expect(
      isAllowedGhInvocation([
        'pr', 'list', '--repo', 'Tyrberg/accounted', '--head', 'fork-sync/upstream',
        '--base', 'main', '--state', 'open', '--json', 'url',
      ]),
    ).toBe(true)
    expect(
      isAllowedGhInvocation([
        'pr', 'create', '--repo', 'Tyrberg/accounted', '--base', 'main', '--head', 'fork-sync/upstream',
        '--title', 'T', '--body', 'B',
      ]),
    ).toBe(true)
    expect(
      isAllowedGhInvocation([
        'pr', 'edit', 'https://github.com/Tyrberg/accounted/pull/42', '--repo', 'Tyrberg/accounted',
        '--title', 'T', '--body', 'B',
      ]),
    ).toBe(true)
  })

  it('refuses upstream, other branches, merges and anything else', () => {
    expect(
      isAllowedGhInvocation([
        'pr', 'create', '--repo', 'erp-mafia/accounted', '--base', 'main', '--head', 'fork-sync/upstream',
        '--title', 'T', '--body', 'B',
      ]),
    ).toBe(false)
    expect(
      isAllowedGhInvocation([
        'pr', 'create', '--repo', 'Tyrberg/accounted', '--base', 'main', '--head', 'main',
        '--title', 'T', '--body', 'B',
      ]),
    ).toBe(false)
    expect(isAllowedGhInvocation(['pr', 'merge', '42', '--repo', 'Tyrberg/accounted'])).toBe(false)
    expect(isAllowedGhInvocation(['api', '/repos/Tyrberg/accounted'])).toBe(false)
  })
})

describe('runSyncBranch', () => {
  it('builds the branch, proves it, pushes it and opens the PR, in that order, and removes its worktree', () => {
    const { runner, keys, calls } = recorder(HEALTHY_RESPONSES)

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/42')
    expect(result.problems).toEqual([])
    expect(result.gates.map((g) => `${g.gate}:${g.status}`)).toEqual([
      'migrations upgrade (new to this branch, on the scratch copy):pass',
      'npm test:pass',
      'npm run check:lint:pass',
      'npm run check:guards:pass',
      'npm run test:pg:pass',
    ])

    const k = keys()
    const at = (key: string) => k.indexOf(key)
    expect(at('git worktree add -B fork-sync/upstream /tmp/sync-branch origin/main')).toBeGreaterThan(-1)
    expect(at('git merge --no-ff --no-edit upstream/main')).toBeGreaterThan(at('git worktree add -B fork-sync/upstream /tmp/sync-branch origin/main'))
    expect(at('npm test')).toBeGreaterThan(at('git merge --no-ff --no-edit upstream/main'))
    expect(at('git push origin fork-sync/upstream')).toBeGreaterThan(at('npm run test:pg'))
    expect(k.some((key) => key.startsWith('gh pr create --repo Tyrberg/accounted --base main --head fork-sync/upstream'))).toBe(true)
    // The worktree is removed in the finally block, after the push and before the PR calls.
    const removed = k.lastIndexOf(`git worktree remove --force ${SCRATCH}`)
    expect(removed).toBeGreaterThan(at('git push origin fork-sync/upstream'))
    expect(removed).toBeLessThan(at(LIST_KEY))

    const pg = calls.find((c) => c.key === 'npm run test:pg')
    expect(pg?.options.env).toEqual({ DATABASE_URL: SCRATCH_DB })
  })

  it('never forces the push, so the lease is not needed and no force flag is ever issued', () => {
    const { runner, keys } = recorder(HEALTHY_RESPONSES)

    runSyncBranch(options({ runner }))

    expect(keys().some((k) => k.startsWith('git push') && k.includes('--force'))).toBe(false)
    expect(keys()).toContain('git push origin fork-sync/upstream')
  })

  it('builds on the remote sync branch when it exists: our main is merged in, then upstream, and the push is a fast-forward', () => {
    const tip = '0123456789abcdef0123456789abcdef01234567'
    const { runner, keys } = recorder((key) =>
      key === 'git ls-remote origin refs/heads/fork-sync/upstream'
        ? ok(`${tip}	refs/heads/fork-sync/upstream
`)
        : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/42')
    const k = keys()
    expect(k).toContain(`git worktree add -B fork-sync/upstream ${SCRATCH} ${tip}`)
    expect(k).not.toContain(`git worktree add -B fork-sync/upstream ${SCRATCH} origin/main`)
    expect(k.indexOf('git merge --no-ff --no-edit origin/main')).toBeGreaterThan(-1)
    expect(k.indexOf('git merge --no-ff --no-edit origin/main')).toBeLessThan(k.indexOf('git merge --no-ff --no-edit upstream/main'))
    expect(k).toContain('git push origin fork-sync/upstream')
  })

  it('reports a conflict between our main and the remote sync branch, and pushes nothing', () => {
    const tip = '0123456789abcdef0123456789abcdef01234567'
    const { runner, keys } = recorder((key) => {
      if (key === 'git ls-remote origin refs/heads/fork-sync/upstream') return ok(`${tip}	refs/heads/fork-sync/upstream
`)
      if (key === 'git merge --no-ff --no-edit origin/main') return fail('CONFLICT (content)')
      if (key === 'git diff --name-only --diff-filter=U') return ok('extensions/general/x/index.ts\n')
      return HEALTHY_RESPONSES(key)
    })

    const result = runSyncBranch(options({ runner }))

    expect(result.problems).toEqual(['merging origin/main conflicts in 1 file(s): extensions/general/x/index.ts'])
    expect(keys()).not.toContain('npm ci')
    expect(keys().some((key) => key.startsWith('git push'))).toBe(false)
  })

  it('refuses to push a branch whose gate is red, and never creates or edits the PR', () => {
    const { runner, keys } = recorder((key) =>
      key === 'npm run check:lint' ? fail('lint: 3 errors') : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBeNull()
    expect(result.problems).toEqual([])
    expect(result.gates.find((g) => g.gate === 'npm run check:lint')?.status).toBe('fail')
    expect(keys()).not.toContain('git push origin fork-sync/upstream')
    expect(keys().some((k) => k.startsWith('gh pr create') || k.startsWith('gh pr edit'))).toBe(false)
  })

  it('reports the sync PR that is already open when a red run pushes nothing, at whatever tip it has', () => {
    const { runner, keys } = recorder((key) =>
      key === 'npm run check:lint'
        ? fail('lint: 3 errors')
        : key === LIST_KEY
          ? ok('[{"url":"https://github.com/Tyrberg/accounted/pull/41"}]')
          : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/41')
    expect(keys().some((k) => k.startsWith('gh pr create') || k.startsWith('gh pr edit'))).toBe(false)
  })

  it('reports the open PR after a red run whose push was refused', () => {
    const { runner } = recorder((key) =>
      key.startsWith('git push')
        ? fail('rejected (non-fast-forward)')
        : key === LIST_KEY
          ? ok('[{"url":"https://github.com/Tyrberg/accounted/pull/41"}]')
          : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/41')
    expect(result.problems[0]).toContain('push of fork-sync/upstream to origin failed')
  })

  it('applies only the migrations the scratch copy does not record, in version order, and records each one', () => {
    const { runner, calls, keys } = recorder((key) => {
      if (key === 'git ls-tree -r --name-only HEAD -- supabase/migrations') {
        return ok([
          'supabase/migrations/20260903000000_b.sql',
          'supabase/migrations/20260901000000_a.sql',
          'supabase/migrations/20260905000000_c.sql',
          'supabase/migrations/__tests__/x.pg.test.ts',
        ].join('\n'))
      }
      if (key.includes('select version from supabase_migrations.schema_migrations')) return ok('20260901000000\n')
      return HEALTHY_RESPONSES(key)
    })

    const result = runSyncBranch(options({ runner }))

    const applied = keys().filter((k) => k.startsWith('psql ') && k.includes(' -f '))
    expect(applied).toEqual([
      `psql ${SCRATCH_DB} -X -q -v ON_ERROR_STOP=1 -f supabase/migrations/20260903000000_b.sql`,
      `psql ${SCRATCH_DB} -X -q -v ON_ERROR_STOP=1 -f supabase/migrations/20260905000000_c.sql`,
    ])
    expect(keys().some((k) => k.includes("insert into supabase_migrations.schema_migrations (version, name) values ('20260903000000', 'b')"))).toBe(true)
    expect(calls.filter((c) => c.command === 'psql').every((c) => c.options.cwd === SCRATCH)).toBe(true)
    expect(result.gates[0]).toMatchObject({ status: 'pass' })
    expect(result.gates[0].detail).toContain('applied 2 new migration(s)')
    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/42')
  })

  it('blocks the pg-real suite and the push when a new migration fails on the scratch copy', () => {
    const { runner, keys } = recorder((key) => {
      if (key === 'git ls-tree -r --name-only HEAD -- supabase/migrations') {
        return ok('supabase/migrations/20260901000000_a.sql\n')
      }
      if (key.includes('select version from supabase_migrations.schema_migrations')) return ok('')
      if (key.includes(' -f supabase/migrations/20260901000000_a.sql')) return fail('ERROR: column "x" does not exist')
      return HEALTHY_RESPONSES(key)
    })

    const result = runSyncBranch(options({ runner }))

    expect(result.gates[0].status).toBe('fail')
    expect(result.gates[0].detail).toContain('supabase/migrations/20260901000000_a.sql failed on the scratch copy')
    expect(result.gates.find((g) => g.gate === 'npm run test:pg')?.status).toBe('skipped')
    expect(keys()).not.toContain('npm run test:pg')
    expect(keys().some((k) => k.startsWith('git push'))).toBe(false)
    expect(result.prUrl).toBeNull()
  })

  it('does not run the migration upgrade against an inherited DATABASE_URL when no scratch copy is named', () => {
    const { runner, keys } = recorder(HEALTHY_RESPONSES)

    const result = runSyncBranch(options({ runner, env: {} }))

    expect(result.gates[0].status).toBe('skipped')
    expect(keys().some((k) => k.startsWith('psql'))).toBe(false)
  })

  it('treats a migration file that does not follow <version>_<name>.sql as a failure, not a silent skip', () => {
    const { runner } = recorder((key) =>
      key === 'git ls-tree -r --name-only HEAD -- supabase/migrations' ? ok('supabase/migrations/Bad-Name.sql\n') : HEALTHY_RESPONSES(key),
    )

    const result = runMigrationUpgrade({ runner, scratchDir: SCRATCH, scratchDatabaseUrl: SCRATCH_DB })

    expect(result.status).toBe('fail')
    expect(result.detail).toContain('does not follow <version>_<name>.sql')
  })

  it('parses only the direct children of supabase/migrations, in version order', () => {
    const parsed = parseMigrationList([
      'supabase/migrations/20260902000000_second.sql',
      'supabase/migrations/20260901000000_first.sql',
      'supabase/migrations/__tests__/ignored.pg.test.ts',
      'supabase/migrations/README.md',
    ].join('\n'))

    expect(parsed.problem).toBeUndefined()
    expect(parsed.migrations.map((m) => m.version)).toEqual(['20260901000000', '20260902000000'])
  })

  it('does not run the migration test against the inherited DATABASE_URL when no scratch copy is named', () => {
    const { runner, calls } = recorder(HEALTHY_RESPONSES)

    const result = runSyncBranch(options({ runner, env: {} }))

    const pg = result.gates.find((g) => g.gate === 'npm run test:pg')
    expect(pg?.status).toBe('skipped')
    expect(pg?.detail).toContain('FORK_SYNC_SCRATCH_DATABASE_URL is not set')
    expect(calls.some((c) => c.key === 'npm run test:pg')).toBe(false)
    expect(result.prUrl).toBeNull()
  })

  it('merges with --no-ff and records the conflicting files, then aborts and pushes nothing', () => {
    const { runner, keys } = recorder((key) => {
      if (key === 'git merge --no-ff --no-edit upstream/main') return fail('CONFLICT (content)')
      if (key === 'git diff --name-only --diff-filter=U') return ok('lib/a.ts\nlib/b.ts\n')
      return HEALTHY_RESPONSES(key)
    })

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBeNull()
    expect(result.problems).toEqual([
      'merging upstream/main conflicts in 2 file(s): lib/a.ts, lib/b.ts',
    ])
    expect(keys()).toContain('git merge --abort')
    expect(keys()).not.toContain('npm ci')
    expect(keys().some((k) => k.startsWith('git push'))).toBe(false)
    // The worktree is removed on this path too, before the open PR is looked up.
    const removed = keys().lastIndexOf(`git worktree remove --force ${SCRATCH}`)
    expect(removed).toBeGreaterThan(keys().indexOf('git merge --abort'))
    expect(removed).toBeLessThan(keys().indexOf(LIST_KEY))
  })

  it('reports a merge failure with no conflicting files as a plain failure', () => {
    const { runner } = recorder((key) =>
      key === 'git merge --no-ff --no-edit upstream/main' ? fail('Please tell me who you are') : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.problems[0]).toContain('merging upstream/main failed: Please tell me who you are')
  })

  it('refuses a remote that is not the fork, before fetching or pushing anything', () => {
    const { runner, keys } = recorder((key) =>
      key === 'git remote get-url origin' ? ok('https://github.com/erp-mafia/accounted.git\n') : undefined,
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBeNull()
    expect(result.problems[0]).toContain('is not Tyrberg/accounted')
    expect(keys()).toEqual(['git remote get-url origin'])
  })

  it('refuses a scratch worktree inside the checkout', () => {
    const { runner, calls } = recorder(HEALTHY_RESPONSES)

    const result = runSyncBranch(options({ runner, scratchDir: '/repo/.sync' }))

    expect(result.problems[0]).toContain('inside the checkout')
    expect(calls).toEqual([])
  })

  it('updates the open PR instead of opening a second one', () => {
    const { runner, keys } = recorder((key) =>
      key === LIST_KEY ? ok('[{"url":"https://github.com/Tyrberg/accounted/pull/41"}]') : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBe('https://github.com/Tyrberg/accounted/pull/41')
    expect(keys().some((k) => k.startsWith('gh pr create'))).toBe(false)
    expect(keys().some((k) => k.startsWith('gh pr edit https://github.com/Tyrberg/accounted/pull/41 --repo Tyrberg/accounted'))).toBe(true)
  })

  it('reports a failed push as a problem and opens no PR', () => {
    const { runner, keys } = recorder((key) =>
      key.startsWith('git push') ? fail('rejected (stale info)', 1) : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.prUrl).toBeNull()
    expect(result.problems[0]).toContain('push of fork-sync/upstream to origin failed: rejected (stale info)')
    expect(keys().some((k) => k.startsWith('gh pr create') || k.startsWith('gh pr edit'))).toBe(false)
  })

  it('reports a failed fetch and builds nothing', () => {
    const { runner, keys } = recorder((key) =>
      key === 'git fetch --no-tags origin' ? fail('network unreachable') : HEALTHY_RESPONSES(key),
    )

    const result = runSyncBranch(options({ runner }))

    expect(result.problems[0]).toContain('git fetch origin failed')
    expect(keys().some((k) => k.startsWith('git worktree add'))).toBe(false)
  })
})
