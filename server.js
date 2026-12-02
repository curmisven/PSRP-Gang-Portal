"use strict";
/*
 * PSRP Gang Portal server
 * - Discord login (OAuth2) + role checks against your Discord server
 * - Shared storage in a JSON file + image files (no database to install)
 * - No npm packages needed (Node 18 or newer)
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ---------- settings (all come from environment variables) ---------- */
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || ("http://localhost:" + PORT)).replace(/\/+$/, "");
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "";
const GUILD_ID = process.env.DISCORD_GUILD_ID || "";
const ids = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
const ROLE_COORDINATOR = ids(process.env.ROLE_COORDINATOR);   // Gang Coordinators
const ROLE_PUNISH = ids(process.env.ROLE_PUNISH || "1573954277704208518,1573954277704208516");   // may issue punishments (nothing else)
const ROLE_CREATION = ids(process.env.ROLE_CREATION);         // Gang Creation Team
const ADMIN_IDS = ids(process.env.ADMIN_IDS);                   // Discord user IDs allowed to add documents
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || "";
const BOT_PUBLIC_KEY = (process.env.DISCORD_PUBLIC_KEY || "").trim();
const TODO_CHANNEL = process.env.TODO_CHANNEL_ID || "";         // where task reminders are posted
const PUNISH_CHANNEL = process.env.PUNISH_CHANNEL_ID || "1577084861011992762";     // where punishments are posted
const VC_CATEGORY = process.env.VC_CATEGORY_ID || "";
const TICKET_CATEGORY = process.env.TICKET_CATEGORY_ID || "";   // optional category for new ticket channels
const TICKET_LOG = process.env.TICKET_LOG_CHANNEL_ID || "";     // optional channel that receives closed-ticket transcripts
const BOT_LOG = process.env.BOT_LOG_CHANNEL_ID || "1577358511799803994";             // general log of everything the bot does
const EVENT_CHANNEL = process.env.EVENT_CHANNEL_ID || "1577756181638815925";      // where /host event announcements go
const EVENT_LOG = process.env.EVENT_LOG_CHANNEL_ID || "1577082685036298270";        // where every /host event is logged
const EVENT_VC = process.env.EVENT_VC_ID || "1573954279121887315";                  // voice channel for the 5 minute reminder
const WAR_CHANNEL = process.env.WAR_CHANNEL_ID || "1577767340421021847";            // /host war announcements
const WAR_LOG = process.env.WAR_LOG_CHANNEL_ID || "1577360289609814046";             // log of everything war related
const WAR_VC = process.env.WAR_VC_ID || "1577367927785521182";                       // teams join this 5 minutes before
const WAR_RESULT = process.env.WAR_RESULT_CHANNEL_ID || "1577367726102548531";       // /score results
const WAR_BOARD = process.env.WAR_BOARD_CHANNEL_ID || "1577367645018259586";         // live leaderboard
const WAR_REQUEST_CHANNEL = process.env.WAR_REQUEST_CHANNEL_ID || "1577768477014626427";   // /request war
const WAR_TODO_CHANNEL = process.env.WAR_TODO_CHANNEL_ID || "1577768925842907206";   // accepted wars waiting to be scheduled
const WAR_REQUEST_ROLES = ids(process.env.WAR_REQUEST_ROLE_IDS || "1573954277704208518,1573954277704208516");   // who may /request war
const EVENT_HOST = process.env.EVENT_HOST_ID || "1577076462282866688";            // /host only works for this role (or inside this channel)
const TICKET_ROLES = ids(process.env.TICKET_STAFF_ROLE_IDS);    // extra roles that can see tickets (coordinators always can)           // optional category for new gang voice channels
const DM_CHANNEL = process.env.DM_CHANNEL_ID || "1577348312300912640";   // where messages sent to the bot in DMs are copied
const TODO_REMIND_HOURS = Number(process.env.TODO_REMIND_HOURS) || 24;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DISCORD_API = (process.env.DISCORD_API_BASE || "https://discord.com/api/v10").replace(/\/+$/, "");
const DISCORD_AUTH_URL = process.env.DISCORD_AUTH_URL || "https://discord.com/oauth2/authorize";
const SESSION_MS = (Number(process.env.SESSION_HOURS) || 2) * 3600 * 1000;
const SECURE = PUBLIC_URL.indexOf("https://") === 0;
const ORIGIN = new URL(PUBLIC_URL).origin;

if (!CLIENT_ID || !CLIENT_SECRET || !GUILD_ID) console.warn("WARNING: DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and DISCORD_GUILD_ID must all be set, or nobody can sign in.");
if (!ROLE_COORDINATOR.length) console.warn("WARNING: ROLE_COORDINATOR is not set, so nobody can promote, demote or remove gangs.");
if (!ADMIN_IDS.length) console.warn("WARNING: ADMIN_IDS is not set, so nobody can add documents.");
if (!ROLE_CREATION.length) console.warn("WARNING: ROLE_CREATION is not set, so nobody can create gangs.");

/* ---------- storage ---------- */
fs.mkdirSync(path.join(DATA_DIR, "img"), { recursive: true });
const DB_FILE = path.join(DATA_DIR, "db.json");
let db = { gangs: [], imgs: {} };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
} catch (e) {
  if (e.code !== "ENOENT") { console.error("Could not read " + DB_FILE + ": " + e.message + ". Refusing to start so no data is overwritten."); process.exit(1); }
}
db.gangs = Array.isArray(db.gangs) ? db.gangs : [];
db.reminders = Array.isArray(db.reminders) ? db.reminders : [];
db.stickies = db.stickies && typeof db.stickies === "object" ? db.stickies : {};
db.updates = Array.isArray(db.updates) ? db.updates : [];
db.todos = Array.isArray(db.todos) ? db.todos : [];
db.punishments = Array.isArray(db.punishments) ? db.punishments : [];
db.docs = db.docs && typeof db.docs === "object" ? db.docs : {};
db.imgs = db.imgs && typeof db.imgs === "object" ? db.imgs : {};
function save() {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}

/* ---------- constants & validation ---------- */
const TYPES = ["cartels", "militia", "motorcycle-clubs", "street-gang", "criminal-org"];
const INFO_PAGES = ["server-rules", "roleplay-rules", "gang-rules", "tier-rules", "gang-documents", "coord-info"];
const PUNISH_DAYS = [0, 7, 14, 21, 30, 60, 90];   // 0 = permanent
const PUNISH_TYPES = ["Strike 1", "Strike 2", "Strike 3", "Terminated", "Blacklist"];
const EUP_TYPES = ["Shirt", "Pants", "Vest", "Helmet"];
const KINDS = {
  ymaps: { fields: { postal: 20 } },
  eup: { fields: { type: 10, number: 10, texture: 10 } },
  vehicles: { fields: { code: 40 } }
};
const uid = () => crypto.randomBytes(8).toString("hex");
function str(v, max) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}
function loose(v, max) { return typeof v === "string" ? v.trim().slice(0, max) : ""; }
function fixId(v) { v = String(v == null ? "" : v).trim(); return /^\d{17,20}$/.test(v) ? "<@" + v + ">" : v; }
const validId = (v) => /^<@\d{17,20}>$/.test(v);
const validRole = (v) => typeof v === "string" && /^\d{17,20}$/.test(v);
function parseInvite(v) {
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,32})\/?$/i.exec(String(v == null ? "" : v).trim());
  return m ? "https://discord.gg/" + m[1] : "";
}

/* ---------- sessions ---------- */
const sessions = new Map();
setInterval(() => { const now = Date.now(); for (const [k, s] of sessions) if (s.exp < now) sessions.delete(k); }, 10 * 60 * 1000).unref();
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function cookie(name, value, maxAgeSec, pathStr) {
  return name + "=" + encodeURIComponent(value) + "; HttpOnly; SameSite=Lax; Path=" + (pathStr || "/") + "; Max-Age=" + maxAgeSec + (SECURE ? "; Secure" : "");
}
function getSession(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s || s.exp < Date.now()) { sessions.delete(sid); return null; }
  return s;
}

/* ---------- permissions ---------- */
const hasAny = (roles, wanted) => wanted.some((r) => roles.indexOf(r) !== -1);
const isAdmin = (s) => ADMIN_IDS.indexOf(s.userId) !== -1;
// the portal admin (ADMIN_IDS) can do everything on the website without needing any Discord role
const isCoordinator = (s) => isAdmin(s) || hasAny(s.roles, ROLE_COORDINATOR);
const canCreate = (s) => isAdmin(s) || hasAny(s.roles, ROLE_CREATION);
const inCoord = (s) => isCoordinator(s) || isAdmin(s);
const canPunish = (s) => inCoord(s) || hasAny(s.roles, ROLE_PUNISH);
const punishOnly = (s) => canPunish(s) && !inCoord(s);
const canViewAll = (s) => isCoordinator(s) || canCreate(s);
const canEdit = (s, g) => isAdmin(s) || s.roles.indexOf(g.commandRoleId) !== -1;
const isMember = (s, g) => {
  const me = ("<@" + s.userId + ">").toLowerCase();
  if (String(g.ownerId || "").toLowerCase() === me) return true;
  return Array.isArray(g.roster) && g.roster.some((r) => r && String(r.discordId || "").trim().toLowerCase() === me);
};
const canView = (s, g) => canViewAll(s) || canEdit(s, g) || isMember(s, g);

function view(g, s) {
  const out = {
    id: g.id, name: g.name, owner: g.owner, ownerId: g.ownerId, type: g.type, tier: g.tier, hours: g.hours,
    invite: g.invite, recruitment: g.recruitment || "", history: g.history, roster: g.roster, ymaps: g.ymaps, eup: g.eup, vehicles: g.vehicles,
    canEdit: canEdit(s, g), canManage: isCoordinator(s)
  };
  if (canViewAll(s)) out.commandRoleId = g.commandRoleId;
  return out;
}

/* ---------- http helpers ---------- */
function headers(extra) {
  return Object.assign({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob: https://cdn.discordapp.com; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://discord.com",
    ...(SECURE ? { "Strict-Transport-Security": "max-age=15552000" } : {})
  }, extra || {});
}
function sendJson(res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(status, headers(Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra)));
  res.end(body);
}
const fail = (res, status, message) => sendJson(res, status, { error: message });
function redirect(res, location, cookies) {
  const h = headers({ Location: location, "Cache-Control": "no-store" });
  if (cookies) h["Set-Cookie"] = cookies;
  res.writeHead(302, h);
  res.end();
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("Too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, 400 * 1024);
  try { const v = JSON.parse(buf.toString("utf8") || "{}"); return v && typeof v === "object" ? v : {}; }
  catch (e) { throw Object.assign(new Error("Invalid request"), { status: 400 }); }
}

/* ---------- discord login ---------- */
function loginRedirect(res, prompt) {
  const state = crypto.randomBytes(16).toString("hex");
  const u = new URL(DISCORD_AUTH_URL);
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", PUBLIC_URL + "/auth/callback");
  u.searchParams.set("scope", "identify guilds.members.read");
  u.searchParams.set("state", state);
  u.searchParams.set("prompt", prompt);
  redirect(res, u.toString(), cookie("oauth_state", state, 600, "/auth"));
}
async function discordJson(url, opts) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(10000) }, opts));
  let j = null;
  try { j = await r.json(); } catch (e) {}
  return { status: r.status, ok: r.ok, body: j };
}
async function handleCallback(req, res, url) {
  const q = url.searchParams;
  const clear = cookie("oauth_state", "", 0, "/auth");
  if (q.get("error")) {
    const e = q.get("error");
    if (e === "interaction_required" || e === "consent_required" || e === "login_required") return loginRedirect(res, "consent");
    return redirect(res, "/?error=denied", clear);
  }
  const code = q.get("code"), state = q.get("state");
  const saved = parseCookies(req).oauth_state;
  if (!code || !state || !saved || state !== saved) return redirect(res, "/?error=failed", clear);
  try {
    const tok = await discordJson(DISCORD_API + "/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "authorization_code",
        code: code, redirect_uri: PUBLIC_URL + "/auth/callback"
      }).toString()
    });
    if (!tok.ok || !tok.body || !tok.body.access_token) { console.error("Token exchange failed:", tok.status); return redirect(res, "/?error=failed", clear); }
    const mem = await discordJson(DISCORD_API + "/users/@me/guilds/" + encodeURIComponent(GUILD_ID) + "/member", {
      headers: { Authorization: "Bearer " + tok.body.access_token }
    });
    if (mem.status === 404 || mem.status === 403) return redirect(res, "/?error=not_member", clear);
    if (!mem.ok || !mem.body || !mem.body.user) { console.error("Member lookup failed:", mem.status); return redirect(res, "/?error=failed", clear); }
    const u = mem.body.user;
    const sid = crypto.randomBytes(32).toString("hex");
    sessions.set(sid, {
      userId: String(u.id),
      name: String(mem.body.nick || u.global_name || u.username || "Member").slice(0, 60),
      avatar: u.avatar ? "https://cdn.discordapp.com/avatars/" + u.id + "/" + u.avatar + ".png?size=64" : null,
      roles: Array.isArray(mem.body.roles) ? mem.body.roles.map(String) : [],
      exp: Date.now() + SESSION_MS
    });
    redirect(res, "/", [clear, cookie("sid", sid, Math.floor(SESSION_MS / 1000), "/")]);
  } catch (e) {
    console.error("Login error:", e.message);
    redirect(res, "/?error=failed", clear);
  }
}

/* ---------- api ---------- */
const findGang = (id) => db.gangs.find((g) => g.id === id) || null;
function removeImage(imgId) {
  if (!imgId) return;
  delete db.imgs[imgId];
  fs.unlink(path.join(DATA_DIR, "img", imgId + ".jpg"), () => {});
}

const bot = require("./bot")({
  db: () => db,
  save: () => save(),
  uid: () => uid(),
  parseInvite: (v) => parseInvite(v),
  readImage: (id) => { try { return fs.readFileSync(path.join(DATA_DIR, "img", String(id).replace(/[^a-z0-9-]/gi, "") + ".jpg")); } catch (e) { return null; } },
  config: {
    API: DISCORD_API, TOKEN: BOT_TOKEN, PUBLIC_KEY: BOT_PUBLIC_KEY, CLIENT_ID: process.env.DISCORD_BOT_CLIENT_ID || CLIENT_ID, GUILD_ID, PUBLIC_URL,
    ROLE_COORDINATOR, ROLE_CREATION, ADMIN_IDS, TODO_CHANNEL, PUNISH_CHANNEL, VC_CATEGORY, TICKET_CATEGORY, TICKET_LOG, TICKET_ROLES, BOT_LOG, EVENT_CHANNEL, EVENT_LOG, EVENT_VC, EVENT_HOST, WAR_CHANNEL, WAR_LOG, WAR_VC, WAR_RESULT, WAR_BOARD, WAR_REQUEST_CHANNEL, WAR_TODO_CHANNEL, WAR_REQUEST_ROLES, TODO_REMIND_HOURS, DM_CHANNEL,
    TICK_MS: Number(process.env.BOT_TICK_MS) || 15000,
    GATEWAY_URL: process.env.BOT_GATEWAY_URL || ""
  }
});

function docsFor(s) {
  const out = {};
  for (const k of Object.keys(db.docs)) if (k !== "coord-info" || inCoord(s)) out[k] = db.docs[k];
  return out;
}
function coordData(s) {
  const admin = isAdmin(s);
  return {
    updates: db.updates,
    todos: db.todos,
    invites: db.gangs.filter((g) => g.invite).map((g) => ({ name: g.name, type: g.type, invite: g.invite })),
    punishments: db.punishments.filter((p) => admin || p.status === "approved"),
    pendingCount: admin ? db.punishments.filter((p) => p.status === "pending").length : undefined
  };
}
async function handleApi(req, res, url, s) {
  const p = url.pathname;
  const method = req.method;
  let m;

  if (method === "GET" && p === "/api/state") {
    return sendJson(res, 200, {
      me: { id: s.userId, name: s.name, avatar: s.avatar, canCreate: canCreate(s), isCoordinator: isCoordinator(s), canViewAll: canViewAll(s), isAdmin: isAdmin(s), punishOnly: punishOnly(s) },
      docs: docsFor(s),
      coord: inCoord(s) ? coordData(s) : punishOnly(s) ? { updates: [], todos: [], invites: [], punishments: db.punishments.filter((p) => p.status === "approved") } : null,
      gangs: db.gangs.filter((g) => canView(s, g)).map((g) => view(g, s)),
      directory: db.gangs.map((g) => ({ id: g.id, name: g.name, type: g.type, tier: g.tier, hours: g.hours, recruitment: g.recruitment || "" }))
    });
  }

  m = /^\/api\/docs\/([a-z-]+)(?:\/([a-f0-9]{16}))?$/.exec(p);
  if (m && INFO_PAGES.indexOf(m[1]) !== -1) {
    if (!isAdmin(s)) return fail(res, 403, "Only the portal owner can change documents.");
    const list = (db.docs[m[1]] = Array.isArray(db.docs[m[1]]) ? db.docs[m[1]] : []);
    if (method === "POST" && !m[2]) {
      const b = await readJson(req);
      const title = str(b.title, 80);
      const text = b.text == null || b.text === "" ? "" : str(b.text, 3000);
      let link = "";
      if (b.link != null && b.link !== "") {
        link = str(b.link, 300);
        let okLink = false;
        try { const u = new URL(link); okLink = u.protocol === "https:" || u.protocol === "http:"; } catch (e) {}
        if (!okLink) return fail(res, 400, "The link must start with https://");
      }
      if (!title) return fail(res, 400, "Enter a title.");
      if (text === null) return fail(res, 400, "The text is too long.");
      if (!text && !link) return fail(res, 400, "Add some text or a link.");
      if (list.length >= 100) return fail(res, 400, "Too many documents on this page.");
      list.push({ id: uid(), title, text, link, at: Date.now(), by: s.name });
      save();
      return sendJson(res, 200, { docs: docsFor(s) });
    }
    if (method === "DELETE" && m[2]) {
      db.docs[m[1]] = list.filter((d) => d.id !== m[2]);
      save();
      return sendJson(res, 200, { docs: docsFor(s) });
    }
    return fail(res, 405, "Not allowed.");
  }

  /* ---- coordinator tools ---- */
  if (p === "/api/updates" || p.indexOf("/api/updates/") === 0) {
    if (!inCoord(s)) return fail(res, 403, "Gang coordinators only.");
    if (!isAdmin(s)) return fail(res, 403, "Only the portal owner can post updates.");
    if (method === "POST" && p === "/api/updates") {
      const b = await readJson(req);
      const title = str(b.title, 80), text = str(b.text, 3000);
      if (!title || !text) return fail(res, 400, "Enter a title and the update text.");
      if (db.updates.length >= 200) return fail(res, 400, "Too many updates.");
      db.updates.unshift({ id: uid(), title, text, at: Date.now(), by: s.name });
      save();
      return sendJson(res, 200, { updates: db.updates });
    }
    m = /^\/api\/updates\/([a-f0-9]{16})$/.exec(p);
    if (m && method === "DELETE") {
      db.updates = db.updates.filter((u) => u.id !== m[1]);
      save();
      return sendJson(res, 200, { updates: db.updates });
    }
    return fail(res, 405, "Not allowed.");
  }

  if (p === "/api/todos" || p.indexOf("/api/todos/") === 0) {
    if (!inCoord(s)) return fail(res, 403, "Gang coordinators only.");
    if (method === "POST" && p === "/api/todos") {
      if (!isAdmin(s)) return fail(res, 403, "Only the portal owner can add tasks.");
      const b = await readJson(req);
      const text = str(b.text, 300);
      if (!text) return fail(res, 400, "Enter the task.");
      if (db.todos.length >= 200) return fail(res, 400, "Too many tasks.");
      const todo = { id: uid(), text, by: s.name, done: false, doneBy: "", doneAt: 0, at: Date.now(), remindedAt: 0 };
      db.todos.push(todo);
      save();
      bot.notifyTodoCreated(todo).catch(() => {});
      return sendJson(res, 200, { todos: db.todos });
    }
    m = /^\/api\/todos\/([a-f0-9]{16})(?:\/(done))?$/.exec(p);
    if (m) {
      const t = db.todos.find((x) => x.id === m[1]);
      if (!t) return fail(res, 404, "Not found.");
      if (m[2] && method === "POST") {
        const b = await readJson(req);
        const done = b.done === true;
        if (!done && !isAdmin(s)) return fail(res, 403, "Only the portal owner can un-check a task.");
        t.done = done;
        t.doneBy = done ? s.name : "";
        t.doneAt = done ? Date.now() : 0;
        if (!done) t.remindedAt = Date.now();
        save();
        if (done) bot.notifyTodoDone(t).catch(() => {});
        else bot.refreshTodoList().catch(() => {});
        return sendJson(res, 200, { todos: db.todos });
      }
      if (!m[2] && method === "DELETE") {
        if (!isAdmin(s)) return fail(res, 403, "Only the portal owner can delete tasks.");
        db.todos = db.todos.filter((x) => x.id !== m[1]);
        save();
        bot.refreshTodoList().catch(() => {});
        return sendJson(res, 200, { todos: db.todos });
      }
    }
    return fail(res, 405, "Not allowed.");
  }

  if (method === "POST" && p === "/api/punish-img") {
    if (!canPunish(s)) return fail(res, 403, "You are not allowed to issue punishments.");
    const buf = await readBody(req, 6 * 1024 * 1024);
    if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return fail(res, 400, "Upload a JPG or PNG image.");
    if (Object.keys(db.imgs).length > 5000) return fail(res, 400, "Too many images.");
    const id = "img-" + crypto.randomBytes(12).toString("hex");
    fs.writeFileSync(path.join(DATA_DIR, "img", id + ".jpg"), buf);
    db.imgs[id] = { punish: true, userId: s.userId, used: false, at: Date.now() };
    save();
    return sendJson(res, 201, { id });
  }

  if (p === "/api/punishments" || p.indexOf("/api/punishments/") === 0) {
    if (!canPunish(s)) return fail(res, 403, "You are not allowed to issue punishments.");
    if (method === "POST" && p === "/api/punishments") {
      const b = await readJson(req);
      const discordId = fixId(b.discordId);
      const name = str(b.name, 40), type = b.type, reason = str(b.reason, 500);
      if (!validId(discordId)) return fail(res, 400, "The Discord ID must look like <@123456789012345678>.");
      if (!name) return fail(res, 400, "Enter the username.");
      if (PUNISH_TYPES.indexOf(type) === -1) return fail(res, 400, "Pick a punishment type.");
      if (!reason) return fail(res, 400, "Enter the reason.");
      const days = Number(b.days);
      if (PUNISH_DAYS.indexOf(days) === -1) return fail(res, 400, "Pick how long the punishment stays active.");
      const reg = typeof b.img === "string" ? db.imgs[b.img] : null;
      if (!reg || !reg.punish || reg.used || reg.userId !== s.userId) return fail(res, 400, "Add the proof screenshot.");
      if (db.punishments.length >= 5000) return fail(res, 400, "Too many punishments.");
      reg.used = true;
      const now = Date.now();
      // sent straight away; the portal owner can still deny it afterwards
      const pu = { id: uid(), discordId, name, type, reason, days, expiresAt: days ? now + days * 86400000 : 0, img: b.img, status: "approved", by: s.name, byId: s.userId, at: now, reviewedBy: "", reviewedAt: 0 };
      db.punishments.push(pu);
      save();
      bot.notifyPunishment(pu).catch((e) => console.error("punishment notify:", e && e.message));
      return sendJson(res, 201, { ok: true });
    }
    m = /^\/api\/punishments\/([a-f0-9]{16})\/review$/.exec(p);
    if (m && method === "POST") {
      if (!isAdmin(s)) return fail(res, 403, "Only the portal owner can review punishments.");
      const b = await readJson(req);
      const pu = db.punishments.find((x) => x.id === m[1]);
      if (!pu) return fail(res, 404, "Not found.");
      if (pu.status === "denied") return fail(res, 400, "That punishment was already denied.");
      if (b.decision !== "approved" && b.decision !== "denied") return fail(res, 400, "Invalid decision.");
      if (pu.status === "approved" && b.decision === "approved") return fail(res, 400, "That punishment is already active.");
      pu.status = b.decision; pu.reviewedBy = s.name; pu.reviewedAt = Date.now();
      if (pu.status === "approved") pu.expiresAt = pu.days ? Date.now() + pu.days * 86400000 : 0;
      save();
      if (pu.status === "approved") bot.notifyPunishment(pu).catch(() => {});
      else bot.notifyPunishmentDenied(pu, s.name).catch(() => {});
      return sendJson(res, 200, { punishments: coordData(s).punishments, pendingCount: coordData(s).pendingCount });
    }
    return fail(res, 405, "Not allowed.");
  }

  if (method === "POST" && p === "/api/logout") {
    for (const [k, v] of sessions) if (v === s) sessions.delete(k);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie("sid", "", 0, "/") });
  }

  if (method === "POST" && p === "/api/gangs") {
    if (!canCreate(s)) return fail(res, 403, "You don't have permission to create gangs.");
    const b = await readJson(req);
    const name = str(b.name, 40), owner = str(b.owner, 40), ownerId = fixId(b.ownerId), invite = parseInvite(b.invite);
    if (!name || !owner) return fail(res, 400, "Enter the gang name and the owner.");
    if (TYPES.indexOf(b.type) === -1) return fail(res, 400, "Pick a category.");
    if (!validId(ownerId)) return fail(res, 400, "The owner's Discord ID must look like <@123456789012345678>.");
    if (!invite) return fail(res, 400, "Enter a valid Discord invite link, like https://discord.gg/yourcode.");
    if (!validRole(b.commandRoleId)) return fail(res, 400, "The command role ID should be 17 to 20 digits.");
    if (db.gangs.length >= 500) return fail(res, 400, "Too many gangs.");
    if (db.gangs.some((g) => g.name.toLowerCase() === name.toLowerCase())) return fail(res, 400, "A gang with that name already exists.");
    const g = {
      id: uid(), name, owner, ownerId, type: b.type, tier: null, hours: 0, invite, commandRoleId: b.commandRoleId,
      history: [], roster: [{ id: uid(), discordId: ownerId, name: owner, rank: "Owner" }],
      ymaps: [], eup: [], vehicles: [], createdBy: s.userId, createdAt: Date.now()
    };
    db.gangs.push(g);
    save();
    return sendJson(res, 201, view(g, s));
  }

  m = /^\/api\/gangs\/([a-f0-9]{16})(?:\/(tier|roster|invite|recruitment|img|ymaps|eup|vehicles))?(?:\/([a-f0-9]{16}))?$/.exec(p);
  if (m) {
    const g = findGang(m[1]);
    if (!g || !canView(s, g)) return fail(res, 404, "Not found.");
    const sub = m[2], itemId = m[3];

    if (!sub && method === "DELETE") {
      if (!isCoordinator(s)) return fail(res, 403, "Only Gang Coordinators can remove gangs.");
      ["ymaps", "eup", "vehicles"].forEach((k) => g[k].forEach((it) => removeImage(it.img)));
      db.gangs = db.gangs.filter((x) => x.id !== g.id);
      save();
      return sendJson(res, 200, { ok: true });
    }

    if (sub === "tier" && method === "POST") {
      if (!isCoordinator(s)) return fail(res, 403, "Only Gang Coordinators can change tiers.");
      const b = await readJson(req);
      const to = Number(b.to);
      const reason = str(b.reason, 300);
      if (b.kind !== "promote" && b.kind !== "demote") return fail(res, 400, "Invalid request.");
      if (!(to === 1 || to === 2 || to === 3)) return fail(res, 400, "Pick a valid tier.");
      if (!reason) return fail(res, 400, "Enter a reason.");
      const ok = b.kind === "promote" ? (g.tier === null || to > g.tier) : (g.tier !== null && to < g.tier);
      if (!ok) return fail(res, 400, "That tier change isn't allowed for this gang.");
      g.history.push({ type: b.kind, from: g.tier, to, reason, by: s.name, byId: s.userId, at: Date.now() });
      g.tier = to;
      save();
      return sendJson(res, 200, view(g, s));
    }

    if (["roster", "invite", "recruitment", "img", "ymaps", "eup", "vehicles"].indexOf(sub) !== -1 && !canEdit(s, g)) {
      return fail(res, 403, "Only this gang's command can edit this.");
    }

    if (sub === "roster" && method === "PUT") {
      const b = await readJson(req);
      if (!Array.isArray(b.roster) || b.roster.length > 300) return fail(res, 400, "Invalid roster.");
      g.roster = b.roster.map((r) => ({
        id: typeof r.id === "string" && /^[a-f0-9]{1,40}$/.test(r.id) ? r.id : uid(),
        discordId: fixId(loose(r.discordId, 60)), name: loose(r.name, 60), rank: loose(r.rank, 60)
      }));
      save();
      return sendJson(res, 200, { ok: true });
    }

    if (sub === "recruitment" && method === "PUT") {
      const b = await readJson(req);
      const text = b.text == null || b.text === "" ? "" : str(b.text, 2000);
      if (text === null) return fail(res, 400, "The message is too long (2000 characters max).");
      g.recruitment = text;
      save();
      return sendJson(res, 200, view(g, s));
    }

    if (sub === "invite" && method === "PUT") {
      const b = await readJson(req);
      const inv = parseInvite(b.invite);
      if (!inv) return fail(res, 400, "Enter a valid Discord invite link, like https://discord.gg/yourcode.");
      g.invite = inv;
      save();
      return sendJson(res, 200, view(g, s));
    }

    if (sub === "img" && method === "POST") {
      const buf = await readBody(req, 6 * 1024 * 1024);
      if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return fail(res, 400, "Upload a JPG or PNG image.");
      if (Object.keys(db.imgs).length > 5000) return fail(res, 400, "Too many images.");
      const id = "img-" + crypto.randomBytes(12).toString("hex");
      fs.writeFileSync(path.join(DATA_DIR, "img", id + ".jpg"), buf);
      db.imgs[id] = { gangId: g.id, userId: s.userId, used: false, at: Date.now() };
      save();
      return sendJson(res, 201, { id });
    }

    if (KINDS[sub] && method === "POST" && !itemId) {
      const b = await readJson(req);
      const item = { id: uid(), img: "" };
      for (const f of Object.keys(KINDS[sub].fields)) {
        const v = str(b[f], KINDS[sub].fields[f]);
        if (!v) return fail(res, 400, "Fill in every field.");
        item[f] = v;
      }
      if (sub === "eup" && EUP_TYPES.indexOf(item.type) === -1) return fail(res, 400, "Select the EUP type.");
      const reg = typeof b.img === "string" ? db.imgs[b.img] : null;
      if (!reg || reg.gangId !== g.id || reg.used) return fail(res, 400, "Add a screenshot.");
      if (g[sub].length >= 200) return fail(res, 400, "Too many entries.");
      reg.used = true;
      item.img = b.img;
      g[sub].push(item);
      save();
      return sendJson(res, 201, view(g, s));
    }

    if (KINDS[sub] && method === "DELETE" && itemId) {
      const it = g[sub].find((x) => x.id === itemId);
      if (!it) return fail(res, 404, "Not found.");
      removeImage(it.img);
      g[sub] = g[sub].filter((x) => x.id !== itemId);
      save();
      return sendJson(res, 200, view(g, s));
    }
  }

  m = /^\/api\/img\/(img-[a-f0-9]{24})$/.exec(p);
  if (m && method === "GET") {
    const reg = db.imgs[m[1]];
    if (reg && reg.punish) {
      if (!inCoord(s)) return fail(res, 404, "Not found.");
    } else {
      const g = reg ? findGang(reg.gangId) : null;
      if (!g || !canView(s, g)) return fail(res, 404, "Not found.");
    }
    const file = path.join(DATA_DIR, "img", m[1] + ".jpg");
    fs.readFile(file, (err, data) => {
      if (err) return fail(res, 404, "Not found.");
      res.writeHead(200, headers({ "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400", "Content-Length": data.length }));
      res.end(data);
    });
    return;
  }

  return fail(res, 404, "Not found.");
}

/* ---------- server ---------- */
const INDEX_FILE = path.join(__dirname, "public", "index.html");
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, PUBLIC_URL);
    const p = url.pathname;

    if (p === "/healthz") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ok"); }

    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      fs.readFile(INDEX_FILE, (err, data) => {
        if (err) { res.writeHead(500); return res.end("Site file missing"); }
        res.writeHead(200, headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }));
        res.end(data);
      });
      return;
    }

    if (req.method === "POST" && p === "/discord/interactions") {
      const raw = await readBody(req, 100 * 1024);
      return await bot.handleInteraction(req, res, raw);
    }

    if (req.method === "GET" && p === "/auth/login") {
      if (!CLIENT_ID || !CLIENT_SECRET || !GUILD_ID) return redirect(res, "/?error=failed");
      return loginRedirect(res, url.searchParams.get("prompt") === "consent" ? "consent" : "none");
    }
    if (req.method === "GET" && p === "/auth/callback") return handleCallback(req, res, url);

    if (p.indexOf("/api/") === 0) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.headers.origin !== ORIGIN) return fail(res, 403, "Blocked.");
      }
      const s = getSession(req);
      if (!s) return fail(res, 401, "Sign in required.");
      return await handleApi(req, res, url, s);
    }

    res.writeHead(404, headers({ "Content-Type": "text/plain" }));
    res.end("Not found");
  } catch (e) {
    if (e && e.status) return fail(res, e.status, e.message);
    console.error("Server error:", e && e.message);
    if (!res.headersSent) fail(res, 500, "Server error.");
  }
});

/* remove screenshots that were uploaded but never attached to an entry */
function cleanupImages() {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let changed = false;
  for (const id of Object.keys(db.imgs)) {
    if (!db.imgs[id].used && db.imgs[id].at < cutoff) { removeImage(id); changed = true; }
  }
  if (changed) save();
}
cleanupImages();
setInterval(cleanupImages, 3600 * 1000).unref();

// keep the server alive if something unexpected throws; the error is printed in the Railway logs instead
process.on("uncaughtException", (e) => console.error("Uncaught error (still running):", e && e.stack || e));
process.on("unhandledRejection", (e) => console.error("Unhandled promise error (still running):", e && e.stack || e));

server.listen(PORT, () => { bot.start(); console.log("PSRP Gang Portal running on port " + PORT + " (" + PUBLIC_URL + ")"); });
