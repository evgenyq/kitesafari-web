// Pictures of the boats sent straight into the chat: deck plans and photos from yachts.deck_plan_urls / photos_urls.
// Used by both agents (organisers and guests): this is what the Mini App shows anyway.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { tg } from '../_shared/telegram.ts'

export const SEND_IMAGES_TOOL = {
  type: 'function',
  strict: true,
  name: 'send_yacht_images',
  description: 'Прислать в этот чат картинки лодок: план палуб (deck_plan) или фото (photos). yacht — название лодки; null — все лодки ближайших туров. ' +
    'Картинки уходят отдельными сообщениями; ответь коротко, не описывай их.',
  parameters: {
    type: 'object',
    properties: {
      yacht: { type: ['string', 'null'] },
      kind: { type: 'string', enum: ['deck_plan', 'photos'] },
    },
    required: ['yacht', 'kind'],
    additionalProperties: false,
  },
}

const MAX_PER_BOAT = 10 // a Telegram album holds up to 10

export async function sendYachtImages(db: SupabaseClient, chatId: number, args: { yacht: string | null; kind: string }): Promise<unknown> {
  const kind = args.kind === 'photos' ? 'photos' : 'deck_plan'
  let boats: { name: string; deck_plan_urls: string[] | null; photos_urls: string[] | null }[]
  if (args.yacht?.trim()) {
    const { data, error } = await db.from('yachts').select('name, deck_plan_urls, photos_urls').ilike('name', `%${args.yacht.trim().replace(/[%_,()]/g, '')}%`).limit(3)
    if (error) throw error
    boats = data ?? []
  } else {
    // Boats of trips that have not ended yet
    const today = new Date().toISOString().slice(0, 10)
    const { data, error } = await db.from('cabins').select('yachts(name, deck_plan_urls, photos_urls), trips!inner(end_date)').gte('trips.end_date', today)
    if (error) throw error
    const seen = new Map<string, any>()
    for (const c of (data ?? []) as any[]) if (c.yachts?.name) seen.set(c.yachts.name, c.yachts)
    boats = [...seen.values()]
  }
  if (!boats.length) return { error: 'лодку не нашёл' }

  const sent: string[] = []
  const missing: string[] = []
  for (const boat of boats) {
    const urls = ((kind === 'photos' ? boat.photos_urls : boat.deck_plan_urls) ?? []).filter(Boolean).slice(0, MAX_PER_BOAT)
    if (!urls.length) { missing.push(boat.name); continue }
    const caption = `${boat.name} — ${kind === 'photos' ? 'фото' : 'план палуб'}`
    if (urls.length === 1) await tg('sendPhoto', { chat_id: chatId, photo: urls[0], caption })
    else await tg('sendMediaGroup', { chat_id: chatId, media: urls.map((u, i) => ({ type: 'photo', media: u, ...(i === 0 ? { caption } : {}) })) })
    sent.push(`${boat.name}: ${urls.length}`)
  }
  // The model's next turn should know what the person already got
  if (sent.length) await db.from('bot_messages').insert({ chat_id: chatId, role: 'event', text: `Бот прислал картинки (${kind === 'photos' ? 'фото' : 'план палуб'}): ${sent.join(', ')}` })
  return { ok: true, sent, missing, hint: sent.length ? 'Картинки уже в чате. Ответь одной короткой фразой.' : 'Картинок у этих лодок нет.' }
}
