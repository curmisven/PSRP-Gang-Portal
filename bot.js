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
  // the real application ID is read from the bot token itself, so a wrong DISCORD_BOT_CLIENT_ID can't break commands
  let appId = cfg.CLIENT_ID;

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

  /* ---------- general bot log (everything the bot does) ---------- */
  function botLog(embed) {
    if (!enabled || !cfg.BOT_LOG) return;
    postMessage(cfg.BOT_LOG, { embeds: [Object.assign({ color: 0x6b7280, timestamp: new Date().toISOString() }, embed)], allowed_mentions: { parse: [] } }).catch(() => {});
  }
  const who = (u) => (u && u.id ? "<@" + u.id + "> (" + (u.username || u.id) + ")" : "Unknown");
  function describeOptions(i) {
    let list = (i.data && i.data.options) || [];
    let name = "/" + i.data.name;
    if (list[0] && list[0].type === 1) { name += " " + list[0].name; list = list[0].options || []; }
    if (i.data.name === "remind") return { name, text: "" };   // personal reminders stay private
    const text = list.map((o) => {
      let v = String(o.value);
      if (o.type === 6) v = "<@" + v + ">"; else if (o.type === 7) v = "<#" + v + ">"; else if (o.type === 8) v = "<@&" + v + ">";
      return "**" + o.name + ":** " + v.replace(/\n/g, " ").slice(0, 120);
    }).join("\n").slice(0, 900);
    return { name, text };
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
    },
    {
      name: "lockchannel", description: "Stop members from sending messages in a channel (staff)", type: 1, dm_permission: false,
      options: [
        { type: 7, name: "channel", description: "Channel to lock (default: this one)", required: false, channel_types: [0, 5] },
        { type: 3, name: "reason", description: "Why it is being locked", required: false, max_length: 200 }
      ]
    },
    {
      name: "unlockchannel", description: "Let members send messages in a channel again (staff)", type: 1, dm_permission: false,
      options: [{ type: 7, name: "channel", description: "Channel to unlock (default: this one)", required: false, channel_types: [0, 5] }]
    },
    {
      name: "host", description: "Host things for the community", type: 1, dm_permission: false,
      options: [{
        type: 1, name: "event", description: "Announce an event with a join button and a 5 minute reminder",
        options: [
          { type: 3, name: "name", description: "Event name", required: true, max_length: 100 },
          { type: 3, name: "details", description: "What the event is. Type \\n for a new line", required: true, max_length: 1500 },
          { type: 3, name: "date", description: "The date as you want it shown, like Saturday 5 December", required: true, max_length: 60 },
          { type: 3, name: "timestamp", description: "Start time as a Discord timestamp like <t:1796000000:F> (make one at hammertime.cyou)", required: true, max_length: 60 }
        ]
      }, {
        type: 1, name: "war", description: "Announce a gang war between two teams",
        options: [
          { type: 8, name: "team1", description: "Ping the role for Team 1", required: true },
          { type: 8, name: "team2", description: "Ping the role for Team 2", required: true },
          { type: 3, name: "map", description: "Type the postal", required: true, max_length: 40 },
          { type: 3, name: "timestamp", description: "Start time as a Discord timestamp like <t:1796000000:F> (make one at hammertime.cyou)", required: true, max_length: 60 },
          { type: 3, name: "clipping", description: "Which clipping method the teams must use", required: true, choices: [{ name: "Nvidia", value: "nvidia" }, { name: "AMD", value: "amd" }, { name: "Medal", value: "medal" }] }
        ]
      }]
    },
    {
      name: "score", description: "Post the result of a war and add the win to the leaderboard", type: 1, dm_permission: false,
      options: [
        { type: 4, name: "team1score", description: "Team 1's score", required: true, min_value: 0, max_value: 999 },
        { type: 4, name: "team2score", description: "Team 2's score", required: true, min_value: 0, max_value: 999 },
        { type: 3, name: "winner", description: "Which team won", required: true, choices: [{ name: "Team 1", value: "team1" }, { name: "Team 2", value: "team2" }] },
        { type: 4, name: "war", description: "War number (default: the latest war without a score)", required: false, min_value: 1 }
      ]
    },
    {
      name: "remove", description: "Remove things", type: 1, dm_permission: false,
      options: [{
        type: 1, name: "score", description: "Remove a war's result and take the win off the leaderboard",
        options: [{ type: 4, name: "war", description: "The war number, shown at the bottom of the war and result messages", required: true, min_value: 1 }]
      }]
    },
    {
      name: "request", description: "Make requests", type: 1, dm_permission: false,
      options: [{
        type: 1, name: "war", description: "Ask another gang for a war",
        options: [
          { type: 8, name: "yourgang", description: "Mention your gang", required: true },
          { type: 8, name: "theirgang", description: "Mention the gang you want to war", required: true },
          { type: 3, name: "when", description: "When, for example 02/12/26", required: true, max_length: 40 }
        ]
      }]
    },
    {
      name: "roster", description: "Set or clear the rosters used by /host war", type: 1, dm_permission: false,
      options: [
        {
          type: 1, name: "add", description: "Set a gang's roster for the next war",
          options: [
            { type: 3, name: "gang", description: "The gang name", required: true, max_length: 40 },
            { type: 3, name: "size", description: "How many players per team", required: true, choices: [{ name: "3v3", value: "3v3" }, { name: "4v4", value: "4v4" }, { name: "5v5", value: "5v5" }] },
            { type: 3, name: "members", description: "Discord user IDs of everyone attending, separated by spaces", required: true, max_length: 600 }
          ]
        },
        { type: 1, name: "del", description: "Delete every roster and every user ID in them" }
      ]
    },
    {
      name: "createembed", description: "Post a custom embed message (staff)", type: 1, dm_permission: false,
      options: [
        { type: 3, name: "title", description: "Embed title", required: true, max_length: 256 },
        { type: 3, name: "description", description: "Embed text. Type \\n for a new line", required: true, max_length: 4000 },
        { type: 7, name: "channel", description: "Where to post it (default: this channel)", required: false, channel_types: [0, 5] },
        { type: 3, name: "color", description: "Hex like #ff0000 or a name like red, blue, green, purple, gold", required: false, max_length: 20 },
        { type: 3, name: "image", description: "Link to a big image", required: false, max_length: 500 },
        { type: 3, name: "thumbnail", description: "Link to a small image (top right)", required: false, max_length: 500 },
        { type: 3, name: "footer", description: "Small text at the bottom", required: false, max_length: 300 }
      ]
    },
    {
      name: "editembed", description: "Edit an embed the bot posted (staff)", type: 1, dm_permission: false,
      options: [
        { type: 3, name: "message", description: "The embed's message link or ID", required: true, max_length: 200 },
        { type: 3, name: "title", description: "New title", required: false, max_length: 256 },
        { type: 3, name: "description", description: "New text. Type \\n for a new line", required: false, max_length: 4000 },
        { type: 3, name: "color", description: "New color: hex like #ff0000 or a name like red", required: false, max_length: 20 },
        { type: 3, name: "image", description: "New image link, or none to remove it", required: false, max_length: 500 },
        { type: 3, name: "thumbnail", description: "New small image link, or none to remove it", required: false, max_length: 500 },
        { type: 3, name: "footer", description: "New footer text, or none to remove it", required: false, max_length: 300 }
      ]
    },
    {
      name: "removeembed", description: "Delete an embed the bot posted (staff)", type: 1, dm_permission: false,
      options: [{ type: 3, name: "message", description: "The embed's message link or ID", required: true, max_length: 200 }]
    },
    {
      name: "ticketpanel", description: "Post the ticket panel with the Open a ticket buttons (staff)", type: 1, dm_permission: false,
      options: [{ type: 7, name: "channel", description: "Where to post it (default: this channel)", required: false, channel_types: [0, 5] }]
    },
    {
      name: "transcriptticket", description: "Admins: choose the channel where closed ticket transcripts are posted", type: 1, dm_permission: false, default_member_permissions: "8",
      options: [
        { type: 3, name: "type", description: "Which ticket type", required: true, choices: [{ name: "Support ticket", value: "support" }, { name: "Creation ticket", value: "creation" }, { name: "Gang report ticket", value: "report" }, { name: "All ticket types", value: "all" }] },
        { type: 7, name: "channel", description: "The transcript channel", required: true, channel_types: [0, 5] }
      ]
    },
    {
      name: "ticketcategory", description: "Admins: choose the category a ticket type opens in", type: 1, dm_permission: false, default_member_permissions: "8",
      options: [
        { type: 3, name: "type", description: "Which ticket type", required: true, choices: [{ name: "Support ticket", value: "support" }, { name: "Creation ticket", value: "creation" }, { name: "Gang report ticket", value: "report" }] },
        { type: 7, name: "category", description: "The category to open them in", required: true, channel_types: [4] }
      ]
    },
    {
      name: "ticketrename", description: "Rename this ticket (staff)", type: 1, dm_permission: false,
      options: [{ type: 3, name: "name", description: "The new ticket name", required: true, max_length: 50 }]
    },
    {
      name: "ticketmove", description: "Move this ticket to another ticket type (staff)", type: 1, dm_permission: false,
      options: [{ type: 3, name: "type", description: "Where it should go", required: true, choices: [{ name: "Support ticket", value: "support" }, { name: "Creation ticket", value: "creation" }, { name: "Gang report ticket", value: "report" }] }]
    },
    {
      name: "ticketadd", description: "Add a member to this ticket (staff)", type: 1, dm_permission: false,
      options: [{ type: 6, name: "user", description: "Who to add", required: true }]
    },
    {
      name: "ticketremove", description: "Remove a member from this ticket (staff)", type: 1, dm_permission: false,
      options: [{ type: 6, name: "user", description: "Who to remove", required: true }]
    }
  ];

  async function registerCommands() {
    if (!enabled) return;
    const me = await rest("GET", "/oauth2/applications/@me");
    if (me.ok && me.body && /^\d{17,20}$/.test(String(me.body.id)) && String(me.body.id) !== appId) {
      console.warn("Discord bot: DISCORD_BOT_CLIENT_ID (" + appId + ") is not the app that owns this bot token. Using " + me.body.id + " instead. Set DISCORD_BOT_CLIENT_ID to " + me.body.id + " to remove this warning.");
      appId = String(me.body.id);
    }
    const r = await rest("PUT", "/applications/" + appId + "/guilds/" + cfg.GUILD_ID + "/commands", commands);
    if (r.ok) { console.log("Discord bot: " + commands.length + " slash commands registered."); botLog({ color: 0x22c55e, title: "Bot started", description: commands.length + " slash commands registered." }); }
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
      "`/host event` Announce an event with a join button and a reminder 5 minutes before (hosts)",
      "`/roster add`, `/roster del`, then `/host war` Set each gang's roster (or clear them), then announce the war (hosts)",
      "`/score` and `/remove score` Post a war result and update the leaderboard, or take a result off (hosts)",
      "`/request war` Ask another gang for a war, they can accept or decline",
      "`/lockchannel` and `/unlockchannel` Stop or allow members sending messages in a channel (staff)",
      "`/createembed`, `/editembed` and `/removeembed` Post, change or delete a custom embed (staff)",
      "`/ticketpanel` Post the ticket buttons, `/ticketadd` and `/ticketremove` manage a ticket (staff)",
      "`/transcriptticket` and `/ticketcategory` Choose each ticket type's transcript channel and category (admins)",
      "`/ticketrename` and `/ticketmove` Rename a ticket or move it to another ticket type (staff)",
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
    await fetch(API + "/webhooks/" + appId + "/" + i.token + "/messages/@original", {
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

  const stickyBody = (text) => "__**Stickied Message:**__\n\n" + text;
  const stickyTimers = {}, stickyBusy = {};

  // someone just sent a message in a channel with a sticky: wait a moment (so a burst of messages is one repost), then move the sticky to the bottom
  function scheduleSticky(ch) {
    if (stickyTimers[ch]) return;
    stickyTimers[ch] = setTimeout(() => {
      delete stickyTimers[ch];
      repostSticky(ch).catch((e) => console.error("sticky:", e.message));
    }, 800);
  }
  // delete the remembered sticky, plus any older copy of it the bot left in the last few messages
  async function clearOldStickies(ch, s) {
    const ids = new Set();
    if (s.messageId) ids.add(String(s.messageId));
    const recent = await rest("GET", "/channels/" + ch + "/messages?limit=20");
    if (recent.ok && Array.isArray(recent.body)) {
      recent.body.forEach((m) => {
        if (m && m.author && String(m.author.id) === String(appId) && typeof m.content === "string" && m.content.indexOf("__**Stickied Message:**__") === 0) ids.add(String(m.id));
      });
    }
    for (const id of ids) await rest("DELETE", "/channels/" + ch + "/messages/" + id);
  }
  async function repostSticky(ch) {
    const d = db(), s = d.stickies && d.stickies[ch];
    if (!s) return;
    if (stickyBusy[ch]) { scheduleSticky(ch); return; }
    stickyBusy[ch] = true;
    try {
      await clearOldStickies(ch, s);
      const m = await postMessage(ch, { content: stickyBody(s.text), allowed_mentions: { parse: [] } });
      if (m.ok) { s.messageId = m.body.id; ctx.save(); }
      else if (m.status === 404) { delete d.stickies[ch]; ctx.save(); }
    } finally { stickyBusy[ch] = false; }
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
    const m = await postMessage(ch, { content: stickyBody(text), allowed_mentions: { parse: [] } });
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
    if (i.type === 3 && i.data && typeof i.data.custom_id === "string" && i.data.custom_id.indexOf("tk:") === 0) {
      try { return send(await ticketButton(i)); } catch (e) { console.error("ticket button:", e.message); return send(say("Something went wrong. Try again.")); }
    }
    if (i.type === 3 && i.data && typeof i.data.custom_id === "string" && i.data.custom_id.indexOf("wr:") === 0) {
      try { return send(await warRequestButton(i)); } catch (e) { console.error("war request button:", e.message); return send(say("Something went wrong. Try again.")); }
    }
    if (i.type === 3 && i.data && typeof i.data.custom_id === "string" && i.data.custom_id.indexOf("ev:") === 0) {
      try { return send(eventButton(i)); } catch (e) { console.error("event button:", e.message); return send(say("Something went wrong. Try again.")); }
    }
    if (i.type !== 2 || !i.data) return send(say("Unsupported action."));
    try {
      const o = describeOptions(i);
      botLog({ title: "Command used", description: "`" + o.name + "`" + (o.text ? "\n" + o.text : ""), fields: [{ name: "User", value: who(userOf(i)), inline: true }, { name: "Channel", value: i.channel_id ? "<#" + i.channel_id + ">" : "DM", inline: true }] });
    } catch (e) {}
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
        case "lockchannel":
        case "unlockchannel":
          if (!isStaff(i)) return send(say("Only gang coordinators can lock channels."));
          send({ type: 5, data: { flags: EPHEMERAL } }); runLock(i, i.data.name === "lockchannel").catch((e) => { console.error("lock:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        case "host": {
          const gate = await canHost(i, sub(i) === "war" ? cfg.WAR_HOST : cfg.EVENT_HOST);
          if (!gate.ok) return send(say(gate.msg));
          send({ type: 5, data: { flags: EPHEMERAL } });
          (sub(i) === "war" ? runHostWar(i) : runHostEvent(i)).catch((e) => { console.error("host:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        }
        case "score":
        case "remove": {
          const gate = await canHost(i, cfg.WAR_HOST);
          if (!gate.ok) return send(say(gate.msg));
          send({ type: 5, data: { flags: EPHEMERAL } });
          (i.data.name === "score" ? runScore(i) : runRemoveScore(i)).catch((e) => { console.error("war score:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        }
        case "request": {
          if (!(isAdmin(i) || hasRole(i.member, cfg.WAR_REQUEST_ROLES || []))) return send(say("You don't have permission to request wars."));
          send({ type: 5, data: { flags: EPHEMERAL } });
          runRequestWar(i).catch((e) => { console.error("request war:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        }
        case "roster": {
          const gate = await canHost(i, cfg.WAR_HOST);
          if (!gate.ok) return send(say(gate.msg));
          return send(cmdRoster(i));
        }
        case "createembed":
        case "editembed":
        case "removeembed":
          if (!(isStaff(i) || canAdmin(i))) return send(say("Only gang coordinators can manage embeds."));
          send({ type: 5, data: { flags: EPHEMERAL } });
          runEmbed(i).catch((e) => { console.error("embed:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        case "ticketpanel": return send(await cmdTicketPanel(i));
        case "transcriptticket": return send(await cmdTranscriptChannel(i));
        case "ticketcategory": return send(await cmdTicketCategory(i));
        case "ticketrename":
          send({ type: 5, data: { flags: EPHEMERAL } }); runTicketRename(i).catch((e) => { console.error("rename:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        case "ticketmove":
          send({ type: 5, data: { flags: EPHEMERAL } }); runTicketMove(i).catch((e) => { console.error("move:", e.message); followup(i, { content: "Something went wrong." }); }); return;
        case "ticketadd":
        case "ticketremove": return send(await cmdTicketUser(i, i.data.name === "ticketadd"));
        default: return send(say("I don't know that command."));
      }
    } catch (e) {
      console.error("interaction error:", e.message);
      if (!res.headersSent) send(say("Something went wrong. Try again."));
    }
  }

  /* ---------- notifications from the website ---------- */
  function coordMentions() { return cfg.ROLE_COORDINATOR.map((r) => "<@&" + r + ">").join(" "); }

  // a button under task messages that opens the portal
  const portalButton = () => (/^https?:\/\//.test(cfg.PUBLIC_URL || "") ? [{ type: 1, components: [{ type: 2, style: 5, label: "Open the portal", emoji: { name: "🔗" }, url: cfg.PUBLIC_URL }] }] : []);

  const openTodos = () => db().todos.filter((t) => !t.done).sort((a, c) => (a.at || 0) - (c.at || 0));
  const taskLine = (t, n) => "**" + n + ".** ⬜ " + String(t.text || "").slice(0, 300) + "\n-# Added" + (t.by ? " by " + t.by : "") + " " + ts(t.at || Date.now(), "R");

  // builds numbered lines, stopping before the embed gets too long
  function listLines(tasks, max) {
    let out = "", shown = 0;
    for (const t of tasks) {
      const line = taskLine(t, shown + 1) + "\n\n";
      if ((out + line).length > max) break;
      out += line; shown++;
    }
    if (shown < tasks.length) out += "+" + (tasks.length - shown) + " more on the portal.\n";
    return out.trim();
  }

  // one live list of every task, kept up to date by editing the same message
  let todoBusy = false, todoAgain = false;
  async function refreshTodoList() {
    if (!enabled || !cfg.TODO_CHANNEL) return;
    if (todoBusy) { todoAgain = true; return; }
    todoBusy = true;
    try {
      do {
        todoAgain = false;
        const d = db();
        const open = openTodos();
        const done = d.todos.filter((t) => t.done).sort((a, c) => (c.doneAt || 0) - (a.doneAt || 0)).slice(0, 5);
        let desc = open.length ? "### ⬜ To do (" + open.length + ")\n" + listLines(open, 2800) : "### 🎉 All done\nThere is nothing left to do.";
        if (done.length) {
          desc += "\n\n### ✅ Done recently\n" + done.map((t) => "~~" + String(t.text || "").slice(0, 120) + "~~\n-# Done by " + (t.doneBy || "a coordinator") + (t.doneAt ? " " + ts(t.doneAt, "R") : "")).join("\n\n");
        }
        const payload = {
          embeds: [{ color: open.length ? 0xf59e0b : 0x22c55e, title: "📋 To-Do List", description: desc.slice(0, 4000), footer: { text: "Tick tasks off on the portal's To Do List" }, timestamp: new Date().toISOString() }],
          components: portalButton(), allowed_mentions: { parse: [] }
        };
        const s = settings();
        let ok = false;
        if (s.todoListMessageId && s.todoListChannel === cfg.TODO_CHANNEL) {
          const r = await rest("PATCH", "/channels/" + cfg.TODO_CHANNEL + "/messages/" + s.todoListMessageId, payload);
          ok = r.ok;
        }
        if (!ok) {
          const r = await postMessage(cfg.TODO_CHANNEL, payload);
          if (r.ok && r.body && r.body.id) { s.todoListMessageId = r.body.id; s.todoListChannel = cfg.TODO_CHANNEL; ctx.save(); }
        }
      } while (todoAgain);
    } finally { todoBusy = false; }
  }

  async function notifyTodoCreated(t) {
    if (enabled) botLog({ title: "Task created", description: String(t.text || "").slice(0, 500), footer: { text: "Added on the portal" } });
    if (!enabled || !cfg.TODO_CHANNEL) return;
    const r = await postMessage(cfg.TODO_CHANNEL, {
      content: coordMentions(),
      allowed_mentions: { roles: cfg.ROLE_COORDINATOR },
      embeds: [{ color: COLOR, title: "📝 New task", description: "## " + String(t.text || "").slice(0, 300),
        fields: [{ name: "Added by", value: t.by || "The portal owner", inline: true }, { name: "Open tasks", value: String(openTodos().length), inline: true }],
        footer: { text: "Tick it off on the portal's To Do List when it's done." }, timestamp: new Date().toISOString() }],
      components: portalButton()
    });
    if (r.ok) { t.remindedAt = Date.now(); ctx.save(); }
    await refreshTodoList();
  }
  async function notifyTodoDone(t) {
    if (enabled) botLog({ color: 0x22c55e, title: "Task done", description: String(t.text || "").slice(0, 500), footer: { text: "Marked done by " + (t.doneBy || "a coordinator") } });
    if (!enabled || !cfg.TODO_CHANNEL) return;
    await postMessage(cfg.TODO_CHANNEL, {
      allowed_mentions: { parse: [] },
      embeds: [{ color: 0x22c55e, title: "✅ Task done", description: "## ~~" + String(t.text || "").slice(0, 300) + "~~",
        fields: [{ name: "Done by", value: t.doneBy || "A coordinator", inline: true }, { name: "Tasks left", value: String(openTodos().length), inline: true }],
        timestamp: new Date().toISOString() }]
    });
    await refreshTodoList();
  }

  const DAY_LABELS = { 7: "1 week", 14: "2 weeks", 21: "3 weeks", 30: "1 month", 60: "2 months", 90: "3 months" };
  const TYPE_COLORS = { "Strike 1": 0xf59e0b, "Strike 2": 0xf97316, "Strike 3": 0xef4444, "Terminated": 0x991b1b, "Blacklist": 0x1f2937 };
  const quote = (t) => String(t || "").split("\n").map((l) => "> " + l).join("\n").slice(0, 1000);
  const durationText = (p) => (p.days ? (DAY_LABELS[p.days] || p.days + " days") : "Permanent");
  const expiryText = (p) => (p.expiresAt ? ts(p.expiresAt, "D") + " (" + ts(p.expiresAt, "R") + ")" : "Never");

  async function notifyPunishment(p) {
    if (!enabled) return;
    botLog({ color: TYPE_COLORS[p.type] || 0xef4444, title: "Punishment issued", fields: [
      { name: "Member", value: digits(p.discordId) ? "<@" + digits(p.discordId) + ">" : String(p.discordId), inline: true },
      { name: "Issued by", value: /^\d{17,20}$/.test(String(p.byId || "")) ? "<@" + p.byId + ">" : (p.by || "Unknown"), inline: true },
      { name: "Type", value: p.type, inline: true }, { name: "Active for", value: durationText(p), inline: true },
      { name: "Reason", value: quote(p.reason) }], footer: { text: "Case " + String(p.id || "").slice(0, 6) } });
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
      const users = [id, /^\d{17,20}$/.test(String(p.byId || "")) ? String(p.byId) : ""].filter(Boolean).filter((u, i, arr) => arr.indexOf(u) === i);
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

  async function notifyPunishmentDenied(p, deniedBy) {
    if (!enabled) return;
    botLog({ title: "Punishment denied", fields: [{ name: "Member", value: digits(p.discordId) ? "<@" + digits(p.discordId) + ">" : String(p.discordId), inline: true }, { name: "Type", value: p.type, inline: true }, { name: "Denied by", value: deniedBy || "Management", inline: true }], footer: { text: "Case " + String(p.id || "").slice(0, 6) } });
    const id = digits(p.discordId);
    const embed = {
      color: 0x6b7280, title: "Punishment denied",
      description: "The **" + p.type + "** for " + (id ? "<@" + id + ">" : p.discordId) + " was denied and no longer counts.",
      fields: [{ name: "Denied by", value: deniedBy || "Management", inline: true }, { name: "Reason it was issued", value: quote(p.reason) }],
      footer: { text: "PSRP | Gang Portal  •  Case " + String(p.id || "").slice(0, 6) }, timestamp: new Date().toISOString()
    };
    if (cfg.PUNISH_CHANNEL) await postMessage(cfg.PUNISH_CHANNEL, { embeds: [embed], allowed_mentions: { parse: [] } });
    if (id) await dm(id, { embeds: [embed] });
  }

  /* ---------- hosted events ---------- */
  // /host is limited to one ID. It works whether that ID is a role (only people with the role can host)
  // or a channel (the command only works inside that channel). The portal admin can always host.
  const hostGates = {};
  async function canHost(i, which) {
    if (isAdmin(i)) return { ok: true };
    const id = which || cfg.EVENT_HOST;
    if (!id) return { ok: false, msg: "Hosting isn't set up yet." };
    let hostGate = hostGates[id] || { at: 0, kind: "" };
    if (!hostGate.kind || Date.now() - hostGate.at > 10 * 60000) {
      let kind = "role";
      const roles = await rest("GET", "/guilds/" + cfg.GUILD_ID + "/roles");
      if (roles.ok && Array.isArray(roles.body) && !roles.body.some((r) => String(r.id) === id)) {
        const ch = await rest("GET", "/channels/" + id);
        if (ch.ok) kind = "channel";
      }
      hostGate = hostGates[id] = { at: Date.now(), kind };
    }
    if (hostGate.kind === "channel") return String(i.channel_id) === id ? { ok: true } : { ok: false, msg: "You can only use this in <#" + id + ">." };
    return hasRole(i.member, [id]) ? { ok: true } : { ok: false, msg: "Only <@&" + id + "> members can host." };
  }
  const vcLink = () => "https://discord.com/channels/" + cfg.GUILD_ID + "/" + cfg.EVENT_VC;
  const events = () => { const d = db(); d.events = Array.isArray(d.events) ? d.events : []; return d.events; };

  function parseWhen(text) {
    const t = String(text || "").trim();
    let m = /^<t:(\d{9,13})(?::[a-zA-Z])?>$/.exec(t) || /^(\d{9,13})$/.exec(t);
    if (!m) return 0;
    const n = Number(m[1]);
    return m[1].length >= 13 ? n : n * 1000;
  }

  function eventEmbed(e) {
    const n = e.attendees.length;
    let who = "Nobody yet. Press **Join event** if you're coming.";
    if (n) {
      let text = "", shown = 0;
      for (const id of e.attendees) {
        const part = "<@" + id + "> ";
        if ((text + part).length > 950) break;
        text += part; shown++;
      }
      who = text.trim() + (shown < n ? "\n+" + (n - shown) + " more" : "");
    }
    return {
      color: COLOR,
      title: "📅 Gang Event",
      description: "# " + e.name + "\n\n" + e.details,   // a # heading renders big inside the embed
      fields: [
        { name: "Date", value: e.dateText, inline: true },
        { name: "Starts", value: ts(e.startsAt, "F") + "\n" + ts(e.startsAt, "R"), inline: true },
        { name: "Voice channel", value: "<#" + cfg.EVENT_VC + ">", inline: true },
        { name: "Attending (" + n + ")", value: who }
      ],
      footer: { text: "Hosted by " + e.hostName, icon_url: e.hostAvatar || undefined }
    };
  }
  const eventButtons = (e) => [{ type: 1, components: [
    { type: 2, style: 3, label: "Join event", emoji: { name: "✅" }, custom_id: "ev:join:" + e.id },
    { type: 2, style: 2, label: "Leave", emoji: { name: "❌" }, custom_id: "ev:leave:" + e.id }
  ] }];

  function eventButton(i) {
    const parts = String(i.data.custom_id).split(":");
    const e = events().find((x) => x.id === parts[2]);
    if (!e) return say("This event isn't available anymore.");
    if (Date.now() > e.startsAt + 6 * 3600 * 1000) return say("This event has already finished.");
    const id = String(userOf(i).id);
    const at = e.attendees.indexOf(id);
    if (parts[1] === "join" && at === -1 && e.attendees.length < 500) e.attendees.push(id);
    if (parts[1] === "leave" && at !== -1) e.attendees.splice(at, 1);
    ctx.save();
    return { type: 7, data: { embeds: [eventEmbed(e)], components: eventButtons(e), allowed_mentions: { parse: [] } } };
  }

  async function runHostEvent(i) {
    const u = userOf(i);
    const name = String(opt(i, "name") || "").trim().slice(0, 100);
    const details = lines(opt(i, "details")).trim().slice(0, 1500);
    const dateText = String(opt(i, "date") || "").trim().slice(0, 60);
    const startsAt = parseWhen(opt(i, "timestamp"));
    if (!name || !details || !dateText) return followup(i, { content: "Fill in the event name, details and date." });
    if (!startsAt) return followup(i, { content: "I couldn't read that timestamp. Make one at hammertime.cyou, pick the date and time, and paste the result, like `<t:1796000000:F>`." });
    const now = Date.now();
    if (startsAt <= now) return followup(i, { content: "That time is in the past. Check the timestamp." });
    if (startsAt > now + 366 * 86400000) return followup(i, { content: "That's more than a year away. Check the timestamp." });
    if (!cfg.EVENT_CHANNEL) return followup(i, { content: "No event channel is set." });

    const avatar = u.avatar ? "https://cdn.discordapp.com/avatars/" + u.id + "/" + u.avatar + ".png?size=64" : "";
    const e = { id: crypto.randomBytes(4).toString("hex"), name, details, dateText, startsAt, hostId: String(u.id), hostName: displayName(u, i.member), hostAvatar: avatar, channelId: cfg.EVENT_CHANNEL, messageId: "", attendees: [], reminded: false, createdAt: now };
    // starting in under 5 minutes: the "5 minutes before" reminder would be pointless
    if (startsAt - now <= 5 * 60000) e.reminded = true;
    const r = await postMessage(cfg.EVENT_CHANNEL, { allowed_mentions: { parse: [] }, embeds: [eventEmbed(e)], components: eventButtons(e) });
    if (!r.ok || !r.body || !r.body.id) return followup(i, { content: "I couldn't post in <#" + cfg.EVENT_CHANNEL + ">: " + errText(r) + ". I need View Channel, Send Messages, Embed Links and Mention Everyone there." });
    e.messageId = r.body.id;
    events().push(e);
    d_pruneEvents();
    ctx.save();

    if (cfg.EVENT_LOG) {
      await postMessage(cfg.EVENT_LOG, { allowed_mentions: { parse: [] }, embeds: [{
        color: 0x6b7280, title: "Event hosted",
        fields: [
          { name: "Host", value: "<@" + u.id + ">", inline: true },
          { name: "Event", value: name, inline: true },
          { name: "Starts", value: ts(startsAt, "F") + " (" + ts(startsAt, "R") + ")", inline: true },
          { name: "Details", value: details.slice(0, 1000) },
          { name: "Message", value: "https://discord.com/channels/" + cfg.GUILD_ID + "/" + cfg.EVENT_CHANNEL + "/" + e.messageId }
        ],
        footer: { text: "/host event" }, timestamp: new Date().toISOString() }] });
    }
    await followup(i, { content: "Event posted in <#" + cfg.EVENT_CHANNEL + ">." + (e.reminded ? " It starts in under 5 minutes, so there won't be a separate reminder." : " I'll remind everyone " + ts(startsAt - 5 * 60000, "R") + " and DM you.") });
  }
  function d_pruneEvents() {
    const cut = Date.now() - 7 * 86400000;
    const d = db(); d.events = events().filter((x) => x.startsAt > cut);
  }

  async function sendEventReminder(e) {
    const r = await postMessage(e.channelId || cfg.EVENT_CHANNEL, {
      content: "**" + e.name + "** starts in 5 minutes!\n\nJoin this VC: " + vcLink() + (e.attendees.length ? "\n\n" + e.attendees.slice(0, 60).map((id) => "<@" + id + ">").join(" ") : ""),
      allowed_mentions: { parse: [], users: e.attendees.slice(0, 60) },
      message_reference: e.messageId ? { message_id: e.messageId, fail_if_not_exists: false } : undefined,
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "Join the VC", emoji: { name: "🔊" }, url: vcLink() }] }]
    });
    if (!r.ok) console.error("event reminder:", errText(r));
    await dm(e.hostId, { embeds: [{ color: 0xf59e0b, title: "Your event is about to start",
      description: "**" + e.name + "** starts in 5 minutes (" + ts(e.startsAt, "R") + ").\n\n" + e.attendees.length + " " + (e.attendees.length === 1 ? "person has" : "people have") + " pressed Join so far.\nVoice channel: " + vcLink(),
      footer: { text: "PSRP | Gang Portal" } }] });
  }

  /* ---------- gang wars ---------- */
  const WAR_SIZES = { "3v3": 3, "4v4": 4, "5v5": 5 };
  const WAR_TEAMS = { team1: "Team 1", team2: "Team 2" };
  const CLIPPING = { nvidia: "Nvidia", amd: "AMD", medal: "Medal" };
  const rosters = () => { const s = settings(); s.rosters = s.rosters && typeof s.rosters === "object" ? s.rosters : {}; return s.rosters; };
  const rosterLines = (r) => r.ids.map((id, n) => (n + 1) + ". <@" + id + ">").join("\n");

  function cmdRoster(i) {
    if (sub(i) === "del") {
      const n = Object.keys(rosters()).length;
      settings().rosters = {}; ctx.save();
      botLog({ title: "Rosters deleted", description: "<@" + userOf(i).id + "> cleared " + n + " roster" + (n === 1 ? "" : "s") + ".", footer: { text: "/roster del" } });
      return say(n ? "Deleted " + n + " roster" + (n === 1 ? "" : "s") + " and every user ID in " + (n === 1 ? "it" : "them") + "." : "There were no rosters to delete.");
    }
    const gang = String(opt(i, "gang") || "").replace(/\s+/g, " ").trim().slice(0, 40), size = String(opt(i, "size") || "");
    if (!gang) return say("Type the gang name.");
    if (!WAR_SIZES[size]) return say("Pick a size.");
    const raw = String(opt(i, "members") || "");
    const ids = (raw.match(/\d{17,20}/g) || []).filter((v, n, arr) => arr.indexOf(v) === n);
    const leftover = raw.replace(/<@!?\d{17,20}>/g, " ").replace(/\d{17,20}/g, " ").replace(/[\s,;]+/g, "");
    if (!ids.length) return say("Type the Discord user IDs of everyone attending, separated by spaces. To copy an ID, turn on Developer Mode, then right click the member and choose Copy User ID.");
    if (leftover) return say("I couldn't read part of that: `" + leftover.slice(0, 40) + "`. Use only Discord user IDs, which are 17 to 20 digits each.");
    const max = WAR_SIZES[size];
    if (ids.length > max) return say("That's " + ids.length + " people but a " + size + " only has " + max + " spots.");
    const key = gang.toLowerCase();
    const all = rosters();
    if (!all[key] && Object.keys(all).length >= 2) return say("There are already two rosters (" + Object.values(all).map((r) => "**" + r.gang + "**").join(" and ") + "). Use `/roster del` to clear them first, or add the same gang name again to replace its roster.");
    all[key] = { gang, size, ids, by: String(userOf(i).id), at: Date.now() };
    ctx.save();
    const n = Object.keys(all).length;
    return say("**" + gang + "** roster saved for **" + size + "** (" + ids.length + "/" + max + "):\n" + rosterLines(all[key]) +
      "\n\n" + (n === 2 ? "Both gangs are set. Use `/host war` to announce it." : "Now add the other gang with `/roster add`, then use `/host war`."));
  }

  // match the two stored rosters to the two team roles by gang name, falling back to the order they were added
  async function pickRosters(team1, team2) {
    const list = Object.values(rosters()).sort((a, c) => a.at - c.at);
    if (list.length < 2) return { error: "Set the roster for both gangs first with `/roster add`. Right now " + (list.length ? "only **" + list[0].gang + "** is set." : "no rosters are set.") };
    const rr = await rest("GET", "/guilds/" + cfg.GUILD_ID + "/roles");
    const nameOf = (id) => { const r = rr.ok && Array.isArray(rr.body) ? rr.body.find((x) => String(x.id) === id) : null; return r ? String(r.name).toLowerCase() : ""; };
    const match = (id) => { const n = nameOf(id); return n ? list.find((r) => n.includes(r.gang.toLowerCase()) || r.gang.toLowerCase().includes(n)) : null; };
    let a = match(team1), c = match(team2);
    if (!a || !c || a === c) { a = list[0]; c = list[1]; }
    return { r1: a, r2: c };
  }

  function warEmbed(w) {
    const teamField = (n, role, r) => ({ name: r.gang + " (" + r.ids.length + "/" + WAR_SIZES[w.size] + ")", value: "<@&" + role + ">\n" + rosterLines(r), inline: true });
    return {
      color: 0xef4444,
      title: "⚔️ Gang War",
      description: "# <@&" + w.team1 + "> vs <@&" + w.team2 + ">",
      fields: [
        { name: "Format", value: w.size, inline: true },
        { name: "Map", value: w.map, inline: true },
        { name: "Clipping", value: CLIPPING[w.clipping] || w.clipping, inline: true },
        { name: "Starts", value: ts(w.startsAt, "F") + "\n" + ts(w.startsAt, "R") },
        teamField(1, w.team1, w.roster1),
        teamField(2, w.team2, w.roster2)
      ],
      footer: { text: "Hosted by " + w.hostName + "  •  War #" + w.n, icon_url: w.hostAvatar || undefined }
    };
  }

  async function runHostWar(i) {
    const u = userOf(i);
    const team1 = digits(opt(i, "team1")), team2 = digits(opt(i, "team2"));
    const map = String(opt(i, "map") || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const clipping = String(opt(i, "clipping") || "");
    const startsAt = parseWhen(opt(i, "timestamp"));
    const chId = cfg.WAR_CHANNEL;
    if (!chId) return followup(i, { content: "No war channel is set." });
    if (!team1 || !team2) return followup(i, { content: "Pick the role for each team." });
    if (team1 === team2) return followup(i, { content: "Team 1 and Team 2 can't be the same role." });
    if (!map) return followup(i, { content: "Type the postal for the map." });
    if (!CLIPPING[clipping]) return followup(i, { content: "Pick a clipping method." });
    if (!startsAt) return followup(i, { content: "I couldn't read that timestamp. Make one at hammertime.cyou, pick the date and time, and paste the result, like `<t:1796000000:F>`." });
    const now = Date.now();
    if (startsAt <= now) return followup(i, { content: "That time is in the past. Check the timestamp." });
    if (startsAt > now + 366 * 86400000) return followup(i, { content: "That's more than a year away. Check the timestamp." });
    const pk = await pickRosters(team1, team2);
    if (pk.error) return followup(i, { content: pk.error });
    const r1 = pk.r1, r2 = pk.r2;
    if (r1.size !== r2.size) return followup(i, { content: "The rosters don't match: " + r1.gang + " is " + r1.size + " and " + r2.gang + " is " + r2.size + ". Add one again with `/roster add` so both use the same size." });

    const avatar = u.avatar ? "https://cdn.discordapp.com/avatars/" + u.id + "/" + u.avatar + ".png?size=64" : "";
    const dd = db(); dd.warSeq = (Number(dd.warSeq) || 0) + 1;
    const w = { n: dd.warSeq, id: crypto.randomBytes(4).toString("hex"), team1, team2, map, clipping, size: r1.size, startsAt, roster1: r1, roster2: r2, hostId: String(u.id), hostName: displayName(u, i.member), hostAvatar: avatar, at: now, reminded: startsAt - now <= 5 * 60000, score: null };
    // only the two team roles are pinged, never @everyone or @here
    const r = await postMessage(chId, { content: "<@&" + team1 + "> <@&" + team2 + ">", allowed_mentions: { parse: [], roles: [team1, team2] }, embeds: [warEmbed(w)] });
    if (!r.ok || !r.body || !r.body.id) return followup(i, { content: "I couldn't post in <#" + chId + ">: " + errText(r) + ". I need View Channel, Send Messages and Embed Links there." });
    w.messageId = r.body.id; w.channelId = chId;
    const d = db(); d.wars = Array.isArray(d.wars) ? d.wars : []; d.wars.push(w); if (d.wars.length > 100) d.wars.shift();
    settings().rosters = {};   // the next war starts with fresh rosters
    ctx.save();
    {
      await warLog({ title: "War hosted",
        fields: [{ name: "War", value: "#" + w.n, inline: true }, { name: "Host", value: "<@" + u.id + ">", inline: true }, { name: "Teams", value: "<@&" + team1 + "> vs <@&" + team2 + ">", inline: true }, { name: "Format", value: w.size, inline: true },
          { name: "Map", value: map, inline: true }, { name: "Starts", value: ts(startsAt, "F"), inline: true },
          { name: "Message", value: "https://discord.com/channels/" + cfg.GUILD_ID + "/" + chId + "/" + w.messageId }],
        footer: { text: "/host war" } });
    }
    await followup(i, { content: "War #" + w.n + " posted in <#" + chId + ">." + (w.reminded ? " It starts in under 5 minutes, so there won't be a separate reminder." : " Both teams get a reminder " + ts(startsAt - 5 * 60000, "R") + ".") + " The rosters were cleared, so add them again with `/roster add` for the next war." });
  }

  /* ---------- war log, results, leaderboard, requests ---------- */
  function warLog(embed, channel) {
    const ch = channel || cfg.WAR_LOG;
    if (!enabled || !ch) return Promise.resolve();
    return postMessage(ch, { allowed_mentions: { parse: [] }, embeds: [Object.assign({ color: 0x6b7280, timestamp: new Date().toISOString() }, embed)] }).catch(() => {});
  }
  const wars = () => { const d = db(); d.wars = Array.isArray(d.wars) ? d.wars : []; return d.wars; };
  const warByNumber = (n) => wars().find((w) => w.n === n);
  const canManageWars = async (i) => isStaff(i) || (await canHost(i, cfg.WAR_HOST)).ok;

  async function sendWarReminder(w) {
    const ch = w.channelId || cfg.WAR_CHANNEL;
    const link = "https://discord.com/channels/" + cfg.GUILD_ID + "/" + cfg.WAR_VC;
    const r = await postMessage(ch, {
      content: "<@&" + w.team1 + "> <@&" + w.team2 + ">\n⏰ **The war starts in 5 minutes!**\n\nJoin <#" + cfg.WAR_VC + "> now with your name set as **gang name | name**.",
      allowed_mentions: { parse: [], roles: [w.team1, w.team2] },
      message_reference: w.messageId ? { message_id: w.messageId, fail_if_not_exists: false } : undefined,
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "Join the VC", emoji: { name: "🔊" }, url: link }] }]
    });
    await warLog({ title: "War reminder sent", fields: [{ name: "War", value: "#" + w.n, inline: true }, { name: "Teams", value: "<@&" + w.team1 + "> vs <@&" + w.team2 + ">", inline: true }, { name: "Posted", value: r.ok ? "Yes" : "Failed: " + errText(r), inline: true }] });
  }

  function standings() {
    const t = {};
    wars().forEach((w) => {
      if (!w.score) return;
      const win = w.score.winner === "team1" ? w.team1 : w.team2, lose = w.score.winner === "team1" ? w.team2 : w.team1;
      (t[win] = t[win] || { id: win, w: 0, l: 0 }).w++;
      (t[lose] = t[lose] || { id: lose, w: 0, l: 0 }).l++;
    });
    return Object.values(t).sort((a, c) => c.w - a.w || a.l - c.l);
  }
  let boardBusy = false, boardAgain = false;
  async function refreshWarBoard() {
    if (!enabled || !cfg.WAR_BOARD) return;
    if (boardBusy) { boardAgain = true; return; }
    boardBusy = true;
    try {
      do {
        boardAgain = false;
        const rows = standings().slice(0, 15);
        const medal = ["🥇", "🥈", "🥉"];
        const desc = rows.length
          ? rows.map((r, n) => (medal[n] || "**" + (n + 1) + ".**") + " <@&" + r.id + ">\n-# " + r.w + (r.w === 1 ? " win" : " wins") + " • " + r.l + (r.l === 1 ? " loss" : " losses")).join("\n\n")
          : "No wars have been scored yet.";
        const payload = { embeds: [{ color: 0xf59e0b, title: "🏆 War Leaderboard", description: "Ranked by wins.\n\n" + desc, footer: { text: "Updated after every /score" }, timestamp: new Date().toISOString() }], allowed_mentions: { parse: [] } };
        const s = settings();
        let ok = false;
        if (s.warBoardMessageId && s.warBoardChannel === cfg.WAR_BOARD) ok = (await rest("PATCH", "/channels/" + cfg.WAR_BOARD + "/messages/" + s.warBoardMessageId, payload)).ok;
        if (!ok) {
          const r = await postMessage(cfg.WAR_BOARD, payload);
          if (r.ok && r.body && r.body.id) { s.warBoardMessageId = r.body.id; s.warBoardChannel = cfg.WAR_BOARD; ctx.save(); }
        }
      } while (boardAgain);
    } finally { boardBusy = false; }
  }

  function resultEmbed(w) {
    const s = w.score, win = s.winner === "team1" ? w.team1 : w.team2;
    return {
      color: 0xf59e0b, title: "🏆 War Result", description: "# <@&" + win + "> won",
      fields: [
        { name: "Final score", value: "<@&" + w.team1 + ">  **" + s.s1 + "**  -  **" + s.s2 + "**  <@&" + w.team2 + ">" },
        { name: "Format", value: w.size, inline: true }, { name: "Map", value: w.map, inline: true }, { name: "Host", value: "<@" + w.hostId + ">", inline: true }
      ],
      footer: { text: "Scored by " + s.byName + "  •  War #" + w.n }, timestamp: new Date(s.at).toISOString()
    };
  }

  async function runScore(i) {
    const s1 = Number(opt(i, "team1score")), s2 = Number(opt(i, "team2score")), winner = String(opt(i, "winner") || "");
    if (!Number.isInteger(s1) || !Number.isInteger(s2) || (winner !== "team1" && winner !== "team2")) return followup(i, { content: "Enter both scores and pick the winner." });
    if (s1 === s2) return followup(i, { content: "The scores are tied. A war needs a winner, so check the scores." });
    if ((winner === "team1") !== (s1 > s2)) return followup(i, { content: "Team " + (winner === "team1" ? 1 : 2) + " is the winner but has the lower score. Check the scores." });
    const asked = opt(i, "war");
    let w = asked ? warByNumber(Number(asked)) : wars().filter((x) => !x.score).sort((a, c) => c.n - a.n)[0];
    if (!w) return followup(i, { content: asked ? "I can't find war #" + asked + "." : "There's no war waiting for a score. Host one with `/host war` first." });
    if (w.score) return followup(i, { content: "War #" + w.n + " already has a score. Use `/remove score` first if it was wrong." });
    if (!cfg.WAR_RESULT) return followup(i, { content: "No results channel is set." });
    const u = userOf(i);
    w.score = { s1, s2, winner, by: String(u.id), byName: displayName(u, i.member), at: Date.now() };
    const r = await postMessage(cfg.WAR_RESULT, { allowed_mentions: { parse: [] }, embeds: [resultEmbed(w)] });
    if (!r.ok) { w.score = null; return followup(i, { content: "I couldn't post the result in <#" + cfg.WAR_RESULT + ">: " + errText(r) + ". I need View Channel, Send Messages and Embed Links there." }); }
    w.score.messageId = r.body.id; w.score.channelId = cfg.WAR_RESULT;
    ctx.save();
    await refreshWarBoard();
    await warLog({ title: "War scored", fields: [{ name: "War", value: "#" + w.n, inline: true }, { name: "Winner", value: "<@&" + (winner === "team1" ? w.team1 : w.team2) + ">", inline: true }, { name: "Score", value: s1 + " - " + s2, inline: true }, { name: "Scored by", value: "<@" + u.id + ">", inline: true }, { name: "Result", value: "https://discord.com/channels/" + cfg.GUILD_ID + "/" + cfg.WAR_RESULT + "/" + r.body.id }], footer: { text: "/score" } });
    await followup(i, { content: "War #" + w.n + " scored. The result is posted in <#" + cfg.WAR_RESULT + "> and the leaderboard is updated." });
  }

  async function runRemoveScore(i) {
    const n = Number(opt(i, "war"));
    const w = warByNumber(n);
    if (!w) return followup(i, { content: "I can't find war #" + n + "." });
    if (!w.score) return followup(i, { content: "War #" + n + " has no score to remove." });
    const old = w.score, u = userOf(i);
    w.score = null; ctx.save();
    if (old.messageId) {
      await rest("PATCH", "/channels/" + old.channelId + "/messages/" + old.messageId, { embeds: [{ color: 0x6b7280, title: "🗑️ War result removed", description: "The result for **War #" + w.n + "** was removed by " + displayName(u, i.member) + ". The win no longer counts.", footer: { text: "War #" + w.n } }], allowed_mentions: { parse: [] } });
    }
    await refreshWarBoard();
    await warLog({ title: "Score removed", fields: [{ name: "War", value: "#" + w.n, inline: true }, { name: "Removed score", value: old.s1 + " - " + old.s2, inline: true }, { name: "Removed by", value: "<@" + u.id + ">", inline: true }, { name: "Win taken from", value: "<@&" + (old.winner === "team1" ? w.team1 : w.team2) + ">" }], footer: { text: "/remove score" } });
    await followup(i, { content: "Removed the result for war #" + w.n + " and updated the leaderboard." });
  }

  /* war requests: one gang asks another, the other gang accepts or declines */
  const warRequests = () => { const d = db(); d.warRequests = Array.isArray(d.warRequests) ? d.warRequests : []; return d.warRequests; };
  const REQ_STATUS = { pending: ["⏳ Waiting for an answer", 0xf59e0b], accepted: ["✅ Accepted", 0x22c55e], declined: ["❌ Declined", 0xef4444] };
  function requestEmbed(r) {
    const st = REQ_STATUS[r.status];
    return {
      color: st[1], title: "⚔️ War Request", description: "# <@&" + r.fromRole + "> vs <@&" + r.toRole + ">",
      fields: [
        { name: "Requested by", value: "<@" + r.byId + ">", inline: true },
        { name: "When", value: r.when, inline: true },
        { name: "Status", value: st[0] + (r.resolvedBy ? " by <@" + r.resolvedBy + ">" : ""), inline: true }
      ],
      footer: { text: r.status === "pending" ? "Only members of the other gang can answer this" : "Request closed" }, timestamp: new Date(r.at).toISOString()
    };
  }
  const requestButtons = (r) => (r.status === "pending" ? [{ type: 1, components: [
    { type: 2, style: 3, label: "Accept war", emoji: { name: "✅" }, custom_id: "wr:accept:" + r.id },
    { type: 2, style: 4, label: "Decline", emoji: { name: "❌" }, custom_id: "wr:decline:" + r.id }
  ] }] : []);

  async function runRequestWar(i) {
    const from = digits(opt(i, "yourgang")), to = digits(opt(i, "theirgang"));
    const when = String(opt(i, "when") || "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!from || !to) return followup(i, { content: "Mention both gangs." });
    if (from === to) return followup(i, { content: "You can't request a war against your own gang." });
    if (!when) return followup(i, { content: "Say when, for example 02/12/26." });
    if (!cfg.WAR_REQUEST_CHANNEL) return followup(i, { content: "No war request channel is set." });
    if (warRequests().some((x) => x.status === "pending" && x.fromRole === from && x.toRole === to)) return followup(i, { content: "You already have a pending request to that gang." });
    const u = userOf(i);
    const r = { id: crypto.randomBytes(4).toString("hex"), fromRole: from, toRole: to, when, byId: String(u.id), byName: displayName(u, i.member), status: "pending", at: Date.now(), resolvedBy: "", messageId: "" };
    const m = await postMessage(cfg.WAR_REQUEST_CHANNEL, { content: "<@&" + to + ">", allowed_mentions: { parse: [], roles: [to] }, embeds: [requestEmbed(r)], components: requestButtons(r) });
    if (!m.ok || !m.body || !m.body.id) return followup(i, { content: "I couldn't post the request: " + errText(m) + ". I need View Channel, Send Messages and Embed Links in <#" + cfg.WAR_REQUEST_CHANNEL + ">." });
    r.messageId = m.body.id;
    warRequests().push(r); if (warRequests().length > 200) warRequests().shift();
    ctx.save();
    await warLog({ title: "War request submitted", description: "<@" + u.id + "> asked <@&" + to + "> for a war on **" + when + "** as <@&" + from + ">." }, cfg.WAR_REQUEST_CHANNEL);
    await warLog({ title: "War request submitted", fields: [{ name: "From", value: "<@&" + from + ">", inline: true }, { name: "To", value: "<@&" + to + ">", inline: true }, { name: "When", value: when, inline: true }, { name: "By", value: "<@" + u.id + ">", inline: true }] });
    await followup(i, { content: "Your war request was sent to <#" + cfg.WAR_REQUEST_CHANNEL + ">. <@&" + to + "> can accept or decline it." });
  }

  async function warRequestButton(i) {
    const [, act, id] = String(i.data.custom_id).split(":");
    const r = warRequests().find((x) => x.id === id);
    const u = userOf(i);
    if (!r) return say("This request isn't available anymore.");
    if (act === "done") {
      if (!(await canManageWars(i))) return say("Only gang coordinators and hosts can mark this done.");
      r.scheduled = true; ctx.save();
      await warLog({ title: "War marked done on the to-do list", description: "<@&" + r.fromRole + "> vs <@&" + r.toRole + "> was marked done by <@" + u.id + ">." });
      return { type: 7, data: { embeds: [{ color: 0x22c55e, title: "✅ War scheduled", description: "## ~~<@&" + r.fromRole + "> vs <@&" + r.toRole + ">~~", fields: [{ name: "When", value: r.when, inline: true }, { name: "Done by", value: "<@" + u.id + ">", inline: true }] }], components: [], allowed_mentions: { parse: [] } } };
    }
    if (r.status !== "pending") return say("This request was already " + r.status + ".");
    if (!(isAdmin(i) || hasRole(i.member, [r.toRole]))) return say("Only members of <@&" + r.toRole + "> can answer this request.");
    r.status = act === "accept" ? "accepted" : "declined"; r.resolvedBy = String(u.id); r.resolvedAt = Date.now();
    ctx.save();
    await postMessage(cfg.WAR_REQUEST_CHANNEL, { content: "<@" + r.byId + "> your war request to <@&" + r.toRole + "> was **" + r.status + "** by <@" + u.id + ">.", allowed_mentions: { parse: [], users: [r.byId] }, message_reference: r.messageId ? { message_id: r.messageId, fail_if_not_exists: false } : undefined });
    await warLog({ title: "War request " + r.status, description: "<@&" + r.toRole + "> " + r.status + " the war request from <@&" + r.fromRole + "> (" + r.when + "). Answered by <@" + u.id + ">." }, cfg.WAR_REQUEST_CHANNEL);
    await warLog({ title: "War request " + r.status, fields: [{ name: "From", value: "<@&" + r.fromRole + ">", inline: true }, { name: "To", value: "<@&" + r.toRole + ">", inline: true }, { name: "When", value: r.when, inline: true }, { name: "Answered by", value: "<@" + u.id + ">", inline: true }] });
    if (r.status === "accepted" && cfg.WAR_TODO_CHANNEL) {
      const t = await postMessage(cfg.WAR_TODO_CHANNEL, { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf59e0b, title: "📋 War to schedule", description: "## <@&" + r.fromRole + "> vs <@&" + r.toRole + ">",
        fields: [{ name: "When", value: r.when, inline: true }, { name: "Requested by", value: "<@" + r.byId + ">", inline: true }, { name: "Accepted by", value: "<@" + u.id + ">", inline: true }],
        footer: { text: "Press Done once the war is scheduled" }, timestamp: new Date().toISOString() }],
        components: [{ type: 1, components: [{ type: 2, style: 3, label: "Done", emoji: { name: "✅" }, custom_id: "wr:done:" + r.id }] }] });
      if (t.ok && t.body) { r.todoMessageId = t.body.id; ctx.save(); }
    }
    return { type: 7, data: { embeds: [requestEmbed(r)], components: [], allowed_mentions: { parse: [] } } };
  }

  /* ---------- custom embeds ---------- */
  const EMBED_COLORS = { red: 0xef4444, orange: 0xf97316, yellow: 0xeab308, gold: 0xf59e0b, green: 0x22c55e, teal: 0x14b8a6, blue: 0x3b82f6, purple: 0x7c5cff, pink: 0xec4899, white: 0xffffff, black: 0x111111, grey: 0x6b7280, gray: 0x6b7280 };
  function parseColor(text) {
    const t = String(text || "").trim().toLowerCase();
    if (!t) return null;
    if (EMBED_COLORS[t] !== undefined) return EMBED_COLORS[t];
    const m = /^#?([0-9a-f]{6})$/.exec(t);
    return m ? parseInt(m[1], 16) : undefined;
  }
  const cleanUrl = (u) => { const t = String(u || "").trim(); return /^https?:\/\/[^\s]+$/i.test(t) && t.length <= 500 ? t : ""; };
  const lines = (t) => String(t || "").replace(/\\n/g, "\n");
  function parseMessageRef(text, fallbackChannel) {
    const t = String(text || "").trim();
    const link = /(\d{17,20})\/(\d{17,20})\/?$/.exec(t);
    if (link) return { channelId: link[1], messageId: link[2] };
    const id = /^(\d{17,20})$/.exec(t);
    return id ? { channelId: fallbackChannel, messageId: id[1] } : null;
  }

  async function runEmbed(i) {
    const name = i.data.name;
    if (name === "createembed") {
      const chId = digits(opt(i, "channel")) || i.channel_id;
      const embed = { title: String(opt(i, "title") || "").slice(0, 256), description: lines(opt(i, "description")).slice(0, 4000), color: COLOR };
      const colorText = opt(i, "color");
      if (colorText) { const c = parseColor(colorText); if (c === undefined) return followup(i, { content: "I don't know that color. Use a hex like #ff0000 or a name like red, blue, green or purple." }); embed.color = c; }
      const image = opt(i, "image"), thumb = opt(i, "thumbnail"), footer = opt(i, "footer");
      if (image) { const u = cleanUrl(image); if (!u) return followup(i, { content: "The image must be a link starting with http:// or https://" }); embed.image = { url: u }; }
      if (thumb) { const u = cleanUrl(thumb); if (!u) return followup(i, { content: "The thumbnail must be a link starting with http:// or https://" }); embed.thumbnail = { url: u }; }
      if (footer) embed.footer = { text: String(footer).slice(0, 300) };
      const r = await postMessage(chId, { embeds: [embed], allowed_mentions: { parse: [] } });
      if (!r.ok) return followup(i, { content: "I couldn't post there: " + errText(r) + ". I need View Channel, Send Messages and Embed Links." });
      return followup(i, { content: "Embed posted in <#" + chId + ">. To change it later use `/editembed` with this message ID: `" + r.body.id + "`" });
    }
    const ref = parseMessageRef(opt(i, "message"), i.channel_id);
    if (!ref) return followup(i, { content: "Paste the embed's message link (right click the message, Copy Message Link) or its message ID." });
    const cur = await rest("GET", "/channels/" + ref.channelId + "/messages/" + ref.messageId);
    if (!cur.ok || !cur.body) return followup(i, { content: "I can't find that message: " + errText(cur) });
    if (!cur.body.author || String(cur.body.author.id) !== String(appId)) return followup(i, { content: "I can only change or delete embeds that I posted myself." });
    if (name === "removeembed") {
      const d = await rest("DELETE", "/channels/" + ref.channelId + "/messages/" + ref.messageId);
      return followup(i, { content: d.ok ? "Embed deleted." : "I couldn't delete it: " + errText(d) });
    }
    // editembed
    const old = (cur.body.embeds || [])[0];
    if (!old) return followup(i, { content: "That message has no embed to edit." });
    const embed = JSON.parse(JSON.stringify(old));
    delete embed.type; delete embed.url;
    let changed = 0;
    const title = opt(i, "title"), desc = opt(i, "description"), colorText = opt(i, "color"), image = opt(i, "image"), thumb = opt(i, "thumbnail"), footer = opt(i, "footer");
    if (title !== undefined) { embed.title = String(title).slice(0, 256); changed++; }
    if (desc !== undefined) { embed.description = lines(desc).slice(0, 4000); changed++; }
    if (colorText !== undefined) { const c = parseColor(colorText); if (c === undefined || c === null) return followup(i, { content: "I don't know that color. Use a hex like #ff0000 or a name like red, blue, green or purple." }); embed.color = c; changed++; }
    for (const [key, val] of [["image", image], ["thumbnail", thumb]]) {
      if (val === undefined) continue;
      if (/^(none|remove)$/i.test(String(val).trim())) delete embed[key];
      else { const u = cleanUrl(val); if (!u) return followup(i, { content: "The " + key + " must be a link starting with http:// or https://, or the word none." }); embed[key] = { url: u }; }
      changed++;
    }
    if (footer !== undefined) { if (/^(none|remove)$/i.test(String(footer).trim())) delete embed.footer; else embed.footer = { text: String(footer).slice(0, 300) }; changed++; }
    if (!changed) return followup(i, { content: "Tell me what to change: title, description, color, image, thumbnail or footer." });
    const r = await rest("PATCH", "/channels/" + ref.channelId + "/messages/" + ref.messageId, { embeds: [embed], allowed_mentions: { parse: [] } });
    return followup(i, { content: r.ok ? "Embed updated." : "I couldn't edit it: " + errText(r) });
  }

  /* ---------- lock / unlock a channel ---------- */
  const SEND_MESSAGES = 1n << 11n, SEND_IN_THREADS = 1n << 38n;
  const LOCK_BITS = SEND_MESSAGES | SEND_IN_THREADS;
  const big = (v) => { try { return BigInt(v || "0"); } catch (e) { return 0n; } };

  async function runLock(i, lock) {
    const chId = digits(opt(i, "channel")) || i.channel_id;
    const reason = String(opt(i, "reason") || "").slice(0, 200);
    const ch = await rest("GET", "/channels/" + chId);
    if (!ch.ok || !ch.body) return followup(i, { content: "I can't see that channel: " + errText(ch) });
    const ow = (ch.body.permission_overwrites || []).find((o) => o.id === cfg.GUILD_ID && Number(o.type) === 0) || { allow: "0", deny: "0" };
    let allow = big(ow.allow), deny = big(ow.deny);
    const d = db();
    d.locks = d.locks || {};
    if (lock) {
      if (!d.locks[chId]) d.locks[chId] = { allow: String(allow & LOCK_BITS), deny: String(deny & LOCK_BITS) };
      allow &= ~LOCK_BITS; deny |= LOCK_BITS;
    } else {
      const rec = d.locks[chId];
      allow &= ~LOCK_BITS; deny &= ~LOCK_BITS;
      if (rec) { allow |= big(rec.allow); deny |= big(rec.deny); }
      delete d.locks[chId];
    }
    ctx.save();
    const r = await rest("PUT", "/channels/" + chId + "/permissions/" + cfg.GUILD_ID, { type: 0, allow: String(allow), deny: String(deny) },
      { reason: (lock ? "Locked" : "Unlocked") + " by " + displayName(userOf(i), i.member) });
    if (!r.ok) return followup(i, { content: "I couldn't change that channel: " + errText(r) + ". I need Manage Channels and Manage Roles there." });
    await followup(i, { content: (lock ? "Locked" : "Unlocked") + " <#" + chId + ">." });
    await postMessage(chId, {
      allowed_mentions: { parse: [] },
      embeds: [lock
        ? { color: 0xef4444, title: "Channel locked", description: "Members can't send messages here for now." + (reason ? "\n\n**Reason:** " + reason : ""), footer: { text: "Locked by " + displayName(userOf(i), i.member) } }
        : { color: 0x22c55e, title: "Channel unlocked", description: "You can send messages here again.", footer: { text: "Unlocked by " + displayName(userOf(i), i.member) } }]
    });
  }

  /* ---------- tickets ---------- */
  const T_VIEW = 1024n | 2048n | 16384n | 32768n | 65536n;   // view, send, embed links, attach files, read history
  const TICKET_KINDS = {
    support: { label: "Support ticket", emoji: "🛠️", style: 1, blurb: "Tell us what you need help with.", roles: () => cfg.ROLE_COORDINATOR },
    creation: { label: "Creation ticket", emoji: "🏗️", style: 3, blurb: "Tell us the gang name, gang type, owner and the command role you want created.", roles: () => cfg.ROLE_CREATION },
    report: { label: "Gang report ticket", emoji: "🚨", style: 4, blurb: "Which gang are you reporting, what happened and when? Add clips or screenshots.", roles: () => cfg.ROLE_COORDINATOR }
  };
  const kindOf = (k) => (TICKET_KINDS[k] ? k : "support");
  const staffRolesFor = (k) => Array.from(new Set(TICKET_KINDS[kindOf(k)].roles() || []));
  const isKindStaff = (i, k) => isAdmin(i) || hasRole(i.member, staffRolesFor(k));
  const canAdmin = (i) => {
    if (isAdmin(i)) return true;
    try { return (BigInt((i.member && i.member.permissions) || "0") & 8n) !== 0n; } catch (e) { return false; }
  };
  const settings = () => { const d = db(); d.settings = d.settings && typeof d.settings === "object" ? d.settings : {}; return d.settings; };
  const transcriptChannel = (k) => (settings().transcriptChannels || {})[kindOf(k)] || settings().transcriptChannel || cfg.TICKET_LOG || "";
  const categoryFor = (k) => (settings().ticketCategories || {})[k] || cfg.TICKET_CATEGORY || "";
  const tickets = () => { const d = db(); d.tickets = Array.isArray(d.tickets) ? d.tickets : []; return d.tickets; };
  const ticketOf = (chId) => tickets().find((t) => t.channelId === chId && !t.closed);
  const slug = (s, n, fallback) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, n) || fallback;
  const ticketName = (kind, user) => (kind + "-" + slug(user.username, 20, "member")).slice(0, 50);

  async function postFile(channelId, payload, filename, text) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(Object.assign({ allowed_mentions: { parse: [] } }, payload, { attachments: [{ id: 0, filename }] })));
    form.append("files[0]", new Blob([text || "(empty)"], { type: "text/plain" }), filename);
    return rest("POST", "/channels/" + channelId + "/messages", undefined, { form });
  }

  async function cmdTicketPanel(i) {
    if (!(canAdmin(i) || isStaff(i))) return say("Only gang coordinators can post the ticket panel.");
    const chId = digits(opt(i, "channel")) || i.channel_id;
    const row = { type: 1, components: Object.keys(TICKET_KINDS).map((k) => ({ type: 2, style: TICKET_KINDS[k].style, label: TICKET_KINDS[k].label, emoji: { name: TICKET_KINDS[k].emoji }, custom_id: "tk:open:" + k })) };
    const r = await postMessage(chId, {
      embeds: [{ color: COLOR, title: "PSRP | Gang Support",
        description: "Pick the ticket that fits and a private channel opens just for you and the right team.\n\n" +
          "**Support ticket** for general help. Handled by the Gang Coordination Team.\n" +
          "**Creation ticket** to get a gang created. Handled by the Gang Creation Team.\n" +
          "**Gang report ticket** to report a gang. Handled by the Gang Coordination Team.\n\n" +
          "One open ticket per person, please." }],
      components: [row]
    });
    return say(r.ok ? "Ticket panel posted in <#" + chId + ">." : "I couldn't post there: " + errText(r) + ". I need View Channel, Send Messages and Embed Links.");
  }

  async function cmdTranscriptChannel(i) {
    if (!canAdmin(i)) return say("Only admins can set the transcript channel.");
    const chId = digits(opt(i, "channel"));
    const type = String(opt(i, "type") || "");
    if (!chId || (type !== "all" && !TICKET_KINDS[type])) return say("Pick a ticket type and a channel.");
    const names = type === "all" ? "all ticket types" : TICKET_KINDS[type].label.toLowerCase() + "s";
    const r = await postMessage(chId, { allowed_mentions: { parse: [] }, embeds: [{ color: COLOR, title: "Transcript channel set", description: "Transcripts for **" + names + "** will be posted here when a ticket closes.", footer: { text: "Set by " + displayName(userOf(i), i.member) } }] });
    if (!r.ok) return say("I can't post in <#" + chId + ">: " + errText(r) + ". Give me View Channel, Send Messages, Embed Links and Attach Files there.");
    const s = settings(); s.transcriptChannels = s.transcriptChannels || {};
    (type === "all" ? Object.keys(TICKET_KINDS) : [type]).forEach((k) => { s.transcriptChannels[k] = chId; });
    ctx.save();
    return say("Done. Transcripts for " + names + " will always be sent to <#" + chId + "> after a ticket closes.");
  }

  async function cmdTicketCategory(i) {
    if (!canAdmin(i)) return say("Only admins can set ticket categories.");
    const kind = String(opt(i, "type") || "");
    const catId = digits(opt(i, "category"));
    if (!TICKET_KINDS[kind] || !catId) return say("Pick a ticket type and a category.");
    const s = settings(); s.ticketCategories = s.ticketCategories || {};
    s.ticketCategories[kind] = catId; ctx.save();
    return say("New **" + TICKET_KINDS[kind].label.toLowerCase() + "s** will now open in <#" + catId + ">.");
  }

  async function ticketButton(i) {
    const parts = String(i.data.custom_id).split(":");
    const act = parts[1];
    const u = userOf(i);
    if (act === "open") {
      const kind = kindOf(parts[2]);
      const have = tickets().find((t) => t.userId === u.id && !t.closed);
      if (have) return say("You already have an open ticket: <#" + have.channelId + ">. Please use that one.");
      const staff = staffRolesFor(kind);
      if (!staff.length) return say("This ticket type isn't ready yet. Please tell a gang coordinator.");
      const overwrites = [
        { id: cfg.GUILD_ID, type: 0, allow: "0", deny: "1024" },
        { id: u.id, type: 1, allow: String(T_VIEW), deny: "0" },
        { id: appId, type: 1, allow: String(T_VIEW | 16n), deny: "0" }
      ].concat(staff.map((r) => ({ id: r, type: 0, allow: String(T_VIEW), deny: "0" })));
      const body = { name: ticketName(kind, u), type: 0, topic: TICKET_KINDS[kind].label + " from " + (u.username || u.id) + " (" + u.id + ")", permission_overwrites: overwrites };
      const cat = categoryFor(kind);
      if (cat) body.parent_id = cat;
      let c = await rest("POST", "/guilds/" + cfg.GUILD_ID + "/channels", body, { reason: "Ticket opened by " + displayName(u, i.member) });
      if (!c.ok && cat) { delete body.parent_id; c = await rest("POST", "/guilds/" + cfg.GUILD_ID + "/channels", body, { reason: "Ticket opened by " + displayName(u, i.member) }); }
      if (!c.ok || !c.body || !c.body.id) return say("I couldn't open your ticket: " + errText(c) + ". Please tell a gang coordinator.");
      tickets().push({ channelId: c.body.id, userId: u.id, kind, name: displayName(u, i.member), at: Date.now(), claimedBy: "", closed: false });
      ctx.save();
      await postMessage(c.body.id, {
        content: "<@" + u.id + "> " + staff.map((r) => "<@&" + r + ">").join(" "),
        allowed_mentions: { users: [u.id], roles: staff },
        embeds: [{ color: COLOR, title: TICKET_KINDS[kind].emoji + " " + TICKET_KINDS[kind].label,
          description: "Welcome <@" + u.id + ">! " + TICKET_KINDS[kind].blurb + "\n\nA team member will be with you soon.",
          footer: { text: "PSRP | Gang Support" }, timestamp: new Date().toISOString() }],
        components: [{ type: 1, components: [
          { type: 2, style: 3, label: "Claim", emoji: { name: "🙋" }, custom_id: "tk:claim" },
          { type: 2, style: 4, label: "Close", emoji: { name: "🔒" }, custom_id: "tk:close" }
        ] }]
      });
      botLog({ title: "Ticket opened", fields: [{ name: "Member", value: who(u), inline: true }, { name: "Type", value: TICKET_KINDS[kind].label, inline: true }, { name: "Ticket", value: "<#" + c.body.id + ">", inline: true }] });
      return say("Your ticket is ready: <#" + c.body.id + ">");
    }
    const t = ticketOf(i.channel_id);
    if (!t) return say("This isn't an open ticket.");
    if (act === "claim") {
      if (!isKindStaff(i, t.kind)) return say("Only the team that handles this ticket can claim it.");
      if (t.claimedBy) return say("<@" + t.claimedBy + "> already claimed this ticket.");
      t.claimedBy = u.id; ctx.save();
      // the ticket is renamed after whoever claimed it, and the Claim button goes away
      rest("PATCH", "/channels/" + t.channelId, { name: slug(displayName(u, i.member), 50, "claimed") }, { reason: "Ticket claimed by " + displayName(u, i.member) }).catch(() => {});
      if (i.message && i.message.id) {
        rest("PATCH", "/channels/" + t.channelId + "/messages/" + i.message.id, { components: [{ type: 1, components: [{ type: 2, style: 4, label: "Close", emoji: { name: "🔒" }, custom_id: "tk:close" }] }] }).catch(() => {});
      }
      botLog({ title: "Ticket claimed", fields: [{ name: "Claimed by", value: who(u), inline: true }, { name: "Opened by", value: "<@" + t.userId + ">", inline: true }, { name: "Type", value: (TICKET_KINDS[kindOf(t.kind)]).label, inline: true }] });
      return sayPublic("<@" + u.id + "> claimed this ticket and will help you.", { allowed_mentions: { users: [u.id] } });
    }
    if (act === "close") {
      if (!(isKindStaff(i, t.kind) || u.id === t.userId)) return say("Only the ticket owner or the team handling it can close this.");
      t.closed = true; t.closedBy = u.id; t.closedAt = Date.now(); ctx.save();
      botLog({ title: "Ticket closed", fields: [{ name: "Closed by", value: who(u), inline: true }, { name: "Opened by", value: "<@" + t.userId + ">", inline: true }, { name: "Type", value: (TICKET_KINDS[kindOf(t.kind)]).label, inline: true }, { name: "Claimed by", value: t.claimedBy ? "<@" + t.claimedBy + ">" : "Nobody", inline: true }] });
      closeTicket(t).catch((e) => console.error("close ticket:", e.message));
      return sayPublic("🔒 Closing this ticket in a few seconds. The transcript is being saved" + (transcriptChannel(t.kind) ? "" : " (no transcript channel is set yet, an admin can use `/transcriptticket`)") + ".");
    }
    return say("Unknown ticket action.");
  }

  async function transcriptOf(chId) {
    let all = [], before = "";
    for (let n = 0; n < 5; n++) {
      const r = await rest("GET", "/channels/" + chId + "/messages?limit=100" + (before ? "&before=" + before : ""));
      if (!r.ok || !Array.isArray(r.body) || !r.body.length) break;
      all = all.concat(r.body); before = r.body[r.body.length - 1].id;
      if (r.body.length < 100) break;
    }
    return all.reverse().map((m) => {
      const when = m.timestamp ? String(m.timestamp).replace("T", " ").slice(0, 19) : "";
      const parts = [];
      if (m.content) parts.push(m.content);
      (m.attachments || []).forEach((a) => parts.push("[file] " + a.url));
      (m.embeds || []).forEach((e) => { if (e.title || e.description) parts.push("[embed] " + (e.title || "") + " " + (e.description || "")); });
      return "[" + when + "] " + ((m.author && (m.author.global_name || m.author.username)) || "unknown") + ": " + parts.join(" | ");
    }).join("\n");
  }

  async function closeTicket(t) {
    const text = await transcriptOf(t.channelId).catch(() => "");
    const kind = TICKET_KINDS[kindOf(t.kind)];
    const file = "transcript-" + slug(t.name, 20, "ticket") + "-" + String(t.channelId).slice(-4) + ".txt";
    const embed = { color: 0x6b7280, title: "Ticket closed", fields: [
      { name: "Type", value: kind.label, inline: true },
      { name: "Opened by", value: "<@" + t.userId + ">", inline: true },
      { name: "Closed by", value: "<@" + t.closedBy + ">", inline: true },
      { name: "Claimed by", value: t.claimedBy ? "<@" + t.claimedBy + ">" : "Nobody", inline: true },
      { name: "Opened", value: ts(t.at, "f"), inline: true },
      { name: "Closed", value: ts(t.closedAt || Date.now(), "f"), inline: true }
    ], timestamp: new Date().toISOString() };
    const log = transcriptChannel(t.kind);
    if (log) {
      const r = await postFile(log, { embeds: [embed] }, file, text).catch(() => ({ ok: false }));
      if (!r.ok) await postMessage(log, { embeds: [embed], allowed_mentions: { parse: [] } });
    }
    // the member gets their own copy by DM
    try {
      const dmCh = await rest("POST", "/users/@me/channels", { recipient_id: t.userId });
      if (dmCh.ok && dmCh.body && dmCh.body.id) {
        await postFile(dmCh.body.id, { embeds: [{ color: COLOR, title: "Your ticket was closed",
          description: "Here is a copy of the conversation from your **" + kind.label.toLowerCase() + "**.",
          footer: { text: "PSRP | Gang Support" }, timestamp: new Date().toISOString() }] }, file, text);
      }
    } catch (e) {}
    await new Promise((res) => setTimeout(res, 5000));
    await rest("DELETE", "/channels/" + t.channelId, undefined, { reason: "Ticket closed" });
  }

  async function runTicketRename(i) {
    const t = ticketOf(i.channel_id);
    if (!t) return followup(i, { content: "Use this inside an open ticket." });
    if (!isKindStaff(i, t.kind)) return followup(i, { content: "Only the team handling this ticket can rename it." });
    const name = slug(opt(i, "name"), 50, "");
    if (!name) return followup(i, { content: "Use letters or numbers for the name." });
    const r = await rest("PATCH", "/channels/" + t.channelId, { name }, { reason: "Ticket renamed by " + displayName(userOf(i), i.member) });
    if (!r.ok) return followup(i, { content: "I couldn't rename it: " + errText(r) + ". Discord only lets a channel be renamed twice every 10 minutes." });
    await followup(i, { content: "Renamed to **" + name + "**." });
  }

  async function runTicketMove(i) {
    const t = ticketOf(i.channel_id);
    if (!t) return followup(i, { content: "Use this inside an open ticket." });
    if (!isKindStaff(i, t.kind)) return followup(i, { content: "Only the team handling this ticket can move it." });
    const to = String(opt(i, "type") || "");
    if (!TICKET_KINDS[to]) return followup(i, { content: "Pick a ticket type." });
    if (to === t.kind) return followup(i, { content: "This already is a " + TICKET_KINDS[to].label.toLowerCase() + "." });
    const staff = staffRolesFor(to);
    if (!staff.length) return followup(i, { content: "No team is set up for " + TICKET_KINDS[to].label.toLowerCase() + "s yet." });
    // only the new team, the member who opened it and the bot keep access; everyone else (old team, added members) loses it
    const overwrites = [
      { id: cfg.GUILD_ID, type: 0, allow: "0", deny: "1024" },
      { id: t.userId, type: 1, allow: String(T_VIEW), deny: "0" },
      { id: appId, type: 1, allow: String(T_VIEW | 16n), deny: "0" }
    ].concat(staff.map((r) => ({ id: r, type: 0, allow: String(T_VIEW), deny: "0" })));
    const body = { permission_overwrites: overwrites };
    const cat = categoryFor(to);
    if (cat) body.parent_id = cat;
    const reason = "Ticket moved to " + TICKET_KINDS[to].label + " by " + displayName(userOf(i), i.member);
    let r = await rest("PATCH", "/channels/" + t.channelId, Object.assign({ name: ticketName(to, { username: t.name }) }, body), { reason });
    if (!r.ok) r = await rest("PATCH", "/channels/" + t.channelId, body, { reason });   // the rename can be rate limited, the move must still happen
    if (!r.ok) return followup(i, { content: "I couldn't move it: " + errText(r) + ". I need Manage Channels and Manage Roles." });
    const from = t.kind;
    t.kind = to; t.claimedBy = ""; ctx.save();
    await followup(i, { content: "Moved to **" + TICKET_KINDS[to].label + "**. You no longer have access unless you are on that team." });
    await postMessage(t.channelId, {
      content: "<@" + t.userId + "> " + staff.map((x) => "<@&" + x + ">").join(" "),
      allowed_mentions: { users: [t.userId], roles: staff },
      embeds: [{ color: COLOR, title: TICKET_KINDS[to].emoji + " Moved to " + TICKET_KINDS[to].label,
        description: "This ticket was moved from **" + TICKET_KINDS[from].label.toLowerCase() + "** to **" + TICKET_KINDS[to].label.toLowerCase() + "** by <@" + userOf(i).id + ">.\nOnly the " + (to === "creation" ? "Gang Creation Team" : "Gang Coordination Team") + " and <@" + t.userId + "> can see it now.",
        footer: { text: "PSRP | Gang Support" }, timestamp: new Date().toISOString() }],
      components: [{ type: 1, components: [
        { type: 2, style: 3, label: "Claim", emoji: { name: "🙋" }, custom_id: "tk:claim" },
        { type: 2, style: 4, label: "Close", emoji: { name: "🔒" }, custom_id: "tk:close" }
      ] }]
    });
  }

  async function cmdTicketUser(i, add) {
    const t = ticketOf(i.channel_id);
    if (!t) return say("Use this inside an open ticket.");
    if (!isKindStaff(i, t.kind)) return say("Only the team handling this ticket can do that.");
    const id = digits(opt(i, "user"));
    if (!id) return say("Pick a member.");
    if (id === t.userId) return say("That's the ticket owner.");
    const r = add
      ? await rest("PUT", "/channels/" + t.channelId + "/permissions/" + id, { type: 1, allow: String(T_VIEW), deny: "0" })
      : await rest("DELETE", "/channels/" + t.channelId + "/permissions/" + id);
    if (!r.ok) return say("I couldn't change that: " + errText(r));
    return sayPublic((add ? "Added " : "Removed ") + "<@" + id + ">" + (add ? " to" : " from") + " this ticket.", { allowed_mentions: { users: [id] } });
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

      // wars: both teams are pinged 5 minutes before the start
      {
        let wChanged = false;
        for (const w of wars()) {
          if (w.reminded || w.startsAt - 5 * 60000 > now) continue;
          w.reminded = true; wChanged = true;
          if (w.startsAt > now - 60000) await sendWarReminder(w).catch((err) => console.error("war reminder:", err.message));
        }
        if (wChanged) ctx.save();
      }

      // events: one @here and a DM to the host 5 minutes before the start
      {
        let evChanged = false;
        for (const e of events()) {
          if (e.reminded || e.startsAt - 5 * 60000 > now) continue;
          e.reminded = true; evChanged = true;
          if (e.startsAt > now - 60000) await sendEventReminder(e).catch((err) => console.error("event reminder:", err.message));
        }
        const before = events().length;
        d_pruneEvents();
        if (evChanged || events().length !== before) ctx.save();
      }

      if (cfg.TODO_CHANNEL) {
        const every = cfg.TODO_REMIND_HOURS * 3600 * 1000;
        const open = openTodos();
        // when any task is due for a nudge, send ONE reminder that lists every open task
        if (open.some((t) => now - (t.remindedAt || t.at || 0) >= every)) {
          const r = await postMessage(cfg.TODO_CHANNEL, {
            content: coordMentions(),
            allowed_mentions: { roles: cfg.ROLE_COORDINATOR },
            embeds: [{ color: 0xf59e0b, title: "⏰ Tasks still open (" + open.length + ")", description: listLines(open, 3500),
              footer: { text: "Tick them off on the portal's To Do List once they're done." }, timestamp: new Date().toISOString() }],
            components: portalButton()
          });
          if (r.ok) { open.forEach((t) => { t.remindedAt = now; }); ctx.save(); }
        }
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
        const m = await postMessage(ch, { content: stickyBody(s.text), allowed_mentions: { parse: [] } });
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
        gwSend({ op: 2, d: { token: cfg.TOKEN, intents: 4608, properties: { os: "linux", browser: "psrp-portal", device: "psrp-portal" },
          presence: { status: "online", afk: false, activities: [{ name: "PSRP Gang Portal", type: 3 }] } } });
      } else if (p.op === 11) { acked = true; }
      else if (p.op === 1) { gwSend({ op: 1, d: seq }); }
      else if (p.op === 7 || p.op === 9) { try { mine.close(4000); } catch (e) {} }
      else if (p.t === "MESSAGE_CREATE") {
        const m = p.d || {};
        if (m.guild_id) {
          const s = db().stickies && db().stickies[m.channel_id];
          if (s && m.id !== s.messageId && !(m.author && String(m.author.id) === String(appId))) scheduleSticky(m.channel_id);
        } else forwardDm(m).catch((e) => console.error("dm forward:", e.message));
      }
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
    refreshTodoList().catch((e) => console.error("todo list:", e.message));
    refreshWarBoard().catch((e) => console.error("war board:", e.message));
    connectGateway();
    setInterval(tick, cfg.TICK_MS || 15000).unref();
  }

  return { enabled, handleInteraction, notifyTodoCreated, notifyTodoDone, refreshTodoList, notifyPunishment, notifyPunishmentDenied, start, tick };
};
