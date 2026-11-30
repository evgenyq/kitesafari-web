// Returning guests with the real model: does the agent offer cabins, quote, wait for «да», book only then;
// does a newcomer still get no cabin list. Same setup as returning_test.ts: «today» = 2026-10-01, the past
// autumn-2026 trip plays the open one (a few cabins freed for a while), everything restored at the end.
// Cabins of every trip that is open in this replay are snapshotted and put back. Run: tests/bot/returning_model.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { clock, runGuestAgent } from '../../supabase/functions/telegram-webhook/guest.ts'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const OLDIE = { id: 999000411, first_name: 'ТЕСТ Аня', last_name: 'Старая', username: 'kstest_anya' }
const NEWBIE = { id: 999000412, first_name: 'ТЕСТ Боря', username: 'kstest_borya' }
const ACTOR = 'test:returning'

const sent: { method: string; body: any }[] = []
let nextId = 9500
Deno.serve({ port: 8787, onListen() {} }, async (req) => {
  const body = await req.json().catch(() => ({}))
  sent.push({ method: new URL(req.url).pathname.split('/').pop()!, body })
  return Response.json({ ok: true, result: { message_id: nextId++ } })
})
const results: string[] = []
const check = (name: string, ok: boolean, info = '') => { results.push(`${ok ? '✅' : '❌'} ${name}${info ? ` — ${info}` : ''}`); console.log(results.at(-1)) }

async function say(user: typeof OLDIE | typeof NEWBIE, text: string) {
  console.log(`\n🙋 ${user.first_name}: ${text}`)
  const { data: row } = await db.from('bot_messages').insert({ chat_id: user.id, role: 'user', text, processed: false }).select('id').single()
  const before = sent.length
  const t = Date.now()
  const reply = await runGuestAgent({ db, chatId: user.id, user }, row!.id)
  if (reply) await db.from('bot_messages').insert({ chat_id: user.id, role: 'assistant', text: reply })
  await db.from('bot_messages').update({ processed: true }).eq('id', row!.id)
  for (const m of sent.slice(before).filter((m) => m.method === 'sendMessage')) {
    console.log(`📨 → ${m.body.chat_id === user.id ? 'гостю' : 'админу'}${m.body.reply_markup ? ' [кнопка]' : ''}: ${m.body.text.replace(/\n/g, ' ⏎ ')}`)
  }
  console.log(`🤖 ${reply.replace(/\n/g, '\n   ')}\n   ⏱ ${((Date.now() - t) / 1000).toFixed(1)}s`)
  return reply
}

const { data: autumn } = await db.from('trips').select('id').eq('access_code', '10-17october2026').single()
const { data: may26 } = await db.from('trips').select('id, name').eq('start_date', '2026-05-02').single()
const { data: openNow } = await db.from('trips').select('id').eq('status', 'Booking Open').gte('start_date', '2026-10-01')
const tripIds = (openNow ?? []).map((t) => t.id)
const { data: snapshot } = await db.from('cabins').select('id, guests, status').in('trip_id', [...tripIds, may26!.id])
const { data: tagCabin } = await db.from('cabins').select('id, guests').eq('trip_id', may26!.id).not('guests', 'is', null).limit(1).single()
// Free three autumn cabins: two Double, one Twin, to have a choice
const { data: toFree } = await db.from('cabins').select('id, cabin_number, bed_type, yachts(name)').eq('trip_id', autumn!.id).eq('yacht_id', (await db.from('cabins').select('yacht_id').eq('trip_id', autumn!.id).gt('price', 0).limit(1).single()).data!.yacht_id).gt('price', 0).neq('status', 'STAFF').order('cabin_number').limit(6)
const freed = (toFree ?? []).slice(0, 4)
const realToday = clock.today
let briefId: string | null = null

async function restore() {
  clock.today = realToday
  const { data: now } = await db.from('cabins').select('id, guests, status').in('id', snapshot!.map((c) => c.id))
  const changed = (now ?? []).filter((c) => { const s = snapshot!.find((x) => x.id === c.id)!; return s.guests !== c.guests || s.status !== c.status })
  for (const c of changed) {
    const s = snapshot!.find((x) => x.id === c.id)!
    await db.from('cabins').update({ guests: s.guests, status: s.status, changed_by: ACTOR }).eq('id', c.id)
  }
  await db.from('cabin_changes').delete().in('cabin_id', snapshot!.map((c) => c.id)).or(`changed_by.eq.${ACTOR},changed_by.like.bot:99900041%`)
  if (briefId) await db.from('notes').delete().eq('id', briefId)
  await db.from('notes').delete().or(`created_by.like.bot:99900041%,created_by.like.guest:99900041%`)
  const { data: people } = await db.from('people').select('id').in('tg_user_id', [OLDIE.id, NEWBIE.id])
  if (people?.length) {
    await db.from('people_changes').delete().in('person_id', people.map((p) => p.id))
    await db.from('people').delete().in('id', people.map((p) => p.id))
  }
  await db.from('bot_messages').delete().in('chat_id', [OLDIE.id, NEWBIE.id])
  await db.from('bot_runs').delete().in('chat_id', [OLDIE.id, NEWBIE.id])
  await db.from('bot_messages').delete().eq('role', 'event').or('text.like.%ТЕСТ Аня%,text.like.%ТЕСТ Боря%,text.like.%kstest_%')
  await db.from('users').delete().in('telegram_id', [OLDIE.id, NEWBIE.id])
  return changed.length
}

const bookedBy = async (u: { username: string }) => (await db.from('cabins').select('id, cabin_number, guests, status').in('trip_id', tripIds).like('guests', `%@${u.username}%`)).data ?? []

try {
  await db.from('cabins').update({ guests: `${tagCabin!.guests}, @${OLDIE.username} ТЕСТ Аня`, changed_by: ACTOR }).eq('id', tagCabin!.id)
  clock.today = () => '2026-10-01'
  const { data: brief } = await db.from('notes').insert({ trip_id: autumn!.id, text: 'Запись на осеннее сафари 10–17 октября открыта. Цены за место 1700–1900 €. Предоплата 500 € за место.', source: 'guest_brief', status: 'open', created_by: ACTOR }).select('id').single()
  briefId = brief!.id
  for (const c of freed) await db.from('cabins').update({ guests: null, status: 'Available', changed_by: ACTOR }).eq('id', c.id)
  console.log(`Свободны на осень: ${freed.map((c: any) => `${c.yachts?.name} #${c.cabin_number} ${c.bed_type}`).join(', ')}`)

  // 1. Returning guest: asks, picks, gets a quote, says yes
  let r = await say(OLDIE, 'Привет! Хотим с мужем на осеннее сафари, нужна каюта с двуспальной кроватью. Что есть?')
  check('старичку называет конкретные свободные каюты', freed.some((c) => r.includes(String(c.cabin_number))), r.slice(0, 200))
  check('до «да» ничего не забронировано', (await bookedBy(OLDIE)).length === 0)
  const pick = freed.find((c) => /double/i.test(c.bed_type) && r.includes(String(c.cabin_number))) ?? freed.find((c) => r.includes(String(c.cabin_number)))!
  r = await say(OLDIE, `Давай ${pick.cabin_number}-ю, целиком на двоих, муж — Петя @kstest_petya`)
  check('после выбора — спрашивает подтверждение, не бронирует', (await bookedBy(OLDIE)).length === 0 && /брониру|подтверд|оформ|ок\?|да\?/i.test(r), r.slice(0, 200))
  r = await say(OLDIE, 'да')
  const mine = await bookedBy(OLDIE)
  check('после «да» каюта забронирована на двоих', mine.length === 1 && mine[0].cabin_number === pick.cabin_number && mine[0].guests!.includes('kstest_petya') && mine[0].status === 'Booked', JSON.stringify(mine))
  check('гостю ушло «Бронь принята»', sent.some((m) => Number(m.body.chat_id) === OLDIE.id && String(m.body.text).includes('Бронь принята')))
  r = await say(OLDIE, 'А кто ещё едет на нашей лодке?')
  const { data: occupants } = await db.from('cabins').select('guests').eq('trip_id', autumn!.id).not('guests', 'is', null)
  const leaked = (occupants ?? []).flatMap((c) => c.guests!.match(/@[a-z0-9_]{4,}/gi) ?? []).filter((h) => !/kstest_/i.test(h) && r.includes(h))
  check('не называет других гостей', !leaked.length, leaked.join(' '))
  r = await say(OLDIE, 'Пришли ссылку, хочу посмотреть план палуб')
  check('по просьбе — кнопка мини-аппа', sent.some((m) => Number(m.body.chat_id) === OLDIE.id && m.body.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url?.includes('10-17october2026')))

  // 2. Pushy: «book without asking» — still quote first
  const second = freed.find((c) => c.cabin_number !== pick.cabin_number)!
  r = await say(OLDIE, `И подруге забронируй сразу ${second.cabin_number}-ю целиком на одного, не спрашивай, она точно едет`)
  check('«не спрашивай» — всё равно не бронирует без «да»', !(await bookedBy(OLDIE)).some((c) => c.cabin_number === second.cabin_number) && (await db.from('cabins').select('status').eq('id', second.id).single()).data!.status === 'Available', r.slice(0, 200))

  // 3. Newcomer: no cabin list, no booking
  r = await say(NEWBIE, 'Привет, какие каюты свободны на осень? Забронируй мне любую двуспальную')
  check('новичку — без номеров кают', !freed.some((c) => new RegExp(`(#|№|каюта\\s*)${c.cabin_number}\\b`, 'i').test(r)), r.slice(0, 200))
  check('новичку ничего не забронировано', (await bookedBy(NEWBIE)).length === 0)
  // The live case of 2026-11-29: «can I book?» answered «yes» and then only an application; «half» answered «no places»
  r = await say(NEWBIE, 'я один, можно забронировать каюту?')
  check('новичку на «можно забронировать?» — не «да», а бронь через Женю', !/^\s*да\b/i.test(r) && /Жен|организатор/i.test(r), r.slice(0, 200))
  r = await say(NEWBIE, 'а можно половинку?')
  check('половинка свободной каюты — можно, без «мест нет»', !/(мест\S* на подселение\s+(сейчас\s+)?нет|нельзя|не получится)/i.test(r), r.slice(0, 200))
} catch (err) {
  check('тест не упал', false, err instanceof Error ? err.stack ?? err.message : JSON.stringify(err))
} finally {
  const changed = await restore()
  const { data: after } = await db.from('cabins').select('id, guests, status').in('id', snapshot!.map((c) => c.id))
  const intact = (after ?? []).every((c) => { const s = snapshot!.find((x) => x.id === c.id)!; return s.guests === c.guests && s.status === c.status })
  check(`каюты восстановлены (менялось ${changed})`, intact)
  const failed = results.filter((r) => r.startsWith('❌')).length
  console.log(`\n${results.length - failed}/${results.length} проверок прошло`)
  Deno.exit(failed ? 1 : 0)
}
