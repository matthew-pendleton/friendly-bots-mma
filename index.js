// ── unfriendly-mma ───────────────────────────────────────────────────────────
// Part of the Friendly bot suite.
//
// App directory description:
//   Challenge any server member to a 1v1 MMA fight. Rounds play out
//   blow-by-blow with random moves, HP bars, and trash talk. Optional
//   timeout for the loser when winner chooses "Finish Them".
//
// Language:    English only
// DM support:  No (server-only)
// Status:      Playing: Unfriendly MMA
// ─────────────────────────────────────────────────────────────────────────────

const {
  Client,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  GatewayIntentBits,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  ActivityType,
  // AttachmentBuilder, // Audit disabled
} = require("discord.js");

require("dotenv").config();

const {
  CHALLENGE_TAUNTS,
  DECLINE_LINES,
  TIMEOUT_LINES,
  matchCooldownLine,
} = require("./dialogue");

const { loadStats } = require("./stats");
// const ExcelJS = require("exceljs"); // Audit disabled
const { createFightEngine } = require("./fight");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
  ],
});

// ── Active fight tracking (per user, not per pair) ───────────────────────────
const activeFighters = new Set();
const busySince = new Map(); // userId -> Date.now() when they were marked busy
// Tracks only "awaiting accept/decline" challenges (not active fights)
// key: `${challengerId}:${defenderId}` -> timeout handle
const pendingChallenges = new Map();
// Prevents duplicate runFight() if two Accept interactions arrive at once (double-tap, etc.)
const activeFightSessions = new Set();
// Server-wide match lock. One match at a time, then a cooldown before the next can start.
// guildId -> { inProgress: boolean, cooldownUntil: number }
const guildMatchLocks = new Map();

function addFighters(...ids) {
  const now = Date.now();
  ids.forEach((id) => {
    activeFighters.add(id);
    if (!busySince.has(id)) busySince.set(id, now);
  });
}
function removeFighters(...ids) {
  ids.forEach((id) => {
    activeFighters.delete(id);
    busySince.delete(id);
  });
}
function pruneStaleFighters(...ids) {
  const now = Date.now();
  ids.forEach((id) => {
    if (!activeFighters.has(id)) return;
    const since = busySince.get(id);
    if (since != null && now - since <= BUSY_TTL_MS) return;
    console.warn(`Pruning stale fight lock for ${id} (held ${Math.round((now - since) / 1000)}s)`);
    activeFighters.delete(id);
    busySince.delete(id);
  });
}
function isFighting(...ids) {
  pruneStaleFighters(...ids);
  return ids.some((id) => activeFighters.has(id));
}
function challengeKey(challengerId, defenderId) { return `${challengerId}:${defenderId}`; }

function getMatchBlock(guildId) {
  if (!guildId) return null;
  const state = guildMatchLocks.get(guildId);
  if (!state) return null;
  if (state.inProgress) return { inProgress: true, remainingMs: null };
  const remainingMs = state.cooldownUntil - Date.now();
  if (remainingMs > 0) return { inProgress: false, remainingMs };
  guildMatchLocks.delete(guildId);
  return null;
}

function beginMatch(guildId) {
  guildMatchLocks.set(guildId, { inProgress: true, cooldownUntil: 0 });
}

function endMatch(guildId) {
  guildMatchLocks.set(guildId, {
    inProgress: false,
    cooldownUntil: Date.now() + MATCH_COOLDOWN_MS,
  });
}

function cancelMatch(guildId) {
  const state = guildMatchLocks.get(guildId);
  if (state?.inProgress) guildMatchLocks.delete(guildId);
}

function matchCooldownReply(block) {
  return {
    content: matchCooldownLine({ ...block, cooldownSeconds: MATCH_COOLDOWN_MS / 1000 }),
    ephemeral: true,
  };
}

// ── Config ────────────────────────────────────────────────────────────────────
const MAX_HP               = 100;
const TIMEOUT_MINUTES      = 5;
const ROUND_DELAY_MS       = 1000;
const CHALLENGE_TIMEOUT_MS = 60000;
// After a match finishes, the whole server waits this long before another can start.
const MATCH_COOLDOWN_MS    = 90 * 1000;
// Safety valve: if a lock is left behind (error before expire/cleanup), drop it after this.
const BUSY_TTL_MS          = 8 * 60 * 1000;
// Fight flavor tuning (lower = less chatty)
const ANNOUNCER_EVERY_ROUNDS = 6;    // was 4
const AUDIENCE_CHANCE        = 0.10; // was 0.20
const META_CHANCE            = 0.02; // was 0.06
const POST_FIGHT_DECISION_MS = 10000;
// const AUDIT_USER_ID         = "323990280925872128";
// const auditMemberGuilds = new Set((process.env.AUDIT_MEMBER_GUILD_IDS || "").split(",").map(s => s.trim()).filter(Boolean));
// const auditExportsInProgress = new Set();

const { runFight } = createFightEngine({
  MAX_HP,
  TIMEOUT_MINUTES,
  ROUND_DELAY_MS,
  ANNOUNCER_EVERY_ROUNDS,
  AUDIENCE_CHANCE,
  META_CHANCE,
  POST_FIGHT_DECISION_MS,
});

function pickFrom(arr, ...args) {
  return arr[Math.floor(Math.random() * arr.length)](...args);
}

// ── Slash command definitions ─────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder()
    .setName("unfriendly-mma")
    .setDescription("Unfriendly MMA — mock 1v1 fights with real consequences 🥋")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("fight")
        .setDescription("Challenge someone to a 1v1 MMA fight")
        .addUserOption((opt) =>
          opt.setName("opponent").setDescription("The person you want to fight").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("stats")
        .setDescription("View fight stats for a user")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("The user to look up (defaults to you)").setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("leaderboard").setDescription("Show the server fight leaderboard")
    )
    .addSubcommand((sub) =>
      sub.setName("help").setDescription("How Unfriendly MMA works")
    ),
    // Audit temporarily disabled.
    // .addSubcommand((sub) =>
    //   sub.setName("audit").setDescription("Restricted operator view of servers this bot is in")
    // ),
].map((cmd) => cmd.toJSON());

// ── Register slash commands ───────────────────────────────────────────────────
async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
  try {
    console.log("🔄 Registering slash commands...");
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commands });
    console.log("✅ Slash commands registered globally.");
  } catch (err) {
    console.error("❌ Failed to register commands:", err);
  }
}

// ── Interaction handler ───────────────────────────────────────────────────────
client.on("interactionCreate", async (interaction) => {
  try {

  // ── Button: accept/decline challenge ─────────────────────────────────────
  if (interaction.isButton()) {
    const [action, challengerId, defenderId] = interaction.customId.split(":");

//     if (action === "audit_export") {
//       if (interaction.user.id !== AUDIT_USER_ID) {
//         return interaction.reply({ content: "This button isn't for you.", ephemeral: true });
//       }
//       const guild = client.guilds.cache.get(challengerId);
//       if (!guild) return interaction.reply({ content: "Server unavailable.", ephemeral: true });
//       if (auditExportsInProgress.size) return interaction.reply({ content: "An audit export is already running.", ephemeral: true });
//       auditExportsInProgress.add(guild.id);
//       try {
//         await interaction.deferReply({ ephemeral: true });
//         const workbook = new ExcelJS.Workbook();
//         const authorized = auditMemberGuilds.has(guild.id);
//         const sheet = workbook.addWorksheet(authorized ? "Members" : "Summary");
//         sheet.columns = [
//           { width: 26 }, { width: 34 }, { width: 34 },
//           { width: 14 }, { width: 18 }, { width: 10 },
//         ];
//         sheet.addRows([
//           ["Server", guild.name],
//           ["Server ID", String(guild.id)],
//           ["Members (reported)", guild.memberCount],
//           ["Generated", new Date().toISOString()],
//           ["Server owner ID", String(guild.ownerId)],
//         ]);
//         // Full rosters only for explicitly approved servers.
//         if (authorized) {
//           const members = await guild.members.fetch({ time: 120000 });
//           sheet.addRow(["Exported members", members.size]);
//           sheet.addRow([]);
//           const header = sheet.addRow(["Discord ID", "Username", "Display name", "Owner", "Administrator", "Bot"]);
//           header.font = { bold: true, color: { argb: "FFFFFFFF" } };
//           header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF5865F2" } };
//           const ordered = [...members.values()].sort((a, b) => {
//             const rank = m => m.id === guild.ownerId ? 0 : m.permissions.has(PermissionsBitField.Flags.Administrator) ? 1 : 2;
//             return rank(a) - rank(b) || a.displayName.localeCompare(b.displayName);
//           });
//           for (const member of ordered) {
//             const row = sheet.addRow([
//               String(member.id), member.user.username, member.displayName,
//               member.id === guild.ownerId ? "Yes" : "No",
//               member.permissions.has(PermissionsBitField.Flags.Administrator) ? "Yes" : "No",
//               member.user.bot ? "Yes" : "No",
//             ]);
//             row.getCell(1).numFmt = "@";
//           }
//           sheet.autoFilter = { from: { row: header.number, column: 1 }, to: { row: sheet.rowCount, column: 6 } };
//           sheet.views = [{ state: "frozen", ySplit: header.number }];
//         }
//         const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
//         return await interaction.editReply({
//           content: authorized ? "Authorized membership audit." : "Aggregate population audit.",
//           files: [new AttachmentBuilder(buffer, { name: `audit-${guild.id}.xlsx` })],
//         });
//       } finally {
//         auditExportsInProgress.delete(guild.id);
//       }
//     }

    if (action === "audit_export") {
      return interaction.reply({ content: "Audit functionality is currently disabled.", ephemeral: true });
    }

    if (!["mma_accept", "mma_decline"].includes(action)) return;

    if (interaction.user.id !== defenderId) {
      return interaction.reply({ content: "⚠️ This challenge isn't for you.", ephemeral: true });
    }

    // If this was a pending challenge, cancel its auto-expire timer
    const key = challengeKey(challengerId, defenderId);
    const pendingTimer = pendingChallenges.get(key);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingChallenges.delete(key);
    }

    if (action === "mma_decline") {
      const declineLine = pickFrom(DECLINE_LINES, challengerId, defenderId);
      try {
        await interaction.update({ content: declineLine, embeds: [], components: [] });
      } finally {
        removeFighters(challengerId, defenderId);
      }
      return;
    }

    if (action === "mma_accept") {
      // Lock synchronously before any await — parallel Accept handlers would otherwise both run runFight().
      if (activeFightSessions.has(key)) {
        return interaction.reply({
          content: "⚠️ That match already started — you only need to accept once.",
          ephemeral: true,
        });
      }

      const block = getMatchBlock(interaction.guildId);
      if (block) return interaction.reply(matchCooldownReply(block));

      activeFightSessions.add(key);
      beginMatch(interaction.guildId);
      let fightStarted = false;

      try {
        await interaction.update({
          content: `✅ <@${defenderId}> accepted the challenge! Let the fight begin! 💥`,
          embeds: [],
          components: [],
        });

        const challenger = await interaction.guild.members.fetch(challengerId);
        const defender   = await interaction.guild.members.fetch(defenderId);

        fightStarted = true;
        try {
          await runFight(interaction.channel, challenger, defender);
        } catch (err) {
          console.error("Fight error:", err);
          await interaction.channel.send("💥 Something went wrong mid-fight. The ref called it off.");
        }
      } finally {
        activeFightSessions.delete(key);
        removeFighters(challengerId, defenderId);
        if (fightStarted) endMatch(interaction.guildId);
        else cancelMatch(interaction.guildId);
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== "unfriendly-mma") return;

  const sub = interaction.options.getSubcommand();

//   // ── /unfriendly-mma audit ──────────────────────────────────────────────────
//   if (sub === "audit") {
//     if (interaction.user.id !== AUDIT_USER_ID) {
//       return interaction.reply({ content: "This command isn't for you.", ephemeral: true });
//     }

//     await interaction.deferReply({ ephemeral: true });

//     const guilds = [...client.guilds.cache.values()].sort((a, b) => b.memberCount - a.memberCount);
//     const embeds = [];

//     for (const cached of guilds) {
//       let guild = cached;
//       try {
//         guild = await client.guilds.fetch(cached.id, { withCounts: true, force: true });
//       } catch { /* cached guild is enough */ }

//       const members = guild.approximateMemberCount ?? guild.memberCount ?? cached.memberCount ?? "?";
//       const online = guild.approximatePresenceCount;
//       const me = guild.members?.me ?? cached.members?.me;
//       const canTimeout = !!me?.permissions?.has(PermissionsBitField.Flags.ModerateMembers);
//       const joined = guild.joinedTimestamp
//         ? new Date(guild.joinedTimestamp).toISOString().slice(0, 10)
//         : "unknown";

//       let link = "none";
//       if (guild.vanityURLCode) {
//         link = `https://discord.gg/${guild.vanityURLCode}`;
//       } else {
//         const channel = guild.channels.cache.find((ch) => {
//           if (!ch.isTextBased?.() || ch.isThread?.()) return false;
//           return ch.permissionsFor(me)?.has(PermissionsBitField.Flags.CreateInstantInvite);
//         });
//         if (!me) link = "bot member not cached";
//         else if (!channel) link = "no Create Invite permission";
//         else {
//           try {
//             const invite = await channel.createInvite({
//               maxAge: 60 * 60 * 24,
//               maxUses: 1,
//               unique: true,
//               reason: "Operator audit",
//             });
//             link = invite.url;
//           } catch {
//             link = "invite failed";
//           }
//         }
//       }

//       embeds.push(
//         new EmbedBuilder()
//           .setColor(0x5865f2)
//           .setTitle(guild.name)
//           .setDescription(
//             [
//               `**ID** \`${guild.id}\``,
//               `**Members** ${members}${online != null ? ` · **Online** ~${online}` : ""}`,
//               `**Bot joined** ${joined}`,
//               `**Timeouts** ${canTimeout ? "allowed (Moderate Members)" : "off"}`,
//               `**Link** ${link}`,
//             ].join("\n")
//           )
//       );
//     }

//     if (embeds.length === 0) {
//       return interaction.editReply({ content: "This bot isn't in any servers." });
//     }

//     const header = `**${embeds.length}** server${embeds.length === 1 ? "" : "s"}. Invites last 24 hours and work once, unless the server has a vanity link.`;
//     await interaction.editReply({ content: header });
//     for (let i = 0; i < embeds.length; i++) {
//       const guildId = guilds[i].id;
//       const row = new ActionRowBuilder().addComponents(
//         new ButtonBuilder()
//           .setCustomId(`audit_export:${guildId}`)
//           .setLabel(auditMemberGuilds.has(guildId) ? "Download Members (.xlsx)" : "Download Summary (.xlsx)")
//           .setStyle(ButtonStyle.Secondary)
//       );
//       await interaction.followUp({ embeds: [embeds[i]], components: [row], ephemeral: true });
//     }
//     return;
//   }

  if (sub === "audit") {
    return interaction.reply({ content: "Audit functionality is currently disabled.", ephemeral: true });
  }

  // ── /unfriendly-mma help ───────────────────────────────────────────────────
  if (sub === "help") {
    return interaction.reply({
      content:
        `## 🥋 Unfriendly MMA\n` +
        `Challenge a server member to a mock MMA fight. The loser *might* get timed out.\n\n` +
        `**Commands**\n` +
        `\`/unfriendly-mma fight @user\` — challenge someone\n` +
        `\`/unfriendly-mma stats [@user]\` — view fight stats\n` +
        `\`/unfriendly-mma leaderboard\` — server rankings\n` +
        `\`/unfriendly-mma help\` — show this message\n\n` +
        `**How it works**\n` +
        `> Both fighters start at **${MAX_HP} HP**. Rounds alternate attacks until someone hits 0.\n` +
        `> Moves deal random damage. There's a 15% miss chance per round.\n` +
        `> If the bot has **Moderate Members**, the winner can choose **Finish Them** to time out the loser for **${TIMEOUT_MINUTES} minutes**. Otherwise the match just ends.\n` +
        `> A server can only have one match at a time. After it finishes, the next one waits **${MATCH_COOLDOWN_MS / 1000} seconds**.\n\n` +
        `*Part of the **Friendly** bot suite.*`,
      ephemeral: true,
    });
  }

  // ── /unfriendly-mma stats ──────────────────────────────────────────────────
  if (sub === "stats") {
    const target     = interaction.options.getUser("user") ?? interaction.user;
    const stats      = loadStats();
    const userStats  = stats[target.id];

    if (!userStats || (userStats.wins === 0 && userStats.losses === 0)) {
      return interaction.reply({
        content: `📭 No fight history found for **${target.displayName ?? target.username}**.`,
        ephemeral: true,
      });
    }

    // Fetch current display name from Discord
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    const displayName = member?.displayName ?? target.username;

    const total  = userStats.wins + userStats.losses;
    const ratio  = userStats.losses === 0
      ? userStats.wins.toFixed(2)
      : (userStats.wins / userStats.losses).toFixed(2);
    const winPct = ((userStats.wins / total) * 100).toFixed(1);

    // Build monospace-aligned stat rows
    const statRows = [
      ["🏆", "Wins",            String(userStats.wins)],
      ["💀", "Losses",          String(userStats.losses)],
      ["📊", "W/L Ratio",       ratio],
      ["🥊", "Total Fights",    String(total)],
      ["📈", "Win Rate",        `${winPct}%`],
    ];
    const labelW = Math.max(...statRows.map(r => r[1].length));
    const valueW = Math.max(...statRows.map(r => r[2].length));
    const statLines = statRows.map(([icon, label, value]) =>
      `${icon} \`${label.padEnd(labelW)}\`  \`${value.padStart(valueW)}\``
    ).join("\n");

    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xcc0000)
          .setTitle(`🥋 ${displayName} — Fight Stats`)
          .setDescription(statLines),
      ],
    });
  }

// ── /unfriendly-mma leaderboard ───────────────────────────────────────────
if (sub === "leaderboard") {
  const stats = loadStats();

  // Load current server members so we can exclude users who left.
  // If this fails/times out on a big guild, fall back to cache instead
  // of blowing up the whole command.
  try {
    await interaction.guild.members.fetch();
  } catch (err) {
    console.error("Leaderboard: members.fetch() failed, using cache:", err);
  }

  const sortByRank = ([, a], [, b]) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    const ratioA = a.losses === 0 ? a.wins : a.wins / a.losses;
    const ratioB = b.losses === 0 ? b.wins : b.wins / b.losses;
    return ratioB - ratioA;
  };

  const top10 = Object.entries(stats)
    .filter(([id, u]) => u.wins + u.losses > 0 && interaction.guild.members.cache.has(id))
    .sort(sortByRank)
    .slice(0, 10);

  if (top10.length === 0) {
    return interaction.reply({ content: "📭 No fight stats for current server members.", ephemeral: true });
  }

  const MEDALS = ["🥇", "🥈", "🥉"];
  const MAX_NAME_LEN = 16;

  // Backticks break out of the code block, and CJK/emoji-heavy names render
  // wider on screen than .length suggests — sanitize + hard-cap for
  // predictable row widths.
  const sanitizeName = (name) => {
    const clean = name.replace(/`/g, "'");
    return clean.length > MAX_NAME_LEN ? clean.slice(0, MAX_NAME_LEN - 1) + "…" : clean;
  };

  const ranked = top10.map(([id, u], idx) => {
    const ratio  = u.losses === 0 ? u.wins.toFixed(2) : (u.wins / u.losses).toFixed(2);
    const member = interaction.guild.members.cache.get(id);
    const name   = sanitizeName(member?.displayName ?? "Unknown");
    return { rank: idx + 1, medal: MEDALS[idx] ?? null, name, wins: u.wins, losses: u.losses, ratio };
  });

  const nameW  = Math.max(4, ...ranked.map(r => r.name.length));
  const winsW  = Math.max(1, ...ranked.map(r => String(r.wins).length));
  const lossW  = Math.max(1, ...ranked.map(r => String(r.losses).length));
  const ratioW = Math.max(5, ...ranked.map(r => r.ratio.length));

  const header  = `${"#".padEnd(3)} ${"NAME".padEnd(nameW)}  ${"W".padStart(winsW)}  ${"L".padStart(lossW)}  ${"RATIO".padStart(ratioW)}`;
  const divider = "─".repeat(header.length);
  const tableRows = ranked.map((r) => {
    const rankLabel = `${r.rank}.`.padEnd(3);
    return `${rankLabel} ${r.name.padEnd(nameW)}  ${String(r.wins).padStart(winsW)}  ${String(r.losses).padStart(lossW)}  ${r.ratio.padStart(ratioW)}`;
  });

  const table = "```\n" + header + "\n" + divider + "\n" + tableRows.join("\n") + "\n```";

  // Medals live in a plain-text legend above the table now, not inside the
  // monospace block, so they can't throw off column alignment.
  const medalLegend = ranked.slice(0, 3).map(r => `${r.medal} ${r.name}`).join("   ");

  return interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(0xffd700)
        .setTitle("🏆 Unfriendly MMA — Leaderboard")
        .setDescription(`${medalLegend}\n${table}`),
    ],
  });
}

  // ── /unfriendly-mma fight @user ───────────────────────────────────────────
  if (sub === "fight") {
    const block = getMatchBlock(interaction.guildId);
    if (block) return interaction.reply(matchCooldownReply(block));

    await interaction.deferReply();

    const opponent     = interaction.options.getMember("opponent");
    const opponentUser = interaction.options.getUser("opponent");

    if (!opponent || !opponentUser) {
      return interaction.editReply({ content: "❌ Couldn't find that user in this server." });
    }
    if (opponentUser.id === interaction.user.id) {
      return interaction.editReply({ content: "❌ You can't fight yourself... or can you? (You can't.)" });
    }
    if (opponentUser.bot) {
      return interaction.editReply({ content: "❌ Bots don't fight. We are pacifists. 🕊️" });
    }
    if (opponent.communicationDisabledUntil && opponent.communicationDisabledUntil > new Date()) {
      return interaction.editReply({ content: `⚠️ <@${opponent.id}> is currently timed out. Let them serve their time first.` });
    }

    // Timeout permission is optional: if the server doesn't grant Moderate Members,
    // the bot will still run fights (and just won't apply timeouts).

    if (isFighting(interaction.user.id, opponent.id)) {
      const who = activeFighters.has(interaction.user.id) ? "You are" : `<@${opponent.id}> is`;
      return interaction.editReply({ content: `⚠️ ${who} already in a fight. Wait for it to finish.` });
    }

    addFighters(interaction.user.id, opponent.id);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`mma_accept:${interaction.user.id}:${opponent.id}`)
        .setLabel("Accept")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`mma_decline:${interaction.user.id}:${opponent.id}`)
        .setLabel("Decline")
        .setStyle(ButtonStyle.Danger)
    );

    const taunt = pickFrom(CHALLENGE_TAUNTS, interaction.user.id, opponent.id);
    const key = challengeKey(interaction.user.id, opponent.id);

    try {
      await interaction.editReply({
        content: `${taunt}\n\n<@${opponent.id}>, do you accept?`,
        components: [row],
      });
    } catch (err) {
      removeFighters(interaction.user.id, opponent.id);
      throw err;
    }

    // Auto-expire the challenge after 60s
    const timer = setTimeout(async () => {
      // Only expire if it's still pending (not accepted / declined)
      if (!pendingChallenges.has(key)) return;
      pendingChallenges.delete(key);
      removeFighters(interaction.user.id, opponent.id);
      try {
        await interaction.editReply({
          content: pickFrom(TIMEOUT_LINES, interaction.user.id, opponent.id),
          components: [],
        });
      } catch { /* message may already be gone */ }
    }, CHALLENGE_TIMEOUT_MS);
    pendingChallenges.set(key, timer);
  }
  } catch (err) {
    console.error("Unhandled interaction error:", err);
    console.error("  Command:", interaction.commandName ?? interaction.customId ?? "unknown");
    console.error("  User:   ", interaction.user?.tag ?? "unknown");
    console.error("  Guild:  ", interaction.guild?.name ?? "null — bot may not be properly installed");
    try {
      const channelHint =
        interaction.channelId
          ? `\n\n**Channel**: <#${interaction.channelId}>`
          : "";

      // Common Discord permission errors:
      // 50001 = Missing Access (can't view channel / access resource)
      // 50013 = Missing Permissions (can see it, but can't do an action like send embeds)
      const code = err?.code;
      const isMissingAccess = code === 50001;
      const isMissingPerms  = code === 50013;

      const msg = (isMissingAccess || isMissingPerms)
        ? (
          `🚫 I can't do that here due to missing permissions.${channelHint}\n\n` +
          `Ask a server admin to grant me **View Channel**, **Send Messages**, and **Embed Links** in that channel.` +
          (isMissingAccess ? `\n\n(Discord error: **Missing Access**)` : `\n\n(Discord error: **Missing Permissions**)`)
        )
        : "💥 Something went wrong. If this keeps happening, let a server admin know.";

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: msg });
      } else {
        await interaction.reply({ content: msg, ephemeral: true });
      }
    } catch { /* interaction may have already expired */ }
  }
});

// ── Ready ─────────────────────────────────────────────────────────────────────
client.once("ready", async () => {
  console.log(`✅ ${client.user.tag} is online.`);
  client.user.setActivity("Unfriendly MMA", { type: ActivityType.Playing });
  await registerCommands();
});

client.login(process.env.DISCORD_TOKEN);
