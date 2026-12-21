// Free data sources. Each fetcher returns null on failure instead of throwing,
// so one dead source marks the reading "partial" rather than breaking the page.

const UA = "Mozilla/5.0 (compatible; UndercurrentMonitor/1.0; +https://github.com/AbKathiriya/undercurrent-monitor)";
const nyDate = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

async function get(url, { timeout = 12000, headers = {} } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*", ...headers }, signal: ctl.signal });
    return r;
  } finally {
    clearTimeout(t);
  }
}

// Run async jobs with limited concurrency.
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/** Yahoo Finance chart API → {bars:[{d,o,h,l,c,v}], meta} or null. */
export async function yahoo(symbol, { range = "3y", interval = "1d", start = null } = {}) {
  const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
  for (let attempt = 0; attempt < 3; attempt++) {
    const host = hosts[attempt % 2];
    // Explicit period1/period2 avoids Yahoo silently coarsening long ranges (range=max can return quarterly bars).
    const span = start ? `period1=${Math.floor(Date.parse(start) / 1000)}&period2=${Math.floor(Date.now() / 1000)}` : `range=${range}`;
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${span}&interval=${interval}&includePrePost=false&events=div%2Csplits`;
    try {
      const r = await get(url);
      if (r.status === 429 || r.status >= 500) { await new Promise((z) => setTimeout(z, 400 + attempt * 700)); continue; }
      if (!r.ok) return null;
      const j = await r.json();
      const res = j?.chart?.result?.[0];
      if (!res?.timestamp) return null;
      const g = res.meta?.dataGranularity;
      if (g && g !== interval) { console.error(`yahoo ${symbol}: asked ${interval}, got ${g}`); return null; }
      const q = res.indicators?.quote?.[0] || {};
      const bars = [];
      res.timestamp.forEach((t, k) => {
        const c = q.close?.[k];
        if (c == null) return;
        bars.push({ d: nyDate(t * 1000), o: q.open?.[k], h: q.high?.[k] ?? c, l: q.low?.[k] ?? c, c, v: q.volume?.[k] ?? 0 });
      });
      // Dedupe dates (Yahoo sometimes repeats the live bar).
      const seen = new Map();
      for (const b of bars) seen.set(b.d, b);
      return { bars: [...seen.values()], meta: res.meta || {}, src: "yahoo" };
    } catch {
      await new Promise((z) => setTimeout(z, 300));
    }
  }
  return null;
}

const STOOQ = { "^GSPC": "^spx", "JPY=X": "usdjpy", "^VIX": null };
/** Stooq daily CSV fallback. */
export async function stooq(symbol) {
  const s = symbol in STOOQ ? STOOQ[symbol] : symbol.toLowerCase() + ".us";
  if (!s) return null;
  try {
    const r = await get(`https://stooq.com/q/d/l/?s=${encodeURIComponent(s)}&i=d`);
    if (!r.ok) return null;
    const txt = await r.text();
    const lines = txt.trim().split(/\r?\n/);
    if (!/^Date,Open/i.test(lines[0] || "")) return null;
    const bars = lines.slice(1).map((ln) => {
      const [d, o, h, l, c, v] = ln.split(",");
      return { d, o: +o, h: +h, l: +l, c: +c, v: +(v || 0) };
    }).filter((b) => b.c > 0);
    const cutoff = new Date(Date.now() - 3.1 * 365 * 864e5).toISOString().slice(0, 10);
    return { bars: bars.filter((b) => b.d >= cutoff), meta: {}, src: "stooq" };
  } catch {
    return null;
  }
}

export async function prices(symbol, opts) {
  return (await yahoo(symbol, opts)) || (opts?.interval && opts.interval !== "1d" ? null : await stooq(symbol));
}

const num = (v) => v !== "" && v != null && Number.isFinite(+v);
const fromJson = (t) => (JSON.parse(t).observations || []).filter((o) => num(o.value)).map((o) => ({ d: o.date, v: +o.value }));
const fromCsv = (t) => t.trim().split(/\r?\n/).slice(1).map((ln) => ln.split(",")).filter(([, v]) => num(v)).map(([d, v]) => ({ d, v: +v }));

/** One FRED request → {rows} or {error}. The time limit also covers the download. */
async function fredRequest(name, url, parse, timeout) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*" }, signal: ctl.signal });
    if (!r.ok) return { error: `${name} HTTP ${r.status}` };
    const rows = parse(await r.text());
    return rows.length ? { rows } : { error: `${name} no observations` };
  } catch (e) {
    // Never report e.message: it can contain the URL, and the URL contains the API key.
    return { error: `${name} ${e?.name === "AbortError" ? "timeout" : e?.cause?.code || e?.name || "failed"}` };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Several FRED series → {series: {id: [{d, v}]}, errors: {id: reason}, source: {api: n, csv: n}}.
 * Uses the JSON API when FRED_API_KEY is set, with the public CSV endpoint as fallback.
 * Failed series get one more try. All requests share one time budget, so a slow FRED
 * can't push the function past its 60 s limit and take the whole page down.
 */
export async function fredAll(ids, startISO, { budgetMs = 45000, timeoutMs = 15000 } = {}) {
  const stopAt = Date.now() + budgetMs;
  const key = process.env.FRED_API_KEY;
  const series = {}, errors = {}, source = { api: 0, csv: 0 }, apiFailed = {};
  const one = async (id) => {
    const tries = [["csv", `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${startISO}`, fromCsv]];
    if (key) tries.unshift(["api", `https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${key}&file_type=json&observation_start=${startISO}`, fromJson]);
    const why = [];
    for (const [name, url, parse] of tries) {
      const left = stopAt - Date.now();
      if (left <= 0) { why.push(`${name} not tried, time budget used`); break; }
      const r = await fredRequest(name, url, parse, Math.min(timeoutMs, left));
      if (r.rows) { series[id] = r.rows; source[name]++; if (name === "api") delete apiFailed[id]; delete errors[id]; return; }
      if (name === "api") apiFailed[id] = r.error;
      why.push(r.error);
    }
    errors[id] ??= why.join("; "); // keep the first reason; the retry often only says "time budget used"
  };
  await pool(ids, 4, one);
  await pool(Object.keys(errors), 4, one);
  const list = (o) => Object.entries(o).map(([id, e]) => `${id} (${e})`).join(", ");
  if (Object.keys(errors).length) console.error("FRED: missing " + list(errors));
  // Without this line a wrong or expired key would go unnoticed, because the CSV still fills the page.
  for (const id of Object.keys(errors)) delete apiFailed[id];
  if (Object.keys(apiFailed).length) console.error("FRED API failed, CSV used: " + list(apiFailed));
  return { series, errors, source };
}

/** FDIC failed banks since a date → {fails:[{d, name, where, assets}], indexDate} or null. */
export async function fdicFailures(sinceISO) {
  try {
    const q = encodeURIComponent(`FAILDATE:[${sinceISO} TO *]`);
    const r = await get(`https://api.fdic.gov/banks/failures?filters=${q}&fields=NAME,CITYST,FAILDATE,QBFASSET&sort_by=FAILDATE&sort_order=DESC&limit=100&format=json`);
    if (!r.ok) return null;
    const j = await r.json();
    const iso = (s) => { const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : s; };
    const fails = (j.data || []).map((x) => x.data || x).map((x) => ({ d: iso(x.FAILDATE), name: x.NAME, where: x.CITYST, assets: x.QBFASSET }))
      .sort((a, b) => (a.d < b.d ? 1 : -1));
    return { fails, indexDate: (j.meta?.index?.createTimestamp || "").slice(0, 10) || null };
  } catch {
    return null;
  }
}
