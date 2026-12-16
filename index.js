import http from 'http';
import dns from 'dns';
import fs from 'fs';
import 'dotenv/config';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

const { Client, GatewayIntentBits, Events, Options, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = await import('discord.js');
const { Agent } = await import('undici');
const { Connectors, Constants } = await import('shoukaku');
const { Kazagumo } = await import('kazagumo');
const { default: Groq } = await import('groq-sdk');
const { askGemini, askGeminiAndSpeak } = await import('./gemini-tts.js');

const CONFIG_PATH = './config.json';
let botConfig = {
  readVoice: false,
  allowedUsers: [],
};

try {
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    botConfig = {
      readVoice: !!parsed.readVoice,
      allowedUsers: Array.isArray(parsed.allowedUsers) ? parsed.allowedUsers : [],
    };
  } else {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(botConfig, null, 2));
  }
} catch {}

if (process.env.ALLOWED_USERS && process.env.ALLOWED_USERS.trim()) {
  botConfig.allowedUsers = process.env.ALLOWED_USERS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(botConfig, null, 2));
  } catch {}
}

let loginError = null;
let lastDebug = 'none';
let loginResolved = false;
let lastInteraction = 'none';
let lastInteractionError = 'none';
const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    const tokenInfo = process.env.DISCORD_TOKEN ? `${process.env.DISCORD_TOKEN.slice(0, 6)}...${process.env.DISCORD_TOKEN.slice(-4)} (len:${process.env.DISCORD_TOKEN.length})` : 'MISSING';
    const shardStatus = client.ws.shards.first()?.status ?? 'no-shard';
    const connectedNodes = typeof kazagumo !== 'undefined'
      ? [...kazagumo.shoukaku.nodes.values()]
          .filter((n) => n.state === Constants.State.CONNECTED)
          .map((n) => `${n.name}(${n.stats?.playingPlayers ?? '?'})`)
          .join(', ') || 'none'
      : 'init';
    const botStatus = client.isReady()
      ? `Bot is running! [Node ${process.version}] Discord: ONLINE (${client.user?.tag || ''}) - Guilds: ${client.guilds.cache.size} | Nodes: ${connectedNodes} | Last: ${lastInteraction} | Err: ${lastInteractionError} | Debug: ${lastDebug}`
      : `Bot is running! [Node ${process.version}] Discord: OFFLINE (ws: ${client.ws.status}, shard: ${shardStatus}, loginResolved: ${loginResolved}, error: ${loginError || 'none'}, token: ${tokenInfo}, debug: ${lastDebug}) | Nodes: ${connectedNodes} | Last: ${lastInteraction} | Err: ${lastInteractionError}`;
    res.end(botStatus);
  } else {
    res.writeHead(405);
    res.end();
  }
});

server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

if (global.gc) {
  setInterval(() => {
    try { global.gc(); } catch {}
  }, 30000).unref();
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
  rest: {
    agent: new Agent({ connect: { family: 4 } }),
    timeout: 15000,
    retries: 2,
  },
  makeCache: Options.cacheWithLimits({
    MessageManager: 0,
    PresenceManager: 0,
    UserManager: 0,
    ReactionManager: 0,
    ThreadManager: 0,
    StageInstanceManager: 0,
    GuildScheduledEventManager: 0,
    AutoModerationRuleManager: 0,
  }),
});

const originalRestGet = client.rest.get.bind(client.rest);
client.rest.get = async (route, options) => {
  if (typeof route === 'string' && route.includes('/gateway/bot')) {
    return {
      url: 'wss://gateway.discord.gg',
      shards: 1,
      session_start_limit: {
        total: 1000,
        remaining: 999,
        reset_after: 86400000,
        max_concurrency: 1,
      },
    };
  }
  return originalRestGet(route, options);
};

const Nodes = [
  {
    name: 'serenetia-v4',
    url: 'lavalinkv4.serenetia.com:443',
    auth: 'https://seretia.link/discord',
    secure: true,
  },
  {
    name: 'vinster-v4',
    url: 'freelavalinkvinster.in:443',
    auth: 'youshallnotpass',
    secure: true,
  },
  {
    name: 'millohost-v4',
    url: 'lava-v4.millohost.my.id:443',
    auth: 'https://discord.gg/mjS5J2K3ep',
    secure: true,
  },
];

const NODE_META = {
  'serenetia-v4': { capabilities: new Set(['youtube_music', 'youtube', 'spotify', 'soundcloud', 'http']), bias: 0 },
  'vinster-v4': { capabilities: new Set(['youtube_music', 'youtube', 'spotify', 'http']), bias: 15 },
  'millohost-v4': { capabilities: new Set(['youtube_music', 'youtube', 'spotify', 'soundcloud', 'http']), bias: 2000 },
};

const nodeCooldowns = new Map();
const guildFailoverLocks = new Set();

/**
 * Score a connected Lavalink node by live load, CPU, dropped frames, cooldown, and tier bias (lower is smoother).
 */
function scoreNode(node) {
  const meta = NODE_META[node.name] || { bias: 100 };
  const stats = node.stats || {};
  const playing = stats.playingPlayers || 0;
  const lavaLoad = stats.cpu?.lavalinkLoad || 0;
  const sysLoad = stats.cpu?.systemLoad || 0;
  const deficit = stats.frameStats?.deficit || 0;
  const nulled = stats.frameStats?.nulled || 0;
  const cooldownPenalty = (nodeCooldowns.get(node.name) || 0) > Date.now() ? 5000 : 0;
  return playing * 3 + lavaLoad * 500 + sysLoad * 100 + deficit * 50 + nulled * 25 + cooldownPenalty + meta.bias;
}

/**
 * Return connected Lavalink nodes sorted from lowest load/jitter to highest.
 */
function getRankedNodes(capability = null, excludeNames = []) {
  const exclude = new Set(excludeNames);
  const connected = [...kazagumo.shoukaku.nodes.values()].filter(
    (node) => node.state === Constants.State.CONNECTED && !exclude.has(node.name)
  );
  const filtered = capability
    ? connected.filter((node) => NODE_META[node.name]?.capabilities.has(capability))
    : connected;
  const pool = filtered.length ? filtered : connected;
  return pool.sort((a, b) => scoreNode(a) - scoreNode(b));
}

const kazagumo = new Kazagumo(
  {
    defaultSearchEngine: 'youtube',
    send: (guildId, payload) => {
      const guild = client.guilds.cache.get(guildId);
      if (guild) guild.shard.send(payload);
    },
  },
  new Connectors.DiscordJS(client),
  Nodes,
  {
    nodeResolver: (nodes) =>
      getRankedNodes('youtube')[0] || [...nodes.values()].find((n) => n.state === Constants.State.CONNECTED),
    moveOnDisconnect: true,
    resume: false,
    reconnectTries: 8,
    reconnectInterval: 10,
    restTimeout: 12000,
  }
);

kazagumo.shoukaku.on('ready', (name) => {
  console.log(`Lavalink Node [${name}] đã sẵn sàng.`);
});

kazagumo.shoukaku.on('error', (name, error) => {
  console.error(`Lỗi Lavalink Node [${name}]:`, error.message);
});

const AUTOPLAY_POOL = [
  'nhạc trẻ Việt Nam hay nhất official audio',
  'V-Pop ballad chill official audio',
  'nhạc indie Việt Nam chill',
  'rap Việt chill hay nhất',
  'US UK pop hits official audio',
  'lofi chill beats study music',
  'nhạc acoustic Việt Nam nhẹ nhàng',
];

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const autoDubCache = new Map();

async function hasYouTubeAutoDub(videoId) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId || '')) return false;
  if (autoDubCache.has(videoId)) return autoDubCache.get(videoId);

  const tStart = Date.now();
  let isDubbed = false;
  let fetchedOk = false;
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+667; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg',
      },
      signal: AbortSignal.timeout(5500),
    });
    if (res.ok) {
      fetchedOk = true;
      const html = await res.text();
      const streamDub = html.includes('"isAutoDubbed":true');
      const panelDub =
        html.includes('Audio tracks for some languages were automatically generated') ||
        html.includes('"bodyHeader":{"content":"Auto-dubbed"}') ||
        html.includes('"bodyHeader":{"content":"Lồng tiếng tự động"}');
      isDubbed = streamDub || panelDub;
      console.log(`[AutoDub] ${videoId}: dubbed=${isDubbed} (stream=${streamDub}, panel=${panelDub}, len=${html.length}, ${Date.now() - tStart}ms)`);
    } else {
      console.warn(`[AutoDub] ${videoId}: HTTP ${res.status} (${Date.now() - tStart}ms)`);
    }
  } catch (err) {
    console.warn(`[AutoDub] ${videoId}: fetch error (${err.message}, ${Date.now() - tStart}ms)`);
  }

  if (fetchedOk) {
    if (autoDubCache.size >= 200) {
      const oldest = autoDubCache.keys().next().value;
      autoDubCache.delete(oldest);
    }
    autoDubCache.set(videoId, isDubbed);
  }
  return isDubbed;
}

async function pickBestTrack(tracks, query) {
  if (!tracks || !tracks.length) return { track: null, autoDubWarning: false };

  let ordered = [...tracks];
  if (VI_DIACRITIC_RE.test(query || '')) {
    const withVi = ordered.filter((t) => VI_DIACRITIC_RE.test(t.title || ''));
    const withoutVi = ordered.filter((t) => !VI_DIACRITIC_RE.test(t.title || ''));
    ordered = [...withVi, ...withoutVi];
  }

  const limit = Math.min(10, ordered.length);
  for (let i = 0; i < limit; i++) {
    const t = ordered[i];
    const dubbed = await hasYouTubeAutoDub(t.identifier);
    if (!dubbed) {
      return { track: t, autoDubWarning: false };
    }
  }

  return { track: ordered[0], autoDubWarning: true };
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function buildMusicControls(player) {
  const isPaused = !!player?.paused;
  const isTrackLoop = player?.loop === 'track';
  const autoplayMode = player?.data?.get('autoplayMode') || 'off';

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_seek_back')
      .setLabel('-15s')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('⏪'),
    new ButtonBuilder()
      .setCustomId('music_pause')
      .setLabel(isPaused ? 'Tiếp tục' : 'Tạm dừng')
      .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Primary)
      .setEmoji(isPaused ? '▶️' : '⏸️'),
    new ButtonBuilder()
      .setCustomId('music_seek_fwd')
      .setLabel('+15s')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('⏩'),
    new ButtonBuilder()
      .setCustomId('music_skip')
      .setLabel('Qua bài')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('⏭️'),
    new ButtonBuilder()
      .setCustomId('music_loop')
      .setLabel(isTrackLoop ? 'Lặp bài: Bật' : 'Lặp: Tắt')
      .setStyle(isTrackLoop ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setEmoji(isTrackLoop ? '🔂' : '🔁')
  );

  let autoplayLabel = 'Tự phát: Tắt';
  let autoplayStyle = ButtonStyle.Secondary;
  let autoplayEmoji = '📻';
  if (autoplayMode === 'similar') {
    autoplayLabel = 'Tự phát: Tương tự';
    autoplayStyle = ButtonStyle.Success;
  } else if (autoplayMode === 'random') {
    autoplayLabel = 'Tự phát: Ngẫu nhiên';
    autoplayStyle = ButtonStyle.Primary;
    autoplayEmoji = '🎲';
  }

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_autoplay')
      .setLabel(autoplayLabel)
      .setStyle(autoplayStyle)
      .setEmoji(autoplayEmoji),
    new ButtonBuilder()
      .setCustomId('clear_queue')
      .setLabel('Xóa hàng đợi')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🗑️'),
    new ButtonBuilder()
      .setCustomId('music_stop')
      .setLabel('Dừng & Thoát')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('⏹️')
  );

  return [row1, row2];
}

function recordPlayedTrack(player, track) {
  if (!player || !track || player.data.get('isTTS')) return;
  let history = player.data.get('playedHistory');
  if (!(history instanceof Set)) {
    history = new Set();
    player.data.set('playedHistory', history);
  }
  if (track.identifier) history.add(track.identifier);
  if (track.title) history.add(track.title.trim().toLowerCase());
  while (history.size > 80) {
    const oldest = history.values().next().value;
    history.delete(oldest);
  }
  player.data.set('lastMusicTrack', {
    identifier: track.identifier,
    title: track.title,
    author: track.author,
    uri: track.uri,
    requester: track.requester,
  });
}

async function findAutoplayTrack(player, mode) {
  const history = player.data.get('playedHistory') instanceof Set ? player.data.get('playedHistory') : new Set();
  const lastTrack = player.data.get('lastMusicTrack');
  const nodeName = player.shoukaku?.node?.name || getRankedNodes('youtube')[0]?.name;
  if (!nodeName) return null;

  const pickUnplayed = async (tracks = []) => {
    const candidates = tracks.filter((t) => {
      if (!t || t.isStream) return false;
      if (t.length && (t.length < 45000 || t.length > 720000)) return false;
      const normTitle = (t.title || '').trim().toLowerCase();
      return !history.has(t.identifier) && (!normTitle || !history.has(normTitle));
    });
    if (!candidates.length) return null;
    let pool = candidates;
    if (lastTrack?.title && VI_DIACRITIC_RE.test(lastTrack.title)) {
      const viCandidates = candidates.filter((t) => VI_DIACRITIC_RE.test(t.title || ''));
      if (viCandidates.length) pool = viCandidates;
    }
    const checkList = pool.slice(0, Math.min(5, pool.length));
    const cleanPool = [];
    for (const candidate of checkList) {
      if (!(await hasYouTubeAutoDub(candidate.identifier))) {
        cleanPool.push(candidate);
      }
    }
    const finalPool = cleanPool.length ? cleanPool : checkList;
    return finalPool[Math.floor(Math.random() * finalPool.length)];
  };

  if (mode === 'similar' && lastTrack) {
    if (/^[a-zA-Z0-9_-]{11}$/.test(lastTrack.identifier || '')) {
      const mixUrl = `https://www.youtube.com/watch?v=${lastTrack.identifier}&list=RD${lastTrack.identifier}`;
      const mixRes = await Promise.race([
        kazagumo.search(mixUrl, { requester: lastTrack.requester, nodeName }).catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      const picked = await pickUnplayed(mixRes?.tracks);
      if (picked) {
        return { track: picked, reason: 'Gợi ý tương tự (YouTube Mix)' };
      }
    }

    if (lastTrack.author && !/unknown/i.test(lastTrack.author)) {
      const artistRes = await kazagumo
        .search(lastTrack.author, { requester: lastTrack.requester, engine: 'youtube', nodeName })
        .catch(() => null);
      const picked = await pickUnplayed(artistRes?.tracks);
      if (picked) {
        return { track: picked, reason: `Cùng nghệ sĩ (${lastTrack.author})` };
      }
    }
  }

  const shuffled = [...AUTOPLAY_POOL].sort(() => Math.random() - 0.5).slice(0, 2);
  for (const query of shuffled) {
    const res = await kazagumo
      .search(query, { requester: lastTrack?.requester, engine: 'youtube', nodeName })
      .catch(() => null);
    const picked = await pickUnplayed(res?.tracks);
    if (picked) {
      return { track: picked, reason: mode === 'similar' ? 'Gợi ý mở rộng' : 'Khám phá ngẫu nhiên' };
    }
  }

  return null;
}

async function failoverPlayerTrack(player, reasonLabel) {
  if (!player || guildFailoverLocks.has(player.guildId)) return;
  const track = player.queue.current || player.getPrevious(false) || player.data.get('lastMusicTrack');
  if (!track) return;

  const trackKey = track.uri || track.title || 'unknown';
  if (player.data.get('failoverRetried') === trackKey) return;

  const failedNodeName = player.shoukaku?.node?.name;
  const nextNode = getRankedNodes('youtube', failedNodeName ? [failedNodeName] : [])[0];
  if (!nextNode) return;

  const { guildId, voiceId, textId, loop } = player;
  if (!voiceId) return;

  const autoplayMode = player.data.get('autoplayMode') || 'off';
  const playedHistory = player.data.get('playedHistory');
  const lastMusicTrack = player.data.get('lastMusicTrack');
  const remainingQueue = [...player.queue];

  guildFailoverLocks.add(guildId);
  try {
    if (player.state !== 2 && player.state !== 3) {
      await player.destroy().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 350));

    const newPlayer = await kazagumo.createPlayer({
      guildId,
      textId,
      voiceId,
      deaf: true,
      volume: 100,
      nodeName: nextNode.name,
    });
    newPlayer.data.set('failoverRetried', trackKey);
    if (loop && loop !== 'none') newPlayer.setLoop(loop);
    newPlayer.data.set('autoplayMode', autoplayMode);
    if (playedHistory instanceof Set) newPlayer.data.set('playedHistory', playedHistory);
    if (lastMusicTrack) newPlayer.data.set('lastMusicTrack', lastMusicTrack);

    let res = track.uri
      ? await kazagumo.search(track.uri, { requester: track.requester, nodeName: nextNode.name }).catch(() => null)
      : null;
    if (!res?.tracks?.length && track.title) {
      res = await kazagumo
        .search(track.title, { requester: track.requester, engine: 'youtube', nodeName: nextNode.name })
        .catch(() => null);
    }

    if (!res?.tracks?.length) return;
    newPlayer.queue.add(res.tracks[0]);

    for (const queued of remainingQueue) {
      const qRes = queued.uri
        ? await kazagumo.search(queued.uri, { requester: queued.requester, nodeName: nextNode.name }).catch(() => null)
        : null;
      if (qRes?.tracks?.length) {
        newPlayer.queue.add(qRes.tracks[0]);
      } else if (queued.title) {
        const fallbackRes = await kazagumo
          .search(queued.title, { requester: queued.requester, engine: 'youtube', nodeName: nextNode.name })
          .catch(() => null);
        if (fallbackRes?.tracks?.length) newPlayer.queue.add(fallbackRes.tracks[0]);
      }
    }

    newPlayer.suppressFirst = true;
    await newPlayer.play();

    const channel = client.channels.cache.get(textId);
    if (channel) {
      channel
        .send(`🔄 Node **${failedNodeName}** gặp sự cố (${reasonLabel}), đã tự động chuyển sang node mượt hơn (**${nextNode.name}**) để phát tiếp!`)
        .catch(() => {});
    }
  } catch (err) {
    console.error('Lỗi auto-failover:', err.message);
  } finally {
    guildFailoverLocks.delete(guildId);
  }
}

kazagumo.on('playerException', (player, data) => {
  const failedNode = player.shoukaku?.node?.name;
  console.error(`Lavalink playerException [${failedNode}]:`, data?.exception?.message || data);
  if (failedNode) {
    nodeCooldowns.set(failedNode, Date.now() + 15 * 60 * 1000);
  }
  player.data.set('failoverInProgress', true);
  failoverPlayerTrack(player, data?.exception?.message || 'Track exception');
});

kazagumo.on('playerStuck', (player, data) => {
  const failedNode = player.shoukaku?.node?.name;
  console.warn(`Lavalink playerStuck [${failedNode}]: threshold ${data?.thresholdMs}ms`);
  if (failedNode) {
    nodeCooldowns.set(failedNode, Date.now() + 15 * 60 * 1000);
  }
  player.data.set('failoverInProgress', true);
  failoverPlayerTrack(player, `Track stuck ${data?.thresholdMs || ''}ms`);
});

kazagumo.on('playerEmpty', async (player) => {
  if (player.data.get('failoverInProgress') || guildFailoverLocks.has(player.guildId)) return;
  if (player.data.get('handlingEmpty')) return;
  player.data.set('handlingEmpty', true);

  try {
    const autoplayMode = player.data.get('autoplayMode') || 'off';
    if (!player.data.get('isTTS') && (autoplayMode === 'similar' || autoplayMode === 'random')) {
      const picked = await findAutoplayTrack(player, autoplayMode);
      if (picked?.track && player.state !== 2 && player.state !== 3 && player.voiceId && player.queue.length === 0) {
        player.queue.add(picked.track);
        player.data.set('autoplayAnnouncement', picked.reason);
        await player.play();
        return;
      }
    }
  } catch (err) {
    console.error('Lỗi Autoplay:', err.message);
  } finally {
    player.data.set('handlingEmpty', false);
  }

  setTimeout(() => {
    if (player.data.get('failoverInProgress') || guildFailoverLocks.has(player.guildId)) return;
    if (!player.playing && !player.paused && !player.queue.current && !player.queue.length && player.state !== 2 && player.state !== 3) {
      player.destroy().catch(() => {});
    }
  }, 2500);
});

kazagumo.on('playerStart', (player, track) => {
  recordPlayedTrack(player, track);
  if (player.suppressFirst) {
    player.suppressFirst = false;
    player.data.set('lastAnnouncedTrackId', track.identifier);
    return;
  }
  if (player.loop === 'track' && player.data.get('lastAnnouncedTrackId') === track.identifier) {
    return;
  }
  player.data.set('lastAnnouncedTrackId', track.identifier);

  const autoplayReason = player.data.get('autoplayAnnouncement');
  if (autoplayReason) player.data.delete('autoplayAnnouncement');

  const channel = client.channels.cache.get(player.textId);
  if (channel) {
    const activeNodeLabel = player.shoukaku?.node?.name || 'auto';
    const header = autoplayReason
      ? `📻 **Tự động phát tiếp (${autoplayReason}):**`
      : '▶️ **Đang phát tiếp theo:**';
    channel.send({
      content: `${header} [${track.title}](${track.uri}) \`[${formatDuration(track.length)}]\`\n📋 Còn lại: **${player.queue.length} bài** trong hàng đợi | 🖥️ Node: **${activeNodeLabel}**`,
      components: buildMusicControls(player),
    }).catch(() => {});
  }
});

const emptyVoiceTimeouts = new Map();

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guildId = oldState.guild.id;
  const player = kazagumo.players.get(guildId);
  if (!player || !player.voiceId) return;

  if (oldState.channelId === player.voiceId && newState.channelId !== player.voiceId) {
    const channel = oldState.guild.channels.cache.get(player.voiceId);
    if (!channel) return;
    const humanCount = channel.members?.filter((m) => !m.user.bot).size ?? 0;
    if (humanCount === 0) {
      if (!emptyVoiceTimeouts.has(guildId)) {
        const timer = setTimeout(() => {
          emptyVoiceTimeouts.delete(guildId);
          const p = kazagumo.players.get(guildId);
          if (!p || !p.voiceId) return;
          const ch = oldState.guild.channels.cache.get(p.voiceId);
          if (!ch || (ch.members?.filter((m) => !m.user.bot).size ?? 0) === 0) {
            p.destroy();
          }
        }, 30000);
        emptyVoiceTimeouts.set(guildId, timer);
      }
    }
  } else if (newState.channelId === player.voiceId && !newState.member?.user.bot) {
    if (emptyVoiceTimeouts.has(guildId)) {
      clearTimeout(emptyVoiceTimeouts.get(guildId));
      emptyVoiceTimeouts.delete(guildId);
    }
  }
});

function splitMessage(text, maxLength = 1900) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }
    let sliceIdx = remaining.lastIndexOf('\n', maxLength);
    if (sliceIdx <= 0) {
      sliceIdx = remaining.lastIndexOf(' ', maxLength);
    }
    if (sliceIdx <= 0) {
      sliceIdx = maxLength;
    }
    chunks.push(remaining.slice(0, sliceIdx).trim());
    remaining = remaining.slice(sliceIdx).trim();
  }
  return chunks;
}

async function sendLongReply(interaction, header, text) {
  const fullText = `${header}\n\n${text}`;
  const chunks = splitMessage(fullText, 1900);
  await interaction.editReply(chunks[0]);
  for (let i = 1; i < chunks.length; i++) {
    await interaction.followUp(chunks[i]);
  }
}

function cleanTextForTTS(text, maxLen = 180) {
  const clean = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_#~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = clean.match(/[^.!?]+[.!?]*/g) || [clean];
  let cur = '';
  for (const s of sentences) {
    const candidate = cur ? `${cur} ${s.trim()}` : s.trim();
    if (candidate.length <= maxLen) {
      cur = candidate;
    } else {
      break;
    }
  }
  return cur || clean.slice(0, maxLen);
}

async function getTTSAudioUrl(text) {
  try {
    const postRes = await fetch('https://api.soundoftext.com/sounds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engine: 'Google',
        data: { text: text.slice(0, 200), voice: 'vi-VN' }
      })
    });
    const postData = await postRes.json();
    if (!postData.id) return null;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const getRes = await fetch(`https://api.soundoftext.com/sounds/${postData.id}`);
      const getData = await getRes.json();
      if (getData.status === 'Done') return getData.location;
      if (getData.status === 'Error') return null;
    }
  } catch {}
  return null;
}

async function playTTS(guildId, voiceChannelId, textChannelId, text, audioUrl = null) {
  try {
    let mp3Url = audioUrl;
    if (!mp3Url) {
      const cleanSnippet = cleanTextForTTS(text, 180);
      if (!cleanSnippet) return;
      mp3Url = await getTTSAudioUrl(cleanSnippet);
    }
    if (!mp3Url) return;

    let player = kazagumo.players.get(guildId);
    const nodeName = player?.shoukaku?.node?.name || getRankedNodes('http')[0]?.name;
    if (!nodeName) return;

    if (!player) {
      player = await kazagumo.createPlayer({
        guildId,
        textId: textChannelId,
        voiceId: voiceChannelId,
        deaf: true,
        volume: 100,
        nodeName,
      });
    }

    const res = await kazagumo.search(mp3Url, { nodeName });
    if (!res || !res.tracks.length) return;

    player.data.set('isTTS', true);
    player.queue.clear();
    player.queue.add(res.tracks[0]);
    player.suppressFirst = true;

    if (player.playing) {
      await player.skip();
    } else if (!player.paused) {
      await player.play();
    }
  } catch (err) {
    console.error('Lỗi khi phát voice TTS:', err.message);
  }
}

function isOwner(user) {
  const ownerId = '902067412516610099';
  return user.id === ownerId || user.id === client.application?.owner?.id;
}

function isUserAllowed(user) {
  if (isOwner(user)) return true;
  if (botConfig.allowedUsers.length === 0) return true;
  return botConfig.allowedUsers.includes(user.id);
}

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Bot đã kết nối thành công: ${readyClient.user.tag}`);
  try {
    await client.application.fetch();
  } catch {}
  readyClient.user.setPresence({
    status: 'online',
    activities: [{ name: '/ask | /stop | /config', type: 0 }],
  });
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton()) {
    const musicButtons = new Set([
      'music_pause',
      'music_skip',
      'music_seek_back',
      'music_seek_fwd',
      'music_loop',
      'music_autoplay',
      'clear_queue',
      'music_stop',
    ]);
    if (!musicButtons.has(interaction.customId)) return;

    if (!isUserAllowed(interaction.user)) {
      await interaction.reply({ content: '❌ Bạn không có quyền sử dụng hoặc điều khiển bot này.', flags: MessageFlags.Ephemeral });
      return;
    }

    const player = kazagumo.players.get(interaction.guildId);
    if (!player) {
      await interaction.reply({ content: 'ℹ️ Hiện tại bot không phát nhạc trong server này.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (!isOwner(interaction.user) && player.voiceId && interaction.member?.voice?.channelId !== player.voiceId) {
      await interaction.reply({ content: '❌ Bạn phải ở cùng kênh thoại với bot để điều khiển nhạc.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.customId === 'music_stop') {
      player.destroy();
      await interaction.reply(`⏹️ <@${interaction.user.id}> đã dừng phát, xóa sạch hàng đợi và rời khỏi kênh thoại.`);
      return;
    }

    if (interaction.customId === 'clear_queue') {
      if (player.queue.length === 0) {
        await interaction.reply({ content: 'ℹ️ Hàng đợi hiện đang trống.', flags: MessageFlags.Ephemeral });
        return;
      }
      const count = player.queue.length;
      player.queue.clear();
      await interaction.reply(`🗑️ <@${interaction.user.id}> đã xóa sạch **${count} bài** trong hàng đợi. (Bài đang phát vẫn tiếp tục)`);
      return;
    }

    if (!player.queue.current) {
      await interaction.reply({ content: 'ℹ️ Hiện không có bài hát nào đang phát.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.customId === 'music_pause') {
      const nextPaused = !player.paused;
      player.pause(nextPaused);
      await interaction.update({ components: buildMusicControls(player) });
      await interaction.followUp({
        content: nextPaused
          ? '⏸️ Đã **tạm dừng** phát nhạc (bot vẫn giữ kết nối trong kênh thoại).'
          : '▶️ Đã **tiếp tục** phát nhạc!',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === 'music_seek_back' || interaction.customId === 'music_seek_fwd') {
      const current = player.queue.current;
      if (!current.isSeekable) {
        await interaction.reply({ content: '⚠️ Bài/luồng âm thanh này không hỗ trợ tua.', flags: MessageFlags.Ephemeral });
        return;
      }
      const delta = interaction.customId === 'music_seek_fwd' ? 15000 : -15000;
      const duration = current.length || 0;
      const currentPos = player.position || 0;
      const targetMs = duration > 0
        ? Math.max(0, Math.min(currentPos + delta, Math.max(0, duration - 1000)))
        : Math.max(0, currentPos + delta);
      await player.seek(targetMs);
      await interaction.reply({
        content: `${delta > 0 ? '⏩ Đã tua tới 15s' : '⏪ Đã tua lùi 15s'} → **${formatDuration(targetMs)} / ${formatDuration(duration)}**`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === 'music_skip') {
      const skippedTitle = player.queue.current?.title || 'bài hiện tại';
      const hasNext = player.queue.length > 0;
      const autoplayOn = (player.data.get('autoplayMode') || 'off') !== 'off';
      if (player.loop === 'track') {
        player.setLoop('none');
      }
      if (player.paused) {
        player.pause(false);
      }
      player.skip();
      await interaction.update({ components: buildMusicControls(player) });
      await interaction.followUp({
        content: hasNext || autoplayOn
          ? `⏭️ <@${interaction.user.id}> đã chuyển qua bài tiếp theo (bỏ qua *${skippedTitle}*).`
          : `⏭️ <@${interaction.user.id}> đã bỏ qua *${skippedTitle}*. Hàng đợi hiện đã hết.`,
      });
      return;
    }

    if (interaction.customId === 'music_loop') {
      const nextLoop = player.loop === 'track' ? 'none' : 'track';
      player.setLoop(nextLoop);
      await interaction.update({ components: buildMusicControls(player) });
      await interaction.followUp({
        content: nextLoop === 'track'
          ? '🔂 Đã **BẬT** phát lại bài hiện tại liên tục đến khi dừng hoặc bấm chuyển bài.'
          : '🔁 Đã **TẮT** chế độ lặp lại bài.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === 'music_autoplay') {
      const curMode = player.data.get('autoplayMode') || 'off';
      const nextMode = curMode === 'off' ? 'similar' : curMode === 'similar' ? 'random' : 'off';
      player.data.set('autoplayMode', nextMode);
      await interaction.update({ components: buildMusicControls(player) });
      const msgMap = {
        similar: '📻 Đã bật **Tự phát: Tương tự** — khi hết hàng đợi, bot sẽ tự chọn bài cùng gu/nghệ sĩ để phát tiếp.',
        random: '🎲 Đã bật **Tự phát: Ngẫu nhiên** — khi hết hàng đợi, bot sẽ tự chọn ngẫu nhiên bài mới từ nhiều thể loại.',
        off: '📻 Đã **TẮT** chế độ tự phát bài tiếp theo.',
      };
      await interaction.followUp({ content: msgMap[nextMode], flags: MessageFlags.Ephemeral });
      return;
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  const { commandName } = interaction;
  if (!['ask', 'stop', 'config'].includes(commandName)) return;

  const t0 = Date.now();
  try {
    await interaction.deferReply({ flags: commandName === 'config' ? MessageFlags.Ephemeral : undefined });
    lastInteraction = `${new Date().toLocaleTimeString('vi-VN')} - deferReply OK in ${Date.now() - t0}ms (${commandName})`;
    console.log(lastInteraction);
  } catch (err) {
    const timeRemaining = err.timeToReset ? `${(err.timeToReset / 1000).toFixed(0)}s (${(err.timeToReset / 60000).toFixed(1)}p)` : (err.message || err.name || 'Unknown');
    lastInteractionError = `${new Date().toLocaleTimeString('vi-VN')} - deferReply ERR in ${Date.now() - t0}ms: ${timeRemaining}`;
    console.error(lastInteractionError);
    return;
  }

  if (commandName === 'config') {
    if (!isOwner(interaction.user)) {
      await interaction.editReply('❌ Bạn không có quyền truy cập mục cấu hình này. Chỉ chủ bot mới có thể chỉnh sửa.');
      return;
    }

    const sub = interaction.options.getSubcommand();
    if (sub === 'status') {
      const voiceStatus = botConfig.readVoice ? '🟢 BẬT' : '🔴 TẮT';
      const usersList = botConfig.allowedUsers.length ? botConfig.allowedUsers.map((id) => `<@${id}>`).join(', ') : 'Tất cả mọi người';
      await interaction.editReply(
        `⚙️ **Cài đặt hệ thống Bot:**\n\n🔊 **Đọc Voice khi tra cứu:** ${voiceStatus}\n👥 **Người dùng được phép dùng bot:** ${usersList}`
      );
      return;
    }

    if (sub === 'voice') {
      const enabled = interaction.options.getBoolean('enabled');
      botConfig.readVoice = enabled;
      saveConfig();
      await interaction.editReply(`✅ Đã cập nhật chế độ tự động đọc voice khi tra cứu: **${enabled ? 'BẬT' : 'TẮT'}**`);
      return;
    }

    if (sub === 'whitelist') {
      await interaction.editReply('❌ Chức năng quản lý danh sách người dùng đã được ẩn khỏi Discord (chỉ chỉnh qua file `config.json` hoặc biến môi trường `ALLOWED_USERS`).');
      return;
    }
    return;
  }

  if (commandName === 'stop') {
    if (!isUserAllowed(interaction.user)) {
      await interaction.editReply('❌ Bạn không có quyền sử dụng bot này. Vui lòng liên hệ chủ bot.');
      return;
    }
    const player = kazagumo.players.get(interaction.guildId);
    if (!player) {
      await interaction.editReply('❌ Hiện tại bot không phát nhạc hoặc đọc voice trong server này.');
      return;
    }
    if (!isOwner(interaction.user) && player.voiceId && interaction.member?.voice?.channelId !== player.voiceId) {
      await interaction.editReply('❌ Bạn phải ở cùng kênh thoại với bot mới có thể dừng phát.');
      return;
    }
    player.destroy();
    await interaction.editReply('⏹️ Đã dừng phát, xóa sạch hàng đợi và rời khỏi kênh thoại.');
    return;
  }

  if (commandName === 'ask') {
    if (!isUserAllowed(interaction.user)) {
      await interaction.editReply('❌ Bạn không có quyền sử dụng bot này. Vui lòng liên hệ chủ bot.');
      return;
    }

    const source = interaction.options.getString('source');
    const question = interaction.options.getString('question');
    const optVoice = interaction.options.getBoolean('voice');
    const shouldVoice = optVoice !== null ? optVoice : botConfig.readVoice;
    const memberVoiceChannel = interaction.member?.voice?.channel;

    try {
      if (source === 'gemini') {
        const apiKey = process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.trim() : '';
        if (!apiKey) {
          await interaction.editReply('❌ Chưa cấu hình `GEMINI_API_KEY`. Vui lòng thêm biến môi trường.');
          return;
        }

        if (shouldVoice) {
          const { text, audioBuffer } = await askGeminiAndSpeak(question);
          const replyMsg = await interaction.editReply({
            content: `🤖 **Google Gemini (Edge-TTS Hoài My)** - Câu hỏi: *${question}*\n\n${text}`,
            files: [{ attachment: audioBuffer, name: 'gemini-voice.mp3' }],
          });
          if (memberVoiceChannel) {
            const discordMp3Url = replyMsg?.attachments?.first()?.url;
            await playTTS(interaction.guildId, memberVoiceChannel.id, interaction.channelId, text, discordMp3Url);
          }
          return;
        }

        const answer = await askGemini(question, false);
        await sendLongReply(interaction, `🤖 **Google Gemini** - Câu hỏi: *${question}*`, answer);
        return;
      }

      if (source === 'groq') {
        const apiKey = process.env.GROQ_API_KEY ? process.env.GROQ_API_KEY.trim() : '';
        if (!apiKey) {
          await interaction.editReply('❌ Chưa cấu hình `GROQ_API_KEY`. Vui lòng thêm biến môi trường.');
          return;
        }
        const groq = new Groq({ apiKey });
        const completion = await groq.chat.completions.create({
          messages: [{ role: 'user', content: question }],
          model: 'openai/gpt-oss-20b',
        });
        const answer = completion.choices[0]?.message?.content || 'Không có câu trả lời.';
        await sendLongReply(interaction, `⚡ **Groq (GPT-OSS 20B)** - Câu hỏi: *${question}*`, answer);
        if (shouldVoice && memberVoiceChannel) {
          await playTTS(interaction.guildId, memberVoiceChannel.id, interaction.channelId, answer);
        }
        return;
      }

      if (source === 'web') {
        const wikiUrl = `https://vi.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(question)}&format=json&origin=*`;
        const res = await fetch(wikiUrl);
        const data = await res.json();
        const searchResults = data?.query?.search || [];
        if (searchResults.length === 0) {
          await interaction.editReply(`❌ Không tìm thấy kết quả nào cho: *${question}*`);
          return;
        }
        const top3 = searchResults.slice(0, 3);
        let reply = `🔍 **Kết quả tra cứu cho:** *${question}*\n\n`;
        top3.forEach((item, index) => {
          const cleanSnippet = (item.snippet || '').replace(/<[^>]*>/g, '').trim();
          const articleUrl = `https://vi.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`;
          reply += `**${index + 1}. [${item.title}](${articleUrl})**\n${cleanSnippet || 'Không có mô tả.'}\n\n`;
        });
        await interaction.editReply(reply.trim());
        if (shouldVoice && memberVoiceChannel) {
          const ttsSummary = top3.map((item, idx) => `${idx + 1}. ${item.title}: ${(item.snippet || '').replace(/<[^>]*>/g, '')}`).join('. ');
          await playTTS(interaction.guildId, memberVoiceChannel.id, interaction.channelId, ttsSummary);
        }
        return;
      }

      if (source === 'youtube' || source === 'spotify' || source === 'soundcloud') {
        if (!memberVoiceChannel) {
          await interaction.editReply(
            `🎵 **Yêu cầu phát nhạc (${source.toUpperCase()}):** *${question}*\n💡 *Hãy tham gia vào một kênh thoại (Voice Channel) và thử lại để bot phát nhạc trực tiếp.*`
          );
          return;
        }

        const searchAcrossNodes = async (q, candidateNodes, extraOptions = {}) => {
          for (const node of candidateNodes) {
            if (!node) continue;
            const result = await kazagumo
              .search(q, { requester: interaction.user, nodeName: node.name, ...extraOptions })
              .catch(() => null);
            if (result?.tracks?.length) {
              return { res: result, nodeName: node.name };
            }
          }
          return { res: null, nodeName: null };
        };

        try {
          const existingPlayer = kazagumo.players.get(interaction.guildId);
          const activeNode =
            existingPlayer?.shoukaku?.node?.state === Constants.State.CONNECTED
              ? existingPlayer.shoukaku.node
              : null;

          let res = null;
          let usedNodeName = activeNode?.name || null;

          if (source === 'soundcloud') {
            const isUrl = question.includes('soundcloud.com');
            const scNodes = activeNode
              ? (NODE_META[activeNode.name]?.capabilities.has('soundcloud') ? [activeNode] : [])
              : getRankedNodes('soundcloud');

            if (scNodes.length) {
              const first = await searchAcrossNodes(question, scNodes, isUrl ? {} : { engine: 'soundcloud' });
              res = first.res;
              usedNodeName = first.nodeName || usedNodeName;

              if ((!res || !res.tracks.length) && !isUrl) {
                const variations = [
                  question.replace(/[()–—\-_]/g, ' ').replace(/\s+/g, ' ').trim(),
                  question.replace(/\([^)]*\)/g, '').replace(/\[[^\]]*\]/g, '').replace(/[()–—\-_]/g, ' ').replace(/\s+/g, ' ').trim(),
                  question.replace(/[()–—\-_]/g, ' ').replace(/\s+/g, ' ').trim().split(/\s+/).slice(0, 5).join(' '),
                ];
                for (const v of variations) {
                  if (v && v !== question) {
                    const attempt = await searchAcrossNodes(v, scNodes, { engine: 'soundcloud' });
                    if (attempt.res?.tracks?.length) {
                      res = attempt.res;
                      usedNodeName = attempt.nodeName || usedNodeName;
                      break;
                    }
                  }
                }
              }
            }

            if ((!res || !res.tracks.length) && !isUrl) {
              const fallbackNodes = activeNode ? [activeNode] : getRankedNodes('youtube');
              const fb = await searchAcrossNodes(question, fallbackNodes, { engine: 'youtube' });
              if (fb.res?.tracks?.length) {
                res = fb.res;
                usedNodeName = fb.nodeName || usedNodeName;
              }
            }
          } else if (source === 'spotify') {
            if (question.includes('spotify.com')) {
              const spNodes =
                activeNode && NODE_META[activeNode.name]?.capabilities.has('spotify')
                  ? [activeNode]
                  : getRankedNodes('spotify');
              const spRes = await searchAcrossNodes(question, spNodes);
              res = spRes.res;
              usedNodeName = spRes.nodeName || usedNodeName;
            } else {
              const spNodes =
                activeNode && NODE_META[activeNode.name]?.capabilities.has('spotify')
                  ? [activeNode]
                  : getRankedNodes('spotify');
              const spRes = await searchAcrossNodes(question, spNodes, { source: 'spsearch:' });
              res = spRes.res;
              usedNodeName = spRes.nodeName || usedNodeName;

              if (!res || !res.tracks.length) {
                const ytNodes = activeNode ? [activeNode] : getRankedNodes('youtube');
                const ytFallback = await searchAcrossNodes(question, ytNodes, { engine: 'youtube' });
                if (ytFallback.res?.tracks?.length) {
                  res = ytFallback.res;
                  usedNodeName = ytFallback.nodeName || usedNodeName;
                }
              }
            }
          } else {
            const isUrl = question.includes('youtube.com') || question.includes('youtu.be');
            const ytNodes = activeNode ? [activeNode] : getRankedNodes('youtube');
            if (isUrl) {
              const urlRes = await searchAcrossNodes(question, ytNodes);
              res = urlRes.res;
              usedNodeName = urlRes.nodeName || usedNodeName;
            } else {
              const ytRes = await searchAcrossNodes(question, ytNodes, { engine: 'youtube' });
              res = ytRes.res;
              usedNodeName = ytRes.nodeName || usedNodeName;
            }
          }

          if (!res || !res.tracks.length) {
            await interaction.editReply(`❌ Không tìm thấy bài hát nào trên ${source.toUpperCase()} cho: *${question}*`);
            return;
          }

          let player = existingPlayer;
          if (!player) {
            player = await kazagumo.createPlayer({
              guildId: interaction.guildId,
              textId: interaction.channelId,
              voiceId: memberVoiceChannel.id,
              deaf: true,
              volume: 100,
              nodeName: usedNodeName || getRankedNodes('youtube')[0]?.name,
            });
          }

          if (player.queue.length >= 20) {
            await interaction.editReply('⚠️ Hàng đợi đã đầy (tối đa 20 bài). Vui lòng chờ phát bớt hoặc nhấn nút xóa hàng đợi.');
            return;
          }

          player.data.set('isTTS', false);
          const wasPlaying = player.playing || player.paused;
          const isDirectUrl = /^https?:\/\//i.test(question.trim());
          let selectedTrack = res.tracks[0];
          let autoDubWarning = false;

          if (res.type !== 'PLAYLIST') {
            if (isDirectUrl) {
              autoDubWarning = await hasYouTubeAutoDub(selectedTrack.identifier);
            } else {
              const picked = await pickBestTrack(res.tracks, question);
              if (picked?.track) {
                selectedTrack = picked.track;
                autoDubWarning = picked.autoDubWarning;
              }
            }
          }

          if (res.type === 'PLAYLIST') {
            const availableSlots = 20 - player.queue.length;
            const tracksToAdd = res.tracks.slice(0, availableSlots);
            for (const track of tracksToAdd) player.queue.add(track);
          } else {
            player.queue.add(selectedTrack);
          }

          if (!player.playing && !player.paused) {
            player.suppressFirst = true;
            await player.play();
          }

          const song = selectedTrack;
          const activeNodeLabel = player.shoukaku?.node?.name || usedNodeName || 'auto';
          const controls = buildMusicControls(player);
          const dubNote = autoDubWarning
            ? '\n⚠️ *Video này có bật YouTube AI Auto-Dubbing; nếu bị nghe tiếng Anh do node Lavalink public, hãy tìm bằng tên thay vì dán link để bot tự lọc bản không lồng tiếng.*'
            : '';
          if (wasPlaying) {
            await interaction.editReply({
              content: `📋 **Đã thêm vào hàng đợi (Vị trí #${player.queue.length}):** [${song.title}](${song.uri}) \`[${formatDuration(song.length)}]\`\n🔊 Kênh thoại: **${memberVoiceChannel.name}**\n📡 Nguồn: **${source.toUpperCase()}** | 🖥️ Node: **${activeNodeLabel}**${dubNote}`,
              components: controls,
            });
          } else {
            await interaction.editReply({
              content: `▶️ **Đang phát:** [${song.title}](${song.uri}) \`[${formatDuration(song.length)}]\`\n🔊 Kênh thoại: **${memberVoiceChannel.name}**\n📡 Nguồn: **${source.toUpperCase()}** | 🖥️ Node: **${activeNodeLabel}**${dubNote}`,
              components: controls,
            });
          }
        } catch (streamErr) {
          console.error('Lỗi khi phát nhạc Lavalink:', streamErr);
          await interaction.editReply(`⚠️ Không thể phát nguồn âm thanh này: ${streamErr.message}`);
        }
        return;
      }
    } catch (err) {
      console.error('Lỗi khi xử lý lệnh /ask:', err);
      await interaction.editReply(`⚠️ Đã xảy ra lỗi khi thực thi lệnh: ${err.message}`);
    } finally {
      if (global.gc) {
        try { global.gc(); } catch {}
      }
    }
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('Thiếu biến môi trường DISCORD_TOKEN trong file .env');
  process.exit(1);
}

process.on('SIGTERM', () => {
  server.close();
  client.destroy();
  process.exit(0);
});

process.on('SIGINT', () => {
  server.close();
  client.destroy();
  process.exit(0);
});

client.on('debug', (msg) => {
  lastDebug = msg;
  console.log(msg);
});

client.on('error', (err) => {
  loginError = err.message;
  console.error('Client error:', err.message);
});

client.rest.on('restDebug', (msg) => {
  lastDebug = `[REST] ${msg}`;
  console.log('[REST]', msg);
});

client.rest.on('rateLimited', (info) => {
  lastDebug = `[REST 429] retryAfter: ${info.retryAfter}ms`;
  console.warn('[REST 429]', info);
});

client.login(process.env.DISCORD_TOKEN.trim())
  .then(() => {
    loginResolved = true;
  })
  .catch((err) => {
    loginError = err.message;
    console.error('Lỗi kết nối Discord:', err.message);
  });
