import { getStore } from "@netlify/blobs";

const ALLOWED_EVENTS = new Set(["pageview", "open", "copy", "favorite"]);
const BOT_RE = /bot|crawler|spider|preview|lighthouse|headless|pingdom|uptime/i;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Key",
  "Access-Control-Max-Age": "86400",
};

function safeStr(val, maxLen = 120) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(a || "");
  const bb = enc.encode(b || "");
  if (ab.length !== bb.length || ab.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

const ADMIN_SALT = "prompts_hub_tw_2026_v1:";
const ADMIN_HASH = "fc7ae2f5c6ff3c9f604b3bb94f02b8594c013ad57ef27f5bd7ca88a212500514";

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function isAuthorized(req) {
  const authHeader = req.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const keyHeader = (req.headers.get("X-Admin-Key") || "").trim();
  const candidate = bearer || keyHeader;
  if (!candidate) return false;
  const envKey = Netlify.env.get("ADMIN_KEY") || "";
  if (envKey) return timingSafeEqual(candidate, envKey);
  const candHash = await sha256Hex(ADMIN_SALT + candidate);
  return timingSafeEqual(candHash, ADMIN_HASH);
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function csvCell(v) {
  const s = String(v ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

function dayKeyFromDate(d) {
  return d.toISOString().slice(0, 10);
}

function getDateKeys(days) {
  const keys = [];
  const now = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    keys.push(dayKeyFromDate(d));
  }
  return keys;
}

async function readEvents(days) {
  const store = getStore("prompts-hub-analytics");
  const keys = getDateKeys(days);
  const chunks = await Promise.all(
    keys.map(async (k) => {
      const arr = await store.get(`day:${k}`, { type: "json" }).catch(() => null);
      return Array.isArray(arr) ? arr : [];
    })
  );
  return chunks.flat();
}

export default async (req, context) => {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 1. Public anonymous event beacon
  if (path === "/api/collect" && req.method === "POST") {
    const ua = req.headers.get("User-Agent") || "";
    if (BOT_RE.test(ua)) return new Response(null, { status: 204, headers: CORS_HEADERS });

    let body = {};
    try {
      body = await req.json();
    } catch {
      return jsonResp({ error: "invalid_json" }, 400);
    }

    const eventType = safeStr(body.event_type, 20);
    if (!ALLOWED_EVENTS.has(eventType)) {
      return jsonResp({ error: "invalid_event_type" }, 400);
    }

    const country = safeStr(context.geo?.country?.code || "XX", 4).toUpperCase() || "XX";
    const langRaw = safeStr(body.lang, 10);
    const lang = langRaw === "en" || langRaw === "ja" ? langRaw : "zh-TW";
    const device = body.device === "mobile" ? "mobile" : "desktop";
    const now = new Date();
    const key = `day:${dayKeyFromDate(now)}`;

    const record = {
      t: now.toISOString(),
      e: eventType,
      id: safeStr(body.prompt_id, 64),
      ti: safeStr(body.prompt_title, 160),
      s: safeStr(body.source_tab, 48),
      c: safeStr(body.category, 80),
      l: lang,
      co: country,
      d: device,
      h: safeStr(body.host, 80),
    };

    const store = getStore("prompts-hub-analytics");
    const existing = await store.get(key, { type: "json" }).catch(() => null);
    const list = Array.isArray(existing) ? existing : [];
    list.push(record);
    if (list.length > 5000) list.splice(0, list.length - 5000);
    await store.setJSON(key, list);

    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 2. Private Owner Stats API
  if (path === "/api/stats" && req.method === "GET") {
    if (!(await isAuthorized(req))) return jsonResp({ error: "unauthorized" }, 401);
    const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 365);
    const events = await readEvents(days);

    let pageviews = 0, opens = 0, copies = 0, favorites = 0;
    const promptMap = new Map();
    const categoryMap = new Map();
    const sourceMap = new Map();
    const countryMap = new Map();
    const hostMap = new Map();
    const langMap = new Map();
    const deviceMap = new Map();
    const dailyMap = new Map();

    for (const ev of events) {
      if (ev.e === "pageview") pageviews++;
      else if (ev.e === "open") opens++;
      else if (ev.e === "copy") copies++;
      else if (ev.e === "favorite") favorites++;

      const co = ev.co || "XX";
      const ce = countryMap.get(co) || { country: co, events: 0, pageviews: 0, copies: 0 };
      ce.events++;
      if (ev.e === "pageview") ce.pageviews++;
      if (ev.e === "copy") ce.copies++;
      countryMap.set(co, ce);

      const lg = ev.l || "zh-TW";
      langMap.set(lg, (langMap.get(lg) || 0) + 1);

      const dv = ev.d || "desktop";
      deviceMap.set(dv, (deviceMap.get(dv) || 0) + 1);

      const hostKey = (ev.h || "unknown").toLowerCase();
      const he = hostMap.get(hostKey) || { host: hostKey, pageviews: 0, copies: 0, events: 0 };
      he.events++;
      if (ev.e === "pageview") he.pageviews++;
      if (ev.e === "copy") he.copies++;
      hostMap.set(hostKey, he);

      const day = String(ev.t || "").slice(0, 10);
      if (day) {
        const de = dailyMap.get(day) || { day, pageviews: 0, copies: 0 };
        if (ev.e === "pageview") de.pageviews++;
        if (ev.e === "copy") de.copies++;
        dailyMap.set(day, de);
      }

      if (ev.id && (ev.e === "open" || ev.e === "copy" || ev.e === "favorite")) {
        if (ev.c) {
          const catEntry = categoryMap.get(ev.c) || { category: ev.c, count: 0 };
          catEntry.count++;
          categoryMap.set(ev.c, catEntry);
        }
        if (ev.s) {
          const srcEntry = sourceMap.get(ev.s) || { source: ev.s, count: 0 };
          srcEntry.count++;
          sourceMap.set(ev.s, srcEntry);
        }
        const pe = promptMap.get(ev.id) || {
          prompt_id: ev.id,
          prompt_title: ev.ti || ev.id,
          source_tab: ev.s || "",
          category: ev.c || "",
          opens: 0,
          copies: 0,
          favorites: 0,
          total: 0,
        };
        if (ev.ti) pe.prompt_title = ev.ti;
        if (ev.s) pe.source_tab = ev.s;
        if (ev.c) pe.category = ev.c;
        if (ev.e === "open") pe.opens++;
        if (ev.e === "copy") pe.copies++;
        if (ev.e === "favorite") pe.favorites++;
        pe.total++;
        promptMap.set(ev.id, pe);
      }
    }

    const top_prompts = [...promptMap.values()]
      .sort((a, b) => b.copies - a.copies || b.opens - a.opens || b.favorites - a.favorites)
      .slice(0, 30);
    const top_categories = [...categoryMap.values()].sort((a, b) => b.count - a.count).slice(0, 15);
    const top_sources = [...sourceMap.values()].sort((a, b) => b.count - a.count).slice(0, 15);
    const countries = [...countryMap.values()]
      .sort((a, b) => b.pageviews - a.pageviews || b.events - a.events)
      .slice(0, 30);
    const top_hosts = [...hostMap.values()]
      .sort((a, b) => b.pageviews - a.pageviews || b.events - a.events)
      .slice(0, 15);
    const langs = [...langMap.entries()].map(([lang, count]) => ({ lang, count })).sort((a, b) => b.count - a.count);
    const devices = [...deviceMap.entries()].map(([device, count]) => ({ device, count })).sort((a, b) => b.count - a.count);
    const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day));

    return jsonResp({
      days,
      generated_at: new Date().toISOString(),
      totals: { pageviews, opens, copies, favorites, unique_countries: countryMap.size },
      top_prompts,
      top_categories,
      top_sources,
      countries,
      top_hosts,
      langs,
      devices,
      daily,
    });
  }

  // 3. Private Owner CSV Export
  if (path === "/api/export.csv" && req.method === "GET") {
    if (!(await isAuthorized(req))) return jsonResp({ error: "unauthorized" }, 401);
    const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 365);
    const events = await readEvents(days);
    events.sort((a, b) => String(b.t).localeCompare(String(a.t)));

    const header = ["時間(UTC)", "事件", "提示詞ID", "標題", "專區", "子分類", "語系", "國家", "裝置", "網域"];
    const lines = [header.map(csvCell).join(",")];
    for (const r of events) {
      lines.push([r.t, r.e, r.id, r.ti, r.s, r.c, r.l, r.co, r.d, r.h].map(csvCell).join(","));
    }
    return new Response("\uFEFF" + lines.join("\n"), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="prompts-hub-stats-${days}d.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  // 4. Private Owner Dashboard UI
  if (path === "/stats" && req.method === "GET") {
    return new Response(DASHBOARD_HTML, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  return new Response("Not Found", { status: 404 });
};

export const config = {
  path: ["/api/collect", "/api/stats", "/api/export.csv", "/stats"],
};

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>提示詞點選庫｜站長私人統計後台</title>
  <style>
    :root{--bg:#f4f7f8;--surface:#ffffff;--text:#16202a;--muted:#5b6b79;--border:#dce3e8;--accent:#0f9d99;}
    *{box-sizing:border-box}
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Noto Sans TC","PingFang TC",sans-serif;background:var(--bg);color:var(--text);line-height:1.5}
    .wrap{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
    header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:18px}
    h1{margin:0;font-size:20px}
    .muted{color:var(--muted);font-size:13px}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:16px 18px;margin-bottom:14px}
    .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:14px}
    .kpi-num{font-size:28px;font-weight:700;color:var(--accent)}
    .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
    table{width:100%;border-collapse:collapse;font-size:13.5px}
    th,td{padding:9px 8px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
    th{font-size:12px;color:var(--muted);font-weight:600}
    .bar-bg{height:8px;border-radius:999px;background:#e8eef2;overflow:hidden;margin-top:4px}
    .bar-fill{height:100%;background:var(--accent);border-radius:999px}
    .btn{border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:9px;padding:7px 12px;font-size:13px;font-weight:600;cursor:pointer}
    .btn-primary{background:var(--accent);border-color:var(--accent);color:#fff}
    input[type=password],select{border:1px solid var(--border);border-radius:9px;padding:8px 12px;font-size:14px}
    .login{max-width:380px;margin:80px auto;text-align:center}
    .err{color:#c0392b;font-size:13px;margin-top:8px}
    .controls{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
    .hidden{display:none}
  </style>
</head>
<body>
  <div id="loginBox" class="wrap login card">
    <h1 style="margin-bottom:6px">🔒 站長私人統計後台</h1>
    <p class="muted" style="margin-top:0">只有輸入管理密碼的站長可以看到統計數據</p>
    <form id="loginForm" style="display:flex;flex-direction:column;gap:10px;margin-top:14px">
      <input id="keyInput" type="password" placeholder="請輸入管理密碼" required>
      <button class="btn btn-primary" type="submit">登入查看統計</button>
    </form>
    <div id="loginErr" class="err"></div>
  </div>

  <div id="dash" class="wrap hidden">
    <header>
      <div>
        <h1>📊 提示詞點選庫｜私人統計報表</h1>
        <div id="updatedAt" class="muted">載入中...</div>
      </div>
      <div class="controls">
        <select id="daysSel">
          <option value="7">近 7 天</option>
          <option value="30" selected>近 30 天</option>
          <option value="90">近 90 天</option>
          <option value="365">近 1 年</option>
        </select>
        <button id="refreshBtn" class="btn" type="button">重新整理</button>
        <button id="exportBtn" class="btn" type="button">匯出 CSV</button>
        <button id="logoutBtn" class="btn" type="button">登出</button>
      </div>
    </header>

    <div class="kpis">
      <div class="card" style="margin:0"><div class="muted">頁面瀏覽次數</div><div id="kPv" class="kpi-num">0</div></div>
      <div class="card" style="margin:0"><div class="muted">點開查看提示詞</div><div id="kOpen" class="kpi-num">0</div></div>
      <div class="card" style="margin:0"><div class="muted">一鍵複製次數</div><div id="kCopy" class="kpi-num">0</div></div>
      <div class="card" style="margin:0"><div class="muted">加入最愛次數</div><div id="kFav" class="kpi-num">0</div></div>
      <div class="card" style="margin:0"><div class="muted">觸及國家數</div><div id="kCountry" class="kpi-num">0</div></div>
    </div>

    <div class="card">
      <h2 style="margin:0 0 10px;font-size:16px">🔥 熱門提示詞排行（Top 30）</h2>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>#</th><th>提示詞</th><th>專區</th><th>複製</th><th>點開</th><th>最愛</th></tr></thead>
          <tbody id="topBody"></tbody>
        </table>
      </div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2 style="margin:0 0 10px;font-size:16px">🏷️ 常用提示詞類型（子分類）</h2>
        <div id="catsBox"></div>
      </div>
      <div class="card">
        <h2 style="margin:0 0 10px;font-size:16px">📂 常用專區排行</h2>
        <div id="sourcesBox"></div>
      </div>
    </div>

    <div class="card">
      <h2 style="margin:0 0 10px;font-size:16px">🔗 來源網址排行（哪個網址最多人用）</h2>
      <div id="hostsBox"></div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2 style="margin:0 0 10px;font-size:16px">🌍 使用者國家分布</h2>
        <div id="countriesBox"></div>
      </div>
      <div>
        <div class="card">
          <h2 style="margin:0 0 10px;font-size:16px">🌐 常用語系</h2>
          <div id="langsBox"></div>
        </div>
        <div class="card">
          <h2 style="margin:0 0 10px;font-size:16px">📱 裝置比例（手機／桌機）</h2>
          <div id="devicesBox"></div>
        </div>
      </div>
    </div>
  </div>

  <script>
    const KEY_STORAGE = "prompts_hub_admin_key";
    const COUNTRY_NAMES = {
      TW:"台灣", JP:"日本", US:"美國", HK:"香港", SG:"新加坡", MY:"馬來西亞",
      MO:"澳門", KR:"韓國", GB:"英國", CA:"加拿大", AU:"澳洲", DE:"德國",
      FR:"法國", TH:"泰國", VN:"越南", ID:"印尼", PH:"菲律賓", NL:"荷蘭", XX:"未知"
    };
    const LANG_NAMES = { "zh-TW":"繁體中文", en:"English", ja:"日本語" };
    const DEV_NAMES = { mobile:"手機／觸控", desktop:"桌機" };
    const flag = (code) => {
      if (!code || code.length !== 2 || code === "XX") return "🌐";
      return String.fromCodePoint(...[...code.toUpperCase()].map(c => 127397 + c.charCodeAt(0)));
    };
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

    function renderBars(el, items, labelFn, valFn) {
      const max = Math.max(1, ...items.map(valFn));
      if (!items.length) { el.innerHTML = '<div class="muted">尚無資料</div>'; return; }
      el.innerHTML = items.map(it => {
        const v = valFn(it);
        const pct = Math.round((v / max) * 100);
        return '<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;font-size:13.5px"><span>' + labelFn(it) + '</span><strong>' + v.toLocaleString() + '</strong></div><div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%"></div></div></div>';
      }).join("");
    }

    async function loadStats() {
      const key = sessionStorage.getItem(KEY_STORAGE) || "";
      if (!key) return;
      const days = document.getElementById("daysSel").value;
      const res = await fetch("/api/stats?days=" + days, { headers: { "X-Admin-Key": key } });
      if (res.status === 401) {
        sessionStorage.removeItem(KEY_STORAGE);
        document.getElementById("dash").classList.add("hidden");
        document.getElementById("loginBox").classList.remove("hidden");
        document.getElementById("loginErr").textContent = "管理密碼錯誤，請重新輸入";
        return;
      }
      const data = await res.json();
      document.getElementById("loginBox").classList.add("hidden");
      document.getElementById("dash").classList.remove("hidden");
      document.getElementById("updatedAt").textContent = "近 " + data.days + " 天統計｜更新時間：" + new Date(data.generated_at).toLocaleString("zh-TW");
      document.getElementById("kPv").textContent = (data.totals.pageviews || 0).toLocaleString();
      document.getElementById("kOpen").textContent = (data.totals.opens || 0).toLocaleString();
      document.getElementById("kCopy").textContent = (data.totals.copies || 0).toLocaleString();
      document.getElementById("kFav").textContent = (data.totals.favorites || 0).toLocaleString();
      document.getElementById("kCountry").textContent = (data.totals.unique_countries || 0).toLocaleString();

      const tb = document.getElementById("topBody");
      tb.innerHTML = (data.top_prompts || []).length
        ? data.top_prompts.map((p, i) => '<tr><td>' + (i + 1) + '</td><td><strong>' + esc(p.prompt_title || p.prompt_id) + '</strong><div class="muted">' + esc(p.prompt_id) + '</div></td><td class="muted">' + esc(p.category || p.source_tab) + '</td><td><strong>' + (p.copies || 0) + '</strong></td><td>' + (p.opens || 0) + '</td><td>' + (p.favorites || 0) + '</td></tr>').join("")
        : '<tr><td colspan="6" class="muted">目前尚無資料，訪客開始瀏覽／複製後就會自動累計。</td></tr>';

      const SOURCE_NAMES = {
        notebooklm:"📓 Google Notebook 專用", "ai-studio":"⚡ Google AI Studio 專用", "gemini-special":"✨ Gemini 專屬",
        "business-docs":"💼 商務文件", "client-pitch":"🎯 客戶提案",
        "learning-methods":"🎓 高效學習方法", antigravity:"🚀 Antigravity 專用",
        "latest-2026":"（舊）2026 最新", universal:"🌐 通用提示詞",
        "zh-templates":"🇹🇼 繁中實用模板", agents:"🤖 AI 代理",
        writing:"✍️ 台灣去 AI 味寫作", guides:"📖 提示工程指南"
      };
      renderBars(document.getElementById("catsBox"), data.top_categories || [], c => esc(c.category), c => c.count || 0);
      renderBars(document.getElementById("sourcesBox"), data.top_sources || [], s => esc(SOURCE_NAMES[s.source] || s.source), s => s.count || 0);
      const HOST_NAMES = {
        "gemini-prompts-hub-tw.pages.dev": "Cloudflare Pages (pages.dev)",
        "keyhandchen.github.io": "GitHub Pages／Google Sites",
        "gemini-prompts-hub-tw.netlify.app": "Netlify 主站",
        "localhost": "本機預覽 (localhost)",
        "127.0.0.1": "本機預覽 (127.0.0.1)"
      };
      renderBars(document.getElementById("hostsBox"), data.top_hosts || [], h => esc(HOST_NAMES[h.host] || h.host) + ' <span class="muted">(' + esc(h.host) + ')</span>', h => h.pageviews || h.events || 0);
      renderBars(document.getElementById("countriesBox"), data.countries || [], c => flag(c.country) + " " + esc(COUNTRY_NAMES[c.country] || c.country) + " (" + esc(c.country) + ")", c => c.pageviews || c.events || 0);
      renderBars(document.getElementById("langsBox"), data.langs || [], l => esc(LANG_NAMES[l.lang] || l.lang), l => l.count || 0);
      renderBars(document.getElementById("devicesBox"), data.devices || [], d => esc(DEV_NAMES[d.device] || d.device), d => d.count || 0);
    }

    document.getElementById("loginForm").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("loginErr").textContent = "";
      sessionStorage.setItem(KEY_STORAGE, document.getElementById("keyInput").value.trim());
      loadStats();
    });
    document.getElementById("daysSel").addEventListener("change", loadStats);
    document.getElementById("refreshBtn").addEventListener("click", loadStats);
    document.getElementById("logoutBtn").addEventListener("click", () => {
      sessionStorage.removeItem(KEY_STORAGE);
      location.reload();
    });
    document.getElementById("exportBtn").addEventListener("click", async () => {
      const key = sessionStorage.getItem(KEY_STORAGE) || "";
      const days = document.getElementById("daysSel").value;
      const res = await fetch("/api/export.csv?days=" + days, { headers: { "X-Admin-Key": key } });
      if (!res.ok) return;
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "prompts-hub-stats-" + days + "d.csv";
      a.click();
    });

    if (sessionStorage.getItem(KEY_STORAGE)) loadStats();
  </script>
</body>
</html>`;
