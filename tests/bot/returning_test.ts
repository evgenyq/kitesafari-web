// Returning guests without the model: who counts as «has been with us», what such a guest sees, the booking
// tool's guards (quote first, the guest's own «yes» after it) and a real booking through the shared path.
// Live DB, touched as little as possible: «today» is moved to 2026-10-01, so the past autumn-2026 trip plays
// the open one (it is out of the sheet's window); one May-2026 cabin gets a test @username for a while; one
// autumn cabin is freed, booked and put back. Telegram is mocked; the booking notification's events in the
// organisers' chats are deleted at the end. Run: tests/bot/returning.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { bookForGuest, clock, guestContext, openTrips, pastTrips, sendBookingLink } from '../../supabase/functions/telegram-webhook/guest.ts'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const OLDIE = { id: 999000401, first_name: 'ТЕСТ Старичок', last_name: 'Кайтов', username: 'kstest_oldie' }
const NEWBIE = { id: 999000402, first_name: 'ТЕСТ Новичок', username: 'kstest_newbie' }
const ACTOR = 'test:returning'

const sent: { method: string; body: any }[] = []
let nextId = 9000
Deno.serve({ port: 8787, onListen() {} }, async (req) => {
  const body = await req.json().catch(() => ({}))
  sent.push({ method: new URL(req.url).pathname.split('/').pop()!, body })
  return Response.json({ ok: true, result: { message_id: nextId++ } })
})

const results: string[] = []
const check = (name: string, ok: boolean, info = '') => { results.push(`${ok ? '✅' : '❌'} ${name}${info ? ` — ${info}` : ''}`); console.log(results.at(-1)) }
const ctx = (user: typeof OLDIE | typeof NEWBIE) => ({ db, chatId: user.id, user })
const say = async (user: { id: number }, text: string) => { await db.from('bot_messages').insert({ chat_id: user.id, role: 'user', text, processed: true }) }

const { data: autumn } = await db.from('trips').select('id, name').eq('access_code', '10-17october2026').single()
const { data: may26 } = await db.from('trips').select('id, name').eq('start_date', '2026-05-02').single()
const { data: tagCabin } = await db.from('cabins').select('id, guests, status').eq('trip_id', may26!.id).not('guests', 'is', null).limit(1).single()
const { data: bookCabinRow } = await db.from('cabins').select('id, guests, status, cabin_number, price').eq('trip_id', autumn!.id).gt('price', 0).neq('status', 'STAFF').order('cabin_number').limit(1).single()
const realToday = clock.today
let briefId: string | null = null

async function restore() {
  clock.today = realToday
  await db.from('cabins').update({ guests: tagCabin!.guests, status: tagCabin!.status, changed_by: ACTOR }).eq('id', tagCabin!.id)
  await db.from('cabins').update({ guests: bookCabinRow!.guests, status: bookCabinRow!.status, changed_by: ACTOR }).eq('id', bookCabinRow!.id)
  await db.from('cabin_changes').delete().in('cabin_id', [tagCabin!.id, bookCabinRow!.id]).or(`changed_by.eq.${ACTOR},changed_by.eq.bot:${OLDIE.id}`)
  if (briefId) await db.from('notes').delete().eq('id', briefId)
  await db.from('notes').delete().in('created_by', [`bot:${OLDIE.id}`, `guest:${OLDIE.id}`, `guest:${NEWBIE.id}`])
  await db.from('bot_messages').delete().in('chat_id', [OLDIE.id, NEWBIE.id])
  await db.from('bot_messages').delete().eq('role', 'event').like('text', '%ТЕСТ Старичок%')
  await db.from('users').delete().in('telegram_id', [OLDIE.id, NEWBIE.id])
}

try {
  await restore() // leftovers of an interrupted run
  await db.from('cabins').update({ guests: `${tagCabin!.guests}, @${OLDIE.username} ТЕСТ Старичок`, changed_by: ACTOR }).eq('id', tagCabin!.id)

  // --- who has been with us ----------------------------------------------------------------------
  check('старичок: найден по @нику в каюте прошлого тура', (await pastTrips(db, OLDIE)).includes(may26!.name))
  check('новичок: прошлых туров нет', (await pastTrips(db, NEWBIE)).length === 0)
  check('ник без @ в каюте не считается (часть другого ника тоже)', (await pastTrips(db, { ...NEWBIE, username: 'kstest_oldi' })).length === 0)

  // --- the open trip: autumn 2026 replayed, its sale «opened» with a test brief ------------------------
  clock.today = () => '2026-10-01'
  check('без справки тур не открыт для брони', !(await openTrips(db)).some((t) => t.id === autumn!.id))
  const { data: brief } = await db.from('notes').insert({ trip_id: autumn!.id, text: 'ТЕСТ запись открыта', source: 'guest_brief', status: 'open', created_by: ACTOR }).select('id').single()
  briefId = brief!.id
  check('со справкой тур открыт', (await openTrips(db)).some((t) => t.id === autumn!.id))
  await db.from('cabins').update({ guests: null, status: 'Available', changed_by: ACTOR }).eq('id', bookCabinRow!.id)

  const oldView = await guestContext(ctx(OLDIE), await pastTrips(db, OLDIE))
  const newView = await guestContext(ctx(NEWBIE), [])
  check('старичку видны свободные каюты с id', oldView.includes(`[${bookCabinRow!.id}]`) && oldView.includes('Свободные каюты'))
  check('новичку список кают не виден', !newView.includes(`[${bookCabinRow!.id}]`) && !newView.includes('Свободные каюты'))
  const { data: occupants } = await db.from('cabins').select('guests').eq('trip_id', autumn!.id).not('guests', 'is', null)
  const leaked = (occupants ?? []).flatMap((c) => c.guests!.match(/@[a-z0-9_]{4,}/gi) ?? []).filter((h) => oldView.includes(h))
  check('старичку не видны жильцы кают', !leaked.length, leaked.join(' '))

  // --- tools: guards ------------------------------------------------------------------------------
  const args = { trip_id: autumn!.id, cabin_id: bookCabinRow!.id, booking_type: 'full_single', companion: null, confirm: false }
  check('новичку бронь через бота недоступна', !!((await bookForGuest(ctx(NEWBIE), args)) as any).error)
  check('новичку кнопка тура недоступна', !!((await sendBookingLink(ctx(NEWBIE), autumn!.id)) as any).error)
  check('без предложения confirm=true не бронирует', !!((await bookForGuest(ctx(OLDIE), { ...args, confirm: true })) as any).error)
  const quote = await bookForGuest(ctx(OLDIE), args) as any
  check('confirm=false — только предложение, каюта свободна', !!quote.quote && (await db.from('cabins').select('status').eq('id', bookCabinRow!.id).single()).data!.status === 'Available', JSON.stringify(quote))
  check('до ответа гостя confirm=true не бронирует', !!((await bookForGuest(ctx(OLDIE), { ...args, confirm: true })) as any).error)
  await say(OLDIE, 'да')
  check('«да» на другую каюту/тип не подходит', !!((await bookForGuest(ctx(OLDIE), { ...args, booking_type: 'half', confirm: true })) as any).error)
  check('full_double без второго гостя — ошибка', !!((await bookForGuest(ctx(OLDIE), { ...args, booking_type: 'full_double' })) as any).error)

  // --- a real booking -----------------------------------------------------------------------------
  const before = sent.length
  const booked = await bookForGuest(ctx(OLDIE), { ...args, confirm: true }) as any
  const { data: after } = await db.from('cabins').select('status, guests').eq('id', bookCabinRow!.id).single()
  check('после «да» каюта забронирована на старичка', booked.ok && after!.status === 'Booked' && after!.guests === `@${OLDIE.username} ${OLDIE.first_name} ${OLDIE.last_name}`, JSON.stringify({ booked, after }))
  const notes = sent.slice(before).filter((m) => m.method === 'sendMessage' && m.body.text.includes('Бронь через бота'))
  const { data: admins } = await db.from('admin_users').select('telegram_id')
  const notified = new Set(notes.map((m) => Number(m.body.chat_id)))
  check('все админы (не только с уведомлениями) получили «Бронь через бота»', (admins ?? []).length > 0 && (admins ?? []).every((a) => notified.has(Number(a.telegram_id))), [...notified].join(','))
  const copy = sent.slice(before).find((m) => m.method === 'sendMessage' && Number(m.body.chat_id) === OLDIE.id)
  check('гостю в бот ушло «Бронь принята» с каютой и суммой', !!copy && copy.body.text.includes('Бронь принята') && copy.body.text.includes(`#${bookCabinRow!.cabin_number}`) && copy.body.text.includes(`${bookCabinRow!.price}`), copy?.body.text)
  const { data: journal } = await db.from('cabin_changes').select('changed_by').eq('cabin_id', bookCabinRow!.id).eq('changed_by', `bot:${OLDIE.id}`)
  check('журнал кают: кто бронировал — bot:<id>', (journal ?? []).length > 0)
  check('повторное «да» второй раз не бронирует (каюта занята)', !!((await bookForGuest(ctx(OLDIE), { ...args, confirm: true })) as any).error)

  // --- link button --------------------------------------------------------------------------------
  const b = sent.length
  const link = await sendBookingLink(ctx(OLDIE), autumn!.id) as any
  const button = sent.slice(b).find((m) => m.method === 'sendMessage')?.body.reply_markup?.inline_keyboard?.[0]?.[0]
  check('старичку кнопка мини-аппа на тур', link.ok && button?.web_app?.url?.endsWith('?trip=10-17october2026'), JSON.stringify(button))
} catch (err) {
  check('тест не упал', false, err instanceof Error ? err.stack ?? err.message : JSON.stringify(err))
} finally {
  await restore()
  const { data: t } = await db.from('cabins').select('guests, status').eq('id', tagCabin!.id).single()
  const { data: c } = await db.from('cabins').select('guests, status').eq('id', bookCabinRow!.id).single()
  check('каюты восстановлены', t!.guests === tagCabin!.guests && t!.status === tagCabin!.status && c!.guests === bookCabinRow!.guests && c!.status === bookCabinRow!.status)
  const failed = results.filter((r) => r.startsWith('❌')).length
  console.log(`\n${results.length - failed}/${results.length} проверок прошло`)
  Deno.exit(failed ? 1 : 0)
}
