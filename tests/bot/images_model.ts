// «Show the deck plans / photos»: both agents send the pictures into the chat (real model, live DB read-only,
// Telegram mocked). Run: tests/bot/images_model.sh
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { runAgent, type Ctx } from '../../supabase/functions/telegram-webhook/agent.ts'
import { runGuestAgent } from '../../supabase/functions/telegram-webhook/guest.ts'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const ADMIN_CHAT = 999000431, GUEST = { id: 999000432, first_name: 'ТЕСТ Картинки', username: 'kstest_pics' }
const sent: { method: string; body: any }[] = []
let nextId = 9900
Deno.serve({ port: 8787, onListen() {} }, async (req) => {
  const body = await req.json().catch(() => ({}))
  sent.push({ method: new URL(req.url).pathname.split('/').pop()!, body })
  return Response.json({ ok: true, result: { message_id: nextId++ } })
})
const results: string[] = []
const check = (name: string, ok: boolean, info = '') => { results.push(`${ok ? '✅' : '❌'} ${name}${info ? ` — ${info}` : ''}`); console.log(results.at(-1)) }
const pics = (from: number, chat: number) => sent.slice(from).filter((m) => ['sendPhoto', 'sendMediaGroup'].includes(m.method) && Number(m.body.chat_id) === chat)
const urls = (ms: typeof sent) => ms.flatMap((m) => m.method === 'sendPhoto' ? [m.body.photo] : m.body.media.map((x: any) => x.media))

async function turn(chat: number, text: string, guest: boolean) {
  const { data: row } = await db.from('bot_messages').insert({ chat_id: chat, role: 'user', text, processed: true }).select('id').single()
  const reply = guest ? await runGuestAgent({ db, chatId: chat, user: GUEST }, row!.id)
    : await runAgent({ db, chatId: chat, adminId: chat, adminName: 'Тест' } as Ctx, row!.id)
  if (reply) await db.from('bot_messages').insert({ chat_id: chat, role: 'assistant', text: reply })
  console.log(`\n🙋 ${text}\n🤖 ${reply}`)
}
async function cleanup() {
  await db.from('bot_messages').delete().in('chat_id', [ADMIN_CHAT, GUEST.id])
  await db.from('bot_runs').delete().in('chat_id', [ADMIN_CHAT, GUEST.id])
  await db.from('people').delete().eq('tg_user_id', GUEST.id)
}
const { data: plans } = await db.from('yachts').select('name, deck_plan_urls').in('name', ['Sea Treasure', 'Amarissa'])
const expected = (plans ?? []).flatMap((y) => y.deck_plan_urls ?? [])
try {
  await cleanup()
  let b = sent.length
  await turn(ADMIN_CHAT, 'покажи планы палуб', false)
  let got = urls(pics(b, ADMIN_CHAT))
  check('организатору: планы обеих лодок в чат', expected.length === 2 && expected.every((u) => got.includes(u)), got.join(' '))
  b = sent.length
  await turn(GUEST.id, 'Привет! А можно посмотреть план палуб Amarissa?', true)
  got = urls(pics(b, GUEST.id))
  const am = (plans ?? []).find((y) => y.name === 'Amarissa')!.deck_plan_urls![0]
  check('гостю: план Amarissa в чат', got.includes(am), got.join(' '))
  b = sent.length
  await turn(GUEST.id, 'а фотки Sea Treasure есть?', true)
  check('гостю: фото Sea Treasure (альбом)', pics(b, GUEST.id).length > 0)
} catch (err) {
  check('тест не упал', false, err instanceof Error ? err.stack ?? err.message : String(err))
} finally {
  await cleanup()
  const failed = results.filter((r) => r.startsWith('❌')).length
  console.log(`\n${results.length - failed}/${results.length} проверок прошло`)
  Deno.exit(failed ? 1 : 0)
}
