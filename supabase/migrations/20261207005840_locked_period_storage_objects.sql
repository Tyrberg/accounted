-- Serialize retention with the storage service's actual deletion, including
-- service-role removals after the source document row has already committed.
-- The RPC's FOR SHARE on this same row orders archive against DELETE/UPDATE.
CREATE FUNCTION public.protect_archived_document_object()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Stored bytes are addressed by bucket, key and version: replacing a file
  -- writes a new version, moving it changes the key. Only those identity
  -- columns are guarded on UPDATE. Comparing whole rows would refuse every
  -- update, because a BEFORE trigger sees generated columns such as
  -- path_tokens as NULL in NEW, and it would also refuse the storage service's
  -- own bookkeeping (access times, metadata backfills on upgrade) that leaves
  -- the bytes untouched.
  IF TG_OP = 'UPDATE'
     AND (NEW.id, NEW.bucket_id, NEW.name, NEW.version)
         IS NOT DISTINCT FROM (OLD.id, OLD.bucket_id, OLD.name, OLD.version) THEN
    RETURN NEW;
  END IF;
  IF OLD.bucket_id = 'documents' AND EXISTS (
    SELECT 1 FROM public.document_attachments da
     WHERE da.journal_entry_id IS NOT NULL
       AND (
         da.storage_path = OLD.name
         OR 'documents/' || da.company_id::text || '/' ||
            substr(da.storage_path, length('documents/') + 1) = OLD.name
         OR (left(da.storage_path, length('documents/' || da.company_id::text || '/'))
                = 'documents/' || da.company_id::text || '/'
             AND 'documents/' || substr(da.storage_path,
                   length('documents/' || da.company_id::text || '/') + 1) = OLD.name)
       )
  ) THEN
    RAISE EXCEPTION 'Cannot remove or change stored file: retained underlag (Bokföringslagen)';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_archived_document_object() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER protect_archived_document_object
  BEFORE DELETE OR UPDATE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION public.protect_archived_document_object();


-- Keep the existing endpoint/RPC as the only archive path. The trusted
-- service captures object identity/version before an uncached download; verify
-- both under the same row lock that serializes retention with removal/update.
-- Replace the shipped signature directly; no intermediate RPC contracts.
-- Match the retention trigger's two legacy-key expressions. The direct-key
-- branch already uses idx_document_attachments_storage_path. Each OR branch
-- can now use an index instead of scanning all documents for a storage write.
CREATE INDEX idx_document_retained_scoped_key ON public.document_attachments
  (('documents/' || company_id::text || '/' ||
    substr(storage_path, length('documents/') + 1)))
  WHERE journal_entry_id IS NOT NULL;
CREATE INDEX idx_document_retained_legacy_key ON public.document_attachments
  (('documents/' || substr(storage_path,
     length('documents/' || company_id::text || '/') + 1)))
  WHERE journal_entry_id IS NOT NULL
    AND left(storage_path, length('documents/' || company_id::text || '/'))
      = 'documents/' || company_id::text || '/';

DROP FUNCTION public.attach_document_to_locked_period_entry(
  uuid, uuid, text, text, bigint, text, text, text, uuid, uuid, text
);

CREATE FUNCTION public.attach_document_to_locked_period_entry(
  p_company_id        uuid,
  p_journal_entry_id  uuid,
  p_storage_path      text,
  p_file_name         text,
  p_file_size_bytes   bigint,
  p_mime_type         text,
  p_sha256_hash       text,
  p_reason            text,
  p_actor_user_id     uuid,
  p_api_key_id        uuid DEFAULT NULL,
  p_api_key_name      text DEFAULT NULL,
  p_storage_bucket    text DEFAULT 'documents',
  p_content_base64    text DEFAULT NULL,
  p_storage_object_id uuid DEFAULT NULL,
  p_storage_object_version text DEFAULT NULL,
  p_reject_duplicate boolean DEFAULT true
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role    text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_reason      text := btrim(coalesce(p_reason, ''));
  v_file_name   text := btrim(coalesce(p_file_name, ''));
  v_sha         text := lower(btrim(coalesce(p_sha256_hash, '')));
  v_legacy_path text;
  v_role        text;
  v_entry       record;
  v_content     bytea;
  v_content_sha text;
  v_object      record;
  v_existing    record;
  v_doc_id      uuid;
  v_created_at  timestamptz;
BEGIN
  -- Service role only: the trusted server supplies downloaded storage bytes.
  -- A JWT caller must never be able to supply arbitrary bytes or hashes.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_FORBIDDEN: service role required'
      USING ERRCODE = '42501';
  END IF;

  IF p_storage_bucket IS DISTINCT FROM 'documents' OR p_content_base64 IS NULL THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: documents bucket and stored bytes are required';
  END IF;
  IF length(p_content_base64) > 13981016 OR p_file_size_bytes > 10485760 THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: stored object exceeds 10 MiB';
  END IF;
  BEGIN
    v_content := decode(p_content_base64, 'base64');
  EXCEPTION WHEN invalid_parameter_value THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: invalid stored bytes';
  END;
  v_content_sha := encode(extensions.digest(v_content, 'sha256'), 'hex');
  IF octet_length(v_content) = 0
     OR p_file_size_bytes IS DISTINCT FROM octet_length(v_content)::bigint
     OR v_sha IS DISTINCT FROM v_content_sha THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: stored bytes, size and sha256 must match';
  END IF;
  -- Compute the authoritative hash inside the insert/audit transaction.
  v_sha := v_content_sha;
  IF v_reason = '' OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: reason is required (max 500 characters)';
  END IF;
  IF v_file_name = '' OR length(v_file_name) > 255 THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: file_name is required (max 255 characters)';
  END IF;
  IF p_storage_path IS NULL
     OR left(p_storage_path, length('documents/' || p_company_id::text || '/'))
        <> 'documents/' || p_company_id::text || '/'
     -- Reject `.`/`..` path segments only; dots inside a file name
     -- (receipt..pdf) are legitimate and preserved by sanitizeFileName().
     OR p_storage_path ~ '(^|/)\.\.?(/|$)' THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_INVALID: storage_path must be under documents/<companyId>/';
  END IF;
  -- The same object under the legacy documents/<userId>/ key layout (see
  -- documentStoragePathCandidates in lib/core/documents/document-service.ts).
  v_legacy_path := 'documents/' || substr(p_storage_path, length('documents/' || p_company_id::text || '/') + 1);

  SELECT cm.role INTO v_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id AND cm.user_id = p_actor_user_id;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_FORBIDDEN: actor lacks write access to the company'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize concurrent attaches to the same verifikat without locking (or
  -- writing) the journal_entries row itself.
  PERFORM pg_advisory_xact_lock(hashtextextended('locked_period_attach:' || p_journal_entry_id::text, 0));

  SELECT je.id, je.status, je.voucher_series, je.voucher_number, je.company_id,
         fp.id AS period_id, fp.is_closed, fp.locked_at
    INTO v_entry
    FROM public.journal_entries je
    JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
   WHERE je.id = p_journal_entry_id;

  IF NOT FOUND OR v_entry.company_id <> p_company_id THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_NOT_FOUND: journal entry not found';
  END IF;

  -- Storage is WORM for application callers. Lock the exact object until
  -- commit, including when no upload document row ever existed. The company
  -- prefix above establishes tenancy; legacy unscoped keys remain refused.
  SELECT o.id, o.version INTO v_object FROM storage.objects o
   WHERE o.bucket_id = p_storage_bucket AND o.name = p_storage_path
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_SOURCE_NOT_FOUND: storage object not found';
  END IF;
  IF p_storage_object_id IS NULL OR nullif(p_storage_object_version, '') IS NULL
     OR v_object.id IS DISTINCT FROM p_storage_object_id
     OR v_object.version IS DISTINCT FROM p_storage_object_version THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_SOURCE_CHANGED: storage object identity or version changed; download again';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.document_attachments da
     WHERE da.storage_path IN (p_storage_path, v_legacy_path) AND da.company_id <> p_company_id
  ) THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_COMPANY_MISMATCH: storage object belongs to another company';
  END IF;

  -- A repeat has no writes. Strict callers get an explicit conflict; the
  -- public v1 default can return the existing document for compatibility.
  SELECT da.* INTO v_existing
    FROM public.document_attachments da
   WHERE da.journal_entry_id = p_journal_entry_id
     AND da.company_id = p_company_id
     AND (lower(da.sha256_hash) = v_sha OR da.storage_path IN (p_storage_path, v_legacy_path))
   LIMIT 1;

  IF FOUND THEN
    IF p_reject_duplicate IS FALSE THEN
      RETURN jsonb_build_object(
        'created', false, 'document_id', v_existing.id,
        'journal_entry_id', p_journal_entry_id, 'file_name', v_existing.file_name,
        'storage_path', v_existing.storage_path, 'sha256_hash', coalesce(v_existing.sha256_hash, v_sha),
        'created_at', v_existing.created_at
      );
    END IF;
    RAISE EXCEPTION 'LOCKED_ATTACH_ALREADY_LINKED: sha256 already linked to this journal entry';
  END IF;

  IF v_entry.status NOT IN ('posted', 'reversed') THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_NOT_POSTED: journal entry status is %', v_entry.status;
  END IF;

  IF NOT (v_entry.is_closed OR v_entry.locked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'LOCKED_ATTACH_PERIOD_OPEN: the fiscal period is open; use the ordinary document link';
  END IF;

  -- Preserve the original upload-row lock and shared-object retention
  -- guarantee where a source document exists. Absence is now allowed.
  PERFORM 1
     FROM public.document_attachments da
    WHERE da.company_id = p_company_id
      AND da.storage_path IN (p_storage_path, v_legacy_path)
      FOR KEY SHARE;

  PERFORM set_config('gnubok.allow_locked_period_attach', p_journal_entry_id::text, true);

  INSERT INTO public.document_attachments
    (user_id, company_id, storage_path, file_name, file_size_bytes, mime_type,
     sha256_hash, version, is_current_version, uploaded_by, upload_source,
     journal_entry_id)
  VALUES
    (p_actor_user_id, p_company_id, p_storage_path, v_file_name, p_file_size_bytes, p_mime_type,
     v_sha, 1, true, p_actor_user_id, 'api',
     p_journal_entry_id)
  RETURNING id, created_at INTO v_doc_id, v_created_at;

  PERFORM set_config('gnubok.allow_locked_period_attach', '', true);

  INSERT INTO public.audit_log
    (user_id, company_id, actor_id, action, table_name, record_id, new_state, description)
  VALUES
    (p_actor_user_id, p_company_id, p_actor_user_id, 'LOCKED_PERIOD_ATTACH', 'journal_entries',
     p_journal_entry_id,
     jsonb_build_object(
       'document_id', v_doc_id,
       'journal_entry_id', p_journal_entry_id,
       'voucher_series', v_entry.voucher_series,
       'voucher_number', v_entry.voucher_number,
       'file_name', v_file_name,
       'storage_path', p_storage_path,
       'storage_bucket', p_storage_bucket,
       'storage_object_id', v_object.id,
       'storage_object_version', v_object.version,
       'sha256_hash', v_sha,
       'file_size_bytes', p_file_size_bytes,
       'mime_type', p_mime_type,
       'reason', v_reason,
       'api_key_id', p_api_key_id,
       'api_key_name', p_api_key_name,
       'fiscal_period_id', v_entry.period_id,
       'period_is_closed', v_entry.is_closed,
       'period_locked_at', v_entry.locked_at
     ),
     'Underlag ' || v_file_name || ' arkiverat mot verifikat i låst/stängd period: ' || v_reason);

  RETURN jsonb_build_object(
    'created', true,
    'document_id', v_doc_id,
    'journal_entry_id', p_journal_entry_id,
    'file_name', v_file_name,
    'storage_path', p_storage_path,
    'sha256_hash', v_sha,
    'created_at', v_created_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.attach_document_to_locked_period_entry(
  uuid, uuid, text, text, bigint, text, text, text, uuid, uuid, text, text, text, uuid, text, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_document_to_locked_period_entry(
  uuid, uuid, text, text, bigint, text, text, text, uuid, uuid, text, text, text, uuid, text, boolean
) TO service_role;

NOTIFY pgrst, 'reload schema';
