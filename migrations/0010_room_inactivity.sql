ALTER TABLE public_practice_rooms ADD COLUMN IF NOT EXISTS creator_last_active_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS public_practice_rooms_creator_activity ON public_practice_rooms(creator_last_active_at) WHERE status = 'open';
-- Authenticated rooms reuse expiry_at as a creator-activity deadline rather than
-- creating a second clock. Existing active games are never expired here.
UPDATE rooms SET expiry_at = now() + interval '5 minutes' WHERE status = 'open';
