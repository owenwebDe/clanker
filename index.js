import 'dotenv/config';

// ---------- config ----------
const API_URL = 'https://www.clanker.world/api/tokens';
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '15000', 10);
const MIN_MCAP = parseFloat(process.env.MIN_MCAP || '0');
const REQUIRE_VERIFIED = process.env.REQUIRE_VERIFIED === 'true';

if (!TG_BOT_TOKEN || !TG_CHAT_ID) {
  console.error('Missing TG_BOT_TOKEN or TG_CHAT_ID. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// ---------- dedupe ----------
const seenIds = new Set();
let initialized = false;

function remember(id) {
  seenIds.add(id);
  if (seenIds.size > 10000) {
    const it = seenIds.values();
    for (let i = 0; i < 1000; i++) seenIds.delete(it.next().value);
  }
}

// ---------- telegram (rate-limited queue) ----------
const tgQueue = [];
let tgSending = false;

async function tgPost(text) {
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TG_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  if (res.ok) return true;
  if (res.status === 429) {
    const body = await res.json().catch(() => ({}));
    const wait = (body.parameters?.retry_after ?? 5) + 1;
    console.error(`Telegram 429 — waiting ${wait}s`);
    await new Promise(r => setTimeout(r, wait * 1000));
    return false;
  }
  console.error('Telegram error:', res.status, await res.text());
  return true;
}

async function drainTgQueue() {
  if (tgSending) return;
  tgSending = true;
  while (tgQueue.length) {
    const text = tgQueue[0];
    try {
      const ok = await tgPost(text);
      if (ok) {
        tgQueue.shift();
        await new Promise(r => setTimeout(r, 350));
      }
    } catch (e) {
      console.error('Telegram fetch failed:', e.message);
      tgQueue.shift();
    }
  }
  tgSending = false;
}

function sendTelegram(text) {
  tgQueue.push(text);
  if (tgQueue.length > 50) tgQueue.splice(1, tgQueue.length - 50);
  drainTgQueue();
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- formatting ----------
function fmtNum(n) {
  if (n == null || isNaN(n)) return null;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(2) + 'K';
  return Number(n).toFixed(2);
}

function timeSince(dateStr) {
  const secs = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

// ---------- extract socials from metadata.socialMediaUrls ----------
function extractSocials(token) {
  const urls = token.metadata?.socialMediaUrls || [];
  const socials = { telegram: null, twitter: null, website: null };
  for (const entry of urls) {
    const p = (entry.platform || '').toLowerCase();
    const u = entry.url || '';
    if (!u) continue;
    if (p === 'telegram') socials.telegram = u;
    else if (p === 'x' || p === 'twitter') socials.twitter = u;
    else if (p === 'website') socials.website = u;
  }
  return socials;
}

// ---------- process one token ----------
function processToken(token) {
  const id = token.id;
  if (!id || seenIds.has(id)) return;

  if (REQUIRE_VERIFIED && !token.tags?.verified) {
    remember(id);
    return;
  }

  const mcap = token.starting_market_cap || token.related?.market?.marketCap || 0;
  if (MIN_MCAP > 0 && mcap < MIN_MCAP) {
    remember(id);
    return;
  }

  const socials = extractSocials(token);

  if (!socials.telegram) {
    remember(id);
    return;
  }

  remember(id);

  const name = token.name || 'Unknown';
  const symbol = token.symbol || '???';
  const addr = token.contract_address || '';
  const pair = token.pair || 'WETH';
  const desc = token.description || token.metadata?.description || '';

  const tags = [];
  if (token.tags?.verified) tags.push('✅ Verified');
  if (token.tags?.champagne) tags.push('🍾 Champagne');
  if (token.type) tags.push(token.type);

  const social = token.social_context || {};
  const platform = social.platform || '';
  const iface = social.interface || '';

  const lines = [
    `🔵 <b>New Clanker Token</b> — Base`,
    '',
    `<b>${escapeHtml(name)}</b> ($${escapeHtml(symbol)})`,
  ];
  if (desc) lines.push(`<i>${escapeHtml(desc.slice(0, 220))}</i>`);
  lines.push('');

  const metrics = [];
  if (mcap > 0) metrics.push(`MC: $${fmtNum(mcap)}`);
  metrics.push(`Pair: ${pair}`);
  if (token.related?.market?.volume24h > 0) metrics.push(`Vol24h: $${fmtNum(token.related.market.volume24h)}`);
  if (tags.length) metrics.push(tags.join(' · '));
  if (metrics.length) lines.push(metrics.join(' · '));

  if (platform || iface) {
    const parts = [];
    if (iface) parts.push(iface);
    if (platform) parts.push(platform);
    lines.push(`📡 ${parts.join(' / ')}`);
  }

  if (token.deployed_at) lines.push(`⏱ ${timeSince(token.deployed_at)}`);

  if (socials.telegram) lines.push(`💬 ${escapeHtml(socials.telegram)}`);
  if (socials.twitter) lines.push(`🐦 ${escapeHtml(socials.twitter)}`);
  if (socials.website) lines.push(`🌐 ${escapeHtml(socials.website)}`);

  lines.push('');
  lines.push(`<b>Contract:</b> <code>${addr}</code>`);
  if (token.admin) lines.push(`<b>Admin:</b> <code>${token.admin}</code>`);
  lines.push('');
  lines.push(
    `<a href="https://clanker.world/clanker/${addr}">Clanker</a> · ` +
    `<a href="https://basescan.org/token/${addr}">Basescan</a> · ` +
    `<a href="https://dexscreener.com/base/${addr}">DexScreener</a>`
  );

  console.log(`[${new Date().toISOString()}] NEW: ${name} ($${symbol}) ${addr}`);
  sendTelegram(lines.join('\n'));
}

// ---------- poll loop ----------
async function pollOnce() {
  let data;
  try {
    const url = `${API_URL}?page=1&sort=desc&orderBy=created_at&limit=20`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      console.error('Clanker API error:', res.status);
      return;
    }
    const json = await res.json();
    data = json.data;
  } catch (e) {
    console.error('Poll fetch failed:', e.message);
    return;
  }
  if (!Array.isArray(data)) return;

  if (!initialized) {
    for (const t of data) if (t?.id) seenIds.add(t.id);
    initialized = true;
    console.log(`Baseline set. Tracking ${seenIds.size} known tokens. Watching for new clanks...`);
    return;
  }

  for (const t of data) {
    if (!t?.id) continue;
    try {
      processToken(t);
    } catch (e) {
      console.error('processToken err:', e.message);
    }
  }
}

// ---------- boot ----------
console.log(`Polling ${API_URL} every ${POLL_INTERVAL_MS / 1000}s`);
console.log(`Filters: minMcap=${MIN_MCAP}, requireVerified=${REQUIRE_VERIFIED}`);
sendTelegram('✅ Clanker token tracker started (Base chain)');
pollOnce();
setInterval(pollOnce, POLL_INTERVAL_MS);
