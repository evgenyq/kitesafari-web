// Edge Function: create-booking
// Purpose: Book a cabin from the mini-app (optimistic locking against races)
// or let an admin set a cabin's guests/status directly (admin override).
// cabins is the only source of truth; who/when lands in cabin_changes via a trigger
// (we set cabins.changed_by), mini-app booking details go to notes, and the organisers
// who take notifications get a Telegram message about every booking a guest made himself.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { corsHeaders, handleCors } from '../_shared/cors.ts'
import { getAuthContext } from '../_shared/auth.ts'
import { BOOKING_TYPE_LABELS, bookCabin } from '../_shared/booking.ts'
import type { CreateBookingRequest, CreateBookingResponse, CabinData } from '../_shared/types.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!


serve(async (req) => {
  // Handle CORS preflight
  const corsResponse = handleCors(req)
  if (corsResponse) return corsResponse

  const headers = { ...corsHeaders(req.headers.get('origin')), 'Content-Type': 'application/json' }
  const reply = (body: CreateBookingResponse & Record<string, unknown>, status: number) =>
    new Response(JSON.stringify(body), { status, headers })

  try {
    // Only allow POST
    if (req.method !== 'POST') {
      return reply({ success: false, error: 'Method not allowed' }, 405)
    }

    // Parse request body
    const body: CreateBookingRequest = await req.json()
    const { trip_id, cabin_id, telegram_id, telegram_handle, full_name, booking_type, guests_info, payer_details, admin_override, cabin_status, expected_updated_at } = body

    // Get auth context (validates initData and checks admin status)
    let authContext
    try {
      authContext = await getAuthContext(req)
    } catch (authError) {
      console.error('Auth error:', authError)
      return reply({ success: false, error: 'Authentication failed', error_code: 'AUTH_ERROR' }, 401)
    }

    // Check admin privileges if admin_override requested
    if (admin_override && !authContext.isAdmin) {
      return reply({ success: false, error: 'Admin privileges required', error_code: 'FORBIDDEN' }, 403)
    }

    // Validate required fields (different for admin vs normal)
    if (admin_override) {
      // Admin mode: only need cabin_id, trip_id
      // guests_info is optional - can be empty for Available/STAFF statuses
      if (!trip_id || !cabin_id) {
        return reply({ success: false, error: 'Missing required fields for admin mode', error_code: 'VALIDATION_ERROR' }, 400)
      }
    } else {
      // Normal mode: need all booking fields
      if (!trip_id || !cabin_id || !telegram_id || !telegram_handle || !full_name || !booking_type) {
        return reply({ success: false, error: 'Missing required fields', error_code: 'VALIDATION_ERROR' }, 400)
      }

      // Validate booking type
      if (!(booking_type in BOOKING_TYPE_LABELS)) {
        return reply({ success: false, error: 'Invalid booking type', error_code: 'INVALID_BOOKING_TYPE' }, 400)
      }
    }

    // Initialize Supabase client with service role key
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

    // ====================
    // ADMIN OVERRIDE MODE
    // ====================
    if (admin_override) {
      const { data: cabin, error: cabinError } = await supabase
        .from('cabins')
        .select('id, cabin_number, deck, bed_type, price, status, guests, max_guests, updated_at')
        .eq('id', cabin_id)
        .single<CabinData>()

      if (cabinError || !cabin) {
        console.error('Error fetching cabin:', cabinError)
        return reply({ success: false, error: 'Cabin not found', error_code: 'CABIN_NOT_FOUND' }, 404)
      }

      // Optimistic lock: the admin edited the cabin as of expected_updated_at (sent as-is, full precision);
      // any write since then (guests, status, anything) makes the update match no rows.
      const conflict = () => reply({
        success: false,
        error: 'Cabin was changed by someone else',
        error_code: 'CONFLICT',
        current_guests: cabin.guests ?? '',
        current_status: cabin.status,
      }, 409)
      const lockedAt = expected_updated_at ?? cabin.updated_at
      if (lockedAt !== cabin.updated_at) return conflict()

      const finalStatus = cabin_status || 'Booked'
      const { data: updated, error: updateError } = await supabase
        .from('cabins')
        .update({
          status: finalStatus,
          guests: guests_info || null,
          changed_by: `admin:${authContext.telegramId}`,
        })
        .eq('id', cabin_id)
        .eq('updated_at', lockedAt)
        .select('id')

      if (updateError) {
        console.error('Error updating cabin:', updateError)
        return reply({ success: false, error: 'Failed to update cabin', error_code: 'CABIN_UPDATE_ERROR' }, 500)
      }
      if (!updated || updated.length === 0) return conflict()

      console.log(`✅ Admin override: ${authContext.telegramUsername || authContext.telegramId} set cabin ${cabin.cabin_number} to ${finalStatus}`)

      return reply({ success: true, total_amount: cabin.price, message: 'Cabin updated by admin' }, 201)
    }

    // ====================
    // NORMAL BOOKING MODE — shared with the bot's guest agent (_shared/booking.ts)
    // ====================
    const result = await bookCabin(supabase, {
      trip_id, cabin_id, telegram_id: telegram_id!, telegram_handle: telegram_handle!, full_name: full_name!,
      booking_type: booking_type!, guests_info, payer_details, via: 'miniapp',
    })
    if (!result.ok) {
      const { status, ok: _ok, ...rest } = result
      return reply({ success: false, ...rest }, status)
    }
    return reply({ success: true, booking_id: result.note_id ?? undefined, total_amount: result.total_amount }, 201)

  } catch (error) {
    console.error('Unexpected error:', error)
    return reply({ success: false, error: 'Internal server error', error_code: 'INTERNAL_ERROR' }, 500)
  }
})
