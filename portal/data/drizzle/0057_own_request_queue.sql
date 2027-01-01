-- The front door reads its own request's place in line, and which of the five
-- admitted places are taken, from one function. A prospect sees the trial
-- page's waiting view only for a request it owns, so the function is the only
-- read the front door needs here: no table is granted to portal_prospect.
--
-- The function runs as its definer so it can count the waiting queue and the
-- held places, which the front door's role cannot read. It is the identity
-- check that makes it safe: the request must name the address the session
-- bound (public.bound_address(), migration 0012), the same predicate the
-- own_request row policy uses. Any other request, and an unbound session,
-- yields no row at all, so a caller learns nothing about another visitor's id.
--
-- What it returns is the request's queue position, from 1 in submit order among
-- the requests waiting for a place, or null when it is not waiting; and for
-- places 1 to 5 (ADMITTED_DEMOS in portal/data/src/demoStates.ts) whether each
-- is taken. Nothing else: no label, no address, no other demo id.
--
-- The holding rule is the one heldDemoBindings in portal/data/src/demoReads.ts
-- applies: the latest state is a slot-holding state, or FAILED while its
-- hostname is still registered and not retired.
CREATE FUNCTION "portal"."own_request_queue"("p_demo_id" uuid)
RETURNS TABLE ("queue_position" integer, "places" boolean[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH latest AS (
    SELECT DISTINCT ON (e.demo_id) e.demo_id, e.to_state
      FROM portal.demo_state_event AS e
     ORDER BY e.demo_id, e.sequence DESC
  ),
  waiting AS (
    SELECT r.demo_id,
           row_number() OVER (ORDER BY r.submitted_at, r.demo_id)::integer AS rn
      FROM portal.demo_request AS r
      JOIN latest AS l ON l.demo_id = r.demo_id
     WHERE l.to_state = 'WAITING'
  ),
  held AS (
    SELECT b.slot
      FROM portal.demo_slot_binding AS b
      JOIN latest AS l ON l.demo_id = b.demo_id
      LEFT JOIN portal.hostname_register AS h ON h.demo_id = b.demo_id
      LEFT JOIN portal.hostname_retirement AS t ON t.label = h.label
     WHERE l.to_state IN ('CLAIMED', 'PROVISIONING', 'LIVE', 'EXTENDED',
                          'EXPIRING', 'REBUILDING', 'PROMOTING')
        OR (l.to_state = 'FAILED' AND h.label IS NOT NULL AND t.retired_at IS NULL)
  )
  SELECT w.rn,
         ARRAY(
           SELECT EXISTS (SELECT 1 FROM held AS h WHERE h.slot = s.n)
             FROM generate_series(1, 5) AS s(n)
            ORDER BY s.n
         )
    FROM portal.demo_request AS m
    LEFT JOIN waiting AS w ON w.demo_id = m.demo_id
   WHERE m.demo_id = "p_demo_id"
     AND m.verified_address = public.bound_address()
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "portal"."own_request_queue"(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "portal"."own_request_queue"(uuid) TO "portal_prospect";
