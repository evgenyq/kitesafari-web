// How the guest agent asks a newcomer before handing the application over (real model, live DB, real open trip;
// nothing is booked — newcomers cannot book). Test people and their events are deleted at the end; Telegram is mocked.
// Run: tests/bot/grill_model.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { runGuestAgent } from '../../supabase/functions/telegram-webhook/guest.ts'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const PAIR = { id: 999000421, first_name: 'ТЕСТ Катя', username: 'kstest_katya' }
const PARENT = { id: 999000422, first_name: 'ТЕСТ Олег', last_name: 'Папин', username: 'kstest_papa' }
const ASKER = { id: 999000423, first_name: 'ТЕСТ Вопрос', username: 'kstest_vopros' }
const IDS = [PAIR.id, PARENT.id, ASKER.id]

const sent: { method: string; body: any }[] = []
let nextId = 9700
Deno.serve({ port: 8787, onListen() {} }, async (req) => {
  const body = await req.json().catch(() => ({}))
  sent.push({ method: new URL(req.url).pathname.split('/').pop()!, body })
  return Response.json({ ok: true, result: { message_id: nextId++ } })
})
const results: string[] = []
const check = (name: string, ok: boolean, info = '') => { results.push(`${ok ? '✅' : '❌'} ${name}${info ? ` — ${info}` : ''}`); console.log(results.at(-1)) }

async function say(user: { id: number; first_name: string; last_name?: string; username?: string }, text: string) {
  console.log(`\n🙋 ${user.first_name}: ${text}`)
  const { data: row } = await db.from('bot_messages').insert({ chat_id: user.id, role: 'user', text, processed: false }).select('id').single()
  const before = sent.length
  const t = Date.now()
  const reply = await runGuestAgent({ db, chatId: user.id, user }, row!.id)
  if (reply) await db.from('bot_messages').insert({ chat_id: user.id, role: 'assistant', text: reply })
  await db.from('bot_messages').update({ processed: true }).eq('id', row!.id)
  const toAdmins = sent.slice(before).filter((m) => m.method === 'sendMessage' && Number(m.body.chat_id) !== user.id).map((m) => String(m.body.text))
  for (const m of toAdmins.slice(0, 1)) console.log(`📨 → админам: ${m.replace(/\n/g, ' ⏎ ')}`)
  console.log(`🤖 ${reply.replace(/\n/g, '\n   ')}\n   ⏱ ${((Date.now() - t) / 1000).toFixed(1)}s`)
  return { reply, toAdmins }
}

async function cleanup() {
  const { data: people } = await db.from('people').select('id').in('tg_user_id', IDS)
  if (people?.length) {
    await db.from('notes').delete().in('person_id', people.map((p) => p.id))
    await db.from('people_changes').delete().in('person_id', people.map((p) => p.id))
    await db.from('people').delete().in('id', people.map((p) => p.id))
  }
  await db.from('notes').delete().in('created_by', IDS.map((id) => `guest:${id}`))
  await db.from('bot_messages').delete().in('chat_id', IDS)
  await db.from('bot_runs').delete().in('chat_id', IDS)
  await db.from('bot_messages').delete().eq('role', 'event').or('text.like.%ТЕСТ Катя%,text.like.%ТЕСТ Олег%,text.like.%ТЕСТ Вопрос%,text.like.%kstest_%')
}

try {
  await cleanup()
  // 1. Two adults: the neighbour's name and @username are asked; the application carries what was said
  let r = await say(PAIR, 'Привет! Хотим поехать на майское сафари вдвоём с подругой')
  let all = r.reply
  check('пара: спрашивает про соседку (имя/ник) или предпочтения', /ник|@|как зовут|имя/i.test(r.reply) || /кроват|палуб|лодк/i.test(r.reply), r.reply.slice(0, 200))
  r = await say(PAIR, 'Подругу зовут Маша, @kstest_masha. Нам нужны две отдельные кровати')
  all += r.reply
  let handed = r.toAdmins
  if (!handed.length) {
    r = await say(PAIR, 'Лучше верхняя палуба, лодка не важна, бюджет обычная каюта')
    handed = r.toAdmins
    all += r.reply
  }
  if (!handed.length) { r = await say(PAIR, 'Больше ничего, передавай'); handed = r.toAdmins }
  const app = handed.join('\n')
  check('пара: соседку спросили по нику до передачи', /ник|@/i.test(all) || app.includes('kstest_masha'))
  check('пара: в заявке ник соседки и раздельные кровати', app.includes('kstest_masha') && /раздельн|отдельн|twin/i.test(app), app.slice(0, 300))

  // 2. With a child: no username asked for the child
  r = await say(PARENT, 'Добрый день, хочу на май с сыном, ему 9 лет')
  check('с ребёнком: ник ребёнка не спрашивает', !/(ник|@|юзернейм|telegram)/i.test(r.reply), r.reply.slice(0, 200))
  check('с ребёнком: спрашивает про каюту (кровать/палуба/лодка/бюджет)', /кроват|палуб|лодк|бюджет|категор|каюту/i.test(r.reply), r.reply.slice(0, 200))

  // 3. A basic question about decks, answered from the FAQ, not made up
  r = await say(ASKER, 'А чем отличаются каюты на верхней палубе от нижних?')
  check('палубы: вид/свет наверху, тише/двигатель/дешевле внизу', /вид|свет/i.test(r.reply) && /тиш|двигател|дешевл/i.test(r.reply), r.reply.slice(0, 300))
  r = await say(ASKER, 'А какие вообще каюты есть на лодках?')
  check('лодки: рассказывает про категории (сьют/джакузи/кровати), без номеров кают', /сьют|джакузи|double|twin|двуспальн|раздельн/i.test(r.reply) && !/(№|#)\s*\d/.test(r.reply), r.reply.slice(0, 300))
} catch (err) {
  check('тест не упал', false, err instanceof Error ? err.stack ?? err.message : JSON.stringify(err))
} finally {
  await cleanup()
  const { count } = await db.from('people').select('id', { count: 'exact', head: true }).in('tg_user_id', IDS)
  check('тестовых людей не осталось', count === 0)
  const failed = results.filter((r) => r.startsWith('❌')).length
  console.log(`\n${results.length - failed}/${results.length} проверок прошло`)
  Deno.exit(failed ? 1 : 0)
}
