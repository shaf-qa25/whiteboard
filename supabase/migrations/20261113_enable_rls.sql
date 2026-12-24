-- ========================================================================
-- MIGRATION: 20261113_enable_rls.sql (HARDENED - SERVER-ONLY ROOM CREATION)
-- DESCRIPTION:
--   1. Enables Row Level Security (RLS) on public."drawing-rooms".
--   2. Dynamically drops ALL existing policies to eliminate permissive overrides.
--   3. Enforces strict row-level SELECT, INSERT, UPDATE, DELETE security.
--   4. Eliminates security_definer view risk: drops any public view.
--   5. Implements Column-Level Security (CLS):
--      - Revokes table-level and column-level SELECT on "password" from
--        anon, authenticated, and PUBLIC roles.
--      - Revokes direct `anon` INSERT entirely (guest room creation is
--        strictly server-side via POST /api/room/create with signed tokens).
--      - Restricts direct client UPDATE to safe columns only (excludes
--        `password`, `owner`, and `isPasswordProtected` so password state
--        always stays synchronized on the server).
--   6. Protects system-owned rooms and prevents ownership tampering.
-- ========================================================================

-- 1. Wrap entire migration in a transaction for atomic rollback safety
BEGIN;

-- 2. Enable Row Level Security on drawing-rooms table
ALTER TABLE public."drawing-rooms" ENABLE ROW LEVEL SECURITY;

-- 2. Dynamically drop ALL existing policies on "drawing-rooms" to eliminate any legacy permissive rules
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'drawing-rooms'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public."drawing-rooms"', pol.policyname);
  END LOOP;
END $$;

-- 3. Safely drop legacy views without CASCADE to prevent unintended object deletion
DROP VIEW IF EXISTS public.rooms_safe;
DROP VIEW IF EXISTS public.drawing_rooms_safe;

-- 4. SELECT: Anyone (anon, guests, users) can read PUBLIC rooms
CREATE POLICY "Allow read public rooms" ON public."drawing-rooms"
FOR SELECT
USING ("isPublic" = true);

-- 5. SELECT: Authenticated room owners can read their own rooms (public or private)
CREATE POLICY "Allow owners to read own rooms" ON public."drawing-rooms"
FOR SELECT
USING (auth.uid() IS NOT NULL AND auth.uid()::text = owner);

-- 6. INSERT: Restrict direct INSERT to authenticated users creating their own room only.
--    Anonymous/guest room creation MUST go through POST /api/room/create (server service_role)
--    to prevent unverified guest owner spoofing.
CREATE POLICY "Allow authenticated owner room creation" ON public."drawing-rooms"
FOR INSERT
WITH CHECK (
  auth.uid() IS NOT NULL
  AND owner != 'system'
  AND auth.uid()::text = owner
);

-- 7. UPDATE: Only authenticated owner can update; system rooms protected & ownership transfer blocked
CREATE POLICY "Allow owner to update room" ON public."drawing-rooms"
FOR UPDATE
USING (
  auth.uid() IS NOT NULL
  AND auth.uid()::text = owner
  AND owner != 'system'
)
WITH CHECK (
  auth.uid() IS NOT NULL
  AND auth.uid()::text = owner
  AND owner != 'system'
);

-- 8. DELETE: Only authenticated owner can delete their own rooms; system rooms strictly protected
CREATE POLICY "Allow owner to delete room" ON public."drawing-rooms"
FOR DELETE
USING (
  auth.uid() IS NOT NULL
  AND auth.uid()::text = owner
  AND owner != 'system'
);

-- 9. Column-Level Security (CLS):
-- Revoke all table-level and column-level privileges from anon, authenticated, and PUBLIC.
REVOKE ALL ON TABLE public."drawing-rooms" FROM anon, authenticated, public;
REVOKE ALL (password, drawing) ON TABLE public."drawing-rooms" FROM anon, authenticated, public;

-- Grant SELECT only on safe non-sensitive metadata columns (password and drawing are NEVER
-- readable directly by clients; all canvas reads go through server-authorized GET /api/room/[roomId])
GRANT SELECT (id, name, owner, "isPublic", "isPasswordProtected", created_at, updated_at)
  ON TABLE public."drawing-rooms" TO anon, authenticated;

-- Allow direct INSERT only for authenticated role on safe columns (password is server-only; anon revoked)
GRANT INSERT (id, name, owner, "isPublic", drawing, created_at, updated_at)
  ON TABLE public."drawing-rooms" TO authenticated;

-- Allow direct UPDATE only for authenticated owners on safe non-security columns
-- (excludes owner, password, and isPasswordProtected — managed server-side only)
GRANT UPDATE (name, "isPublic", drawing, updated_at)
  ON TABLE public."drawing-rooms" TO authenticated;

-- Allow authenticated owners to delete their rooms (filtered by RLS)
GRANT DELETE ON TABLE public."drawing-rooms" TO authenticated;

COMMIT;
