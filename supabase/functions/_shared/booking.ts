// A guest books a cabin for himself: from the mini-app (create-booking) or through the bot's guest agent
// (telegram-webhook/guest.ts). One path, so both get the same checks, the same race protection and the same
// note + notification. cabins stays the only source of truth; cabin_changes is written by a trigger
// from cabins.changed_by.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { tg } from './telegram.ts'
import type { BookingType, CabinData, CabinStatus } from './types.ts'

export const BOOKING_TYPE_LABELS: Record<BookingType, string> = {
  full_single: 'каюта целиком, один',
  full_double: 'каюта целиком, вдвоём',
  half: 'половина каюты',
  join: 'подселение',
}

export interface BookingInput {
  trip_id: string
  cabin_id: string
  telegram_id: number
  telegram_handle: string // "@username"; empty when the person has none
  full_name: string
  booking_type: BookingType
  guests_info?: string | null // full_double: who else; replaces the default "@handle Name"
  payer_details?: string | null
  via: 'miniapp' | 'bot'
}

export type BookingResult =
  | { ok: true; note_id: string | null; total_amount: number; cabin_number: number; guests: string; place: string }
  | { ok: false; status: number; error: string; error_code: string; current_status?: CabinStatus }

const VIA_RU = { miniapp: 'мини-апп', bot: 'бота' }

export async function bookCabin(db: SupabaseClient, input: BookingInput): Promise<BookingResult> {
  const { trip_id, cabin_id, telegram_id, telegram_handle: handle, full_name: name, booking_type, guests_info, payer_details, via } = input
  if (!(booking_type in BOOKING_TYPE_LABELS)) return { ok: false, status: 400, error: 'Invalid booking type', error_code: 'INVALID_BOOKING_TYPE' }
  const actor = `${via}:${telegram_id}`

  // Make sure we know this Telegram user (lets the bot write to them later); existing users are left as is
  const nameParts = name.split(' ')
  const { error: userError } = await db.from('users').upsert({
    telegram_id,
    username: handle.startsWith('@') ? handle.slice(1) : handle || null,
    first_name: nameParts[0] || '',
    last_name: nameParts.slice(1).join(' ') || '',
  }, { onConflict: 'telegram_id', ignoreDuplicates: true })
  if (userError) {
    console.error('Error saving user:', userError)
    return { ok: false, status: 500, error: 'Failed to save user', error_code: 'USER_CREATE_ERROR' }
  }

  const { data: cabin, error: cabinError } = await db
    .from('cabins')
    .select('id, trip_id, cabin_number, deck, bed_type, price, status, guests, max_guests, updated_at')
    .eq('id', cabin_id)
    .single<CabinData & { trip_id: string }>()
  if (cabinError || !cabin || cabin.trip_id !== trip_id) {
    if (cabinError) console.error('Error fetching cabin:', cabinError)
    return { ok: false, status: 404, error: 'Cabin not found', error_code: 'CABIN_NOT_FOUND' }
  }

  const currentStatus = cabin.status
  if (booking_type === 'join') {
    if (currentStatus !== 'Half Available') {
      return { ok: false, status: 409, error: 'Cabin is not available for joining', error_code: 'CABIN_NOT_HALF_AVAILABLE', current_status: currentStatus }
    }
  } else if (currentStatus !== 'Available') {
    return { ok: false, status: 409, error: 'Cabin is not available', error_code: 'CABIN_NOT_AVAILABLE', current_status: currentStatus }
  }

  const guest = [handle, name].filter(Boolean).join(' ')
  let total: number
  let newStatus: CabinStatus
  let guests: string
  if (booking_type === 'half') {
    total = cabin.price / 2
    newStatus = 'Half Available'
    guests = guests_info || guest
  } else if (booking_type === 'join') {
    total = cabin.price / 2
    newStatus = 'Booked'
    const current = cabin.guests || ''
    guests = current.trim() ? `${current}, ${guest}` : guest
  } else {
    total = cabin.price
    newStatus = 'Booked'
    guests = guests_info || guest
  }

  // Optimistic lock: only if nothing changed since we read the cabin (join builds on cabin.guests)
  const { data: updated, error: updateError } = await db
    .from('cabins')
    .update({ status: newStatus, guests, changed_by: actor })
    .eq('id', cabin_id)
    .eq('status', currentStatus)
    .eq('updated_at', cabin.updated_at)
    .select('id')
  if (updateError) {
    console.error('Error updating cabin:', updateError)
    return { ok: false, status: 500, error: 'Failed to update cabin', error_code: 'CABIN_UPDATE_ERROR' }
  }
  if (!updated?.length) {
    console.warn(`Race condition for cabin ${cabin_id}, status was ${currentStatus}`)
    return { ok: false, status: 409, error: 'Cabin was just booked by someone else', error_code: 'RACE_CONDITION', current_status: currentStatus }
  }

  // The cabin is booked; what follows is logged on failure but never fails the booking
  const label = BOOKING_TYPE_LABELS[booking_type]
  const noteLines = [
    `Бронь через ${VIA_RU[via]}: ${guest}, каюта ${cabin.cabin_number} (${cabin.deck}), ${label}, ${total}.`,
    guests_info && guests_info !== guests ? `Гости: ${guests_info}` : null,
    payer_details ? `Плательщик: ${payer_details}` : null,
  ].filter(Boolean).join('\n')
  const { data: note, error: noteError } = await db.from('notes')
    .insert({ trip_id, text: noteLines, created_by: actor, source: via === 'miniapp' ? 'miniapp' : 'guest' })
    .select('id').single()
  if (noteError) console.error('Error saving booking note:', noteError, '\nNote text:', noteLines)

  const { data: placeRow } = await db.from('cabins').select('yachts(name), trips(name)').eq('id', cabin_id).single()
  const place = `${(placeRow as any)?.trips?.name ?? ''}, ${(placeRow as any)?.yachts?.name ?? ''} #${cabin.cabin_number}`
  console.log(`✅ Booking via ${via}: ${handle} in cabin ${cabin.cabin_number}`)

  // Every booking reaches every organiser (whatever their notify setting) and the guest himself, so he has
  // the booking in his Telegram. The sheet follows by itself (DB trigger → sheet-sync).
  const notify = async () => {
    const { data: admins } = await db.from('admin_users').select('telegram_id')
    const text = `🆕 Бронь через ${VIA_RU[via]}: ${guest}\n${place} (${cabin.deck}) — ${label}, ${total} €` +
      `\nВ каюте теперь: ${guests}${payer_details ? `\nПлательщик: ${payer_details}` : ''}`
    for (const admin of admins ?? []) {
      if (Number(admin.telegram_id) === Number(telegram_id)) continue // an organiser booking for himself gets the guest's copy below
      try {
        await tg('sendMessage', { chat_id: admin.telegram_id, text })
        // "[от гостя] " marks text typed by an outsider: the bot's agent reads it as data (telegram-webhook/notify.ts)
        await db.from('bot_messages').insert({ chat_id: admin.telegram_id, role: 'event', text: `[от гостя] Бронь через ${VIA_RU[via]}: ${guest} — ${place}, ${label}. В каюте теперь: ${guests}` })
      } catch (e) {
        console.error('booking notify:', e)
      }
    }
    const mine = `✅ Бронь принята\n\n${place}\n${cabin.deck}, ${cabin.bed_type} — ${label}\nВ каюте: ${guests}\nСумма: ${total} €\n\nПро предоплату и детали напишут организаторы. Если что-то не так — просто ответь здесь.`
    try {
      await tg('sendMessage', { chat_id: telegram_id, text: mine })
      // The bot's guest agent sees what the guest was told
      await db.from('bot_messages').insert({ chat_id: telegram_id, role: 'assistant', text: mine })
    } catch (e) {
      console.error('booking: guest copy not sent (has he started the bot?):', e)
    }
  }
  const background = notify().catch((err) => console.error('booking notify failed:', err))
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime
  if (runtime) runtime.waitUntil(background)
  else await background // tests and local runs: finish before returning

  return { ok: true, note_id: note?.id ?? null, total_amount: total, cabin_number: cabin.cabin_number, guests, place }
}
