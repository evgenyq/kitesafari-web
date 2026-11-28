#!/bin/bash
# Returning guests (guest.ts pastTrips, book_cabin, send_booking_link) with the real model (OPENAI_API_KEY). Live DB, restored after.
set -e
cd "$(dirname "$0")/../.."
export SUPABASE_URL=https://zmbiiywazaytltemzzvc.supabase.co
export SUPABASE_SERVICE_ROLE_KEY=$(npx supabase projects api-keys --project-ref zmbiiywazaytltemzzvc -o env 2>/dev/null | grep -i '^SUPABASE_SERVICE_ROLE_KEY=' | cut -d= -f2- | tr -d '"')
git checkout -- supabase/.temp 2>/dev/null || true
: "${OPENAI_API_KEY:?set OPENAI_API_KEY}"
export OPENAI_MODEL=${OPENAI_MODEL:-gpt-6.1-terra}
export TELEGRAM_BOT_TOKEN=test
export TELEGRAM_API_BASE=http://localhost:8787
cd tests/bot && npx deno run --no-lock --allow-net --allow-env --allow-read returning_model.ts
