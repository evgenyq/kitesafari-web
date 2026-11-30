import { useState, useEffect } from 'react'

// One answer per trip for the whole session: the admin button and the admin page ask the same thing
const cache = new Map<string, Promise<boolean>>()

/** Asks the server (cabin-guests checks Telegram initData against admin_users). Anything else — not an admin. */
function checkAdmin(tripId: string): Promise<boolean> {
  const initData = window.Telegram?.WebApp?.initData
  if (!initData) return Promise.resolve(false)
  if (!cache.has(tripId)) {
    cache.set(tripId, fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/cabin-guests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
        'X-Telegram-Init-Data': initData,
      },
      body: JSON.stringify({ trip_id: tripId }),
    })
      .then(async (r) => r.ok && (await r.json()).is_admin === true)
      .catch(() => false))
  }
  return cache.get(tripId)!
}

/**
 * Is the current Telegram user an organiser (admin_users)? Decided by the server, not by the client:
 * this only hides the admin UI — every admin action is checked on the server again.
 */
export function useAdmin(tripId: string | undefined) {
  const [isAdmin, setIsAdmin] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!tripId) return
    let alive = true
    setLoading(true)
    checkAdmin(tripId).then((ok) => {
      if (alive) { setIsAdmin(ok); setLoading(false) }
    })
    return () => { alive = false }
  }, [tripId])

  return { isAdmin, loading }
}
