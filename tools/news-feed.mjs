// Zero-dependency live RSS news aggregator for Osul (Crypto, Gold/Macro, US Stocks/ETFs).
// Caches merged, deduplicated headlines in memory for 60 seconds.

const FEEDS = [
  { name: 'Cointelegraph', category: 'crypto', url: 'https://cointelegraph.com/rss' },
  { name: 'Yahoo Crypto', category: 'crypto', url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=BTC-USD,ETH-USD,SOL-USD,XRP-USD,BNB-USD,DOGE-USD&region=US&lang=en-US' },
  { name: 'Yahoo Metals', category: 'gold', url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=GC=F,SI=F,GLD,SLV&region=US&lang=en-US' },
  { name: 'Yahoo Equities', category: 'stocks', url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL,NVDA,TSLA,SPY,QQQ&region=US&lang=en-US' },
];

const SYMBOL_MATCHERS = [
  ['BTCUSDT', /\b(bitcoin|btc)\b/i],
  ['ETHUSDT', /\b(ethereum|ether|eth)\b/i],
  ['SOLUSDT', /\b(solana|sol)\b/i],
  ['XRPUSDT', /\b(ripple|xrp)\b/i],
  ['BNBUSDT', /\b(binance coin|bnb)\b/i],
  ['DOGEUSDT', /\b(dogecoin|doge)\b/i],
  ['ADAUSDT', /\b(cardano|ada)\b/i],
  ['AVAXUSDT', /\b(avalanche|avax)\b/i],
  ['LINKUSDT', /\b(chainlink|link)\b/i],
  ['SUIUSDT', /\b(sui)\b/i],
  ['PAXGUSDT', /\b(paxg)\b/i],
  ['XAUUSD', /\b(gold|bullion|xau|precious metal)\b/i],
  ['XAGUSD', /\b(silver|xag|slv)\b/i],
  ['AAPL', /\b(apple|aapl|iphone)\b/i],
  ['NVDA', /\b(nvidia|nvda)\b/i],
  ['TSLA', /\b(tesla|tsla)\b/i],
  ['SPY', /\b(s&p 500|s&p500|spy|wall street)\b/i],
  ['QQQ', /\b(nasdaq|qqq|tech stocks)\b/i],
];

const BULL_RE = /\b(surge|surges|rally|rallies|jump|jumps|soar|soars|gain|gains|breakout|record high|all-time high|bullish|beats|upgrade|inflows|approval|approved|rebound|rebounds|climbs)\b/i;
const BEAR_RE = /\b(crash|crashes|plunge|plunges|drop|drops|slump|slumps|sell-off|selloff|bearish|hack|hacked|lawsuit|outflows|tumbles|falls|slides|warning|downgrade|liquidation|liquidations|sec sues)\b/i;
const ETF_RE = /\b(etf|etfs|inflow|inflows|outflow|outflows|blackrock|fidelity|grayscale|fund flow|institutional|treasury|fed|pce|cpi|fomc|yield|rates)\b/i;
const ONCHAIN_RE = /\b(on-chain|onchain|whale|whales|validator|validators|staking|defi|dex|layer-2|l2|testnet|mainnet|wallet|exchange balance|stablecoin|memecoin|airdrop|protocol)\b/i;

function extractImage(block) {
  const media = block.match(/<media:(?:content|thumbnail)\b[^>]*\burl=["']([^"']+)["']/i);
  if (media) return media[1].replace(/&amp;/g, '&');
  const enc = block.match(/<enclosure\b[^>]*\burl=["']([^"']+)["'][^>]*>/i);
  if (enc && /image\/|\.(?:jpg|jpeg|png|webp)/i.test(enc[0])) return enc[1].replace(/&amp;/g, '&');
  const img = block.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
  if (img) return img[1].replace(/&amp;/g, '&');
  return '';
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function tagText(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}

function parseRss(xml, feed) {
  const items = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const title = tagText(block, 'title');
    const link = tagText(block, 'link');
    if (!title || !link) continue;
    const desc = tagText(block, 'description').slice(0, 220);
    const pubRaw = tagText(block, 'pubDate');
    const ts = pubRaw ? Date.parse(pubRaw) : Date.now();
    const publishedMs = Number.isFinite(ts) ? ts : Date.now();
    const text = `${title} ${desc}`;
    const symbols = SYMBOL_MATCHERS.filter(([, rx]) => rx.test(text)).map(([sym]) => sym);
    const bull = BULL_RE.test(title);
    const bear = BEAR_RE.test(title);
    const sentiment = bull && !bear ? 'bullish' : bear && !bull ? 'bearish' : 'neutral';
    const image = extractImage(block);
    const tags = [feed.category];
    if (ETF_RE.test(text)) tags.push('etfs');
    if (ONCHAIN_RE.test(text)) tags.push('onchain');
    items.push({
      title,
      link,
      summary: desc,
      source: feed.name,
      category: feed.category,
      tags,
      image,
      symbols,
      sentiment,
      publishedMs,
      publishedIso: new Date(publishedMs).toISOString(),
    });
  }
  return items;
}

export class NewsAggregator {
  constructor() {
    this.cache = { at: 0, items: [], sources: {} };
    this.inflight = null;
  }

  async refresh(force = false) {
    const now = Date.now();
    if (!force && this.cache.items.length && now - this.cache.at < 60_000) return this.cache;
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      const results = await Promise.allSettled(
        FEEDS.map(async (f) => {
          const r = await fetch(f.url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(8000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const xml = await r.text();
          return { feed: f, items: parseRss(xml, f) };
        })
      );

      const seen = new Set();
      const merged = [];
      const sources = {};
      for (let i = 0; i < FEEDS.length; i++) {
        const f = FEEDS[i];
        const res = results[i];
        if (res.status === 'fulfilled') {
          sources[f.name] = { ok: true, count: res.value.items.length };
          for (const it of res.value.items) {
            const key = it.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 64);
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(it);
            }
          }
        } else {
          sources[f.name] = { ok: false, error: res.reason?.message || 'failed' };
        }
      }
      merged.sort((a, b) => b.publishedMs - a.publishedMs);
      if (merged.length || !this.cache.items.length) {
        this.cache = { at: Date.now(), items: merged.slice(0, 120), sources };
      }
      return this.cache;
    })().finally(() => {
      this.inflight = null;
    });

    return this.inflight;
  }

  async query({ category = 'all', symbol = '', q = '', force = false } = {}) {
    const data = await this.refresh(force);
    let items = data.items;
    if (category && category !== 'all') {
      items = items.filter((x) => x.category === category || (x.tags && x.tags.includes(category)));
    }
    if (symbol) {
      const sym = symbol.toUpperCase();
      items = items.filter((x) => x.symbols.includes(sym) || x.title.toUpperCase().includes(sym.replace('USDT', '')));
    }
    if (q) {
      const needle = q.toLowerCase();
      items = items.filter((x) => x.title.toLowerCase().includes(needle) || x.summary.toLowerCase().includes(needle) || x.source.toLowerCase().includes(needle));
    }
    return {
      updatedIso: data.at ? new Date(data.at).toISOString() : null,
      total: items.length,
      sources: data.sources,
      items: items.slice(0, 80),
    };
  }
}
