// Edge Function: telegram-webhook — the @kitesafaribot entry point.
//   /start [access_code]   → anyone: button that opens the Mini App
//   /start hi[_<tag>]      → greeting of the guest agent; the tag (e.g. hi_guild) is kept as where they came from
//   /start, /start hi…     → someone who has been on a past trip (guest.ts pastTrips) and a trip open for sale: welcome back + trip button
//   anyone else's text     → guest agent (guest.ts): answers from the FAQ and the brief, hands applications over
//   x-sync-secret request  → due follow-ups (followups.ts), poked by the database only when something is due
//   /new (admins)          → start a fresh conversation (also automatic after 12 h of silence)
//   admin photos / image files → stored in yacht-photos/inbox, seen by the agent as «[Фото <url>] подпись»
//   admin text / voice / forwards → agent (agent.ts): reads the DB, proposes changes as cards; voice is
//                          transcribed first (voice.ts) and echoed back as «🎤 …»
//   card buttons           → apply / cancel a proposal (proposals.ts); reminder buttons → move or close (followups.ts)
// Telegram must send X-Telegram-Bot-Api-Secret-Token == TELEGRAM_WEBHOOK_SECRET (set via setWebhook);
// without the secret configured the function refuses everything (fail closed).
// Replies to Telegram immediately; the agent runs in the background (EdgeRuntime.waitUntil), one worker per chat.

import { timingSafeEqual } from 'node:crypto'
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { downloadFile, sendText, tg } from '../_shared/telegram.ts'
import { NEW_CONVERSATION, runAgent } from './agent.ts'
import { finishFollowUp, resolveFollowUp, sendDueFollowUps } from './followups.ts'
import { GUEST_DAILY_MESSAGES, GUEST_DAILY_TURNS, openTrips, pastTrips, runGuestAgent, sendTripButton, SOURCE_EVENT } from './guest.ts'
import { resolveProposal } from './proposals.ts'
import { MAX_VOICE_SECONDS, transcribe } from './voice.ts'

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void }

const MINI_APP_URL = Deno.env.get('MINI_APP_URL') || 'https://evgenyq.github.io/kitesafari-web/'
const WEBHOOK_SECRET = Deno.env.get('TELEGRAM_WEBHOOK_SECRET')
const SYNC_SECRET = Deno.env.get('SHEET_SYNC_SECRET') // shared with the database (Vault), as for sheet-sync
const MAX_ROUNDS = 10 // safety cap on the worker loop
const PHOTO_UPLOADING = '[Фото — загружаю…]'
const MAX_PHOTO_BYTES = 20 * 1024 * 1024 // Bot API download limit

interface TgUser { id: number; first_name: string; last_name?: string; username?: string }
interface TgMessage {
  message_id: number
  date: number
  from?: TgUser
  chat: { id: number; type: string }
  text?: string
  caption?: string
  voice?: { file_id: string; duration: number }
  audio?: { file_id: string; duration: number }
  photo?: { file_id: string; file_unique_id: string; width: number; height: number }[]
  document?: { file_id: string; file_unique_id: string; mime_type?: string; file_size?: number }
  entities?: unknown[]
  forward_origin?: { type: string; sender_user?: TgUser; sender_user_name?: string; chat?: { title?: string }; date: number }
}
interface TgUpdate {
  update_id: number
  message?: TgMessage
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage }
}

const ok = () => new Response('ok')

function secretMatches(header: string | null, secret = WEBHOOK_SECRET): boolean {
  if (!secret || !header) return false
  const a = new TextEncoder().encode(header)
  const b = new TextEncoder().encode(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

Deno.serve(async (req) => {
  if (!WEBHOOK_SECRET) {
    console.error('TELEGRAM_WEBHOOK_SECRET is not configured — refusing all updates')
    return new Response('Not configured', { status: 500 })
  }
  if (secretMatches(req.headers.get('x-sync-secret'), SYNC_SECRET)) {
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    try {
      return Response.json(await sendDueFollowUps(db))
    } catch (err) {
      console.error('follow-ups:', err)
      return new Response('Follow-ups failed', { status: 500 })
    }
  }
  if (!secretMatches(req.headers.get('x-telegram-bot-api-secret-token'))) return new Response('Forbidden', { status: 403 })

  try {
    const update: TgUpdate = await req.json()
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

    if (update.callback_query) {
      EdgeRuntime.waitUntil(handleCallback(db, update.callback_query))
      return ok()
    }

    const message = update.message
    if (!message?.from || message.chat.type !== 'private') return ok()

    const text = message.text ?? message.caption ?? ''
    const admin = await isAdmin(db, message.from.id)
    if (!message.forward_origin && text.startsWith('/start')) {
      const payload = text.split(' ')[1] ?? null
      const hi = payload?.match(/^hi(?:_([a-z0-9_-]{1,40}))?$/i)
      if (hi && !admin) {
        EdgeRuntime.waitUntil(greetGuest(db, message.chat.id, hi[1] ?? null, message.from).catch((e) => console.error('greet:', e)))
        return ok()
      }
      // A plain /start from someone who has been with us: straight to the open trip, as with the private link
      if (!payload && !admin && (await welcomeBack(db, message.chat.id, message.from).catch((e) => { console.error('welcome back:', e); return false }))) return ok()
      EdgeRuntime.waitUntil(sendMiniAppButton(message.chat.id, hi ? null : payload).catch((e) => console.error('start:', e)))
      return ok()
    }

    if (!admin) {
      if (!text.trim() || message.voice || message.audio || message.photo || message.document) {
        EdgeRuntime.waitUntil(sendText(message.chat.id, 'Я пока понимаю только текст — напишите, пожалуйста, словами.').catch(() => {}))
        return ok()
      }
      const since = new Date(Date.now() - 86400_000).toISOString()
      const { count } = await db.from('bot_messages').select('id', { count: 'exact', head: true }).eq('chat_id', message.chat.id).eq('role', 'user').gte('created_at', since)
      if ((count ?? 0) >= GUEST_DAILY_MESSAGES) {
        if (count === GUEST_DAILY_MESSAGES) {
          await db.from('bot_messages').insert({ chat_id: message.chat.id, tg_message_id: message.message_id, role: 'user', text: '[сверх дневного лимита — не обработано]', processed: true })
          EdgeRuntime.waitUntil(sendText(message.chat.id, 'На сегодня я, пожалуй, всё. Если что-то срочное — напишите организатору напрямую: @evgenyq').catch(() => {}))
        }
        return ok()
      }
      const { count: turns } = await db.from('bot_runs').select('id', { count: 'exact', head: true }).eq('kind', 'guest').gte('started_at', since)
      if ((turns ?? 0) >= GUEST_DAILY_TURNS) {
        console.error('guest daily budget reached')
        EdgeRuntime.waitUntil(sendText(message.chat.id, 'Сегодня я уже не отвечаю — напишите, пожалуйста, организатору напрямую: @evgenyq').catch(() => {}))
        return ok()
      }
      const { data: inserted, error } = await db
        .from('bot_messages')
        .upsert({ chat_id: message.chat.id, tg_message_id: message.message_id, role: 'user', text: describeIncoming(message, text).slice(0, 2000), processed: false },
          { onConflict: 'chat_id,tg_message_id', ignoreDuplicates: true })
        .select('id')
      if (error) console.error('bot_messages guest insert:', error)
      if (inserted?.length) EdgeRuntime.waitUntil(work(db, message.chat.id, message.from, false))
      return ok()
    }

    if (!message.forward_origin && /^\/(new|reset)\b/.test(text)) {
      EdgeRuntime.waitUntil(startNewConversation(db, message.chat.id).catch((e) => console.error('new:', e)))
      return ok()
    }

    const voice = message.voice ?? message.audio
    if (voice) {
      if (voice.duration > MAX_VOICE_SECONDS) {
        EdgeRuntime.waitUntil(sendText(message.chat.id, `Голосовое длиннее ${MAX_VOICE_SECONDS / 60} минут — разбейте, пожалуйста, на части.`).catch(() => {}))
        return ok()
      }
      // Placeholder row (processed) claims the Telegram message id against re-deliveries; text comes after transcription
      const { data: row, error } = await db
        .from('bot_messages')
        .upsert({ chat_id: message.chat.id, tg_message_id: message.message_id, role: 'user', text: '[Голосовое — распознаю…]', processed: true },
          { onConflict: 'chat_id,tg_message_id', ignoreDuplicates: true })
        .select('id')
      if (error) console.error('bot_messages voice insert:', error)
      if (!row?.length) return ok()
      EdgeRuntime.waitUntil(handleVoice(db, message, voice, row[0].id))
      return ok()
    }
    const image = message.photo?.length
      ? { file_id: message.photo[message.photo.length - 1].file_id, unique: message.photo[message.photo.length - 1].file_unique_id, mime: 'image/jpeg', size: 0 }
      : ['image/jpeg', 'image/png', 'image/webp'].includes(message.document?.mime_type ?? '') // not HEIC (browsers can't show it), not SVG (scripts)
        ? { file_id: message.document!.file_id, unique: message.document!.file_unique_id, mime: message.document!.mime_type!, size: message.document!.file_size ?? 0 }
        : null
    if (image) {
      if (image.size > MAX_PHOTO_BYTES) {
        EdgeRuntime.waitUntil(sendText(message.chat.id, 'Файл больше 20 МБ — Telegram не отдаёт такие ботам. Пришлите сжатым фото.').catch(() => {}))
        return ok()
      }
      const { data: row, error } = await db
        .from('bot_messages')
        .upsert({ chat_id: message.chat.id, tg_message_id: message.message_id, role: 'user', text: PHOTO_UPLOADING, processed: true },
          { onConflict: 'chat_id,tg_message_id', ignoreDuplicates: true })
        .select('id')
      if (error) console.error('bot_messages photo insert:', error)
      if (!row?.length) return ok()
      EdgeRuntime.waitUntil(handlePhoto(db, message, image, text, row[0].id))
      return ok()
    }
    if (message.document?.mime_type?.startsWith('image/')) {
      EdgeRuntime.waitUntil(sendText(message.chat.id, 'Такой формат картинки не подойдёт (HEIC/SVG). Пришлите как обычное фото или JPG/PNG.').catch(() => {}))
      return ok()
    }
    if (!text.trim()) return ok()

    // Telegram re-delivers an update if we were slow to answer; the unique (chat_id, tg_message_id) drops repeats
    const { data: inserted, error } = await db
      .from('bot_messages')
      .upsert(
        { chat_id: message.chat.id, tg_message_id: message.message_id, role: 'user', text: describeIncoming(message, text), processed: false },
        { onConflict: 'chat_id,tg_message_id', ignoreDuplicates: true },
      )
      .select('id')
    if (error) {
      console.error('bot_messages insert:', error)
      EdgeRuntime.waitUntil(sendText(message.chat.id, 'Не смог сохранить сообщение, попробуйте ещё раз.').catch(() => {}))
      return ok()
    }
    if (!inserted?.length) return ok() // duplicate delivery

    EdgeRuntime.waitUntil(work(db, message.chat.id, message.from, true))
    return ok()
  } catch (error) {
    console.error('Error processing update:', error)
    return ok() // never make Telegram retry a broken update forever
  }
})

/** Voice → transcript shown back to the admin ("🎤 …"), then handled exactly like a text message. */
async function handleVoice(db: SupabaseClient, message: TgMessage, voice: { file_id: string; duration: number }, rowId: number) {
  const chatId = message.chat.id
  try {
    await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {})
    const transcript = await transcribe(db, chatId, rowId, voice.file_id, voice.duration)
    await db.from('bot_messages').update({ text: describeIncoming(message, `[Голосовое] ${transcript}`), processed: false }).eq('id', rowId)
    await sendText(chatId, `🎤 ${transcript}`)
    await work(db, chatId, message.from!, true)
  } catch (err) {
    console.error('voice:', err)
    await db.from('bot_messages').update({ text: '[Голосовое — не удалось распознать]' }).eq('id', rowId)
    await sendText(chatId, 'Не смог распознать голосовое. Попробуйте ещё раз или напишите текстом.').catch(() => {})
  }
}

/** Photo → Storage (yacht-photos/inbox/<telegram unique id>), then handled like a text message «[Фото url] caption». */
async function handlePhoto(db: SupabaseClient, message: TgMessage, image: { file_id: string; unique: string; mime: string }, caption: string, rowId: number) {
  const chatId = message.chat.id
  try {
    const blob = await downloadFile(image.file_id)
    const ext = image.mime === 'image/png' ? 'png' : image.mime === 'image/webp' ? 'webp' : 'jpg'
    const path = `inbox/${image.unique}.${ext}`
    // A Blob carries its own type (Telegram serves octet-stream) and supabase-js ignores contentType for it:
    // re-type it, or Storage serves the picture as octet-stream and Telegram refuses it by URL
    const typed = new Blob([await blob.arrayBuffer()], { type: image.mime })
    const { error } = await db.storage.from('yacht-photos').upload(path, typed, { contentType: image.mime, upsert: true })
    if (error) throw error
    const url = `${Deno.env.get('SUPABASE_URL')}/storage/v1/object/public/yacht-photos/${path}`
    await db.from('bot_messages').update({ text: describeIncoming(message, `[Фото ${url}]${caption ? ` ${caption}` : ''}`), processed: false }).eq('id', rowId)
    await work(db, chatId, message.from!, true)
  } catch (err) {
    console.error('photo:', err)
    await db.from('bot_messages').update({ text: '[Фото — не удалось загрузить]' }).eq('id', rowId)
    await sendText(chatId, 'Не смог сохранить фото. Попробуйте прислать ещё раз.').catch(() => {})
  }
}

/** An album arrives as separate messages: wait until every photo of this chat is uploaded and none came for 2 s. */
async function settlePhotos(db: SupabaseClient, chatId: number) {
  const started = Date.now()
  while (Date.now() - started < 30_000) {
    const since = new Date(Date.now() - 60_000).toISOString()
    const { data: recent } = await db.from('bot_messages').select('text, created_at').eq('chat_id', chatId).eq('role', 'user')
      .gte('created_at', since).order('id', { ascending: false })
    const photos = (recent ?? []).filter((m) => m.text === PHOTO_UPLOADING || m.text.includes('[Фото http'))
    const uploading = photos.some((m) => m.text === PHOTO_UPLOADING)
    const newest = photos[0] ? Date.parse(photos[0].created_at) : 0
    if (!uploading && Date.now() - newest > 2_000) return
    await new Promise((r) => setTimeout(r, 1_000))
  }
}

/** /new: the model stops seeing earlier messages (rows stay for debugging); a waiting card stops working. */
async function startNewConversation(db: SupabaseClient, chatId: number) {
  await db.from('bot_messages').insert({ chat_id: chatId, role: 'event', text: NEW_CONVERSATION })
  await db.from('bot_proposals').update({ status: 'superseded', resolved_at: new Date().toISOString() }).eq('chat_id', chatId).eq('status', 'pending')
  await sendText(chatId, 'Начали с чистого листа: переписку я забыл, неподтверждённая карточка больше не действует. Каюты и записная книжка на месте.')
}

async function isAdmin(db: SupabaseClient, telegramId: number): Promise<boolean> {
  const { data } = await db.from('admin_users').select('telegram_id').eq('telegram_id', telegramId).maybeSingle()
  return !!data
}

/**
 * Forwarded messages become "[Переслано от …]" so the model knows whose request it is. The sender's Telegram id
 * goes in too: it is the only key that survives a changed username, and people.tg_user_id is matched on it.
 */
function describeIncoming(message: TgMessage, text: string): string {
  const origin = message.forward_origin
  if (!origin) return text
  const sender = origin.sender_user
  const who = sender
    ? `${[sender.first_name, sender.last_name].filter(Boolean).join(' ')} (${sender.username ? `@${sender.username}, ` : ''}id ${sender.id})`
    : origin.sender_user_name ? `${origin.sender_user_name} (профиль скрыт)` : origin.chat?.title ?? 'неизвестно (профиль скрыт)'
  const when = new Date(origin.date * 1000).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })
  return `[Переслано от ${who}, ${when}]\n${text}`
}

/**
 * One worker per chat: answers all unprocessed messages, repeats while new ones keep arriving.
 * Messages are marked processed only after the answer went out, so a killed worker leaves them for the next one.
 */
async function work(db: SupabaseClient, chatId: number, from: TgUser, admin: boolean) {
  const { data: locked, error: lockError } = await db.rpc('bot_try_lock', { p_chat: chatId })
  if (lockError) {
    console.error('bot_try_lock:', lockError)
    await sendText(chatId, 'Не получилось взяться за сообщение, попробуйте ещё раз.').catch(() => {})
    return
  }
  if (!locked) return // the running worker will pick our message up

  const adminName = [from.first_name, from.last_name].filter(Boolean).join(' ')
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const { data: pending, error } = await db.from('bot_messages').select('id').eq('chat_id', chatId).eq('processed', false).order('id')
      if (error) throw error

      if (pending?.length) {
        if (admin) await settlePhotos(db, chatId)
        const { data: settled, error: settledError } = await db.from('bot_messages').select('id').eq('chat_id', chatId).eq('processed', false).order('id')
        if (settledError) throw settledError
        const ids = (settled ?? pending).map((m) => m.id)
        await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {})
        const ctx: Parameters<typeof runAgent>[0] = { db, chatId, adminId: from.id, adminName }
        let reply: string
        try {
          // Guests get their own agent: different prompt, and tools that cannot read anything private
          reply = admin ? await runAgent(ctx, ids[ids.length - 1]) : await runGuestAgent({ db, chatId, user: from }, ids[ids.length - 1])
        } catch (err) {
          console.error('agent:', err)
          reply = 'Что-то сломалось, не смог обработать. Попробуйте ещё раз — или переформулируйте.'
        }
        // The model's next turn must know exactly what the card said, not just that one was sent
        if (ctx.cardPlain) await db.from('bot_messages').insert({ chat_id: chatId, role: 'assistant', text: `[Отправил карточку на подтверждение]\n${ctx.cardPlain}` })
        if (reply) {
          await sendText(chatId, reply)
          await db.from('bot_messages').insert({ chat_id: chatId, role: 'assistant', text: reply })
        }
        const { error: markError } = await db.from('bot_messages').update({ processed: true }).in('id', ids)
        if (markError) throw markError
      }

      const { data: released, error: releaseError } = await db.rpc('bot_release_lock', { p_chat: chatId })
      if (releaseError) throw releaseError
      if (released) return
    }
    throw new Error('worker round cap reached')
  } catch (err) {
    console.error('work:', err)
    await db.rpc('bot_force_unlock', { p_chat: chatId })
  }
}

const STATUS_RU: Record<string, string> = { applied: 'применено', cancelled: 'отменено', conflict: 'не применено из-за конфликта', superseded: 'устарело', missing: 'не найдено' }

async function handleCallback(db: SupabaseClient, cq: NonNullable<TgUpdate['callback_query']>) {
  const answer = (text?: string) => tg('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: !!text }).catch(() => {})
  const [kind, proposalId, decision, followUpAction] = (cq.data ?? '').split(':')
  if (kind === 'f' && cq.message) {
    // Reminder buttons: f:<r|n>:<id>:<3|7|x>
    if (!(await isAdmin(db, cq.from.id))) return answer('Только для организаторов')
    try {
      const outcome = await resolveFollowUp(db, proposalId, decision, followUpAction, cq.from.id)
      await finishFollowUp(cq.message.chat.id, cq.message.message_id, cq.message.text ?? '', outcome)
      await answer()
      await db.from('bot_messages').insert({ chat_id: cq.message.chat.id, role: 'event', text: `Организатор ответил на напоминание «${(cq.message.text ?? '').split('\n')[0]}»: ${outcome}` })
    } catch (err) {
      console.error('follow-up callback:', err)
      await answer('Не получилось, попробуйте ещё раз')
    }
    return
  }
  if (kind !== 'p' || !cq.message || !(decision === 'ok' || decision === 'no')) return answer()
  if (!(await isAdmin(db, cq.from.id))) return answer('Подтверждать могут только организаторы')

  try {
    const event = await resolveProposal(db, proposalId, decision, cq.from.id, {
      chatId: cq.message.chat.id,
      messageId: cq.message.message_id,
      text: cq.message.text ?? '',
      entities: cq.message.entities,
      accessible: cq.message.date !== 0, // Telegram sends date=0 for messages the bot can no longer access
    }, STATUS_RU)
    await answer()
    if (event) await db.from('bot_messages').insert({ chat_id: cq.message.chat.id, role: 'event', text: event })
  } catch (err) {
    console.error('callback:', err)
    await answer('Ошибка: изменения не применены. Напишите боту, что хотели сделать, — он предложит заново.')
    await db.from('bot_messages').insert({ chat_id: cq.message.chat.id, role: 'event', text: `Нажатие «${decision === 'ok' ? 'Ок' : 'Отмена'}» упало с ошибкой, ничего не применено: ${String(err).slice(0, 300)}` })
  }
}

/** /start hi[_tag]: no model call — a fixed greeting; the tag stays in the chat as an event the agent will see. */
async function greetGuest(db: SupabaseClient, chatId: number, tag: string | null, from: TgUser) {
  if (tag) {
    const text = `${SOURCE_EVENT} «${tag}»`
    const { data: seen } = await db.from('bot_messages').select('id').eq('chat_id', chatId).eq('role', 'event').eq('text', text).limit(1)
    if (!seen?.length) await db.from('bot_messages').insert({ chat_id: chatId, role: 'event', text })
  }
  if (await welcomeBack(db, chatId, from)) return
  await sendText(chatId, 'Привет! Я бот кайт-сафари — недели на яхтах в Красном море с кайтами.\n\nНапиши, что интересует: когда следующий тур, как всё устроено, как попасть. Если хочешь поехать — расскажи, с кем и что важно в каюте, я передам Жене.')
}

/** Returning guest and an open trip: greet as one of ours and give the trip button. False — not the case. */
async function welcomeBack(db: SupabaseClient, chatId: number, from: TgUser): Promise<boolean> {
  const [past, open] = await Promise.all([pastTrips(db, from), openTrips(db)])
  if (!past.length || !open.length) return false
  const name = from.first_name ? `, ${from.first_name}` : ''
  for (const [i, trip] of open.entries()) {
    const text = i === 0
      ? `Привет${name}! Рады видеть снова 🙌 Запись на «${trip.name}» открыта — выбирай каюту сам в приложении или напиши мне, что важно, и я подберу и забронирую.`
      : `И ещё «${trip.name}»:`
    await sendTripButton(chatId, text, trip.access_code)
  }
  await db.from('bot_messages').insert({ chat_id: chatId, role: 'event', text: `Бот поздоровался как со своим (ездил: ${past.join(', ')}) и прислал кнопку мини-аппа: ${open.map((t) => t.name).join(', ')}` })
  return true
}

async function sendMiniAppButton(chatId: number, accessCode: string | null) {
  // If access code provided, add it as URL parameter
  const url = accessCode ? `${MINI_APP_URL}?trip=${accessCode}` : MINI_APP_URL
  const text = accessCode
    ? `🏄 Добро пожаловать в KiteSafari!\n\n🎫 У вас есть доступ к новому трипу!\nНажмите кнопку чтобы открыть приложение:`
    : '🏄 Добро пожаловать в KiteSafari!\n\nВыберите трип и забронируйте каюту:'

  await tg('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: { inline_keyboard: [[{ text: '🏄 Открыть KiteSafari', web_app: { url } }]] },
  })
}
