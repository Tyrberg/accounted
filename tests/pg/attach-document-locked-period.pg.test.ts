import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { deleteDocument } from '@/lib/core/documents/document-service'

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

// attach_document_to_locked_period_entry (migration 20261116120000): the one
// audited path that archives underlag against a verifikat in a closed/locked
// period. These tests pin the contract the backoffice client is built on:
// the new path succeeds, the ordinary path still raises, the verifikat is
// untouched, a duplicate sha256 is rejected without writes, and the audit trail
// lands on the verifikat.

const PERIOD_LOCK_ERROR = /locked\/closed fiscal period/i

const storedBytes = new Map<string, Buffer>()

function sha(): string {
  const bytes = Buffer.from(`%PDF-1.4\n${randomUUID()}\n`)
  const hash = createHash('sha256').update(bytes).digest('hex')
  storedBytes.set(hash, bytes)
  return hash
}

async function seedStorageObject(storagePath: string) {
  await getPool().query(
    `INSERT INTO storage.objects (bucket_id, name, version)
     SELECT 'documents', $1, gen_random_uuid()::text WHERE NOT EXISTS (
       SELECT 1 FROM storage.objects WHERE bucket_id = 'documents' AND name = $1
     )`,
    [storagePath],
  )
}

async function seedLockedEntry(mode: 'closed' | 'locked' = 'locked') {
  const seed = await seedCompany()
  const entryId = await insertPostedJournalEntry({
    userId: seed.userId,
    companyId: seed.companyId,
    fiscalPeriodId: seed.fiscalPeriodId,
    voucherNumber: 1,
  })
  if (mode === 'closed') {
    await getPool().query(
      `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`,
      [seed.fiscalPeriodId],
    )
  } else {
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [
      seed.fiscalPeriodId,
    ])
  }
  return { ...seed, entryId }
}

interface AttachArgs {
  companyId: string
  entryId: string
  userId: string
  sha256: string
  storagePath?: string
  reason?: string
  apiKeyId?: string | null
  /** Skip seeding the unlinked upload row that holds the storage object. */
  noSourceRow?: boolean
  noStorageObject?: boolean
  contentBase64?: string
  rejectDuplicate?: boolean
  downloadedObject?: { id: string; version: string }
}

function defaultPath(companyId: string, userId: string): string {
  return `documents/${companyId}/${userId}/1700000000000_underlag.pdf`
}

/** The ordinary upload: an unlinked document row holding the object. */
async function seedSourceDocument(
  companyId: string,
  userId: string,
  storagePath: string,
  sha256: string,
): Promise<string> {
  const { rows: [doc] } = await getPool().query<{ id: string }>(
    `INSERT INTO public.document_attachments
       (user_id, company_id, storage_path, file_name, sha256_hash)
     VALUES ($1, $2, $3, 'underlag.pdf', $4) RETURNING id`,
    [userId, companyId, storagePath, sha256],
  )
  return doc.id
}

async function attach(args: AttachArgs): Promise<Record<string, unknown>> {
  const storagePath = args.storagePath ?? defaultPath(args.companyId, args.userId)
  if (!args.noStorageObject) await seedStorageObject(storagePath)
  const bytes = storedBytes.get(args.sha256.toLowerCase())!
  if (!args.noSourceRow) {
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE company_id = $1 AND storage_path = $2`,
      [args.companyId, storagePath],
    )
    if (rows.length === 0) {
      await seedSourceDocument(args.companyId, args.userId, storagePath, args.sha256.toLowerCase())
    }
  }
  const { rows: [object] } = await getPool().query<{ id: string; version: string }>(
    `SELECT id, version FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [storagePath],
  )
  const downloadedObject = args.downloadedObject ?? object
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ result: Record<string, unknown> }>(
      `SELECT public.attach_document_to_locked_period_entry(
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) AS result`,
      [
        args.companyId,
        args.entryId,
        storagePath,
        'underlag.pdf',
        bytes.length,
        'application/pdf',
        args.sha256,
        args.reason ?? 'Underlag till stängt år',
        args.userId,
        args.apiKeyId ?? null,
        'backoffice',
        'documents',
        args.contentBase64 ?? bytes.toString('base64'),
        downloadedObject?.id ?? null,
        downloadedObject?.version ?? null,
        args.rejectDuplicate ?? true,
      ],
    )
    return rows[0].result
  })
}

async function entrySnapshot(entryId: string) {
  const { rows: [entry] } = await getPool().query(
    `SELECT to_jsonb(je) AS row FROM public.journal_entries je WHERE id = $1`,
    [entryId],
  )
  const { rows: lines } = await getPool().query(
    `SELECT to_jsonb(l) AS row FROM public.journal_entry_lines l
      WHERE journal_entry_id = $1 ORDER BY id`,
    [entryId],
  )
  return { entry: entry.row, lines: lines.map((l) => l.row) }
}

describe('attach-document-locked-period.pg: audited attach in a locked period', () => {
  it('links a document to a verifikat in a LOCKED period via the new path', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()

    const result = await attach({ companyId, entryId, userId, sha256: hash })
    expect(result.created).toBe(true)
    expect(result.journal_entry_id).toBe(entryId)

    const { rows } = await getPool().query(
      `SELECT journal_entry_id, sha256_hash, upload_source, uploaded_by
         FROM public.document_attachments WHERE id = $1`,
      [result.document_id],
    )
    expect(rows[0]).toMatchObject({
      journal_entry_id: entryId,
      sha256_hash: hash,
      upload_source: 'api',
      uploaded_by: userId,
    })
  })

  it('links a document to a verifikat in a CLOSED period via the new path', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('closed')
    const result = await attach({ companyId, entryId, userId, sha256: sha() })
    expect(result.created).toBe(true)
  })

  it('does not unlock the period and the ordinary path still raises afterwards', async () => {
    const { userId, companyId, entryId, fiscalPeriodId } = await seedLockedEntry('locked')
    await attach({ companyId, entryId, userId, sha256: sha() })

    const { rows: [period] } = await getPool().query(
      `SELECT is_closed, locked_at FROM public.fiscal_periods WHERE id = $1`,
      [fiscalPeriodId],
    )
    expect(period.locked_at).not.toBeNull()

    await expect(
      getPool().query(
        `INSERT INTO public.document_attachments
           (user_id, company_id, storage_path, file_name, sha256_hash, journal_entry_id)
         VALUES ($1, $2, $3, 'x.pdf', $4, $5)`,
        [userId, companyId, `documents/${companyId}/${userId}/x.pdf`, sha(), entryId],
      ),
    ).rejects.toThrow(PERIOD_LOCK_ERROR)
  })

  it('the carve-out GUC never permits re-linking an existing document (UPDATE)', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const { rows: [doc] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.document_attachments
         (user_id, company_id, storage_path, file_name, sha256_hash)
       VALUES ($1, $2, $3, 'loose.pdf', $4) RETURNING id`,
      [userId, companyId, `documents/${companyId}/${userId}/loose.pdf`, sha()],
    )
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('gnubok.allow_locked_period_attach', $1, true)`, [entryId])
      await expect(
        client.query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [
          entryId,
          doc.id,
        ]),
      ).rejects.toThrow()
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('leaves the verifikat unchanged: no lines, amounts, date, number or status change', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const before = await entrySnapshot(entryId)
    await attach({ companyId, entryId, userId, sha256: sha() })
    const after = await entrySnapshot(entryId)
    expect(after).toEqual(before)
  })

  it('rejects a duplicate sha256 on the same verifikat idempotently', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()

    const first = await attach({ companyId, entryId, userId, sha256: hash })
    await expect(attach({ companyId, entryId, userId, sha256: hash.toUpperCase() }))
      .rejects.toThrow(/LOCKED_ATTACH_ALREADY_LINKED/)

    expect(first.created).toBe(true)

    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.document_attachments
        WHERE journal_entry_id = $1 AND sha256_hash = $2`,
      [entryId, hash],
    )
    expect(rows[0].n).toBe(1)

    const { rows: audits } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.audit_log
        WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`,
      [entryId],
    )
    expect(audits[0].n).toBe(1)
  })

  it('preserves the v1 default duplicate response without additional writes', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const hash = sha()
    const first = await attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true })
    const before = await entrySnapshot(entryId)
    const repeat = await attach({ companyId, entryId, userId, sha256: hash, rejectDuplicate: false })
    expect(repeat).toEqual({ ...first, created: false })
    expect(await entrySnapshot(entryId)).toEqual(before)
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.document_attachments WHERE journal_entry_id = $1
       UNION ALL SELECT count(*)::int FROM public.audit_log
         WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(rows).toEqual([{ n: 1 }, { n: 1 }])
  })

  it('writes the audit trail on the verifikat: who, key, file, sha256, reason', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    const apiKeyId = randomUUID()
    const result = await attach({
      companyId,
      entryId,
      userId,
      sha256: hash,
      apiKeyId,
      reason: 'Arkivering av underlag för stängt år',
    })

    const { rows } = await getPool().query(
      `SELECT user_id, actor_id, company_id, table_name, record_id, new_state, created_at
         FROM public.audit_log
        WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`,
      [entryId],
    )
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row).toMatchObject({
      user_id: userId,
      actor_id: userId,
      company_id: companyId,
      table_name: 'journal_entries',
      record_id: entryId,
    })
    expect(row.created_at).toBeInstanceOf(Date)
    expect(row.new_state).toMatchObject({
      document_id: result.document_id,
      journal_entry_id: entryId,
      file_name: 'underlag.pdf',
      sha256_hash: hash,
      reason: 'Arkivering av underlag för stängt år',
      api_key_id: apiKeyId,
      api_key_name: 'backoffice',
    })
  })

  it('refuses an open period: the ordinary link path applies there', async () => {
    const seed = await seedCompany()
    const entryId = await insertPostedJournalEntry({
      userId: seed.userId,
      companyId: seed.companyId,
      fiscalPeriodId: seed.fiscalPeriodId,
      voucherNumber: 1,
    })
    await expect(
      attach({ companyId: seed.companyId, entryId, userId: seed.userId, sha256: sha() }),
    ).rejects.toThrow(/LOCKED_ATTACH_PERIOD_OPEN/)
  })

  it('refuses a verifikat belonging to another company', async () => {
    const { entryId } = await seedLockedEntry('locked')
    const other = await seedCompany()
    await expect(
      attach({ companyId: other.companyId, entryId, userId: other.userId, sha256: sha() }),
    ).rejects.toThrow(/LOCKED_ATTACH_NOT_FOUND/)
  })

  it('refuses a storage path outside the company prefix', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const other = await seedCompany()
    await expect(
      attach({
        companyId,
        entryId,
        userId,
        sha256: sha(),
        storagePath: `documents/${other.companyId}/${userId}/x.pdf`,
        noSourceRow: true,
      }),
    ).rejects.toThrow(/LOCKED_ATTACH_INVALID/)
  })

  it('refuses a storage path with a .. traversal segment', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    await expect(
      attach({
        companyId,
        entryId,
        userId,
        sha256: sha(),
        storagePath: `documents/${companyId}/../other/x.pdf`,
        noSourceRow: true,
      }),
    ).rejects.toThrow(/LOCKED_ATTACH_INVALID/)
  })

  it('accepts a file name with consecutive dots (not a traversal segment)', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const result = await attach({
      companyId,
      entryId,
      userId,
      sha256: sha(),
      storagePath: `documents/${companyId}/${userId}/1700000000000_receipt..pdf`,
    })
    expect(result.created).toBe(true)
  })

  it('refuses an actor who is not a writing member of the company', async () => {
    const { companyId, entryId } = await seedLockedEntry('locked')
    const outsider = await seedCompany()
    await expect(
      attach({ companyId, entryId, userId: outsider.userId, sha256: sha() }),
    ).rejects.toThrow(/LOCKED_ATTACH_FORBIDDEN/)
  })

  it('is not callable by an authenticated JWT caller', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    await expect(
      withUserContext(userId, (client) =>
        client.query(
          `SELECT public.attach_document_to_locked_period_entry(
             $1, $2, $3, 'x.pdf', 1, 'application/pdf', $4, 'r', $5)`,
          [companyId, entryId, `documents/${companyId}/${userId}/x.pdf`, sha(), userId],
        ),
      ),
    ).rejects.toThrow(/permission denied|LOCKED_ATTACH_FORBIDDEN/)
  })
})

describe('attach-document-locked-period.pg: archived bytes stay retained', () => {
  it('can use an index for every retained storage key layout', async () => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      // Test the trigger's actual lookup, rather than a second handwritten
      // predicate that could drift away from the retention implementation.
      const { rows: [definition] } = await client.query<{ body: string }>(
        `SELECT prosrc AS body FROM pg_proc
         WHERE oid = 'public.protect_archived_document_object()'::regprocedure`,
      )
      const lookup = definition.body.match(/SELECT 1 FROM public\.document_attachments da[\s\S]*?(?=\n  \) THEN)/)?.[0]
      expect(lookup).toBeDefined()
      // A tiny fixture table may legitimately prefer a sequential scan. Force
      // the planner to expose whether ALL branches have usable indexes.
      await client.query('SET LOCAL enable_seqscan = off')
      const { rows } = await client.query(
        `EXPLAIN (FORMAT JSON) ${lookup!.replaceAll('OLD.name', '$1')}`,
        ['documents/company/user/receipt.pdf'],
      )
      const plan = JSON.stringify(rows[0]['QUERY PLAN'])
      expect(plan).not.toContain('Seq Scan')
      expect(plan).toContain('idx_document_attachments_storage_path')
      expect(plan).toContain('idx_document_retained_scoped_key')
      expect(plan).toContain('idx_document_retained_legacy_key')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it.each(['locked', 'closed'] as const)('archives an existing object without a document in a %s period', async (mode) => {
    const { userId, companyId, entryId, fiscalPeriodId } = await seedLockedEntry(mode)
    const hash = sha()
    const path = defaultPath(companyId, userId)
    const apiKeyId = randomUUID()
    await seedStorageObject(path)
    const { rows: storageBefore } = await getPool().query(
      `SELECT to_jsonb(o) AS object FROM storage.objects o WHERE bucket_id = 'documents' AND name = $1`, [path],
    )
    const before = await entrySnapshot(entryId)
    const result = await attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true, apiKeyId })
    expect(result.created).toBe(true)
    expect(await entrySnapshot(entryId)).toEqual(before)
    const { rows } = await getPool().query(
      `SELECT journal_entry_id, sha256_hash FROM public.document_attachments WHERE storage_path = $1`, [path],
    )
    expect(rows).toEqual([{ journal_entry_id: entryId, sha256_hash: hash }])
    const { rows: audits } = await getPool().query(
      `SELECT user_id, actor_id, created_at, new_state FROM public.audit_log
       WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ user_id: userId, actor_id: userId })
    expect(audits[0].created_at).toBeInstanceOf(Date)
    expect(audits[0].new_state).toMatchObject({
      document_id: result.document_id, journal_entry_id: entryId,
      storage_bucket: 'documents', storage_path: path, sha256_hash: hash,
      reason: 'Underlag till stängt år', api_key_id: apiKeyId, api_key_name: 'backoffice',
    })
    const { rows: storageAfter } = await getPool().query(
      `SELECT to_jsonb(o) AS object FROM storage.objects o WHERE bucket_id = 'documents' AND name = $1`, [path],
    )
    expect(storageAfter).toEqual(storageBefore)
    const { rows: [period] } = await getPool().query(
      `SELECT is_closed, locked_at FROM public.fiscal_periods WHERE id = $1`, [fiscalPeriodId],
    )
    expect(mode === 'closed' ? period.is_closed : period.locked_at !== null).toBe(true)
    await expect(attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true }))
      .rejects.toThrow(/LOCKED_ATTACH_ALREADY_LINKED/)
    await expect(getPool().query(
      `INSERT INTO public.document_attachments (user_id, company_id, storage_path, file_name, journal_entry_id)
       VALUES ($1, $2, $3, 'ordinary.pdf', $4)`, [userId, companyId, path, entryId],
    )).rejects.toThrow(PERIOD_LOCK_ERROR)
  })

  it.each([true, false])('refuses a missing storage object (no source row: %s)', async (noSourceRow) => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    await expect(attach({ companyId, entryId, userId, sha256: sha(), noStorageObject: true, noSourceRow }))
      .rejects.toThrow(/LOCKED_ATTACH_SOURCE_NOT_FOUND/)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1`, [entryId],
    )
    expect(rows).toHaveLength(0)
  })

  it('rejects concurrent duplicate bytes under different object keys with one document and audit', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const hash = sha()
    const outcomes = await Promise.allSettled(['first.pdf', 'second.pdf'].map((name) =>
      attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true,
        storagePath: `documents/${companyId}/${userId}/${name}` }),
    ))
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find((result) => result.status === 'rejected')
    expect(rejected?.status === 'rejected' && String(rejected.reason)).toMatch(/LOCKED_ATTACH_ALREADY_LINKED/)
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.document_attachments WHERE journal_entry_id = $1`, [entryId],
    )
    expect(rows[0].n).toBe(1)
    const { rows: audits } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(audits[0].n).toBe(1)
  })

  it('rejects bytes that do not match the hash without a document or audit', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const hash = sha()
    await expect(attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true,
      contentBase64: Buffer.alloc(storedBytes.get(hash)!.length).toString('base64'),
    })).rejects.toThrow(/LOCKED_ATTACH_INVALID/)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1
       UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(rows).toHaveLength(0)
  })

  it('bounds base64 decoding inside the RPC without writing a document or audit', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    await expect(runAsServiceRole((client) => client.query(
      `SELECT public.attach_document_to_locked_period_entry(
        $1, $2, $3, 'large.pdf', 10485761, 'application/pdf', $4, 'r', $5,
        NULL, NULL, 'documents', '')`,
      [companyId, entryId, defaultPath(companyId, userId), sha(), userId],
    ))).rejects.toThrow(/LOCKED_ATTACH_INVALID: stored object exceeds/)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1
       UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(rows).toHaveLength(0)
  })

  it.each(['scoped', 'legacy'])('refuses a %s source row that belongs to another company', async (layout) => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const other = await seedCompany()
    const path = defaultPath(companyId, userId)
    await seedSourceDocument(other.companyId, other.userId,
      layout === 'legacy' ? `documents/${userId}/1700000000000_underlag.pdf` : path, sha())
    await expect(
      attach({ companyId, entryId, userId, sha256: sha(), noSourceRow: true }),
    ).rejects.toThrow(/LOCKED_ATTACH_COMPANY_MISMATCH/)
  })

  it("refuses another company's object that has no document row", async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const other = await seedCompany()
    const foreignPath = defaultPath(other.companyId, other.userId)
    await expect(
      attach({ companyId, entryId, userId, sha256: sha(), noSourceRow: true, storagePath: foreignPath }),
    ).rejects.toThrow(/LOCKED_ATTACH_INVALID: storage_path must be under documents/)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE storage_path = $1
       UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $2`,
      [foreignPath, entryId],
    )
    expect(rows).toHaveLength(0)
  })

  it('accepts a source row stored under the legacy key layout', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    await seedSourceDocument(companyId, userId, `documents/${userId}/1700000000000_underlag.pdf`, hash)
    const result = await attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true })
    expect(result.created).toBe(true)
  })

  it('upload unlinked, archive, then deleting the original upload is refused', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    const path = defaultPath(companyId, userId)
    const originalId = await seedSourceDocument(companyId, userId, path, hash)

    const result = await attach({ companyId, entryId, userId, sha256: hash })
    expect(result.created).toBe(true)

    await expect(
      getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [originalId]),
    ).rejects.toThrow(/retained underlag.*Bokföringslagen/)

    const { rows } = await getPool().query(
      `SELECT id FROM public.document_attachments WHERE storage_path = $1 ORDER BY created_at`,
      [path],
    )
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([originalId, result.document_id]))
  })

  it('also refuses deleting a legacy-layout original whose object was archived', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    const originalId = await seedSourceDocument(
      companyId,
      userId,
      `documents/${userId}/1700000000000_underlag.pdf`,
      hash,
    )
    await attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true })
    await expect(
      getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [originalId]),
    ).rejects.toThrow(/Bokföringslagen/)
  })

  it('still lets an unrelated unlinked document be deleted', async () => {
    const { userId, companyId } = await seedLockedEntry('locked')
    const id = await seedSourceDocument(
      companyId,
      userId,
      `documents/${companyId}/${userId}/1700000000001_loose.pdf`,
      sha(),
    )
    await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [id])
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE id = $1`,
      [id],
    )
    expect(rows).toHaveLength(0)
  })

  it('deleteDocument retains the bytes when archiving happens between its two deletion phases', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const path = defaultPath(companyId, userId)
    const hash = sha()
    const originalId = await seedSourceDocument(companyId, userId, path, hash)
    await seedStorageObject(path)
    // Model the storage backend: bytes are removed only after its database
    // deletion succeeds. Use the actual service role, not the RLS user role.
    const backendBytes = new Map([[path, storedBytes.get(hash)!]])
    const remove = vi.fn(async (paths: string[]) => {
      try {
        await runAsServiceRole((client) => client.query(
          `DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = ANY($1::text[])`, [paths],
        ))
        paths.forEach((key) => backendBytes.delete(key))
        return { data: [], error: null }
      } catch (error) {
        return { data: null, error: { message: (error as Error).message } }
      }
    })
    vi.mocked(createServiceClientNoCookies).mockReturnValue({
      storage: { from: () => ({ remove }) },
    } as never)
    const caller = {
      from: (table: string) => {
        let deleting = false
        const chain = {
          select: () => chain,
          delete: () => { deleting = true; return chain },
          eq: () => chain,
          in: () => chain,
          not: () => chain,
          limit: () => chain,
          order: () => chain,
          maybeSingle: async () => {
            const { rows } = await getPool().query(
              `SELECT * FROM public.document_attachments WHERE id = $1 AND company_id = $2`,
              [originalId, companyId],
            )
            return { data: rows[0], error: null }
          },
          then: (resolve: (result: { data?: unknown; error: null }) => void, reject: (error: unknown) => void) => {
            if (!deleting) {
              return getPool().query(
                `SELECT id FROM public.document_attachments
                 WHERE company_id = $1 AND storage_path = $2 AND journal_entry_id IS NOT NULL LIMIT 1`,
                [companyId, path],
              ).then(({ rows }) => resolve({ data: rows, error: null })).catch(reject)
            }
            return runAsServiceRole(async (client) => {
              await client.query(`DELETE FROM public.document_attachments WHERE id = $1 AND company_id = $2`,
                [originalId, companyId])
            }).then(async () => {
              await attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true, noStorageObject: true })
              resolve({ error: null })
            }).catch(reject)
          },
        }
        return chain
      },
    }
    try {
      expect(await deleteDocument(caller as never, companyId, originalId))
        .toMatchObject({ ok: false, reason: 'linked_to_entry', status: 409 })
      // The deleted row stays traceable in its immutable audit record (the
      // locator the cleanup alert points at) even when retention rejects the
      // storage removal.
      const { rows: deletionAudit } = await getPool().query(
        `SELECT old_state FROM public.audit_log
         WHERE table_name = 'document_attachments' AND record_id = $1 AND action = 'DELETE'`,
        [originalId],
      )
      expect(deletionAudit).toHaveLength(1)
      expect(deletionAudit[0].old_state).toMatchObject({
        id: originalId, company_id: companyId, storage_path: path, journal_entry_id: null,
      })
      expect(remove).toHaveBeenCalledTimes(1)
      // A repeat delete finds no row and touches nothing: no second storage
      // removal, so the retained bytes are not even put at risk.
      expect(await deleteDocument(caller as never, companyId, originalId))
        .toMatchObject({ ok: false, reason: 'not_found', status: 404 })
      expect(remove).toHaveBeenCalledTimes(1)
      expect(backendBytes.get(path)).toEqual(storedBytes.get(hash))
      const { rows } = await getPool().query(
        `SELECT da.id FROM public.document_attachments da
         JOIN storage.objects o ON o.bucket_id = 'documents' AND o.name = da.storage_path
         JOIN public.audit_log a ON a.record_id = da.journal_entry_id AND a.action = 'LOCKED_PERIOD_ATTACH'
         WHERE da.journal_entry_id = $1`, [entryId],
      )
      expect(rows).toHaveLength(1)
    } finally {
      vi.mocked(createServiceClientNoCookies).mockReset()
    }
  })

  it('a source-row delete that commits first still permits archiving the retained object', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    const path = defaultPath(companyId, userId)
    const originalId = await seedSourceDocument(companyId, userId, path, hash)
    await seedStorageObject(path)

    const deleter = await getPool().connect()
    try {
      await deleter.query('BEGIN')
      await deleter.query(`DELETE FROM public.document_attachments WHERE id = $1`, [originalId])
      // The archive blocks on the deleted row's lock until the delete commits.
      const pending = attach({ companyId, entryId, userId, sha256: hash, noSourceRow: true })
      await new Promise((r) => setTimeout(r, 200))
      await deleter.query('COMMIT')
      expect((await pending).created).toBe(true)
      // Complete deleteDocument's second phase: the storage service runs as
      // service_role, so RLS alone cannot protect the newly archived bytes.
      await expect(runAsServiceRole((client) => client.query(
        `DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
      ))).rejects.toThrow(/retained underlag.*Bokföringslagen/)
      const { rows } = await getPool().query(
        `SELECT 1 FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
      )
      expect(rows).toHaveLength(1)
      const { rows: audit } = await getPool().query(
        `SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
      )
      expect(audit).toHaveLength(1)
    } finally {
      await deleter.query('ROLLBACK').catch(() => {})
      deleter.release()
    }
  })

  it('refuses calls without download identity/version even if the bytes and hash match', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const path = defaultPath(companyId, userId)
    const hash = sha()
    const bytes = storedBytes.get(hash)!
    await seedStorageObject(path)
    await expect(runAsServiceRole((client) => client.query(
      `SELECT public.attach_document_to_locked_period_entry(
        $1, $2, $3, 'underlag.pdf', $6, 'application/pdf', $4, 'r', $5,
        NULL, NULL, 'documents', $7)`,
      [companyId, entryId, path, hash, userId, bytes.length, bytes.toString('base64')],
    ))).rejects.toThrow(/LOCKED_ATTACH_SOURCE_CHANGED/)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1
       UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(rows).toHaveLength(0)
  })

  it.each(['recreated', 'replaced'] as const)('rejects stale downloaded bytes when the object is %s', async (change) => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const path = defaultPath(companyId, userId)
    const hash = sha()
    const originalId = await seedSourceDocument(companyId, userId, path, hash)
    await seedStorageObject(path)
    // The server read these tokens and downloaded A before deletion/replacement.
    const { rows: [downloadedObject] } = await getPool().query<{ id: string; version: string }>(
      `SELECT id, version FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
    )
    const before = await entrySnapshot(entryId)
    await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [originalId])
    if (change === 'recreated') {
      await runAsServiceRole((client) => client.query(
        `DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
      ))
      await seedStorageObject(path)
      // Even if a recreated key has the same version token, its ID differs.
      // This pins the identity check independently of the version check.
      await getPool().query(
        `UPDATE storage.objects SET version = $2 WHERE bucket_id = 'documents' AND name = $1`,
        [path, downloadedObject.version],
      )
    } else {
      await runAsServiceRole((client) => client.query(
        `UPDATE storage.objects SET version = gen_random_uuid()::text
         WHERE bucket_id = 'documents' AND name = $1`, [path],
      ))
    }
    await expect(attach({ companyId, entryId, userId, sha256: hash,
      noSourceRow: true, noStorageObject: true, downloadedObject,
    })).rejects.toThrow(/LOCKED_ATTACH_SOURCE_CHANGED/)
    expect(await entrySnapshot(entryId)).toEqual(before)
    const { rows } = await getPool().query(
      `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1
       UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    expect(rows).toHaveLength(0)
    // A fresh download of B with its current tokens may be archived normally.
    const replacementHash = sha()
    const result = await attach({ companyId, entryId, userId, sha256: replacementHash,
      noSourceRow: true, noStorageObject: true })
    expect(result).toMatchObject({ created: true, sha256_hash: replacementHash })
    const { rows: [audit] } = await getPool().query(
      `SELECT new_state FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
    )
    const { rows: [current] } = await getPool().query(
      `SELECT id, version FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
    )
    expect(audit.new_state).toMatchObject({
      sha256_hash: replacementHash, storage_object_id: current.id, storage_object_version: current.version,
    })
  })

  it('a complete storage deletion that commits first leaves nothing to archive', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const path = defaultPath(companyId, userId)
    const hash = sha()
    const originalId = await seedSourceDocument(companyId, userId, path, hash)
    await seedStorageObject(path)
    await getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [originalId])
    const deleter = await getPool().connect()
    try {
      await deleter.query('BEGIN')
      await deleter.query('SET LOCAL ROLE service_role')
      await deleter.query(`DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path])
      const pending = attach({ companyId, entryId, userId, sha256: hash,
        noSourceRow: true, noStorageObject: true })
      // Attach must wait for the storage removal transaction, not just for
      // the earlier source-row deletion.
      const outcome = pending.then(() => 'created', (error: Error) => error.message)
      await new Promise((resolve) => setTimeout(resolve, 200))
      await deleter.query('COMMIT')
      expect(await outcome).toMatch(/LOCKED_ATTACH_SOURCE_NOT_FOUND/)
      const { rows } = await getPool().query(
        `SELECT 1 FROM public.document_attachments WHERE journal_entry_id = $1
         UNION ALL SELECT 1 FROM public.audit_log WHERE action = 'LOCKED_PERIOD_ATTACH' AND record_id = $1`, [entryId],
      )
      expect(rows).toHaveLength(0)
    } finally {
      await deleter.query('ROLLBACK').catch(() => {})
      deleter.release()
    }
  })

  it.each(['scoped', 'legacy'])('service-role deletion and replacement of %s archived objects are refused', async (layout) => {
    const { userId, companyId, entryId } = await seedLockedEntry()
    const path = defaultPath(companyId, userId)
    const legacy = `documents/${userId}/1700000000000_underlag.pdf`
    await attach({ companyId, entryId, userId, sha256: sha(), noSourceRow: true })
    await seedStorageObject(legacy)
    const key = layout === 'legacy' ? legacy : path
    // Serving a retained object may update its access timestamp, and the
    // storage service may rewrite metadata that leaves the bytes untouched.
    await runAsServiceRole((client) => client.query(
      `UPDATE storage.objects SET last_accessed_at = now() WHERE bucket_id = 'documents' AND name = $1`, [key],
    ))
    await runAsServiceRole((client) => client.query(
      `UPDATE storage.objects SET metadata = coalesce(metadata, '{}'::jsonb) || '{"cacheControl":"max-age=3600"}'
       WHERE bucket_id = 'documents' AND name = $1`, [key],
    ))
    await expect(runAsServiceRole((client) => client.query(
      `UPDATE storage.objects SET version = gen_random_uuid()::text WHERE bucket_id = 'documents' AND name = $1`, [key],
    ))).rejects.toThrow(/retained underlag/)
    await expect(runAsServiceRole((client) => client.query(
      `DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [key],
    ))).rejects.toThrow(/retained underlag/)
    await expect(runAsServiceRole((client) => client.query(
      `UPDATE storage.objects SET name = name || '.moved' WHERE bucket_id = 'documents' AND name = $1`, [key],
    ))).rejects.toThrow(/retained underlag/)
  })

  it('an archive that commits first makes the waiting delete fail (concurrent race)', async () => {
    const { userId, companyId, entryId } = await seedLockedEntry('locked')
    const hash = sha()
    const path = defaultPath(companyId, userId)
    const originalId = await seedSourceDocument(companyId, userId, path, hash)

    await seedStorageObject(path)
    const bytes = storedBytes.get(hash)!
    const { rows: [object] } = await getPool().query(
      `SELECT id, version FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
    )
    const archiver = await getPool().connect()
    try {
      await archiver.query('BEGIN')
      await archiver.query(`SET LOCAL ROLE service_role`)
      await archiver.query(
        `SELECT public.attach_document_to_locked_period_entry(
           $1, $2, $3, 'underlag.pdf', $6, 'application/pdf', $4, 'r', $5, NULL, NULL, 'documents', $7, $8, $9)`,
        [companyId, entryId, path, hash, userId, bytes.length, bytes.toString('base64'), object.id, object.version],
      )
      // The delete blocks on the source row's KEY SHARE lock.
      const pending = getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [
        originalId,
      ])
      const storageRemoval = runAsServiceRole((client) => client.query(
        `DELETE FROM storage.objects WHERE bucket_id = 'documents' AND name = $1`, [path],
      )).then(() => 'deleted', (error: Error) => error.message)
      await new Promise((r) => setTimeout(r, 200))
      await archiver.query('COMMIT')
      await expect(pending).rejects.toThrow(/Bokföringslagen/)
      expect(await storageRemoval).toMatch(/retained underlag.*Bokföringslagen/)
    } finally {
      await archiver.query('ROLLBACK').catch(() => {})
      archiver.release()
    }
  })
})
