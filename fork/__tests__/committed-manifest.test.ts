/**
 * The wiring that makes this layer more than a script nobody runs.
 *
 * These assertions run against the real committed manifest and the real
 * checkout, and they run inside `npm test`, which core-build.yml executes on
 * every push. So if an upstream merge reverts one of our adaptations, CI goes
 * red on that merge: the guard does not depend on anyone remembering to invoke
 * it, and it does not depend on a scheduled job that could quietly stop.
 *
 * What it cannot do is check upstream: CI has no `upstream` remote. The weekly
 * `npx tsx fork/cli.ts sync` on the box does that half. The split is deliberate
 * and is stated in every assertion name below, because a check that silently
 * covered less than it appears to is the failure mode this whole directory is
 * built against.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { evaluateAdaptations, UNAVAILABLE_TREE, type Tree } from '../lib/checks'
import { parseManifest } from '../lib/manifest'

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

const workingTree: Tree = {
  read(path) {
    const full = join(REPO_ROOT, path)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  },
}

const manifest = parseManifest(readFileSync(join(REPO_ROOT, 'fork/adaptations.json'), 'utf8'))

// Shared by both the allowlist test and its own regression test below, so
// that reverting the filter logic (or the allowlist data) to something looser
// (e.g. keying by adaptation id alone instead of exact paths) fails both
// tests together instead of leaving a hand-copied regression test green.
const REVIEWED_OUTSIDE_FORK: Record<string, readonly string[]> = {
  'migration-registration-links-fixed-fx': [
    'extensions/general/arcim-migration/__tests__/migration-registration-links.test.ts',
  ],
  'sie-migration-validation': [
    'lib/import/sie-migration-validation.ts',
    'lib/import/__tests__/sie-migration-validation.test.ts',
  ],
  'docker-extensions-preset-underlagsjakt': ['docker/extensions.self-hosted.json'],
  'leverans-mfa-gate-prefix': ['lib/auth/api-mfa-gate.ts'],
  'docker-publish-ghcr-namespace': ['.github/workflows/docker-publish.yml'],
  'docker-publish-latest-forward-only': ['.github/workflows/docker-publish.yml'],
  'docker-cron-entrypoint-hardening': [
    'docker/cron.Dockerfile',
    'scripts/__tests__/generate-crontabs.test.ts',
  ],
  'underlagsjakt-extension': [
    'extensions/general/underlagsjakt/',
    'components/extensions/general/UnderlagsjaktWorkspace.tsx',
    'components/extensions/general/underlagsjakt/',
    'extensions.config.json',
    'lib/extensions/_generated/enabled-extensions.ts',
    'lib/extensions/_generated/extension-list.ts',
    'lib/extensions/_generated/sector-definitions.ts',
    'lib/extensions/_generated/workspace-map.tsx',
    'lib/extensions/__tests__/sectors.test.ts',
    'messages/sv.json',
    'messages/en.json',
  ],
  // Fork features merged before 2026-12-04, declared after four weekly runs
  // exited 2 on undeclared drift (see fork/DECISIONS.md).
  'fork-decision-log': [
    'DECISIONS.md',
  ],
  'private-info-gate': [
    '.github/private-info-allowlist.txt',
    '.github/workflows/core-build.yml',
    '.github/workflows/docker-image-scan.yml',
    '.gitignore',
    'AGENTS.md',
    'CLAUDE.md',
    'app/api/suppliers/[id]/__tests__/route.test.ts',
    'extensions/general/push-notifications/__tests__/payload-builders.test.ts',
    'lib/providers/visma/__tests__/mapper-payment-status.test.ts',
    'lib/providers/visma/mapper.ts',
    'lib/reports/__tests__/vat-filing-gate.test.ts',
    'package.json',
    'scripts/__tests__/check-private-info.test.ts',
    'scripts/check-private-info.ts',
  ],
  'company-move-proposal': [
    'lib/company-move/__tests__/candidates.test.ts',
    'lib/company-move/__tests__/personal-team.test.ts',
    'lib/company-move/candidates.ts',
    'lib/company-move/linked.ts',
    'lib/company-move/personal-team.ts',
    'scripts/create-company.ts',
    'scripts/propose-company-move.ts',
  ],
  'invoice-inbox-mail-intake': [
    'docs/INVOICE_INBOX_EMAIL.md',
    'extensions/general/invoice-inbox/__tests__/convert-route.test.ts',
  ],
  'underlagsjakt-export-schema-doc': [
    'docs/underlagsjakt-export-schema.md',
  ],
  'vitest-include-tsx': [
    'vitest.config.ts',
  ],
  // Backport of upstream's periodisering period rule (1-120 months, refused
  // when wholly in the invoice month), carried until the fork catches up.
  // Separate invoice email per payer, built for an upstream PR.
  'invoice-separate-recipients': [
    'app/api/customers/[id]/route.ts',
    'app/api/customers/__tests__/separate-addresses.test.ts',
    'app/api/customers/route.ts',
    'app/api/invoices/[id]/send/__tests__/route.test.ts',
    'app/api/invoices/[id]/send/route.ts',
    'app/api/v1/companies/[companyId]/customers/[id]/route.ts',
    'app/api/v1/companies/[companyId]/customers/bulk-create/route.ts',
    'app/api/v1/companies/[companyId]/customers/route.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/send/__tests__/route.test.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/send/route.ts',
    'components/customers/CustomerForm.tsx',
    'components/invoices/SendInvoiceDialog.tsx',
    'components/invoices/SendRecipientsPerEmail.tsx',
    'components/invoices/__tests__/SendRecipientsPerEmail.test.tsx',
    'extensions/general/mcp-server/server.ts',
    'lib/api/__tests__/customer-separate-addresses-schema.test.ts',
    'lib/api/schemas.ts',
    'lib/errors/structured-errors.ts',
    'lib/invoices/__tests__/email-recipients.test.ts',
    'lib/invoices/__tests__/invoice-deliveries.test.ts',
    'lib/invoices/__tests__/invoice-separate-deliveries.pg.test.ts',
    'lib/invoices/__tests__/separate-invoice-emails.test.ts',
    'lib/invoices/__tests__/separate-invoice-resend.test.ts',
    'lib/invoices/__tests__/separate-recipient-state.test.ts',
    'lib/invoices/email-recipients.ts',
    'lib/invoices/invoice-deliveries.ts',
    'lib/invoices/separate-invoice-emails.ts',
    'lib/invoices/separate-invoice-resend.ts',
    'lib/invoices/separate-recipient-state.ts',
    'lib/pending-operations/commit.ts',
    'lib/reports/full-archive-export.ts',
    'messages/en.json',
    'messages/sv.json',
    'supabase/migrations/20261222120000_customer_invoice_email_separate_addresses.sql',
    'supabase/migrations/20261223090000_invoice_separate_recipients.sql',
    'types/index.ts',
  ],
  'invoice-accrual-single-month': [
    'components/bookkeeping/AccrualPeriodControl.tsx',
    'components/invoices/InvoiceEditor.tsx',
    'components/supplier-invoices/NewSupplierInvoiceForm.tsx',
    'components/supplier-invoices/use-supplier-invoice-submit.ts',
    'lib/api/__tests__/accrual-period-schema.test.ts',
    'lib/api/schemas.ts',
    'lib/bookkeeping/accruals/__tests__/compute.test.ts',
    'lib/bookkeeping/accruals/compute.ts',
    'lib/errors/structured-errors.ts',
    'lib/invoices/__tests__/build-invoice-write-accrual-period.test.ts',
    'lib/invoices/build-invoice-write.ts',
    'messages/en.json',
    'messages/sv.json',
  ],
  'invoice-issuance-open-period': [
    'app/api/invoices/[id]/mark-sent/__tests__/route.test.ts',
    'app/api/invoices/[id]/mark-sent/route.ts',
    'app/api/invoices/[id]/peppol/send/__tests__/route.test.ts',
    'app/api/invoices/[id]/peppol/send/route.ts',
    'app/api/invoices/[id]/send/__tests__/route.test.ts',
    'app/api/invoices/[id]/send/route.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/mark-sent/__tests__/route.test.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/mark-sent/route.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/send/__tests__/route.test.ts',
    'app/api/v1/companies/[companyId]/invoices/[id]/send/route.ts',
    'lib/bookkeeping/engine.ts',
    'lib/bookkeeping/fiscal-period-lookup.ts',
    'lib/errors/structured-errors.ts',
    'lib/invoices/__tests__/issuance-period.test.ts',
    'lib/invoices/__tests__/issue-and-book-invoice.test.ts',
    'lib/invoices/__tests__/recurring-schedule-service.test.ts',
    'lib/invoices/issuance-period.ts',
    'lib/invoices/issue-and-book-invoice.ts',
    'lib/invoices/recurring-schedule-service.ts',
    'lib/pending-operations/__tests__/executors.test.ts',
    'lib/pending-operations/commit.ts',
    'skills/accounted-api/references/invoices.md',
  ],
  'locked-period-document-attach': [
    'app/(dashboard)/bookkeeping/[id]/page.tsx',
    'app/api/bookkeeping/journal-entries/[id]/locked-attach-log/__tests__/route.test.ts',
    'app/api/bookkeeping/journal-entries/[id]/locked-attach-log/route.ts',
    'app/api/v1/companies/[companyId]/journal-entries/[id]/locked-period-attachments/__tests__/route.test.ts',
    'app/api/v1/companies/[companyId]/journal-entries/[id]/locked-period-attachments/route.ts',
    'components/bookkeeping/LockedAttachHistory.tsx',
    'components/bookkeeping/__tests__/locked-attach-history.test.tsx',
    'lib/api/schemas.ts',
    'lib/api/v1/__tests__/__snapshots__/spec-snapshot.test.ts.snap',
    'lib/api/v1/load-routes.ts',
    'lib/auth/scopes.ts',
    'lib/core/documents/__tests__/document-service.test.ts',
    'lib/core/documents/document-service.ts',
    'lib/docs/content/changelog.ts',
    'lib/reports/__tests__/behandlingshistorik.test.ts',
    'lib/reports/behandlingshistorik.ts',
    'supabase/migrations/20261116120000_attach_document_locked_period_entry.sql',
    'supabase/migrations/20261207005840_locked_period_storage_objects.sql',
    'tests/pg/attach-document-locked-period.pg.test.ts',
    'types/index.ts',
  ],
  'operational-report-pdfs': [
    '.claude/rules/api-routes.md',
    'app/api/v1/companies/[companyId]/reports/__tests__/reports-pdf.test.ts',
    'app/api/v1/companies/[companyId]/reports/balance-sheet/pdf/route.ts',
    'app/api/v1/companies/[companyId]/reports/balansrapport/pdf/route.ts',
    'app/api/v1/companies/[companyId]/reports/income-statement/pdf/route.ts',
    'app/api/v1/companies/[companyId]/reports/resultatrapport/pdf/route.ts',
    'lib/reports/__tests__/dimension-pnl.test.ts',
    'lib/reports/__tests__/operational-report-pdf-template.test.ts',
    'lib/reports/__tests__/resultatrapport.test.ts',
    'lib/reports/dimension-pnl.ts',
    'lib/reports/operational-report-pdf-template.tsx',
    'lib/reports/pnl-groups.ts',
    'lib/reports/resultatrapport.ts',
    'skills/accounted-api/SKILL.md',
  ],
  'vat-ruta-08-and-unmapped-revenue': [
    'app/api/v1/companies/[companyId]/reports/__tests__/reports.test.ts',
    'app/api/v1/companies/[companyId]/reports/vat-declaration/route.ts',
    'components/reports/views/index.tsx',
    'extensions/general/mcp-server/__tests__/vat-close-check-completeness.test.ts',
    'extensions/general/mcp-server/__tests__/vat-declaration-validate-completeness.test.ts',
    'extensions/general/mcp-server/server.ts',
    'lib/reports/__tests__/vat-declaration-checks.test.ts',
    'lib/reports/__tests__/vat-declaration.test.ts',
    'lib/reports/__tests__/vat-revenue-accounts.test.ts',
    'lib/reports/vat-declaration-checks.ts',
    'lib/reports/vat-declaration.ts',
    'lib/reports/vat-revenue-accounts.ts',
    'lib/vat/__tests__/account-vat-treatment.test.ts',
    'lib/vat/__tests__/moms-box-mapping.test.ts',
    'lib/vat/account-vat-treatment.ts',
    'lib/vat/moms-box-mapping.ts',
    'skills/accounted-api/references/reports.md',
  ],
  'dimension-retag-closed-period-restore': [
    'supabase/migrations/20261122120000_retag_expected_dimensions_and_closed_period_restore.sql',
    'tests/pg/dimension-retag-expected.pg.test.ts',
  ],
  'v1-bank-import-settlement-account': [
    'app/api/v1/companies/[companyId]/imports/bank/__tests__/route.test.ts',
    'app/api/v1/companies/[companyId]/imports/bank/route.ts',
    'lib/docs/content/cookbook/ingest-bank-transactions.ts',
    'lib/transactions/__tests__/ingest.test.ts',
    'skills/accounted-api/references/banking.md',
  ],
  'enable-banking-no-merchant-label': [
    'app/api/extensions/enable-banking/sync/cron/route.ts',
    'extensions/general/enable-banking/__tests__/sync-connector-mode.test.ts',
    'extensions/general/enable-banking/index.ts',
    'extensions/general/enable-banking/lib/__tests__/api-client.test.ts',
    'extensions/general/enable-banking/lib/__tests__/sync.test.ts',
    'extensions/general/enable-banking/lib/api-client.ts',
    'extensions/general/enable-banking/lib/sync.ts',
    'extensions/general/enable-banking/lib/transaction-label.ts',
    'extensions/general/enable-banking/lib/trigger-sync.ts',
    'lib/transactions/__tests__/external-id.test.ts',
    'lib/transactions/__tests__/purchases-without-underlag.test.ts',
    'lib/transactions/external-id.ts',
    'lib/transactions/purchases-without-underlag.ts',
    'supabase/migrations/20261115120000_svea_no_merchant_label_backfill.sql',
    'tests/pg/svea-no-merchant-label-backfill.pg.test.ts',
  ],
}

function findUnreviewedPaths(adaptations: typeof manifest.adaptations): string[] {
  return adaptations
    .filter((adaptation) => adaptation.tracked)
    .flatMap((adaptation) =>
      adaptation.paths
        .filter((path) => !path.startsWith('fork/'))
        .filter((path) => !(REVIEWED_OUTSIDE_FORK[adaptation.id] ?? []).includes(path))
        .map((path) => `${adaptation.id}: ${path}`),
    )
}

describe('the committed manifest', () => {
  it('declares at least one adaptation, so a vacuous pass is impossible', () => {
    expect(manifest.adaptations.length).toBeGreaterThan(0)
    expect(manifest.adaptations.flatMap((a) => a.checks).length).toBeGreaterThan(0)
  })

  it('points at the real upstream project', () => {
    expect(manifest.upstream.repo).toBe('erp-mafia/accounted')
    expect(manifest.upstream.ref).toBe('upstream/main')
  })

  it('holds every local check against this working tree', () => {
    const results = evaluateAdaptations(manifest.adaptations, {
      local: workingTree,
      upstream: UNAVAILABLE_TREE,
      includeUpstream: false,
    })

    const local = results.filter((result) => result.check.kind.startsWith('local-'))
    expect(local.length).toBeGreaterThan(0)
    expect(local.filter((result) => result.status !== 'pass').map((result) => result.detail)).toEqual([])
  })

  it('detects reverting either the fixed FX mock or the exact registration-link total', () => {
    const adaptation = manifest.adaptations.find((candidate) => candidate.id === 'migration-registration-links-fixed-fx')
    expect(adaptation).toBeDefined()
    if (!adaptation) return

    const path = 'extensions/general/arcim-migration/__tests__/migration-registration-links.test.ts'
    const source = workingTree.read(path)!
    for (const reverted of [
      source.replace('rate: 11.5,', 'rate: 1,'),
      source.replace('totalSek: 11500,', 'totalSek: expect.any(Number),'),
    ]) {
      const results = evaluateAdaptations([adaptation], {
        local: { read: (candidate) => candidate === path ? reverted : workingTree.read(candidate) },
        upstream: UNAVAILABLE_TREE,
        includeUpstream: false,
      })
      expect(results.some((result) => result.status === 'fail')).toBe(true)
    }
  })

  it('holds every upstream anchor against OUR copy of those files, which is the most CI can see', () => {
    // Not a substitute for the weekly run: this proves the anchors are not
    // typos as of our own commit. Only `fork/cli.ts sync` on a checkout with an
    // `upstream` remote can prove they still hold at upstream's tip.
    //
    // Deliberately only `upstream-contains`. An `upstream-absent` check is
    // about a file we expect upstream NOT to have, and our tree does have it
    // (that is the point of the adaptation), so evaluating it here would assert
    // the opposite of what it means.
    const upstreamChecks = manifest.adaptations
      .flatMap((adaptation) => adaptation.checks.map((check) => ({ adaptation, check })))
      .filter(({ check }) => check.kind === 'upstream-contains')

    expect(upstreamChecks.length).toBeGreaterThan(0)

    const broken = upstreamChecks.filter(({ check }) => {
      const content = workingTree.read(check.path)
      return content === null || !check.pattern.test(content)
    })

    expect(broken.map(({ adaptation, check }) => `${adaptation.id}: ${check.path} /${check.patternSource}/`)).toEqual([])
  })

  it('declares the fork layer itself, so undeclared drift reconciliation is not trivially empty', () => {
    const forkLayer = manifest.adaptations.find((adaptation) => adaptation.paths.includes('fork/'))
    expect(forkLayer).toBeDefined()
    expect(forkLayer?.tracked).toBe(true)
  })

  it('guards wholly-new-file adaptations against a future upstream file landing at the same path', () => {
    // fork-maintenance-layer and sie-migration-validation both add files at
    // paths upstream does not currently use. A local-* check alone only
    // catches an accidental revert; it says nothing if upstream later creates
    // a file at that same path, which is exactly the collision each
    // adaptation's `why` claims to guard against. Every such adaptation needs
    // an `upstream-absent` check, not just a `local-*` one.
    const wholesaleNewFileIds = ['fork-maintenance-layer', 'sie-migration-validation', 'underlagsjakt-extension']

    for (const id of wholesaleNewFileIds) {
      const adaptation = manifest.adaptations.find((candidate) => candidate.id === id)
      expect(adaptation, `adaptation "${id}" should exist`).toBeDefined()
      expect(
        adaptation?.checks.some((check) => check.kind === 'upstream-absent'),
        `adaptation "${id}" should carry an upstream-absent check`,
      ).toBe(true)
    }
  })

  it('gives every declared path of a multi-path adaptation its own check, not just the adaptation overall', () => {
    // sie-migration-validation declares two paths (the instrument and its
    // test file). A check that only ever looks at the instrument would leave
    // a revert of the test file, or an upstream file landing at that exact
    // test path, invisible to both this suite and the weekly sync, exactly
    // the gap a prior review round already found and fixed once for
    // docker-cron-entrypoint-hardening's guard test (scripts/__tests__/
    // generate-crontabs.test.ts). That adaptation is included here too: it
    // is not a wholesale-new-file adaptation, but it is still multi-path,
    // and this is precisely the check whose narrower scope let that guard
    // test's absence go undetected before.
    const multiPathAdaptationIds = [
      'fork-maintenance-layer',
      'sie-migration-validation',
      'docker-cron-entrypoint-hardening',
      'underlagsjakt-extension',
    ]

    for (const id of multiPathAdaptationIds) {
      const adaptation = manifest.adaptations.find((candidate) => candidate.id === id)
      expect(adaptation, `adaptation "${id}" should exist`).toBeDefined()
      if (!adaptation) continue

      for (const path of adaptation.paths.filter((candidate) => !candidate.endsWith('/'))) {
        expect(
          adaptation.checks.some((check) => check.path === path),
          `adaptation "${id}" should have a check anchored on "${path}"`,
        ).toBe(true)
      }
    }
  })

  it('declares the host-local compose override as untracked, since it is never committed', () => {
    const override = manifest.adaptations.find((adaptation) =>
      adaptation.paths.includes('docker-compose.override.yml'),
    )
    expect(override).toBeDefined()
    expect(override?.tracked).toBe(false)
    expect(existsSync(join(REPO_ROOT, 'fork/templates/docker-compose.override.example.yml'))).toBe(true)
  })

  it('touches no upstream-owned path outside a short, reviewed allowlist', () => {
    // The strategy in fork/README.md is "tier 1 first, and keep the merge
    // surface at zero". Most tracked adaptations live entirely under fork/.
    // A tracked adaptation that needs a path outside fork/ has to be a
    // deliberate, reviewed change, not something that slips in. Allowlisting
    // by id alone would let a future path added to either adaptation (e.g. an
    // app/api/** file dropped into sie-migration-validation's `paths`) escape
    // the check with no review signal, so this allowlists the exact path sets
    // instead: naming the paths, not just the ids, is the whole point.
    //
    // - sie-migration-validation: adds new files upstream does not have.
    //   Zero merge surface (nothing existing is modified), but the paths are
    //   outside fork/, so they need to be named here on purpose.
    // - docker-cron-entrypoint-hardening: the fork's first real tier 2 patch,
    //   which by definition modifies an upstream file (docker/cron.Dockerfile),
    //   plus the guard test added in the same commit
    //   (scripts/__tests__/generate-crontabs.test.ts) that asserts the
    //   ENTRYPOINT literal: without it declared too, a future upstream merge
    //   that drops the guard goes undetected while the Dockerfile check alone
    //   stays green.
    // - underlagsjakt-extension: a tier 1 extension (operator decision
    //   2026-09-17). Its code is new files only, but enabling it through the
    //   extension seam modifies extensions.config.json, the committed registry
    //   under lib/extensions/_generated/ and the pinned count in
    //   lib/extensions/__tests__/sectors.test.ts, and its UI strings must live
    //   in messages/*.json (the message-keys test); each is named on purpose.
    // - docker-publish-ghcr-namespace: a tier 2 one-line change to
    //   .github/workflows/docker-publish.yml (operator decision 2026-09-17).
    //   Upstream's GHCR namespace is scoped to an App installation this fork
    //   does not have, so every publish failed at push-by-digest and the fork
    //   never produced an image at all. IMAGE_NAME has to name a namespace we
    //   own; the file is upstream's, so the path is named here on purpose.
    // - docker-publish-latest-forward-only: the merge job only tags latest
    //   when its commit is still the tip of main, because two parallel main
    //   builds left latest on the older commit (2026-09-21). Operator
    //   dispensation, limited to the tagging step.
    // - docker-extensions-preset-underlagsjakt: the image build copies
    //   docker/extensions.<preset>.json over extensions.config.json, so the
    //   underlagsjakt-extension registration is discarded at build time and
    //   the extension is missing from every published image. Found on the
    //   first deploy of our own image (2026-09-17): green tests, no entry in
    //   the UI. The preset is upstream's file, so the path is named here.
    // - leverans-mfa-gate-prefix: underlagsjaktens leveransvag ar en maskinvag,
    //   sa dess auth-kontrakt ar Authorization-rubriken. MFA-grinden kor fore
    //   dispatchern och gav 401 pa forsta skarpa leveransen (2026-09-20) tills
    //   prefixet lades till. api-mfa-gate.ts ar upstreams fil, sa sokvagen
    //   namnges har med flit.
    expect(findUnreviewedPaths(manifest.adaptations)).toEqual([])
  })

  it('would flag a new path added to an already-reviewed id, not just a new id', () => {
    // Regression check for the allowlist itself: allowlisting by id alone
    // would silently pass a future path added under a reviewed id (e.g. an
    // app/api/** file dropped into sie-migration-validation's `paths`). Reuses
    // findUnreviewedPaths/REVIEWED_OUTSIDE_FORK from module scope (not a
    // hand-copy) so a regression in either one fails this test too, and
    // simulates the addition here to confirm it still goes red.
    const withExtraPath = manifest.adaptations.map((adaptation) =>
      adaptation.id === 'sie-migration-validation'
        ? { ...adaptation, paths: [...adaptation.paths, 'app/api/import/sie-migration/route.ts'] }
        : adaptation,
    )

    expect(findUnreviewedPaths(withExtraPath)).toEqual([
      'sie-migration-validation: app/api/import/sie-migration/route.ts',
    ])
  })
})
