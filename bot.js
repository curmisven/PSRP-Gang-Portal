"use strict";
/*
 * PSRP Discord bot (built into the portal server, no npm packages).
 *
 * It works through Discord's "Interactions Endpoint": Discord sends slash commands
 * to  <PUBLIC_URL>/discord/interactions  and the bot answers over the REST API.
 * Because of that it shows as "offline" in the member list, but every command
 * and message below works normally.
 */
const crypto = require("crypto");

const CAT_LABELS = {
  "cartels": "Cartel", "militia": "Militia", "motorcycle-clubs": "Motorcycle Club",
  "street-gang": "Street Gang", "criminal-org": "Criminal Org"
};
const COLOR = 0x7c5cff;
const BAN_MEMBERS = 1n << 2n;
const EPHEMERAL = 64;

module.exports = function createBot(ctx) {
  const cfg = ctx.config;
  const API = cfg.API;
  const enabled = !!(cfg.TOKEN && cfg.PUBLIC_KEY && cfg.CLIENT_ID && cfg.GUILD_ID);
  const db = () => ctx.db();

  /* ---------- discord rest ---------- */
  async function rest(method, path, body, opts) {
    opts = opts || {};
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { Authorization: "Bot " + cfg.TOKEN };
      if (opts.reason) headers["X-Audit-Log-Reason"] = encodeURIComponent(opts.reason);
      let payload;
      if (opts.form) payload = opts.form;
      else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
      let r;
      try {
        r = await fetch(API + path, { method, headers, body: payload, signal: AbortSignal.timeout(15000) });
      } catch (e) { return { ok: false, status: 0, body: { message: e.message } }; }
      let j = null;
      try { j = await r.json(); } catch (e) {}
      if (r.status === 429 && attempt === 0) {
        const wait = Math.min(5, Number(j && j.retry_after) || 1);
        await new Promise((res) => setTimeout(res, wait * 1000));
        continue;
      }
      if (!r.ok) console.error("Discord said no (" + method + " " + path.replace(/\/messages.*/, "/messages") + "): " + r.status + " " + ((j && j.message) || "") + (r.status === 403 ? "  -> the bot is missing permission in that channel (View Channel, Send Messages, Embed Links, Attach Files)" : r.status === 404 ? "  -> wrong channel ID or the bot cannot see that channel" : ""));
      return { ok: r.ok, status: r.status, body: j };
    }
    return { ok: false, status: 429, body: null };
  }
  const errText = (r) => (r.body && r.body.message) ? r.body.message : ("error " + r.status);

  async function postMessage(channelId, data) {
    return rest("POST", "/channels/" + channelId + "/messages", data);
  }
  async function dm(userId, data) {
    const ch = await rest("POST", "/users/@me/channels", { recipient_id: userId });
    if (!ch.ok || !ch.body || !ch.body.id) return false;
    const m = await postMessage(ch.body.id, data);
    return m.ok;
  }

  /* ---------- signature check ---------- */
  let publicKey = null;
  if (cfg.PUBLIC_KEY) {
    try {
      publicKey = crypto.createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(cfg.PUBLIC_KEY, "hex")]),
        format: "der", type: "spki"
      });
    } catch (e) { console.error("DISCORD_PUBLIC_KEY is not valid:", e.message); }
  }
  function verified(req, raw) {
    if (!publicKey) return false;
    const sig = req.headers["x-signature-ed25519"], ts = req.headers["x-signature-timestamp"];
    if (typeof sig !== "string" || typeof ts !== "string" || !/^[0-9a-f]{128}$/i.test(sig)) return false;
    try { return crypto.verify(null, Buffer.concat([Buffer.from(ts), raw]), publicKey, Buffer.from(sig, "hex")); }
    catch (e) { return false; }
  }

  /* ---------- helpers ---------- */
  const digits = (s) => { const m = /(\d{17,20})/.exec(String(s || "")); return m ? m[1] : ""; };
  const hasRole = (member, wanted) => !!member && Array.isArray(member.roles) && wanted.some((r) => member.roles.indexOf(r) !== -1);
  const userOf = (i) => (i.member && i.member.user) || i.user || {};
  const isAdmin = (i) => cfg.ADMIN_IDS.indexOf(String(userOf(i).id)) !== -1;
  const isStaff = (i) => isAdmin(i) || hasRole(i.member, cfg.ROLE_COORDINATOR);
  const canCreateGang = (i) => isAdmin(i) || hasRole(i.member, cfg.ROLE_CREATION);
  const canBan = (i) => {
    if (isAdmin(i)) return true;
    try { return (BigInt((i.member && i.member.permissions) || "0") & BAN_MEMBERS) !== 0n; } catch (e) { return false; }
  };
  const displayName = (u, m) => String((m && m.nick) || (u && (u.global_name || u.username)) || "Member").slice(0, 40);
  const opt = (i, name) => {
    let list = (i.data && i.data.options) || [];
    if (list[0] && list[0].type === 1) list = list[0].options || [];
    const o = list.find((x) => x.name === name);
    return o ? o.value : undefined;
  };
  const sub = (i) => { const o = ((i.data && i.data.options) || [])[0]; return o && o.type === 1 ? o.name : ""; };
  const ts = (ms, style) => "<t:" + Math.floor(ms / 1000) + ":" + (style || "R") + ">";
  const say = (content, extra) => ({ type: 4, data: Object.assign({ content, flags: EPHEMERAL, allowed_mentions: { parse: [] } }, extra || {}) });
  const sayPublic = (content, extra) => ({ type: 4, data: Object.assign({ content, allowed_mentions: { parse: [] } }, extra || {}) });

  function parseDuration(text) {
    const re = /(\d+)\s*(d|h|m)\w*/gi;
    let total = 0, m, used = 0;
    while ((m = re.exec(String(text || "")))) {
      used += m[0].length;
      const n = Number(m[1]);
      total += n * (m[2].toLowerCase() === "d" ? 86400 : m[2].toLowerCase() === "h" ? 3600 : 60);
    }
    if (!used || total < 60 || total > 30 * 86400) return 0;
    return total * 1000;
  }

  /* ---------- slash command list ---------- */
  const commands = [
    { name: "help", description: "Show what the bot can do", type: 1 },
    {
      name: "remind", description: "Get a reminder in your DMs", type: 1,
      options: [
        { type: 3, name: "time", description: "When, for example 30m, 2h or 1d 3h", required: true },
        { type: 3, name: "message", description: "What to remind you about", required: true, max_length: 300 }
      ]
    },
    {
      name: "userinfo", description: "Show a member's gang, rank and hours", type: 1,
      options: [{ type: 6, name: "user", description: "Staff only: look up someone else", required: false }]
    },
    {
      name: "ban", description: "Ban a member from the server", type: 1, default_member_permissions: "4", dm_permission: false,
      options: [
        { type: 6, name: "user", description: "Who to ban", required: true },
        { type: 3, name: "reason", description: "Why they are being banned", required: true, max_length: 300 }
      ]
    },
    {
      name: "sticky", description: "Keep a message at the bottom of this channel", type: 1, dm_permission: false,
      options: [
        { type: 1, name: "set", description: "Set the sticky message for this channel", options: [{ type: 3, name: "text", description: "The message", required: true, max_length: 1800 }] },
        { type: 1, name: "remove", description: "Remove the sticky message from this channel" }
      ]
    },
    {
      name: "creategang", description: "Create a gang on the portal, plus its command role and voice channel", type: 1, dm_permission: false,
      options: [
        { type: 3, name: "name", description: "Gang name", required: true, max_length: 40 },
        { type: 3, name: "category", description: "Gang type", required: true, choices: Object.keys(CAT_LABELS).map((k) => ({ name: CAT_LABELS[k], value: k })) },
        { type: 6, name: "owner", description: "The gang owner", required: true },
        { type: 3, name: "invite", description: "The gang's Discord invite link", required: false, max_length: 80 }
      ]
    }
  ];

  async function registerCommands() {
    if (!enabled) return;
    const r = await rest("PUT", "/applications/" + cfg.CLIENT_ID + "/guilds/" + cfg.GUILD_ID + "/commands", commands);
    if (r.ok) console.log("Discord bot: " + commands.length + " slash commands registered.");
    else console.error("Discord bot: could not register commands (" + errText(r) + "). Check DISCORD_BOT_TOKEN and that the bot is in your server.");
  }

  /* ---------- command handlers ---------- */
  function helpText() {
    return [
      "**PSRP bot commands**",
      "`/help` Show this list",
      "`/remind time message` Get a reminder in your DMs, for example `/remind 2h Check the roster`",
      "`/userinfo` Show your gang, rank and hours (staff can look up anyone)",
      "`/sticky set` and `/sticky remove` Keep a message at the bottom of a channel (staff)",
      "`/creategang` Create a gang, its command role and a voice channel (Gang Creation Team)",
      "`/ban` Ban a member (needs the Ban Members permission)",
      "",
      "Portal: " + cfg.PUBLIC_URL
    ].join("\n");
  }

  function gangsOf(userId) {
    const tag = ("<@" + userId + ">").toLowerCase();
    const out = [];
    for (const g of db().gangs) {
      const row = (g.roster || []).find((r) => r && String(r.discordId || "").trim().toLowerCase() === tag);
      if (row) out.push({ g, rank: row.rank || "Member" });
      else if (String(g.ownerId || "").toLowerCase() === tag) out.push({ g, rank: "Owner" });
    }
    return out;
  }

  function cmdUserinfo(i) {
    const me = userOf(i);
    const target = opt(i, "user");
    if (target && target !== me.id && !isStaff(i)) return say("You can only look up your own info. Staff can look up other members.");
    const id = String(target || me.id);
    const ru = i.data.resolved && i.data.resolved.users && i.data.resolved.users[id];
    const rm = i.data.resolved && i.data.resolved.members && i.data.resolved.members[id];
    const u = ru || me;
    const list = gangsOf(id);
    const fields = list.length
      ? list.map((x) => ({
        name: x.g.name,
        value: "Rank: " + x.rank + "\nCategory: " + (CAT_LABELS[x.g.type] || "—") + "\nTier: " + (x.g.tier ? "Tier " + x.g.tier : "Unranked") + "\nHours: " + x.g.hours,
        inline: true
      }))
      : [{ name: "Gang", value: "Not in a gang", inline: false }];
    return {
      type: 4,
      data: { flags: EPHEMERAL, allowed_mentions: { parse: [] }, embeds: [{ color: COLOR, title: displayName(u, rm), description: "<@" + id + ">", fields }] }
    };
  }

  function cmdRemind(i) {
    const ms = parseDuration(opt(i, "time"));
    const text = String(opt(i, "message") || "").trim().slice(0, 300);
    if (!ms) return say("I couldn't read that time. Use something like `30m`, `2h` or `1d 3h` (between 1 minute and 30 days).");
    if (!text) return say("Tell me what to remind you about.");
    const uid = String(userOf(i).id);
    const d = db();
    if (d.reminders.filter((r) => r.userId === uid).length >= 25) return say("You already have 25 reminders waiting. Wait for one to arrive first.");
    const at = Date.now() + ms;
    d.reminders.push({ id: ctx.uid(), userId: uid, channelId: i.channel_id || "", text, at, created: Date.now() });
    ctx.save();
    return say("Okay, I'll remind you " + ts(at) + " (" + ts(at, "f") + ").");
  }

  async function followup(i, data) {
    await fetch(API + "/webhooks/" + cfg.CLIENT_ID + "/" + i.token + "/messages/@original", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ allowed_mentions: { parse: [] } }, data)), signal: AbortSignal.timeout(15000)
    }).catch(() => {});
  }

  async function runBan(i) {
    const id = String(opt(i, "user") || "");
    const reason = String(opt(i, "reason") || "").slice(0, 300);
    if (!canBan(i)) return followup(i, { content: "You need the Ban Members permission to use this." });
    if (id === String(userOf(i).id)) return followup(i, { content: "You can't ban yourself." });
    const r = await rest("PUT", "/guilds/" + cfg.GUILD_ID + "/bans/" + id, { delete_message_seconds: 0 }, { reason: reason + " (by " + displayName(userOf(i), i.member) + ")" });
    if (!r.ok) return followup(i, { content: "I couldn't ban that member: " + errText(r) + ". My role must be above theirs and have Ban Members." });
    await followup(i, { content: "Banned <@" + id + ">. Reason: " + reason });
    if (cfg.PUNISH_CHANNEL) {
      await postMessage(cfg.PUNISH_CHANNEL, {
        allowed_mentions: { parse: [] },
        embeds: [{ color: 0xef4444, title: "Member banned", fields: [
          { name: "Member", value: "<@" + id + ">", inline: true },
          { name: "Banned by", value: "<@" + userOf(i).id + ">", inline: true },
          { name: "Reason", value: reason }
        ], timestamp: new Date().toISOString() }]
      });
    }
  }

  async function cmdSticky(i) {
    if (!isStaff(i)) return say("Only gang coordinators can manage sticky messages.");
    const ch = i.channel_id;
    const d = db();
    if (sub(i) === "remove") {
      const s = d.stickies[ch];
      if (!s) return say("There's no sticky message in this channel.");
      if (s.messageId) rest("DELETE", "/channels/" + ch + "/messages/" + s.messageId);
      delete d.stickies[ch];
      ctx.save();
      return say("Sticky message removed.");
    }
    const text = String(opt(i, "text") || "").trim().slice(0, 1800);
    if (!text) return say("Enter the message text.");
    if (Object.keys(d.stickies).length >= 25 && !d.stickies[ch]) return say("Too many sticky messages. Remove one first.");
    const old = d.stickies[ch];
    if (old && old.messageId) rest("DELETE", "/channels/" + ch + "/messages/" + old.messageId);
    const m = await postMessage(ch, { content: text, allowed_mentions: { parse: [] } });
    if (!m.ok) return say("I couldn't post in this channel: " + errText(m) + ". Give the bot View Channel and Send Messages here.");
    d.stickies[ch] = { text, messageId: m.body.id, by: String(userOf(i).id) };
    ctx.save();
    return say("Sticky message set. It will stay at the bottom of this channel.");
  }

  async function runCreateGang(i) {
    if (!canCreateGang(i)) return followup(i, { content: "Only the Gang Creation Team can use this." });
    const name = String(opt(i, "name") || "").trim().slice(0, 40);
    const type = opt(i, "category");
    const ownerId = String(opt(i, "owner") || "");
    const rawInvite = opt(i, "invite");
    const invite = rawInvite ? ctx.parseInvite(rawInvite) : "";
    if (!name) return followup(i, { content: "Enter a gang name." });
    if (!CAT_LABELS[type]) return followup(i, { content: "Pick a valid category." });
    if (rawInvite && !invite) return followup(i, { content: "That isn't a valid Discord invite link. Use something like https://discord.gg/yourcode." });
    const d = db();
    if (d.gangs.some((g) => g.name.toLowerCase() === name.toLowerCase())) return followup(i, { content: "A gang called **" + name + "** already exists." });
    if (d.gangs.length >= 500) return followup(i, { content: "Too many gangs." });
    const ru = i.data.resolved && i.data.resolved.users && i.data.resolved.users[ownerId];
    const rm = i.data.resolved && i.data.resolved.members && i.data.resolved.members[ownerId];
    const ownerName = displayName(ru, rm);

    const role = await rest("POST", "/guilds/" + cfg.GUILD_ID + "/roles", { name: (name + " Command").slice(0, 100), mentionable: false }, { reason: "Gang created by " + displayName(userOf(i), i.member) });
    if (!role.ok) return followup(i, { content: "I couldn't create the role: " + errText(role) + ". The bot needs the Manage Roles permission." });
    const channelBody = { name: name.slice(0, 100), type: 2 };
    if (cfg.VC_CATEGORY) channelBody.parent_id = cfg.VC_CATEGORY;
    const vc = await rest("POST", "/guilds/" + cfg.GUILD_ID + "/channels", channelBody, { reason: "Gang created by " + displayName(userOf(i), i.member) });
    if (!vc.ok) {
      await rest("DELETE", "/guilds/" + cfg.GUILD_ID + "/roles/" + role.body.id);
      return followup(i, { content: "I couldn't create the voice channel: " + errText(vc) + ". The bot needs the Manage Channels permission. Nothing was created." });
    }
    const give = await rest("PUT", "/guilds/" + cfg.GUILD_ID + "/members/" + ownerId + "/roles/" + role.body.id);
    const g = {
      id: ctx.uid(), name, owner: ownerName, ownerId: "<@" + ownerId + ">", type, tier: null, hours: 0, invite,
      commandRoleId: role.body.id, voiceChannelId: vc.body.id,
      history: [], roster: [{ id: ctx.uid(), discordId: "<@" + ownerId + ">", name: ownerName, rank: "Owner" }],
      ymaps: [], eup: [], vehicles: [], createdBy: String(userOf(i).id), createdAt: Date.now()
    };
    d.gangs.push(g);
    ctx.save();
    await followup(i, {
      content: "**" + name + "** is created (" + CAT_LABELS[type] + ").\n" +
        "Command role: <@&" + role.body.id + ">" + (give.ok ? " (given to <@" + ownerId + ">)" : " (I couldn't give it to the owner: " + errText(give) + ". Give it manually.)") + "\n" +
        "Voice channel: <#" + vc.body.id + ">\n" +
        "Portal: " + cfg.PUBLIC_URL
    });
  }

  /* ---------- interactions endpoint ---------- */
  async function handleInteraction(req, res, raw) {
    if (!enabled || !verified(req, raw)) { res.writeHead(401, { "Content-Type": "text/plain" }); return res.end("invalid request signature"); }
    let i;
    try { i = JSON.parse(raw.toString("utf8")); } catch (e) { res.writeHead(400); return res.end(); }
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (i.type === 1) return send({ type: 1 });
    if (i.type !== 2 || !i.data) return send(say("Unsupported action."));
    try {
      switch (i.data.name) {
        case "help": return send(say(helpText()));
        case "remind": return send(cmdRemind(i));
        case "userinfo": return send(cmdUserinfo(i));
        case "sticky": return send(await cmdSticky(i));
        case "ban":
          if (!canBan(i)) return send(say("You need the Ban Members permission to use this."));
          send({ type: 5 }); runBan(i).catch((e) => console.error("ban:", e.message)); return;
        case "creategang":
          if (!canCreateGang(i)) return send(say("Only the Gang Creation Team can use this."));
          send({ type: 5, data: { flags: EPHEMERAL } }); runCreateGang(i).catch((e) => console.error("creategang:", e.message)); return;
        default: return send(say("I don't know that command."));
      }
    } catch (e) {
      console.error("interaction error:", e.message);
      if (!res.headersSent) send(say("Something went wrong. Try again."));
    }
  }

  /* ---------- notifications from the website ---------- */
  function coordMentions() { return cfg.ROLE_COORDINATOR.map((r) => "<@&" + r + ">").join(" "); }

  async function notifyTodoCreated(t) {
    if (!enabled || !cfg.TODO_CHANNEL) return;
    const r = await postMessage(cfg.TODO_CHANNEL, {
      content: coordMentions(),
      allowed_mentions: { roles: cfg.ROLE_COORDINATOR },
      embeds: [{ color: COLOR, title: "New task", description: t.text, footer: { text: "When it's done, tick it off on the portal's To Do List." } }]
    });
    if (r.ok) { t.remindedAt = Date.now(); ctx.save(); }
  }
  async function notifyTodoDone(t) {
    if (!enabled || !cfg.TODO_CHANNEL) return;
    await postMessage(cfg.TODO_CHANNEL, {
      allowed_mentions: { parse: [] },
      embeds: [{ color: 0x22c55e, title: "Task done", description: t.text, footer: { text: "Marked done by " + (t.doneBy || "a coordinator") } }]
    });
  }

  const DAY_LABELS = { 7: "1 week", 14: "2 weeks", 21: "3 weeks", 30: "1 month", 60: "2 months", 90: "3 months" };
  const TYPE_COLORS = { "Strike 1": 0xf59e0b, "Strike 2": 0xf97316, "Strike 3": 0xef4444, "Terminated": 0x991b1b, "Blacklist": 0x1f2937 };
  const quote = (t) => String(t || "").split("\n").map((l) => "> " + l).join("\n").slice(0, 1000);
  const durationText = (p) => (p.days ? (DAY_LABELS[p.days] || p.days + " days") : "Permanent");
  const expiryText = (p) => (p.expiresAt ? ts(p.expiresAt, "D") + " (" + ts(p.expiresAt, "R") + ")" : "Never");

  async function notifyPunishment(p) {
    if (!enabled) return;
    const id = digits(p.discordId);
    const by = /^\d{17,20}$/.test(String(p.byId || "")) ? "<@" + p.byId + ">" : (p.by || "A gang coordinator");
    const color = TYPE_COLORS[p.type] || 0xef4444;
    if (id) {
      await dm(id, {
        embeds: [{
          color, title: "You received a punishment",
          description: "A gang coordinator issued you **" + p.type + "** in the PSRP Gang Portal.",
          fields: [
            { name: "Type", value: p.type, inline: true },
            { name: "Active for", value: durationText(p), inline: true },
            { name: "Expires", value: expiryText(p), inline: true },
            { name: "Reason", value: quote(p.reason) },
            { name: "Issued by", value: by, inline: true },
            { name: "Date", value: ts(p.at, "D"), inline: true }
          ],
          footer: { text: "PSRP | Gang Portal" }, timestamp: new Date().toISOString()
        }]
      });
    }
    if (cfg.PUNISH_CHANNEL) {
      const embed = {
        color, title: "Punishment issued",
        description: (id ? "<@" + id + ">" : p.discordId) + " received **" + p.type + "**.",
        fields: [
          { name: "Member", value: (id ? "<@" + id + ">" : p.discordId) + (p.name ? "\n" + p.name : ""), inline: true },
          { name: "Issued by", value: by, inline: true },
          { name: "Type", value: p.type, inline: true },
          { name: "Active for", value: durationText(p), inline: true },
          { name: "Expires", value: expiryText(p), inline: true },
          { name: "Reason", value: quote(p.reason) }
        ],
        footer: { text: "PSRP | Gang Portal  •  Case " + String(p.id || "").slice(0, 6) }, timestamp: new Date().toISOString()
      };
      const users = [id, /^\d{17,20}$/.test(String(p.byId || "")) ? String(p.byId) : ""].filter(Boolean);
      const content = users.map((u) => "<@" + u + ">").join(" ");
      const allowed = { users };
      let sent = false;
      try {
        const file = ctx.readImage(p.img);
        if (file) {
          embed.image = { url: "attachment://proof.jpg" };
          const form = new FormData();
          form.append("payload_json", JSON.stringify({ content, embeds: [embed], allowed_mentions: allowed, attachments: [{ id: 0, filename: "proof.jpg" }] }));
          form.append("files[0]", new Blob([file], { type: "image/jpeg" }), "proof.jpg");
          const r = await rest("POST", "/channels/" + cfg.PUNISH_CHANNEL + "/messages", undefined, { form });
          sent = r.ok;
        }
      } catch (e) {}
      if (!sent) await postMessage(cfg.PUNISH_CHANNEL, { content, embeds: [embed], allowed_mentions: allowed });
    }
  }

  async function notifyPunishmentDenied(p, who) {
    if (!enabled) return;
    const id = digits(p.discordId);
    const embed = {
      color: 0x6b7280, title: "Punishment denied",
      description: "The **" + p.type + "** for " + (id ? "<@" + id + ">" : p.discordId) + " was denied and no longer counts.",
      fields: [{ name: "Denied by", value: who || "Management", inline: true }, { name: "Reason it was issued", value: quote(p.reason) }],
      footer: { text: "PSRP | Gang Portal  •  Case " + String(p.id || "").slice(0, 6) }, timestamp: new Date().toISOString()
    };
    if (cfg.PUNISH_CHANNEL) await postMessage(cfg.PUNISH_CHANNEL, { embeds: [embed], allowed_mentions: { parse: [] } });
    if (id) await dm(id, { embeds: [embed] });
  }

  /* ---------- background jobs: reminders, task nags, sticky messages ---------- */
  let busy = false;
  async function tick() {
    if (!enabled || busy) return;
    busy = true;
    try {
      const d = db();
      const now = Date.now();

      const due = d.reminders.filter((r) => r.at <= now);
      if (due.length) {
        d.reminders = d.reminders.filter((r) => r.at > now);
        ctx.save();
        for (const r of due) {
          const msg = { content: "⏰ **Reminder:** " + r.text, allowed_mentions: { parse: [] } };
          const ok = await dm(r.userId, msg);
          if (!ok && r.channelId) await postMessage(r.channelId, { content: "<@" + r.userId + "> ⏰ **Reminder:** " + r.text, allowed_mentions: { users: [r.userId] } });
        }
      }

      if (cfg.TODO_CHANNEL) {
        const every = cfg.TODO_REMIND_HOURS * 3600 * 1000;
        let changed = false;
        for (const t of d.todos) {
          if (t.done) continue;
          if (now - (t.remindedAt || t.at || 0) < every) continue;
          const r = await postMessage(cfg.TODO_CHANNEL, {
            content: coordMentions(),
            allowed_mentions: { roles: cfg.ROLE_COORDINATOR },
            embeds: [{ color: 0xf59e0b, title: "Reminder: task still open", description: t.text, footer: { text: "Tick it off on the portal's To Do List once it's done." } }]
          });
          if (r.ok) { t.remindedAt = now; changed = true; }
        }
        if (changed) ctx.save();
      }

      let stickyChanged = false;
      for (const ch of Object.keys(d.stickies)) {
        const s = d.stickies[ch];
        const last = await rest("GET", "/channels/" + ch + "/messages?limit=1");
        if (!last.ok) {
          if (last.status === 404 || last.status === 403) { if (last.status === 404) { delete d.stickies[ch]; stickyChanged = true; } }
          continue;
        }
        const top = Array.isArray(last.body) && last.body[0];
        if (top && top.id === s.messageId) continue;
        if (s.messageId) await rest("DELETE", "/channels/" + ch + "/messages/" + s.messageId);
        const m = await postMessage(ch, { content: s.text, allowed_mentions: { parse: [] } });
        if (m.ok) { s.messageId = m.body.id; stickyChanged = true; }
      }
      if (stickyChanged) ctx.save();
    } catch (e) {
      console.error("Discord bot job error:", e.message);
    } finally { busy = false; }
  }

  /* ---------- messages sent to the bot in DMs are copied to a channel ---------- */
  async function forwardDm(m) {
    if (!cfg.DM_CHANNEL || !m || m.guild_id || !m.author || m.author.bot) return;
    const files = (m.attachments || []).filter((a) => a && typeof a.url === "string");
    const text = String(m.content || "").trim();
    if (!text && !files.length) return;
    const who = m.author.global_name || m.author.username || "Unknown";
    const avatar = m.author.avatar ? "https://cdn.discordapp.com/avatars/" + m.author.id + "/" + m.author.avatar + ".png?size=64" : undefined;
    const img = files.find((a) => /^image\//.test(a.content_type || "") || /\.(png|jpe?g|gif|webp)(\?|$)/i.test(a.url));
    const embed = {
      color: COLOR,
      author: { name: who + " (@" + m.author.username + ")", icon_url: avatar },
      description: text.slice(0, 4000) || undefined,
      fields: [{ name: "From", value: "<@" + m.author.id + ">", inline: true }, { name: "User ID", value: m.author.id, inline: true }],
      footer: { text: "Direct message to the bot" }, timestamp: new Date().toISOString()
    };
    if (img) embed.image = { url: img.url };
    const others = files.filter((a) => a !== img);
    if (others.length) embed.fields.push({ name: "Attachments", value: others.map((a) => a.url).join("\n").slice(0, 1000) });
    const r = await postMessage(cfg.DM_CHANNEL, { embeds: [embed], allowed_mentions: { parse: [] } });
    if (r.ok && m.id && m.channel_id) rest("PUT", "/channels/" + m.channel_id + "/messages/" + m.id + "/reactions/%E2%9C%85/@me");
  }

  /* ---------- online status: a light connection to Discord's gateway ---------- */
  let ws = null, hbTimer = null, seq = null, backoff = 2000, acked = true, stopped = false;
  function gwSend(o) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} }
  function connectGateway() {
    if (stopped) return;
    if (typeof WebSocket === "undefined") { console.warn("Discord bot: this Node version has no WebSocket (needs Node 22), so the bot will show as offline. Commands still work."); stopped = true; return; }
    try { ws = new WebSocket(cfg.GATEWAY_URL || "wss://gateway.discord.gg/?v=10&encoding=json"); } catch (e) { return setTimeout(connectGateway, backoff); }
    const mine = ws;
    mine.onmessage = (ev) => {
      let p; try { p = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch (e) { return; }
      if (p.s != null) seq = p.s;
      if (p.op === 10) {
        clearInterval(hbTimer);
        const iv = Number(p.d && p.d.heartbeat_interval) || 41250;
        acked = true;
        setTimeout(() => gwSend({ op: 1, d: seq }), Math.floor(iv * Math.random()));
        hbTimer = setInterval(() => {
          if (!acked) { try { mine.close(4000); } catch (e) {} return; }
          acked = false; gwSend({ op: 1, d: seq });
        }, iv);
        gwSend({ op: 2, d: { token: cfg.TOKEN, intents: 4096, properties: { os: "linux", browser: "psrp-portal", device: "psrp-portal" },
          presence: { status: "online", afk: false, activities: [{ name: "PSRP Gang Portal", type: 3 }] } } });
      } else if (p.op === 11) { acked = true; }
      else if (p.op === 1) { gwSend({ op: 1, d: seq }); }
      else if (p.op === 7 || p.op === 9) { try { mine.close(4000); } catch (e) {} }
      else if (p.t === "MESSAGE_CREATE") { forwardDm(p.d).catch((e) => console.error("dm forward:", e.message)); }
      else if (p.t === "READY") { backoff = 2000; console.log("Discord bot: online."); }
    };
    mine.onclose = (ev) => {
      clearInterval(hbTimer);
      if (ev && [4004, 4010, 4011, 4012, 4013, 4014].indexOf(ev.code) !== -1) {
        stopped = true;
        console.error("Discord bot: Discord refused the connection (code " + ev.code + "). Check DISCORD_BOT_TOKEN. The bot will show as offline, commands still work.");
        return;
      }
      setTimeout(connectGateway, backoff);
      backoff = Math.min(backoff * 2, 60000);
    };
    mine.onerror = () => {};
  }

  function start() {
    if (!enabled) {
      console.warn("Discord bot is off. Set DISCORD_BOT_TOKEN and DISCORD_PUBLIC_KEY to turn it on.");
      return;
    }
    registerCommands();
    connectGateway();
    setInterval(tick, cfg.TICK_MS || 15000).unref();
  }

  return { enabled, handleInteraction, notifyTodoCreated, notifyTodoDone, notifyPunishment, notifyPunishmentDenied, start, tick };
};
