// What happens when FRED is slow, down or half-empty. Network calls are stubbed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as sources from "../lib/sources.js";
import { score } from "../public/lib/score.js";
import { FRED_SERIES } from "../lib/compute.js";
import { GET } from "../api/snapshot.js";

const realFetch = globalThis.fetch, realError = console.error;
let logged = [];
const quiet = () => { logged = []; console.error = (...a) => logged.push(a.join(" ")); };
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; delete process.env.FRED_API_KEY; });

const CSV = "observation_date,X\n2026-12-16,4.10\n2026-12-17,.\n2026-12-18,4.20\n";
const text = (body, status = 200) => new Response(body, { status });
const idOf = (url) => new URL(url).searchParams.get("id") || new URL(url).searchParams.get("series_id");
// A request that never answers until it is aborted, like a stalled FRED connection.
const hang = (opt) => new Promise((_, no) => opt.signal.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));

test("fredAll reads every series and skips '.' rows", async () => {
  quiet();
  globalThis.fetch = async () => text(CSV);
  const r = await sources.fredAll(["DGS10", "ICSA"], "2026-01-01");
  assert.deepEqual(r.series.DGS10, [{ d: "2026-12-16", v: 4.1 }, { d: "2026-12-18", v: 4.2 }]);
  assert.deepEqual(r.errors, {});
  assert.equal(logged.length, 0);
});

test("a series that fails once is fetched again", async () => {
  quiet();
  let n = 0;
  globalThis.fetch = async (u) => (idOf(u) === "ICSA" && n++ === 0 ? text("busy", 503) : text(CSV));
  const r = await sources.fredAll(["DGS10", "ICSA"], "2026-01-01");
  assert.equal(r.series.ICSA.length, 2);
  assert.deepEqual(r.errors, {});
});

test("the reason for each missing series is reported and logged", async () => {
  quiet();
  globalThis.fetch = async (u) => (idOf(u) === "DGS10" ? text("no", 403) : idOf(u) === "ICSA" ? text("<html>maintenance</html>") : text(CSV));
  const r = await sources.fredAll(["DGS10", "ICSA", "SOFR"], "2026-01-01");
  assert.match(r.errors.DGS10, /HTTP 403/);
  assert.match(r.errors.ICSA, /no observations/);
  assert.equal(r.series.DGS10, undefined);
  assert.match(logged.join("\n"), /DGS10.*HTTP 403/);
});

test("a stalled FRED cannot use more than the time budget", async () => {
  quiet();
  globalThis.fetch = (u, opt) => hang(opt);
  const t = Date.now();
  const r = await sources.fredAll(Object.keys(FRED_SERIES), "2026-01-01", { budgetMs: 300, timeoutMs: 100 });
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  assert.equal(Object.keys(r.errors).length, Object.keys(FRED_SERIES).length);
  assert.match(r.errors.DGS10, /timeout/);
});

test("a stalled download is stopped too, not only a stalled connection", async () => {
  quiet();
  globalThis.fetch = async (u, opt) => ({ ok: true, status: 200, text: () => hang(opt) });
  const r = await sources.fredAll(["DGS10"], "2026-01-01", { budgetMs: 300, timeoutMs: 100 });
  assert.match(r.errors.DGS10, /timeout/);
});

test("with a key, a failed API call falls back to the CSV, and the key is never shown", async () => {
  quiet();
  process.env.FRED_API_KEY = "k".repeat(32);
  const hosts = [];
  globalThis.fetch = async (u) => { hosts.push(new URL(u).host); if (u.includes("api_key")) throw new TypeError("fetch failed " + u); return text(CSV); };
  const ok = await sources.fredAll(["DGS10"], "2026-01-01");
  assert.equal(ok.series.DGS10.length, 2);
  assert.deepEqual(hosts, ["api.stlouisfed.org", "fred.stlouisfed.org"]);
  globalThis.fetch = async (u) => { throw new TypeError("fetch failed " + u); };
  const bad = await sources.fredAll(["DGS10"], "2026-01-01");
  assert.ok(bad.errors.DGS10);
  assert.ok(!(JSON.stringify(bad) + logged.join()).includes("kkkk"), "the key leaked");
});

test("a key that FRED refuses is reported, even when the CSV has the data", async () => {
  quiet();
  process.env.FRED_API_KEY = "k".repeat(32);
  globalThis.fetch = async (u) => (u.includes("api_key") ? text('{"error_code":400}', 400) : text(CSV));
  const r = await sources.fredAll(["DGS10", "ICSA"], "2026-01-01");
  assert.deepEqual(r.source, { api: 0, csv: 2 });
  assert.deepEqual(r.errors, {});
  assert.match(logged.join("\n"), /FRED API failed, CSV used.*DGS10 \(api HTTP 400\)/);
  assert.ok(!logged.join().includes("kkkk"), "the key leaked");
});

test("the source of the data is counted: API with a good key, CSV without a key", async () => {
  quiet();
  globalThis.fetch = async (u) => (u.includes("api_key") ? text('{"observations":[{"date":"2026-12-18","value":"4.2"}]}') : text(CSV));
  assert.deepEqual((await sources.fredAll(["DGS10", "ICSA"], "2026-01-01")).source, { api: 0, csv: 2 });
  assert.equal(logged.length, 0, "no key is not an error");
  process.env.FRED_API_KEY = "k".repeat(32);
  assert.deepEqual((await sources.fredAll(["DGS10", "ICSA"], "2026-01-01")).source, { api: 2, csv: 0 });
  assert.equal(logged.length, 0);
});

test("an empty API answer counts as missing", async () => {
  quiet();
  process.env.FRED_API_KEY = "k".repeat(32);
  globalThis.fetch = async (u) => (u.includes("api_key") ? text('{"observations":[]}') : text("no", 500));
  const r = await sources.fredAll(["DGS10"], "2026-01-01");
  assert.equal(r.series.DGS10, undefined);
  assert.ok(r.errors.DGS10);
});

/* ---------- score ---------- */
// The live reading of 2026-12-21, rounded.
const FULL = {
  spy: 731.53, spy_high52: 781.62, spy_sma50: 741.06, spy_sma200: 736.18, rsp: 214.8, rsp_sma50: 216.27, rsp_sma200: 210.47, rsp_spy_3m_pct: 6.71,
  iwm: 267.6, iwm_high52: 305.18, xlf: 54.94, xlf_high3m: 60.04, kre: 60.69, kre_high3m: 75.8, kre_spy_3m_pct: -9.88,
  hyg: 76.17, hyg_sma50: 76.75, hyg_sma200: 78.79, bizd: 12.04, bizd_high3m: 13.1, alts: { BX: { px: 95, high3m: 100 } },
  uup_3m_pct: 4.25, vix: 17, usdjpy: 161.73, usdjpy_1m_pct: 1.27, us10y: 4.99, us10y_1m_chg_bp: 7, hy_oas: 3.65, hy_oas_1m_chg_bp: -11,
  ccc_oas: 13.49, ccc_oas_1m_chg_bp: -53, ig_oas: 0.97, ig_oas_1m_chg_bp: -1, t10y2y: 0.17, t10y2y_1m_chg_bp: -12, sofr_iorb_bp: 3,
  claims_4wk: 187, claims_vs_low_pct: 0, sahm: -0.03, unrate: 4, payrolls_k: -6,
  leaders: { NVDA: { px: 90, sma50: 100, vol_ratio: 1 }, AAPL: { px: 110, sma50: 100, vol_ratio: 1 }, MSFT: { px: 110, sma50: 100, vol_ratio: 1 } },
  macro: { cre: { status: "red" }, auto: { status: "amber" } },
};
const FRED_FIELDS = ["us10y", "us10y_1m_chg_bp", "hy_oas", "hy_oas_1m_chg_bp", "ccc_oas", "ccc_oas_1m_chg_bp", "ig_oas", "ig_oas_1m_chg_bp",
  "t10y2y", "t10y2y_1m_chg_bp", "sofr_iorb_bp", "claims_4wk", "claims_vs_low_pct", "sahm", "unrate", "payrolls_k"];
const noFred = () => ({ ...FULL, ...Object.fromEntries(FRED_FIELDS.map((k) => [k, null])) });

test("with all data the total, the pillars and the gates are unchanged", () => {
  const R = score(FULL);
  assert.equal(R.comp, 38);
  assert.deepEqual(R.P.map((p) => p.pct), [33, 33, 25, 83, 38, 25, 25, 0, 75]);
  assert.equal(R.gatesOn, 1);
  assert.equal(R.cover, 100);
  assert.equal(R.incomplete, false);
});

test("one signal can't speak for a whole pillar", () => {
  const R = score(noFred());
  assert.equal(R.pill.credit.pct, null, "HYG alone must not set the credit pillar");
  assert.equal(R.pill.rates.pct, null);
  assert.equal(R.pill.labor.pct, null);
});

test("without FRED the reading says it is incomplete", () => {
  const R = score(noFred());
  assert.equal(R.incomplete, true);
  assert.equal(R.cover, 58);
  assert.equal(score({ ...FULL, bizd: null, alts: {} }).incomplete, false, "one small pillar missing is still a usable total");
});

test("a gate without data is unknown, not off", () => {
  const R = score({ ...noFred(), vix: null, spy_sma200: null, leaders: {} });
  assert.deepEqual(R.gates.map((g) => g.on), [null, null, null, null]);
  assert.equal(R.gatesOn, 0);
  assert.equal(R.gatesUnknown, 4);
  assert.equal(score(FULL).gates[0].on, false);
  assert.equal(score({ ...FULL, hy_oas: 4.6 }).gates[0].on, true);
});

/* ---------- API ---------- */
function stubSite({ fredOk }) {
  const day = 86400, end = Math.floor(Date.parse("2026-12-21T21:00:00Z") / 1000), ts = [];
  for (let t = end; ts.length < 600; t -= day) if (new Date(t * 1000).getUTCDay() % 6) ts.unshift(t);
  const c = ts.map((_, i) => 100 + i * 0.05);
  const chart = JSON.stringify({ chart: { result: [{ timestamp: ts, meta: { dataGranularity: "1d" }, indicators: { quote: [{ open: c, high: c, low: c, close: c, volume: c.map(() => 1e6) }] } }] } });
  const csv = "d,v\n" + ts.map((t) => new Date(t * 1000).toISOString().slice(0, 10) + ",3.00").join("\n");
  globalThis.fetch = async (u) => (u.includes("yahoo") ? text(chart) : u.includes("stlouisfed") ? (fredOk ? text(csv) : text("no", 503)) : text('{"data":[]}'));
}

test("API: an incomplete reading names the reasons and is cached only briefly", async () => {
  quiet();
  stubSite({ fredOk: false });
  const r = await GET(), j = await r.json();
  assert.equal(j.ok, true);
  assert.ok(j.partial.includes("FRED BAMLH0A0HYM2"));
  assert.match(j.fredErrors.BAMLH0A0HYM2, /HTTP 503/);
  assert.match(r.headers.get("CDN-Cache-Control"), /s-maxage=300, stale-while-revalidate=300$/);
});

test("API: a complete reading keeps the normal cache time", async () => {
  quiet();
  stubSite({ fredOk: true });
  const r = await GET(), j = await r.json();
  assert.deepEqual(j.partial, []);
  assert.equal(j.latest.hy_oas, 3);
  assert.deepEqual(j.fredSource, { api: 0, csv: Object.keys(FRED_SERIES).length });
  assert.match(r.headers.get("CDN-Cache-Control"), /stale-while-revalidate=21600$/);
});
