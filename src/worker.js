// SR FAB cloth bill – Cloudflare Worker (login, bills in D1, PhonePe payments, backup)
const enc = new TextEncoder();
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/* ---------- crypto helpers (Web Crypto) ---------- */
const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return atob(s); };
async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(String(s)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function safeEq(a, b) {
  const x = await sha256hex(a), y = await sha256hex(b);
  let r = 0;
  for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
function users(env) {
  const list = [{ id: "1", mobile: env.SHOP_MOBILE, pass: env.SHOP_PASSWORD, name: env.USER1_NAME || "Rajendar Dasari" }];
  if (env.USER2_MOBILE && env.USER2_PASSWORD)
    list.push({ id: "2", mobile: env.USER2_MOBILE, pass: env.USER2_PASSWORD, name: env.USER2_NAME || "Prashant Tatikonda" });
  return list;
}
async function sign(env, u) {
  const p = b64u(enc.encode(JSON.stringify({ exp: Date.now() + 30 * 864e5, u: u.id, n: u.name })));
  return p + "." + (await hmac(env.SESSION_SECRET, p));
}
async function tokenData(req, env) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!t || !env.SESSION_SECRET) return null;
  const [p, m] = t.split(".");
  if (!p || !m) return null;
  if (!(await safeEq(await hmac(env.SESSION_SECRET, p), m))) return null;
  try { const d = JSON.parse(fromB64u(p)); return d.exp > Date.now() ? d : null; } catch { return null; }
}
const tokenOk = async (req, env) => !!(await tokenData(req, env));
async function passOk(env, p, uid) {
  const u = users(env).find((x) => x.id === (uid || "1"));
  return !!u && !!u.pass && (await safeEq(p || "", u.pass));
}

/* ---------- small D1 helpers ---------- */
async function kvGet(env, k) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(k).first();
  return r ? r.v : null;
}
const kvSet = (env, k, v) =>
  env.DB.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v);
const bump = (env) => kvSet(env, "ver", Date.now() + "-" + Math.floor(Math.random() * 1e6));
const upsertBill = (env, b) =>
  env.DB.prepare("INSERT INTO bills(t,data) VALUES(?,?) ON CONFLICT(t) DO UPDATE SET data=excluded.data").bind(b.t, JSON.stringify(b));

/* ---------- lock after 5 wrong passwords (60 s) ---------- */
async function locked(env) {
  const l = JSON.parse((await kvGet(env, "lock")) || '{"f":0,"u":0}');
  return l.u > Date.now();
}
async function noteTry(env, ok) {
  let l = JSON.parse((await kvGet(env, "lock")) || '{"f":0,"u":0}');
  if (ok) l = { f: 0, u: 0 };
  else { l.f++; if (l.f >= 5) { l.u = Date.now() + 60000; l.f = 0; } }
  await kvSet(env, "lock", JSON.stringify(l)).run();
}

/* ---------- validation ---------- */
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
function cleanBill(b) {
  const t = Number(b && b.t), total = Number(b && b.total);
  if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(total) || total <= 0) return null;
  const o = {
    t, m: b.m === "UPI" ? "UPI" : b.m === "Split" ? "Split" : "Cash", total, sub: Number(b.sub) || total, d: Number(b.d) || 0,
    c: str(b.c, 80), w: str(b.w, 20),
    items: (Array.isArray(b.items) ? b.items : []).slice(0, 200).map((x) => ({
      n: str(x.n, 80), l: Number(x.l) || 0, r: Number(x.r) || 0, a: Number(x.a) || 0,
    })),
  };
  if (o.m === "Split") {
    const cs = Math.round(Number(b.cs) || 0);
    if (cs >= 1 && cs < total) { o.cs = cs; o.us = Math.round(total - cs); } else o.m = "Cash";
  }
  if (Number(b.no) > 0) o.no = Math.floor(Number(b.no));
  if (b.by) o.by = str(b.by, 60);
  if (Number(b.pe) > 0) o.pe = Math.floor(Number(b.pe));
  if (Number(b.pu) > 0) { o.pu = Math.floor(Number(b.pu)); o.pv = Math.max(0, Math.round(Number(b.pv) || 0)); }
  if (b.x) { o.x = 1; if (b.xt) o.xt = Number(b.xt) || 0; if (b.xby) o.xby = str(b.xby, 60); }
  return o;
}
function cleanConfig(c) {
  c = c || {};
  return {
    shop: str(c.shop, 80), upi: str(c.upi, 80), gst: str(c.gst, 20), addr: str(c.addr, 200),
    phone: str(c.phone, 20), link: str(c.link, 300),
    ptsOn: c.ptsOn === "0" ? "0" : "1",
    ptsRate: Math.max(0, Math.min(100, Number(c.ptsRate) || 0)),
    ptsVal: Math.max(0.01, Math.min(1000, Number(c.ptsVal) || 1)),
    ptsMin: Math.max(0, Math.min(100000, Math.floor(Number(c.ptsMin) || 0))),
    img: typeof c.img === "string" && c.img.startsWith("data:image/") && c.img.length <= 250000 ? c.img : "",
    cloths: (Array.isArray(c.cloths) ? c.cloths : []).slice(0, 300)
      .map((x) => ({ n: str(x.n, 60), p: Number(x.p) || 0 })).filter((x) => x.n && x.p > 0),
  };
}
function cleanCash(c) {
  const t = Number(c && c.t), amt = Number(c && c.amt);
  if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(amt) || amt <= 0 || amt > 10000000) return null;
  const o = { t, kind: c.kind === "in" ? "in" : "out", cat: str(c.cat, 40), amt: Math.round(amt * 100) / 100, note: str(c.note, 120) };
  if (c.by) o.by = str(c.by, 60);
  if (c.x) { o.x = 1; if (c.xt) o.xt = Number(c.xt) || 0; if (c.xby) o.xby = str(c.xby, 60); }
  return o;
}
const upsertCash = (env, c) =>
  env.DB.prepare("INSERT INTO cash(t,data) VALUES(?,?) ON CONFLICT(t) DO UPDATE SET data=excluded.data").bind(c.t, JSON.stringify(c));

async function collect(env) {
  const ver = (await kvGet(env, "ver")) || "0";
  const cfg = await kvGet(env, "config");
  const { results } = await env.DB.prepare("SELECT data FROM bills ORDER BY t").all();
  let cashRows = [];
  try { const r = await env.DB.prepare("SELECT data FROM cash ORDER BY t").all(); cashRows = r.results.map((x) => x.data); } catch { /* cash table not created yet */ }
  return { ver, cfg, rows: results.map((r) => r.data), cashRows };
}

/* ---------- PhonePe ---------- */
const PP = (env) =>
  env.PHONEPE_ENV === "production"
    ? { auth: "https://api.phonepe.com/apis/identity-manager/v1/oauth/token", pg: "https://api.phonepe.com/apis/pg" }
    : { auth: "https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token", pg: "https://api-preprod.phonepe.com/apis/pg-sandbox" };
let tokCache = { v: "", exp: 0 };
async function ppAuth(env) {
  if (tokCache.v && tokCache.exp > Date.now() + 60000) return tokCache.v;
  const r = await fetch(PP(env).auth, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.PHONEPE_CLIENT_ID || "",
      client_version: env.PHONEPE_CLIENT_VERSION || "1",
      client_secret: env.PHONEPE_CLIENT_SECRET || "",
      grant_type: "client_credentials",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("PhonePe login failed – check Client ID, version and secret");
  const ex = Number(j.expires_at) || 0;
  tokCache = { v: "O-Bearer " + j.access_token, exp: ex ? (ex < 1e12 ? ex * 1000 : ex) : Date.now() + 600000 };
  return tokCache.v;
}
const ID_RE = /^SRF[0-9A-Za-z]{10,40}$/;

async function payCreate(req, env, body) {
  const amt = Number(body.amount);
  if (!Number.isFinite(amt) || amt < 1 || amt > 500000) return json({ error: "Bad amount" }, 400);
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  const id = "SRF" + Date.now() + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const origin = new URL(req.url).origin;
  const r = await fetch(PP(env).pg + "/checkout/v2/pay", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: await ppAuth(env) },
    body: JSON.stringify({
      merchantOrderId: id,
      amount: Math.round(amt * 100),
      expireAfter: 600,
      paymentFlow: { type: "PG_CHECKOUT", message: "SR FAB bill", merchantUrls: { redirectUrl: origin + "/thanks.html" } },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.redirectUrl) return json({ error: j.message || j.code || "PhonePe could not create the payment" }, 502);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pay WHERE created<?").bind(Date.now() - 3 * 864e5),
    env.DB.prepare("INSERT INTO pay(id,state,amount,created,order_id) VALUES(?,?,?,?,?)")
      .bind(id, "PENDING", Math.round(amt * 100), Date.now(), j.orderId || ""),
  ]);
  return json({ merchantOrderId: id, redirectUrl: j.redirectUrl });
}
async function payStatus(env, id) {
  if (!ID_RE.test(id)) return json({ error: "Bad id" }, 400);
  const rec = await env.DB.prepare("SELECT state,amount FROM pay WHERE id=?").bind(id).first();
  if (!rec) return json({ error: "Unknown payment" }, 404);
  if (rec.state === "COMPLETED" || rec.state === "FAILED") return json({ state: rec.state });
  try {
    const r = await fetch(PP(env).pg + "/checkout/v2/order/" + id + "/status", { headers: { authorization: await ppAuth(env) } });
    const j = await r.json().catch(() => ({}));
    if (r.ok && (j.state === "COMPLETED" || j.state === "FAILED")) {
      if (j.state === "COMPLETED" && j.amount && Number(j.amount) !== rec.amount) return json({ state: "PENDING" });
      await env.DB.prepare("UPDATE pay SET state=? WHERE id=?").bind(j.state, id).run();
      return json({ state: j.state });
    }
  } catch { /* keep waiting */ }
  return json({ state: rec.state });
}
async function webhook(req, env) {
  const want = await sha256hex((env.PHONEPE_WEBHOOK_USER || "") + ":" + (env.PHONEPE_WEBHOOK_PASS || ""));
  const got = (req.headers.get("authorization") || "").trim().split(/\s+/).pop().toLowerCase();
  if (!env.PHONEPE_WEBHOOK_USER || !(await safeEq(got, want))) return json({ error: "unauthorized" }, 401);
  let b = {}; try { b = await req.json(); } catch { /* ignore */ }
  const p = b.payload || {}, id = p.merchantOrderId || p.originalMerchantOrderId || "";
  if (ID_RE.test(id)) {
    const rec = await env.DB.prepare("SELECT state,amount FROM pay WHERE id=?").bind(id).first();
    if (rec) {
      if (/completed/i.test(b.event || "") && p.state === "COMPLETED" && (!p.amount || Number(p.amount) === rec.amount))
        await env.DB.prepare("UPDATE pay SET state='COMPLETED' WHERE id=?").bind(id).run();
      else if (/failed/i.test(b.event || "") && rec.state !== "COMPLETED")
        await env.DB.prepare("UPDATE pay SET state='FAILED' WHERE id=?").bind(id).run();
    }
  }
  return json({ ok: true });
}

/* ---------- router ---------- */
async function handle(req, env) {
  const path = new URL(req.url).pathname.replace(/^\/api\/?/, "");
  const method = req.method;
  try {
    if (path === "phonepe/webhook" && method === "POST") return await webhook(req, env);

    if (path === "login" && method === "POST") {
      if (!env.SESSION_SECRET || !env.SHOP_PASSWORD || !env.SHOP_MOBILE) return json({ error: "Server not set up" }, 500);
      if (await locked(env)) return json({ error: "locked" }, 429);
      const b = await req.json().catch(() => ({}));
      const mob = last10(b.mobile);
      let found = null;
      for (const u of users(env)) {
        const mOk = await safeEq(mob, last10(u.mobile));
        const pOk = await passOk(env, b.password, u.id);
        if (mOk && pOk && !found) found = u;
      }
      await noteTry(env, !!found);
      return found ? json({ token: await sign(env, found), name: found.name }) : json({ error: "bad login" }, 401);
    }

    if (path === "backup" && method === "GET") {
      const key = req.headers.get("x-backup-key") || "";
      const viaKey = !!env.BACKUP_KEY && env.BACKUP_KEY.length >= 16 && !!key && (await safeEq(key, env.BACKUP_KEY));
      if (!viaKey && !(await tokenOk(req, env))) return json({ error: "not allowed" }, 401);
      const c = await collect(env);
      const body = '{"app":"srfab","version":1,"exportedAt":' + JSON.stringify(new Date().toISOString()) +
        ',"config":' + (c.cfg || "null") + ',"bills":[' + c.rows.join(",") + '],"cash":[' + c.cashRows.join(",") + "]}";
      return new Response(body, {
        headers: {
          "content-type": "application/json",
          "content-disposition": 'attachment; filename="srfab-backup-' + new Date().toISOString().slice(0, 10) + '.json"',
          "cache-control": "no-store",
        },
      });
    }

    if (path === "live" && method === "GET") {
      const c = (new URL(req.url).searchParams.get("c") || "").toLowerCase();
      if (!/^[a-z0-9]{6,16}$/.test(c)) return json({ ok: false }, 400);
      const v = await kvGet(env, "live:" + c);
      if (!v) return json({ ok: true, none: true });
      const o = JSON.parse(v);
      return json({ ok: true, ts: o.ts, s: o.s });
    }

    if (path === "livepic" && method === "GET") {
      const c = (new URL(req.url).searchParams.get("c") || "").toLowerCase();
      if (!/^[a-z0-9]{6,16}$/.test(c)) return new Response("bad code", { status: 400 });
      const v = await kvGet(env, "livepic:" + c);
      if (!v) return new Response("not found", { status: 404 });
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(JSON.parse(v).img || "");
      if (!m) return new Response("bad picture", { status: 404 });
      const bin = atob(m[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { headers: { "content-type": m[1], "cache-control": "public, max-age=86400" } });
    }

    if (!(await tokenOk(req, env))) return json({ error: "login required" }, 401);

    if (path === "livepic" && method === "PUT") {
      const b = await req.json().catch(() => ({}));
      const code = String(b.code || "").toLowerCase();
      if (!/^[a-z0-9]{6,16}$/.test(code)) return json({ error: "bad code" }, 400);
      const img = String(b.img || "");
      if (!img) {
        await env.DB.prepare("DELETE FROM kv WHERE k=?").bind("livepic:" + code).run();
        return json({ ok: true, v: 0 });
      }
      if (img.length > 200000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) return json({ error: "bad picture" }, 400);
      const v = Date.now();
      await kvSet(env, "livepic:" + code, JSON.stringify({ img, v })).run();
      return json({ ok: true, v });
    }

    if (path === "live" && method === "PUT") {
      const b = await req.json().catch(() => ({}));
      const code = String(b.code || "").toLowerCase();
      if (!/^[a-z0-9]{6,16}$/.test(code)) return json({ error: "bad code" }, 400);
      const s = b.s && typeof b.s === "object" ? b.s : {};
      const raw = JSON.stringify(s);
      if (raw.length > 12000) return json({ error: "too big" }, 413);
      await kvSet(env, "live:" + code, JSON.stringify({ ts: Date.now(), s })).run();
      return json({ ok: true });
    }

    if (path === "verify" && method === "POST") {
      if (await locked(env)) return json({ error: "locked" }, 429);
      const b = await req.json().catch(() => ({}));
      const me = await tokenData(req, env);
      const ok = await passOk(env, b.password, me && me.u);
      await noteTry(env, ok);
      return ok ? json({ ok: true }) : json({ error: "wrong password" }, 403);
    }
    if (path === "me" && method === "GET") {
      const me = await tokenData(req, env);
      return json({ name: (me && me.n) || users(env)[0].name });
    }
    if (path === "sig" && method === "GET") return json({ ver: (await kvGet(env, "ver")) || "0" });

    if (path === "data" && method === "GET") {
      const c = await collect(env);
      return new Response('{"ver":' + JSON.stringify(c.ver) + ',"config":' + (c.cfg || "null") + ',"bills":[' + c.rows.join(",") + '],"cash":[' + c.cashRows.join(",") + "]}",
        { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (path === "config" && method === "PUT") {
      const cfg = cleanConfig(await req.json().catch(() => ({})));
      await env.DB.batch([kvSet(env, "config", JSON.stringify(cfg)), bump(env)]);
      return json({ ok: true });
    }
    if (path === "bill" && method === "PUT") {
      const raw = await req.json().catch(() => ({}));
      const b = cleanBill(raw);
      if (!b) return json({ error: "bad bill" }, 400);
      const me = (await tokenData(req, env)) || {};
      const meName = me.n || users(env)[0].name;
      const ex = await env.DB.prepare("SELECT data FROM bills WHERE t=?").bind(b.t).first();
      const old = ex ? JSON.parse(ex.data) : null;
      if (raw && raw.imp === true && !old) {
        if (b.x && !b.xby) b.xby = meName;          // imported file: keep the names it already has
      } else {
        delete b.by; delete b.xby;
        if (old) { if (old.by) b.by = old.by; } else b.by = meName;
        if (b.x) b.xby = (old && old.x && old.xby) || meName;
      }
      await env.DB.batch([upsertBill(env, b), bump(env)]);
      return json({ ok: true });
    }
    if (path === "cash" && method === "PUT") {
      const rawC = await req.json().catch(() => ({}));
      const c = cleanCash(rawC);
      if (!c) return json({ error: "bad entry" }, 400);
      const me = (await tokenData(req, env)) || {};
      const meName = me.n || users(env)[0].name;
      const ex = await env.DB.prepare("SELECT data FROM cash WHERE t=?").bind(c.t).first();
      const old = ex ? JSON.parse(ex.data) : null;
      if (rawC && rawC.imp === true && !old) {
        if (c.x && !c.xby) c.xby = meName;           // imported file: keep the names it already has
      } else {
        delete c.by; delete c.xby;
        if (old) { if (old.by) c.by = old.by; } else c.by = meName;
        if (c.x) c.xby = (old && old.x && old.xby) || meName;
      }
      await env.DB.batch([upsertCash(env, c), bump(env)]);
      return json({ ok: true });
    }
    if (path === "cash/delete" && method === "POST") {
      const ids = ((await req.json().catch(() => ({}))).ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 500);
      const st = [];
      for (let i = 0; i < ids.length; i += 90) {
        const part = ids.slice(i, i + 90);
        st.push(env.DB.prepare("DELETE FROM cash WHERE t IN (" + part.map(() => "?").join(",") + ")").bind(...part));
      }
      if (st.length) { st.push(bump(env)); await env.DB.batch(st); }
      return json({ ok: true });
    }
    if (path === "bill/delete" && method === "POST") {
      const ids = ((await req.json().catch(() => ({}))).ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 500);
      const st = [];
      for (let i = 0; i < ids.length; i += 90) {
        const part = ids.slice(i, i + 90);
        st.push(env.DB.prepare("DELETE FROM bills WHERE t IN (" + part.map(() => "?").join(",") + ")").bind(...part));
      }
      if (st.length) { st.push(bump(env)); await env.DB.batch(st); }
      return json({ ok: true });
    }
    if (path === "restore" && method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!b || b.app !== "srfab" || !Array.isArray(b.bills) || b.bills.length > 300) return json({ error: "send at most 300 bills at a time" }, 400);
      const st = [];
      let n = 0;
      b.bills.forEach((x) => { const c = cleanBill(x); if (c) { st.push(upsertBill(env, c)); n++; } });
      (Array.isArray(b.cash) ? b.cash.slice(0, 300) : []).forEach((x) => { const c = cleanCash(x); if (c) { st.push(upsertCash(env, c)); n++; } });
      if (b.config) st.push(kvSet(env, "config", JSON.stringify(cleanConfig(b.config))));
      if (st.length) { st.push(bump(env)); await env.DB.batch(st); }
      return json({ ok: true, bills: n });
    }
    if (path === "pay/create" && method === "POST") return await payCreate(req, env, await req.json().catch(() => ({})));
    if (path.startsWith("pay/status/") && method === "GET") return await payStatus(env, decodeURIComponent(path.slice(11)));

    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: "Server error: " + (e && e.message ? e.message : "unknown") }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handle(request, env);
    return env.ASSETS.fetch(request);
  },
};
