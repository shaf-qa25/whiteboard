-- ========================================================================
-- POST-MIGRATION SQL VERIFICATION SUITE
-- FILE: supabase/migrations/verify_rls.sql
-- INSTRUCTIONS: Run this manually in Supabase SQL Editor right after
--               applying 20261113_enable_rls.sql.
--               DO NOT run against production data without reviewing.
--               Wrapped in BEGIN ... ROLLBACK so test rows never persist,
--               even if an assertion fails mid-script.
-- ========================================================================

BEGIN;

-- STEP 1: SETUP TEST SCENARIO (Run as postgres / service_role)
DO $$
BEGIN
  DELETE FROM public."drawing-rooms"
  WHERE id IN (
    '11111111-1111-1111-1111-111111111111',
    '22222222-2222-2222-2222-222222222222',
    '33333333-3333-3333-3333-333333333333',
    '44444444-4444-4444-4444-444444444444',
    '55555555-5555-5555-5555-555555555555'
  );

  INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic", "isPasswordProtected", password, drawing)
  VALUES
    ('11111111-1111-1111-1111-111111111111', 'Public Test Room', 'a0000000-0000-0000-0000-000000000001', true, false, NULL, '[{"id":"pub-el"}]'),
    ('22222222-2222-2222-2222-222222222222', 'Private Test Room', 'a0000000-0000-0000-0000-000000000001', false, true, '$2b$10$tXFj4wMooGH7EK3t3.gnne4x787D.QCNXSdO8uruNp8.BaU7CjBv2', '[{"id":"priv-el"}]'),
    ('44444444-4444-4444-4444-444444444444', 'System Test Room', 'system', true, false, NULL, NULL),
    ('55555555-5555-5555-5555-555555555555', 'Public Password Test Room', 'a0000000-0000-0000-0000-000000000001', true, true, '$2b$10$tXFj4wMooGH7EK3t3.gnne4x787D.QCNXSdO8uruNp8.BaU7CjBv2', '[{"id":"pub-pw-secret"}]');

  RAISE NOTICE 'Setup complete: Public, Private+Password, and System test rooms created.';
END $$;

-- STEP 2: ANONYMOUS ROLE VERIFICATION SUITE
DO $$
DECLARE
  v_rows integer := 0;
  v_caught boolean := false;
BEGIN
  SET LOCAL ROLE anon;

  -- Test 2.1: Anon cannot read private room (Expected: 0 rows)
  SELECT count(*) INTO v_rows FROM public."drawing-rooms" WHERE id = '22222222-2222-2222-2222-222222222222';
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 2.1: Anonymous user cannot read private rooms (0 rows returned)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.1: Anonymous user read private room!';
  END IF;

  -- Test 2.2: Anon can read public room safe metadata columns (Expected: 1 row)
  SELECT count(*) INTO v_rows FROM public."drawing-rooms" WHERE id = '11111111-1111-1111-1111-111111111111';
  IF v_rows = 1 THEN
    RAISE NOTICE '[PASS] Test 2.2: Anonymous user can read public room (1 row returned)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.2: Anonymous user could not read public room!';
  END IF;

  -- Test 2.3: Anon SELECT on password column is blocked
  v_caught := false;
  BEGIN
    EXECUTE 'SELECT password FROM public."drawing-rooms" WHERE id = ''11111111-1111-1111-1111-111111111111''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 2.3: Anonymous SELECT password threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.3: Anonymous user was permitted to SELECT password!';
  END IF;

  -- Test 2.4: Anon UPDATE blocked
  v_caught := false;
  v_rows := 0;
  BEGIN
    EXECUTE 'UPDATE public."drawing-rooms" SET name = ''Anon Tamper'' WHERE id = ''11111111-1111-1111-1111-111111111111''';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      RAISE EXCEPTION '[FAIL] Test 2.4: Anonymous user updated room!';
    END IF;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_caught := true;
  END;
  IF v_caught OR v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 2.4: Anonymous UPDATE securely blocked';
  END IF;

  -- Test 2.5: Anon DELETE blocked
  v_caught := false;
  v_rows := 0;
  BEGIN
    EXECUTE 'DELETE FROM public."drawing-rooms" WHERE id = ''11111111-1111-1111-1111-111111111111''';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      RAISE EXCEPTION '[FAIL] Test 2.5: Anonymous user deleted room!';
    END IF;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_caught := true;
  END;
  IF v_caught OR v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 2.5: Anonymous DELETE securely blocked';
  END IF;

  -- Test 2.6: System room protected from Anon UPDATE
  v_caught := false;
  v_rows := 0;
  BEGIN
    EXECUTE 'UPDATE public."drawing-rooms" SET name = ''Hacked System'' WHERE id = ''44444444-4444-4444-4444-444444444444''';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      RAISE EXCEPTION '[FAIL] Test 2.6: System room was modified by Anon!';
    END IF;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_caught := true;
  END;
  IF v_caught OR v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 2.6: System room protected from Anon UPDATE';
  END IF;

  -- Test 2.7: Anon direct INSERT spoofing guest_* owner is blocked (H-5)
  v_caught := false;
  BEGIN
    EXECUTE 'INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic") VALUES (''33333333-3333-3333-3333-333333333333'', ''Spoof Guest'', ''guest_spoof12345'', true)';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 2.7: Anonymous direct INSERT (guest_* spoofing) blocked';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.7: Anonymous user was permitted to INSERT directly!';
  END IF;

  -- Test 2.8: Anon direct INSERT spoofing owner = system is blocked (H-5)
  v_caught := false;
  BEGIN
    EXECUTE 'INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic") VALUES (''33333333-3333-3333-3333-333333333333'', ''Spoof System'', ''system'', true)';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 2.8: Anonymous direct INSERT (system spoofing) blocked';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.8: Anonymous user was permitted to INSERT system room!';
  END IF;

  -- Test 2.9: Anon SELECT on drawing column (public room) is blocked
  v_caught := false;
  BEGIN
    EXECUTE 'SELECT drawing FROM public."drawing-rooms" WHERE id = ''11111111-1111-1111-1111-111111111111''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 2.9: Anonymous SELECT drawing on public room threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.9: Anonymous user was permitted to SELECT drawing!';
  END IF;

  -- Test 2.10: Anon SELECT on drawing column (public password-protected room) is blocked
  v_caught := false;
  BEGIN
    EXECUTE 'SELECT drawing FROM public."drawing-rooms" WHERE id = ''55555555-5555-5555-5555-555555555555''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 2.10: Anonymous SELECT drawing on password-protected public room threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 2.10: Anonymous user bypassed password gate via direct SELECT drawing!';
  END IF;

  -- Restore privileged role before Step 3 switches to authenticated
  RESET ROLE;
END $$;

-- STEP 3: AUTHENTICATED ROLE VERIFICATION SUITE
DO $$
DECLARE
  v_rows integer := 0;
  v_caught boolean := false;
BEGIN
  SET LOCAL ROLE authenticated;

  -- Test 3.1: Bob (unauthorized) cannot read Alice's private room
  PERFORM set_config('request.jwt.claim.sub', 'b0000000-0000-0000-0000-000000000002', true);
  SELECT count(*) INTO v_rows FROM public."drawing-rooms" WHERE id = '22222222-2222-2222-2222-222222222222';
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 3.1: Unauthorized user Bob cannot read Alice private room (0 rows)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.1: Bob read Alice private room!';
  END IF;

  -- Test 3.2: Alice (owner) CAN read her own private room
  PERFORM set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000001', true);
  SELECT count(*) INTO v_rows FROM public."drawing-rooms" WHERE id = '22222222-2222-2222-2222-222222222222';
  IF v_rows = 1 THEN
    RAISE NOTICE '[PASS] Test 3.2: Owner Alice can read her own private room (1 row)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.2: Alice could not read her own private room!';
  END IF;

  -- Test 3.3: Bob (unauthorized) cannot UPDATE Alice's room
  PERFORM set_config('request.jwt.claim.sub', 'b0000000-0000-0000-0000-000000000002', true);
  UPDATE public."drawing-rooms" SET name = 'Bob Tamper' WHERE id = '11111111-1111-1111-1111-111111111111';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 3.3: Non-owner Bob UPDATE blocked (0 rows affected)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.3: Non-owner Bob modified Alice room!';
  END IF;

  -- Test 3.4: Bob (unauthorized) cannot DELETE Alice's room
  DELETE FROM public."drawing-rooms" WHERE id = '11111111-1111-1111-1111-111111111111';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 3.4: Non-owner Bob DELETE blocked (0 rows affected)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.4: Non-owner Bob deleted Alice room!';
  END IF;

  -- Test 3.5: Client (even Owner) CANNOT update password directly
  PERFORM set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000001', true);
  v_caught := false;
  BEGIN
    EXECUTE 'UPDATE public."drawing-rooms" SET password = ''plaintext_secret'' WHERE id = ''11111111-1111-1111-1111-111111111111''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.5: Client UPDATE on password column threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.5: Client was permitted to update password column directly!';
  END IF;

  -- Test 3.6: Owner Alice CAN update safe columns (e.g. room name)
  UPDATE public."drawing-rooms" SET name = 'Alice Renamed Board' WHERE id = '11111111-1111-1111-1111-111111111111';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 1 THEN
    RAISE NOTICE '[PASS] Test 3.6: Owner Alice successfully updated safe column (1 row affected)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.6: Owner Alice failed to update safe column!';
  END IF;

  -- Test 3.7: Owner Alice CANNOT toggle isPasswordProtected directly (H-5 CLS)
  v_caught := false;
  BEGIN
    EXECUTE 'UPDATE public."drawing-rooms" SET "isPasswordProtected" = false WHERE id = ''22222222-2222-2222-2222-222222222222''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.7: Client UPDATE on isPasswordProtected threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.7: Client was permitted to update isPasswordProtected directly!';
  END IF;

  -- Test 3.8: Owner Alice CANNOT hijack/transfer owner column directly (H-5 CLS)
  v_caught := false;
  BEGIN
    EXECUTE 'UPDATE public."drawing-rooms" SET owner = ''b0000000-0000-0000-0000-000000000002'' WHERE id = ''11111111-1111-1111-1111-111111111111''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.8: Client UPDATE on owner column threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.8: Client was permitted to modify owner column directly!';
  END IF;

  -- Test 3.9: Bob CANNOT INSERT room spoofing Alice's owner UUID (H-5 RLS)
  PERFORM set_config('request.jwt.claim.sub', 'b0000000-0000-0000-0000-000000000002', true);
  v_caught := false;
  BEGIN
    EXECUTE 'INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic") VALUES (''33333333-3333-3333-3333-333333333333'', ''Bob Spoof Alice'', ''a0000000-0000-0000-0000-000000000001'', true)';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.9: Authenticated INSERT spoofing another owner blocked';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.9: Bob inserted room spoofing Alice owner UUID!';
  END IF;

  -- Test 3.10: Alice CANNOT INSERT system-owned room (H-5 RLS)
  PERFORM set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000001', true);
  v_caught := false;
  BEGIN
    EXECUTE 'INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic") VALUES (''33333333-3333-3333-3333-333333333333'', ''Alice System Spoof'', ''system'', true)';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.10: Authenticated INSERT spoofing system owner blocked';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.10: Alice inserted room spoofing system owner!';
  END IF;

  -- Test 3.11: Authenticated Alice CAN INSERT her own room (without password/isPasswordProtected)
  INSERT INTO public."drawing-rooms" (id, name, owner, "isPublic")
  VALUES ('33333333-3333-3333-3333-333333333333', 'Alice Legit Room', 'a0000000-0000-0000-0000-000000000001', true);
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 1 THEN
    RAISE NOTICE '[PASS] Test 3.11: Authenticated owner Alice created her own room (1 row)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.11: Owner Alice failed to INSERT her own room!';
  END IF;

  -- Test 3.12: Authenticated Alice CANNOT UPDATE system room
  UPDATE public."drawing-rooms" SET name = 'Tamper System' WHERE id = '44444444-4444-4444-4444-444444444444';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 3.12: Authenticated user cannot UPDATE system room (0 rows)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.12: Authenticated user modified system room!';
  END IF;

  -- Test 3.13: Authenticated Alice CANNOT DELETE system room
  DELETE FROM public."drawing-rooms" WHERE id = '44444444-4444-4444-4444-444444444444';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE NOTICE '[PASS] Test 3.13: Authenticated user cannot DELETE system room (0 rows)';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.13: Authenticated user deleted system room!';
  END IF;

  -- Test 3.14: Authenticated Bob CANNOT bypass password gate by directly selecting drawing column
  PERFORM set_config('request.jwt.claim.sub', 'b0000000-0000-0000-0000-000000000002', true);
  v_caught := false;
  BEGIN
    EXECUTE 'SELECT drawing FROM public."drawing-rooms" WHERE id = ''55555555-5555-5555-5555-555555555555''';
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := true;
  END;
  IF v_caught THEN
    RAISE NOTICE '[PASS] Test 3.14: Authenticated SELECT drawing threw expected insufficient_privilege';
  ELSE
    RAISE EXCEPTION '[FAIL] Test 3.14: Authenticated user was permitted to SELECT drawing directly!';
  END IF;

  -- Restore privileged role before Step 4 teardown
  RESET ROLE;
END $$;

-- STEP 4: TEARDOWN (Clean up test rooms as privileged role, then ROLLBACK transaction)
DO $$
BEGIN
  DELETE FROM public."drawing-rooms"
  WHERE id IN (
    '11111111-1111-1111-1111-111111111111',
    '22222222-2222-2222-2222-222222222222',
    '33333333-3333-3333-3333-333333333333',
    '44444444-4444-4444-4444-444444444444',
    '55555555-5555-5555-5555-555555555555'
  );
  RAISE NOTICE 'Teardown complete: All test rooms cleaned up.';
  RAISE NOTICE 'ALL 24 SECURITY AUDIT CHECKS PASSED WITH EXPLICIT ASSERTIONS!';
END $$;

ROLLBACK;
