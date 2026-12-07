/**
 * Archive existing company-scoped storage bytes in a locked/closed period.
 * The service downloads and validates the bytes; the same RPC checks and locks
 * storage.objects, verifies the downloaded object identity/version, computes
 * SHA-256, inserts the document and audits the link
 * atomically. No source document is required. No storage writes are performed.
 */

import { z } from 'zod'
import { created, ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import {
  ALLOWED_DOCUMENT_TYPES,
  DOCUMENTS_BUCKET,
  MAX_DOCUMENT_SIZE,
  computeSHA256,
  detectFileMagic,
  isCompanyScopedDocumentPath,
} from '@/lib/core/documents/document-service'

const Body = z
  .object({
    on_duplicate: z.enum(['return_existing', 'reject']).default('return_existing'),
    storage_bucket: z.literal(DOCUMENTS_BUCKET).default(DOCUMENTS_BUCKET),
    storage_path: z.string().min(1).max(1024),
    file_name: z.string().trim().min(1).max(255).optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()

const LockedPeriodAttachment = z.object({
  created: z.boolean(),
  document_id: z.string().uuid(),
  journal_entry_id: z.string().uuid(),
  file_name: z.string(),
  storage_path: z.string(),
  sha256_hash: z.string(),
  created_at: z.string(),
})

registerEndpoint({
  operation: 'journal_entries.locked_period_attach',
  method: 'POST',
  path: '/api/v1/companies/:companyId/journal-entries/:id/locked-period-attachments',
  summary: 'Archive an already-uploaded file as underlag on a verifikat in a locked or closed period.',
  description:
    'Links an object that already exists in the documents storage bucket (under documents/{companyId}/) to a posted or reversed verifikat whose fiscal period is closed or locked. The period stays locked and the verifikat is not modified (no lines, amounts, date, number or status change). The server downloads the object and computes its SHA-256; the same SHA-256 can only be linked once per verifikat, and on_duplicate=reject answers 409 CONFLICT with reason already_linked for repeats (the default preserves 200 with created=false), without creating another document or audit row. A source document row is not required. The RPC locks the existing storage object, verifies the identity and version captured before an uncached download, and computes SHA-256 from the downloaded bytes in the document/link/audit transaction. After archiving no document sharing that object can be deleted. Every new link writes an audit_log row (action LOCKED_PERIOD_ATTACH, table_name journal_entries, record_id = the verifikat) holding the acting user, API key id and name, time, file name, storage path, SHA-256 and the reason. Nothing is ever deleted.',
  useWhen:
    'Underlag that belongs to an already-closed or locked year must be archived against its verifikat, and the ordinary upload/link was refused with "Cannot attach documents to entries in a locked/closed fiscal period".',
  doNotUseFor:
    'Verifikat in an open period: use POST /documents (with journal_entry_id) or /documents/:id/link instead; this route answers CONFLICT (period_open). Changing or unlinking an existing link: not possible on any path.',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'storage_path must be the exact object key and must start with documents/{companyId}/. Legacy keys outside the company prefix are rejected.',
    "storage_bucket is optional and defaults to documents; other buckets are rejected. No source document row is required. Missing objects answer 404 NOT_FOUND (resource: storage_object). Paths outside the company prefix, including another company's object without a document row, answer 400 VALIDATION_ERROR (field: storage_path). Conflicting ownership on an existing document row answers 403 FORBIDDEN (reason: storage_company_mismatch).",
    'Once archived, the original upload can no longer be deleted (DELETE /documents/:id answers 409): its stored file is retained underlag on the verifikat.',
    'An object deleted and recreated or replaced during the request answers 409 CONFLICT with reason storage_object_changed; retry with a new Idempotency-Key to download the current version.',
    'Only PDF, JPEG, PNG and WebP content up to 10 MiB is accepted (checked from the bytes, not the file name).',
    'reason is required and is stored verbatim in the audit trail (max 500 characters).',
    'The default on_duplicate=return_existing preserves 200 with created=false and the existing document. Set on_duplicate=reject to receive 409 CONFLICT with reason already_linked. Reusing the same Idempotency-Key and identical body replays the original response; use a new key for a new attempt.',
    'A dry run only checks the path, that the verifikat exists, the file type and the hash. Role, entry status, period state and duplicate checks run on the real call only.',
  ],
  example: {
    request: {
      on_duplicate: 'reject',
      storage_bucket: 'documents',
      storage_path: 'documents/3f1c…/9a2e…/1700000000000_kvitto.pdf',
      file_name: 'kvitto.pdf',
      reason: 'Underlag till stängt räkenskapsår',
    },
    response: {
      data: {
        created: true,
        document_id: '0e9c…',
        journal_entry_id: 'a8f1…',
        file_name: 'kvitto.pdf',
        storage_path: 'documents/3f1c…/9a2e…/1700000000000_kvitto.pdf',
        sha256_hash: '5d41…',
        created_at: '2026-11-16T10:00:00.000Z',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'documents:write',
  risk: 'medium',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: Body },
  response: { success: dataEnvelope(LockedPeriodAttachment) },
})

/** RPC error prefix to v1 code + details. */
const RPC_ERRORS: Record<string, { code: string; details: Record<string, unknown> }> = {
  LOCKED_ATTACH_INVALID: { code: 'VALIDATION_ERROR', details: { reason: 'invalid_input' } },
  LOCKED_ATTACH_FORBIDDEN: { code: 'FORBIDDEN', details: { reason: 'write_access_required' } },
  LOCKED_ATTACH_COMPANY_MISMATCH: { code: 'FORBIDDEN', details: { reason: 'storage_company_mismatch' } },
  LOCKED_ATTACH_NOT_FOUND: { code: 'NOT_FOUND', details: { resource: 'journal_entry' } },
  LOCKED_ATTACH_SOURCE_NOT_FOUND: {
    code: 'NOT_FOUND',
    details: {
      resource: 'storage_object',
      field: 'storage_path',
      remediation: 'The storage object must exist in the documents bucket under the company prefix.',
    },
  },
  LOCKED_ATTACH_SOURCE_CHANGED: { code: 'CONFLICT', details: { reason: 'storage_object_changed' } },
  LOCKED_ATTACH_ALREADY_LINKED: { code: 'CONFLICT', details: { reason: 'already_linked' } },
  LOCKED_ATTACH_NOT_POSTED: { code: 'CONFLICT', details: { reason: 'entry_not_posted' } },
  LOCKED_ATTACH_PERIOD_OPEN: {
    code: 'CONFLICT',
    details: {
      reason: 'period_open',
      remediation: 'The fiscal period is open: use POST /documents with journal_entry_id or /documents/:id/link.',
    },
  },
}

function lastSegment(path: string): string {
  const segment = path.split('/').pop() ?? ''
  // Storage keys are `{timestamp}_{name}`; strip the timestamp for display.
  return segment.replace(/^\d{10,}_/, '') || segment
}

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'journal_entries.locked_period_attach',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'journal entry id must be a UUID.' },
      })
    }
    const entryId = idParse.data
    const companyId = ctx.companyId!

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const parsed = Body.safeParse(rawBodyResult.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    if (!isCompanyScopedDocumentPath(body.storage_path, companyId)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'storage_path', message: `storage_path must start with documents/${companyId}/.` },
      })
    }

    const { data: entry, error: entryErr } = await ctx.supabase
      .from('journal_entries')
      .select('id')
      .eq('id', entryId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (entryErr) {
      ctx.log.error('locked_period_attach entry pre-check failed', entryErr as Error, { entryId })
      return v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { step: 'entry_check' },
      })
    }
    if (!entry) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'journal_entry' },
      })
    }

    // Capture identity/version BEFORE downloading. The RPC compares them under
    // its storage row lock so delete/recreate and replacement cannot archive
    // bytes from a different object. Fail closed if storage omits either token.
    const { data: object, error: infoError } = await ctx.supabase.storage
      .from(body.storage_bucket)
      .info(body.storage_path)
    if (infoError || !object) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'storage_object', field: 'storage_path' },
      })
    }
    if (!object.id || !object.version) {
      return v1ErrorResponseFromCode('CONFLICT', ctx.log, {
        requestId: ctx.requestId,
        details: { reason: 'storage_object_changed' },
      })
    }

    const { data: blob, error: downloadErr } = await ctx.supabase.storage
      .from(body.storage_bucket)
      .download(body.storage_path, { cacheNonce: object.version }, { cache: 'no-store' })
    if (downloadErr || !blob) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'storage_object', field: 'storage_path' },
      })
    }
    // Bound the extra array buffer, base64 RPC payload and database decoding.
    if (blob.size > MAX_DOCUMENT_SIZE) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'storage_path', reason: 'file_too_large', max_bytes: MAX_DOCUMENT_SIZE },
      })
    }
    const buffer = await blob.arrayBuffer()
    const mimeType = detectFileMagic(new Uint8Array(buffer))
    if (buffer.byteLength === 0 || !mimeType || !ALLOWED_DOCUMENT_TYPES.includes(mimeType)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'storage_path',
          message: `The stored object is not one of: ${ALLOWED_DOCUMENT_TYPES.join(', ')}.`,
        },
      })
    }
    const sha256Hash = await computeSHA256(buffer)
    const fileName = body.file_name ?? lastSegment(body.storage_path)

    if (ctx.dryRun) {
      return dryRunPreview(
        {
          journal_entry_id: entryId,
          file_name: fileName,
          storage_path: body.storage_path,
          sha256_hash: sha256Hash,
          file_size_bytes: buffer.byteLength,
          mime_type: mimeType,
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    const { data, error } = await ctx.supabase.rpc('attach_document_to_locked_period_entry', {
      p_reject_duplicate: body.on_duplicate === 'reject',
      p_company_id: companyId,
      p_journal_entry_id: entryId,
      p_storage_path: body.storage_path,
      p_storage_bucket: body.storage_bucket,
      p_storage_object_id: object.id,
      p_storage_object_version: object.version,
      p_content_base64: Buffer.from(buffer).toString('base64'),
      p_file_name: fileName,
      p_file_size_bytes: buffer.byteLength,
      p_mime_type: mimeType,
      p_sha256_hash: sha256Hash,
      p_reason: body.reason,
      p_actor_user_id: ctx.userId,
      p_api_key_id: ctx.apiKeyId ?? null,
      p_api_key_name: ctx.apiKeyName ?? null,
    })

    if (error) {
      const message = (error as { message?: string }).message ?? ''
      const prefix = message.split(':')[0]
      const mapped = RPC_ERRORS[prefix]
      if (mapped) {
        return v1ErrorResponseFromCode(mapped.code, ctx.log, {
          requestId: ctx.requestId,
          details: mapped.details,
        })
      }
      ctx.log.error('locked_period_attach RPC failed', error as unknown as Error, { entryId })
      return v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { step: 'attach' },
      })
    }

    const result = LockedPeriodAttachment.parse(data)
    return result.created
      ? created(result, { requestId: ctx.requestId })
      : ok(result, { requestId: ctx.requestId })
  },
  { requireIdempotencyKey: true },
)
