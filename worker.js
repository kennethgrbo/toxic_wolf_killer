/**
 * Toxic Wolf Killer — Cloudflare Worker + Durable Object backend
 * ----------------------------------------------------------------
 * - Entry Worker: upgrades WebSocket and routes to a per-room Durable Object
 * - GameRoom DO: authoritative game state, night phases, math anti-peek, voting
 *
 * Client connects to: wss://<worker>/ws?room=1234
 * Then sends: { type: "join", nickname: "..." }
 */

import { DurableObject } from "cloudflare:workers";

const EMPTY_ROOM_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SPEAK_SECONDS = 45;
const MATH_FAIL_LIMIT = 2; // >2 wrong answers => math poison
const MIN_PLAYERS = 5;
const MAX_PLAYERS = 12;

const PHASE = {
  LOBBY: "lobby",
  NIGHT_READY: "night_ready",
  NIGHT_WOLF: "night_wolf",
  NIGHT_WITCH: "night_witch",
  NIGHT_SEER: "night_seer",
  DAWN: "dawn",
  LAST_WORDS: "last_words",
  DAY_SPEAK: "day_speak",
  DAY_VOTE: "day_vote",
  PK_SPEAK: "pk_speak",
  PK_VOTE: "pk_vote",
  HUNTER_SHOT: "hunter_shot",
  GAME_OVER: "game_over",
};

const ROLES = {
  WOLF: "wolf",
  WOLF_KING: "wolf_king",
  SEER: "seer",
  WITCH: "witch",
  HUNTER: "hunter",
  VILLAGER: "villager",
};

const WOLF_ROLES = new Set([ROLES.WOLF, ROLES.WOLF_KING]);
const GOD_ROLES = new Set([ROLES.SEER, ROLES.WITCH, ROLES.HUNTER]);

const PLAYER_COLORS = [
  "#8b0000", "#c5a059", "#4a7c59", "#5b6eae", "#a05a7c",
  "#7a5c3a", "#3d6b8c", "#9c4a4a", "#5c7a3a", "#6b4a8c",
  "#8c6b3d", "#3a7a7a",
];

/** Role deck by player count (wolves ≤ 1/3). */
function buildDeck(n) {
  if (n < MIN_PLAYERS || n > MAX_PLAYERS) return null;
  if (n === 5) {
    return [ROLES.WOLF, ROLES.SEER, ROLES.WITCH, ROLES.HUNTER, ROLES.VILLAGER];
  }
  // 6–9: 1 wolf king + 1 wolf + gods + villagers
  // 10–11: 1 wolf king + 2 wolves
  // 12: 1 wolf king + 3 wolves
  let wolves = 2;
  if (n >= 10) wolves = 3;
  if (n >= 12) wolves = 4;

  const deck = [ROLES.WOLF_KING];
  for (let i = 1; i < wolves; i++) deck.push(ROLES.WOLF);
  deck.push(ROLES.SEER, ROLES.WITCH, ROLES.HUNTER);
  while (deck.length < n) deck.push(ROLES.VILLAGER);
  return deck;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function isWolf(role) {
  return WOLF_ROLES.has(role);
}

function teamOf(role) {
  return isWolf(role) ? "wolf" : "good";
}

function canShootRole(role) {
  return role === ROLES.HUNTER || role === ROLES.WOLF_KING;
}

/** Simple arithmetic for anti-peek. */
function makeMathQuestions(count = 3) {
  const ops = ["+", "-", "*"];
  const qs = [];
  for (let i = 0; i < count; i++) {
    const op = ops[Math.floor(Math.random() * ops.length)];
    let a, b, answer;
    if (op === "+") {
      a = 10 + Math.floor(Math.random() * 40);
      b = 10 + Math.floor(Math.random() * 40);
      answer = a + b;
    } else if (op === "-") {
      a = 20 + Math.floor(Math.random() * 40);
      b = 5 + Math.floor(Math.random() * 20);
      answer = a - b;
    } else {
      a = 2 + Math.floor(Math.random() * 9);
      b = 2 + Math.floor(Math.random() * 9);
      answer = a * b;
    }
    qs.push({
      id: crypto.randomUUID().slice(0, 8),
      prompt: `${a} ${op} ${b} = ?`,
      answer,
    });
  }
  return qs;
}

function emptyNight() {
  return {
    wolfVotes: {}, // playerId -> targetId
    wolfTarget: null,
    witchSave: false,
    witchPoisonTarget: null,
    witchActed: false,
    seerTarget: null,
    seerResultSent: false,
    nightReady: {}, // playerId -> true
    math: {}, // playerId -> { questions, wrong, answered, poisonedThisPhase }
    phaseDone: {},
  };
}

function createInitialState(roomId) {
  return {
    roomId,
    phase: PHASE.LOBBY,
    hostId: null,
    voteMode: "electronic", // electronic | manual
    dayNumber: 0,
    firstNight: true,
    witchHasAntidote: true,
    witchHasPoison: true,
    players: [], // see joinPlayer
    night: emptyNight(),
    day: {
      speakQueue: [],
      speakIndex: 0,
      speakEndsAt: null,
      votes: {},
      pkCandidates: [],
      pkRound: 0,
      deaths: [], // { id, cause: wolf|poison|math|exile|hunter|chain }
      poisonDeathCount: 0,
      lastWordsQueue: [],
      pendingShot: null, // { shooterId, reason }
      shotChain: [],
    },
    winner: null, // good | wolf
    log: [],
    emptySince: null,
  };
}

// ─── Worker entry ───────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Health / info
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return new Response(
        JSON.stringify({
          ok: true,
          service: "toxic-wolf-killer",
          ws: "/ws?room=1234",
          hint: "Open index.html and set WORKER_WS_URL to this worker's wss:// host + /ws",
        }),
        { headers: { "content-type": "application/json", "access-control-allow-origin": "*" } }
      );
    }

    if (url.pathname === "/ws") {
      const upgrade = request.headers.get("Upgrade");
      if (!upgrade || upgrade.toLowerCase() !== "websocket") {
        return new Response("Expected Upgrade: websocket", { status: 426 });
      }
      const room = (url.searchParams.get("room") || "").trim();
      if (!/^\d{4}$/.test(room)) {
        return new Response("room query must be 4 digits", { status: 400 });
      }
      const id = env.ROOMS.idFromName(room);
      const stub = env.ROOMS.get(id);
      return stub.fetch(request);
    }

    return new Response("Not found. Use /ws?room=1234", { status: 404 });
  },
};

// ─── GameRoom Durable Object ────────────────────────────────────────────────

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    /** @type {Map<WebSocket, { playerId: string|null }>} */
    this.sessions = new Map();
    this.state = null;

    // Restore hibernating sockets
    this.ctx.getWebSockets().forEach((ws) => {
      const att = ws.deserializeAttachment() || { playerId: null };
      this.sessions.set(ws, att);
    });

    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async ensureState(roomId) {
    if (this.state) return this.state;
    const stored = await this.ctx.storage.get("state");
    if (stored) {
      this.state = stored;
      return this.state;
    }
    this.state = createInitialState(roomId);
    await this.persist();
    return this.state;
  }

  async persist() {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomId = (url.searchParams.get("room") || "0000").trim();
    await this.ensureState(roomId);
    this.state.roomId = roomId;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const att = { playerId: null };
    server.serializeAttachment(att);
    this.sessions.set(server, att);

    // Cancel empty-room cleanup while someone is connecting
    this.state.emptySince = null;
    await this.persist();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    await this.ensureState(this.state?.roomId || "0000");
    let data;
    try {
      data = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      this.send(ws, { type: "error", message: "Invalid JSON" });
      return;
    }

    const type = data.type;
    try {
      switch (type) {
        case "join":
          await this.handleJoin(ws, data);
          break;
        case "move":
          await this.handleMove(ws, data);
          break;
        case "start_game":
          await this.handleStart(ws);
          break;
        case "night_ready":
          await this.handleNightReady(ws);
          break;
        case "wolf_vote":
          await this.handleWolfVote(ws, data);
          break;
        case "witch_action":
          await this.handleWitchAction(ws, data);
          break;
        case "seer_check":
          await this.handleSeerCheck(ws, data);
          break;
        case "math_answer":
          await this.handleMathAnswer(ws, data);
          break;
        case "end_speak":
          await this.handleEndSpeak(ws);
          break;
        case "day_vote":
          await this.handleDayVote(ws, data);
          break;
        case "toggle_vote_mode":
          await this.handleToggleVoteMode(ws, data);
          break;
        case "manual_exile":
          await this.handleManualExile(ws, data);
          break;
        case "hunter_shoot":
          await this.handleHunterShoot(ws, data);
          break;
        case "rematch":
          await this.handleRematch(ws);
          break;
        case "ack_dawn":
          await this.handleAckDawn(ws);
          break;
        default:
          this.send(ws, { type: "error", message: `Unknown type: ${type}` });
      }
    } catch (err) {
      console.error("handler error", err);
      this.send(ws, { type: "error", message: err.message || "Server error" });
    }
  }

  async webSocketClose(ws) {
    const att = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (att?.playerId && this.state) {
      const p = this.state.players.find((x) => x.id === att.playerId);
      if (p) p.connected = false;
      // Transfer host to first still-connected player
      if (this.state.hostId === att.playerId) {
        const next = this.state.players.find((x) => x.connected);
        this.state.hostId = next ? next.id : this.state.hostId;
      }
      await this.checkEmptyRoom();
      await this.persist();
      this.broadcastAll();
    } else {
      await this.checkEmptyRoom();
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {
      /* closed */
    }
  }

  getSession(ws) {
    return this.sessions.get(ws);
  }

  getPlayerByWs(ws) {
    const att = this.getSession(ws);
    if (!att?.playerId) return null;
    return this.state.players.find((p) => p.id === att.playerId) || null;
  }

  alivePlayers() {
    return this.state.players.filter((p) => p.alive);
  }

  wsForPlayer(playerId) {
    for (const [ws, att] of this.sessions) {
      if (att.playerId === playerId) return ws;
    }
    return null;
  }

  log(msg) {
    this.state.log.push({ t: Date.now(), msg });
    if (this.state.log.length > 80) this.state.log.shift();
  }

  /** Public snapshot + private overlays per connection. */
  broadcastAll() {
    for (const [ws, att] of this.sessions) {
      const view = this.buildView(att.playerId);
      this.send(ws, { type: "state", state: view });
    }
  }

  buildView(viewerId) {
    const s = this.state;
    const viewer = s.players.find((p) => p.id === viewerId) || null;
    const players = s.players.map((p) => {
      const base = {
        id: p.id,
        nickname: p.nickname,
        color: p.color,
        x: p.x,
        y: p.y,
        zone: p.zone,
        connected: p.connected,
        alive: p.alive,
        seat: p.seat,
        isHost: p.id === s.hostId,
      };
      // Reveal own role always after deal; never reveal others' roles mid-game
      if (viewer && p.id === viewer.id && p.role) {
        base.role = p.role;
      }
      // Wolves see other wolves during game (not who is wolf king)
      if (
        viewer &&
        viewer.role &&
        isWolf(viewer.role) &&
        p.role &&
        isWolf(p.role) &&
        s.phase !== PHASE.LOBBY
      ) {
        base.isWolfTeammate = true;
      }
      return base;
    });

    const view = {
      roomId: s.roomId,
      phase: s.phase,
      hostId: s.hostId,
      voteMode: s.voteMode,
      dayNumber: s.dayNumber,
      firstNight: s.firstNight,
      players,
      winner: s.winner,
      log: s.log.slice(-20),
      day: {
        speakQueue: s.day.speakQueue,
        speakIndex: s.day.speakIndex,
        speakEndsAt: s.day.speakEndsAt,
        currentSpeaker: s.day.speakQueue[s.day.speakIndex] || null,
        votes: s.phase === PHASE.DAY_VOTE || s.phase === PHASE.PK_VOTE ? this.publicVotes() : {},
        pkCandidates: s.day.pkCandidates,
        deaths: s.day.deaths.map((d) => ({ id: d.id, causeHidden: true })),
        poisonDeathCount: s.day.poisonDeathCount,
        pendingShot: s.day.pendingShot,
      },
      night: {
        // Only expose what the viewer needs
      },
      you: viewer
        ? {
            id: viewer.id,
            role: viewer.role,
            alive: viewer.alive,
            zone: viewer.zone,
            mathPoisoned: viewer.mathPoisoned,
            canStart:
              viewer.id === s.hostId &&
              s.phase === PHASE.LOBBY &&
              this.canStartGame(),
          }
        : null,
    };

    // Phase-specific private fields
    if (viewer && viewer.alive) {
      if (s.phase === PHASE.NIGHT_WOLF && isWolf(viewer.role)) {
        view.night.wolfVotes = { ...s.night.wolfVotes };
        view.night.aliveTargets = this.alivePlayers()
          .filter((p) => !isWolf(p.role))
          .map((p) => ({ id: p.id, nickname: p.nickname, seat: p.seat }));
        // Teammates also listed for awareness
        view.night.teammates = this.alivePlayers()
          .filter((p) => isWolf(p.role) && p.id !== viewer.id)
          .map((p) => ({ id: p.id, nickname: p.nickname }));
      }
      if (s.phase === PHASE.NIGHT_WITCH && viewer.role === ROLES.WITCH) {
        view.night.wolfTarget = s.night.wolfTarget;
        view.night.witchHasAntidote = s.witchHasAntidote;
        view.night.witchHasPoison = s.witchHasPoison;
        view.night.canSelfSave = s.firstNight && s.witchHasAntidote;
        view.night.aliveTargets = this.alivePlayers().map((p) => ({
          id: p.id,
          nickname: p.nickname,
          seat: p.seat,
        }));
      }
      if (s.phase === PHASE.NIGHT_SEER && viewer.role === ROLES.SEER) {
        view.night.aliveTargets = this.alivePlayers()
          .filter((p) => p.id !== viewer.id)
          .map((p) => ({ id: p.id, nickname: p.nickname, seat: p.seat }));
        if (viewer.lastSeerResult) view.night.seerResult = viewer.lastSeerResult;
      }
      // Math anti-peek
      const math = s.night.math[viewer.id];
      if (math && !math.done && this.playerNeedsMath(viewer)) {
        view.math = {
          questions: math.questions.map((q) => ({ id: q.id, prompt: q.prompt })),
          wrong: math.wrong,
          limit: MATH_FAIL_LIMIT,
        };
      }
    }

    if (s.day.pendingShot && viewer && s.day.pendingShot.shooterId === viewer.id) {
      view.shotTargets = this.alivePlayers()
        .filter((p) => p.id !== viewer.id)
        .map((p) => ({ id: p.id, nickname: p.nickname, seat: p.seat }));
    }

    return view;
  }

  publicVotes() {
    // Show vote counts anonymously by target during electronic vote? Spec: electronic vote.
    // Expose raw map only after vote closes; during vote show who voted for whom to host? Keep simple: live tally by target.
    const tally = {};
    for (const [voter, target] of Object.entries(this.state.day.votes)) {
      if (!target) continue;
      tally[target] = (tally[target] || 0) + 1;
    }
    return { tally, raw: this.state.day.votes };
  }

  playerNeedsMath(player) {
    if (!player.alive) return false;
    const phase = this.state.phase;
    if (phase === PHASE.NIGHT_WOLF) return !isWolf(player.role);
    if (phase === PHASE.NIGHT_WITCH) return player.role !== ROLES.WITCH;
    if (phase === PHASE.NIGHT_SEER) return player.role !== ROLES.SEER;
    return false;
  }

  canStartGame() {
    const waiting = this.state.players.filter((p) => p.zone === "waiting").length;
    const ready = this.state.players.filter((p) => p.zone === "ready").length;
    return waiting === 0 && ready >= MIN_PLAYERS && ready <= MAX_PLAYERS;
  }

  async checkEmptyRoom() {
    const anyConnected = this.state.players.some((p) => p.connected);
    if (anyConnected || this.sessions.size > 0) {
      this.state.emptySince = null;
      // Keep room while sockets exist even before join
      const joinedConnected = [...this.sessions.values()].some((a) => a.playerId);
      if (joinedConnected || this.state.players.some((p) => p.connected)) {
        await this.ctx.storage.deleteAlarm();
        return;
      }
    }
    if (!this.state.players.some((p) => p.connected) && this.sessions.size === 0) {
      this.state.emptySince = Date.now();
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_ROOM_TTL_MS);
    } else if (!this.state.players.some((p) => p.connected)) {
      // All players disconnected but sockets may linger — still schedule cleanup
      this.state.emptySince = Date.now();
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_ROOM_TTL_MS);
    }
  }

  async alarm() {
    await this.ensureState(this.state?.roomId || "0000");
    // Speak timer alarm
    if (
      this.state.phase === PHASE.DAY_SPEAK ||
      this.state.phase === PHASE.PK_SPEAK ||
      this.state.phase === PHASE.LAST_WORDS
    ) {
      if (this.state.day.speakEndsAt && Date.now() >= this.state.day.speakEndsAt - 50) {
        await this.advanceSpeaker();
        return;
      }
    }

    // Empty room cleanup
    const anyConnected = this.state.players.some((p) => p.connected);
    if (!anyConnected) {
      // Wipe room
      this.state = createInitialState(this.state.roomId);
      await this.ctx.storage.deleteAll();
      for (const [ws] of this.sessions) {
        try {
          ws.close(1000, "room expired");
        } catch (_) {}
      }
      this.sessions.clear();
    }
  }

  // ── join / lobby ─────────────────────────────────────────────────────────

  async handleJoin(ws, data) {
    const nickname = String(data.nickname || "").trim().slice(0, 12);
    if (!nickname) {
      this.send(ws, { type: "error", message: "Nickname required" });
      return;
    }

    // Reconnect: same nickname
    let player = this.state.players.find((p) => p.nickname === nickname);
    if (player) {
      // Kick old socket for same player
      const old = this.wsForPlayer(player.id);
      if (old && old !== ws) {
        try {
          old.close(4000, "replaced");
        } catch (_) {}
        this.sessions.delete(old);
      }
      player.connected = true;
      const att = { playerId: player.id };
      ws.serializeAttachment(att);
      this.sessions.set(ws, att);
      this.state.emptySince = null;
      await this.ctx.storage.deleteAlarm();
      await this.persist();
      this.broadcastAll();
      this.send(ws, { type: "joined", playerId: player.id, reconnected: true });
      return;
    }

    if (this.state.phase !== PHASE.LOBBY) {
      this.send(ws, { type: "error", message: "Game already started" });
      return;
    }
    if (this.state.players.length >= MAX_PLAYERS) {
      this.send(ws, { type: "error", message: "Room full (max 12)" });
      return;
    }

    const id = crypto.randomUUID().slice(0, 8);
    const color = PLAYER_COLORS[this.state.players.length % PLAYER_COLORS.length];
    player = {
      id,
      nickname,
      color,
      x: 0.82 + Math.random() * 0.1,
      y: 0.3 + Math.random() * 0.4,
      zone: "waiting", // waiting | ready
      connected: true,
      role: null,
      alive: true,
      seat: null,
      mathPoisoned: false,
      lastSeerResult: null,
    };
    this.state.players.push(player);
    if (!this.state.hostId) this.state.hostId = id;

    const att = { playerId: id };
    ws.serializeAttachment(att);
    this.sessions.set(ws, att);
    this.state.emptySince = null;
    await this.ctx.storage.deleteAlarm();
    this.log(`${nickname} 加入房間`);
    await this.persist();
    this.broadcastAll();
    this.send(ws, { type: "joined", playerId: id, reconnected: false });
  }

  async handleMove(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || this.state.phase !== PHASE.LOBBY) return;
    let x = Number(data.x);
    let y = Number(data.y);
    if (Number.isNaN(x) || Number.isNaN(y)) return;
    x = Math.min(0.98, Math.max(0.02, x));
    y = Math.min(0.95, Math.max(0.05, y));
    p.x = x;
    p.y = y;
    // Left half = ready, right half = waiting
    p.zone = x < 0.5 ? "ready" : "waiting";
    await this.persist();
    this.broadcastAll();
  }

  async handleStart(ws) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.id !== this.state.hostId) {
      this.send(ws, { type: "error", message: "Only host can start" });
      return;
    }
    if (!this.canStartGame()) {
      this.send(ws, { type: "error", message: "Need 5–12 ready, 0 waiting" });
      return;
    }

    const readyPlayers = this.state.players.filter((x) => x.zone === "ready");
    // Remove waiting-only players from this round? Spec: waiting must be 0, so all are ready.
    const deck = shuffle(buildDeck(readyPlayers.length));
    readyPlayers.forEach((pl, i) => {
      pl.role = deck[i];
      pl.alive = true;
      pl.seat = i + 1;
      pl.mathPoisoned = false;
      pl.lastSeerResult = null;
      // Seat positions around table for day view
      const angle = (i / readyPlayers.length) * Math.PI * 2 - Math.PI / 2;
      pl.x = 0.5 + Math.cos(angle) * 0.32;
      pl.y = 0.5 + Math.sin(angle) * 0.35;
    });

    this.state.dayNumber = 0;
    this.state.firstNight = true;
    this.state.witchHasAntidote = true;
    this.state.witchHasPoison = true;
    this.state.winner = null;
    this.state.night = emptyNight();
    this.state.day = {
      speakQueue: [],
      speakIndex: 0,
      speakEndsAt: null,
      votes: {},
      pkCandidates: [],
      pkRound: 0,
      deaths: [],
      poisonDeathCount: 0,
      lastWordsQueue: [],
      pendingShot: null,
      shotChain: [],
      dawnAcks: {},
    };
    this.log(`遊戲開始（${readyPlayers.length} 人）`);
    await this.enterNightReady();
  }

  async enterNightReady() {
    this.state.phase = PHASE.NIGHT_READY;
    this.state.night = emptyNight();
    this.state.day.deaths = [];
    this.state.day.poisonDeathCount = 0;
    this.state.day.dawnAcks = {};
    this.log("天黑了，請確認入夜…");
    await this.persist();
    this.broadcastAll();
  }

  async handleNightReady(ws) {
    const p = this.getPlayerByWs(ws);
    if (!p || !p.alive || this.state.phase !== PHASE.NIGHT_READY) return;
    this.state.night.nightReady[p.id] = true;
    await this.persist();
    this.broadcastAll();

    const alive = this.alivePlayers();
    if (alive.every((a) => this.state.night.nightReady[a.id])) {
      await this.beginNightWolf();
    }
  }

  // ── night phases ─────────────────────────────────────────────────────────

  async beginNightWolf() {
    this.state.phase = PHASE.NIGHT_WOLF;
    this.state.night.wolfVotes = {};
    this.state.night.wolfTarget = null;
    this.state.night.phaseDone = {};
    this.issueMathForPhase();
    this.log("【狼人階段】");
    await this.persist();
    this.broadcastAll();
  }

  issueMathForPhase() {
    this.state.night.math = {};
    for (const p of this.alivePlayers()) {
      if (this.playerNeedsMath(p)) {
        this.state.night.math[p.id] = {
          questions: makeMathQuestions(3),
          wrong: 0,
          answered: {},
          done: false,
        };
      }
    }
  }

  async handleMathAnswer(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || !p.alive) return;
    const math = this.state.night.math[p.id];
    if (!math || math.done) return;
    const q = math.questions.find((x) => x.id === data.questionId);
    if (!q || math.answered[q.id]) return;
    const ans = Number(data.answer);
    math.answered[q.id] = true;
    if (ans !== q.answer) {
      math.wrong += 1;
      if (math.wrong > MATH_FAIL_LIMIT) {
        p.mathPoisoned = true;
        math.done = true;
        this.log(`${p.nickname} 算術中毒（將於清晨生效）`);
      }
    }
    const allAnswered = math.questions.every((x) => math.answered[x.id]);
    if (allAnswered) math.done = true;
    await this.persist();
    this.broadcastAll();
    // Math players don't block night skill phases; skills proceed independently
  }

  async handleWolfVote(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || !p.alive || !isWolf(p.role) || this.state.phase !== PHASE.NIGHT_WOLF) return;
    const targetId = data.targetId;
    const target = this.state.players.find((x) => x.id === targetId && x.alive);
    if (!target || isWolf(target.role)) {
      this.send(ws, { type: "error", message: "Invalid target" });
      return;
    }
    this.state.night.wolfVotes[p.id] = targetId;
    await this.persist();
    this.broadcastAll();

    const wolves = this.alivePlayers().filter((x) => isWolf(x.role));
    if (wolves.every((w) => this.state.night.wolfVotes[w.id])) {
      await this.resolveWolfVotes();
    }
  }

  async resolveWolfVotes() {
    const votes = Object.values(this.state.night.wolfVotes);
    const unique = [...new Set(votes)];
    if (unique.length === 1) {
      this.state.night.wolfTarget = unique[0];
    } else {
      // Wolf king decides
      const king = this.alivePlayers().find((p) => p.role === ROLES.WOLF_KING);
      if (king && this.state.night.wolfVotes[king.id]) {
        this.state.night.wolfTarget = this.state.night.wolfVotes[king.id];
      } else {
        // No king (5-player) or king didn't vote somehow — plurality then first
        const tally = {};
        for (const v of votes) tally[v] = (tally[v] || 0) + 1;
        const best = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
        this.state.night.wolfTarget = best ? best[0] : null;
      }
    }
    await this.beginNightWitch();
  }

  async beginNightWitch() {
    this.state.phase = PHASE.NIGHT_WITCH;
    this.state.night.witchActed = false;
    this.issueMathForPhase();
    this.log("【女巫階段】");
    await this.persist();
    this.broadcastAll();

    // If no witch alive, auto-skip
    const witch = this.alivePlayers().find((p) => p.role === ROLES.WITCH);
    if (!witch) {
      await this.beginNightSeer();
    }
  }

  async handleWitchAction(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.role !== ROLES.WITCH || !p.alive || this.state.phase !== PHASE.NIGHT_WITCH) return;
    if (this.state.night.witchActed) return;

    const save = !!data.save;
    const poisonTargetId = data.poisonTargetId || null;

    if (save) {
      if (!this.state.witchHasAntidote) {
        this.send(ws, { type: "error", message: "No antidote left" });
        return;
      }
      const victim = this.state.night.wolfTarget;
      if (!victim) {
        this.send(ws, { type: "error", message: "No one was attacked" });
        return;
      }
      // Self-save only first night
      if (victim === p.id && !this.state.firstNight) {
        this.send(ws, { type: "error", message: "Cannot self-save after first night" });
        return;
      }
      this.state.night.witchSave = true;
      this.state.witchHasAntidote = false;
    }

    if (poisonTargetId) {
      if (!this.state.witchHasPoison) {
        this.send(ws, { type: "error", message: "No poison left" });
        return;
      }
      const t = this.state.players.find((x) => x.id === poisonTargetId && x.alive);
      if (!t) {
        this.send(ws, { type: "error", message: "Invalid poison target" });
        return;
      }
      this.state.night.witchPoisonTarget = poisonTargetId;
      this.state.witchHasPoison = false;
    }

    this.state.night.witchActed = true;
    await this.beginNightSeer();
  }

  async beginNightSeer() {
    this.state.phase = PHASE.NIGHT_SEER;
    this.state.night.seerTarget = null;
    this.issueMathForPhase();
    this.log("【預言家階段】");
    await this.persist();
    this.broadcastAll();

    const seer = this.alivePlayers().find((p) => p.role === ROLES.SEER);
    if (!seer) {
      await this.resolveDawn();
    }
  }

  async handleSeerCheck(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.role !== ROLES.SEER || !p.alive || this.state.phase !== PHASE.NIGHT_SEER) return;
    const target = this.state.players.find((x) => x.id === data.targetId && x.alive);
    if (!target || target.id === p.id) {
      this.send(ws, { type: "error", message: "Invalid target" });
      return;
    }
    this.state.night.seerTarget = target.id;
    const result = {
      targetId: target.id,
      nickname: target.nickname,
      alignment: isWolf(target.role) ? "wolf" : "good",
    };
    p.lastSeerResult = result;
    this.send(ws, { type: "seer_result", result });
    await this.persist();
    this.broadcastAll();
    // Short delay then dawn — immediate for serverless simplicity
    await this.resolveDawn();
  }

  // ── dawn / day ───────────────────────────────────────────────────────────

  async resolveDawn() {
    this.state.dayNumber += 1;
    this.state.phase = PHASE.DAWN;
    const deaths = [];
    let poisonCount = 0;

    // Wolf kill (unless saved)
    const wolfTarget = this.state.night.wolfTarget;
    if (wolfTarget && !this.state.night.witchSave) {
      const vic = this.state.players.find((p) => p.id === wolfTarget);
      if (vic && vic.alive) {
        deaths.push({ id: vic.id, cause: "wolf" });
      }
    }

    // Witch poison
    if (this.state.night.witchPoisonTarget) {
      const vic = this.state.players.find((p) => p.id === this.state.night.witchPoisonTarget);
      if (vic && vic.alive && !deaths.some((d) => d.id === vic.id)) {
        deaths.push({ id: vic.id, cause: "poison" });
        poisonCount += 1;
      } else if (vic && deaths.some((d) => d.id === vic.id && d.cause === "wolf")) {
        // Already dying to wolf — still counts as poison death announcement? Spec: poison deaths separate.
        // If same person wolf+poison, mark poison cause for gun restriction
        const d = deaths.find((x) => x.id === vic.id);
        d.cause = "poison";
        poisonCount += 1;
      }
    }

    // Math poison
    for (const p of this.state.players) {
      if (p.mathPoisoned && p.alive) {
        if (!deaths.some((d) => d.id === p.id)) {
          deaths.push({ id: p.id, cause: "math" });
          poisonCount += 1;
        } else {
          // Already dead — still math poison for gun? If also wolf-killed, wolf allows gun; math overrides gun.
          const d = deaths.find((x) => x.id === p.id);
          if (d.cause === "wolf") {
            // Spec: math poison cannot shoot; prefer math for gun lock
            d.cause = "math";
            poisonCount += 1;
          }
        }
        p.mathPoisoned = false;
      }
    }

    // Apply deaths
    for (const d of deaths) {
      const pl = this.state.players.find((p) => p.id === d.id);
      if (pl) pl.alive = false;
    }

    this.state.day.deaths = deaths;
    this.state.day.poisonDeathCount = poisonCount;
    this.state.firstNight = false;

    const names = deaths
      .map((d) => this.state.players.find((p) => p.id === d.id)?.nickname)
      .filter(Boolean);
    this.log(
      names.length
        ? `清晨：${names.join("、")} 死亡。昨晚中毒身亡 ${poisonCount} 人。`
        : `清晨：平安夜。昨晚中毒身亡 ${poisonCount} 人。`
    );

    const win = this.checkWin();
    if (win) {
      await this.endGame(win);
      return;
    }

    // Last words for night deaths
    this.state.day.lastWordsQueue = deaths.map((d) => d.id);
    this.state.day.pendingShot = null;

    // Check hunter/wolf king shot eligibility for night deaths
    for (const d of deaths) {
      const pl = this.state.players.find((p) => p.id === d.id);
      if (pl && canShootRole(pl.role) && (d.cause === "wolf")) {
        // Can shoot — queue after last words of this player or immediately
        this.state.day.pendingShot = { shooterId: pl.id, reason: "wolf" };
        break;
      }
    }

    await this.persist();
    this.broadcastAll();
  }

  async handleAckDawn(ws) {
    const p = this.getPlayerByWs(ws);
    if (!p || this.state.phase !== PHASE.DAWN) return;
    this.state.day.dawnAcks = this.state.day.dawnAcks || {};
    this.state.day.dawnAcks[p.id] = true;
    await this.persist();
    this.broadcastAll();

    const need = this.state.players.filter((x) => x.connected);
    if (need.every((x) => this.state.day.dawnAcks[x.id])) {
      await this.afterDawn();
    }
  }

  async afterDawn() {
    if (this.state.day.pendingShot) {
      this.state.phase = PHASE.HUNTER_SHOT;
      await this.persist();
      this.broadcastAll();
      return;
    }
    if (this.state.day.lastWordsQueue.length) {
      await this.startLastWords();
      return;
    }
    await this.startDaySpeak();
  }

  async startLastWords() {
    this.state.phase = PHASE.LAST_WORDS;
    this.state.day.speakQueue = [...this.state.day.lastWordsQueue];
    this.state.day.speakIndex = 0;
    this.state.day.lastWordsQueue = [];
    await this.startSpeakerTimer();
  }

  async startDaySpeak() {
    this.state.phase = PHASE.DAY_SPEAK;
    const alive = this.alivePlayers().sort((a, b) => a.seat - b.seat);
    this.state.day.speakQueue = alive.map((p) => p.id);
    this.state.day.speakIndex = 0;
    this.state.day.votes = {};
    this.state.day.pkCandidates = [];
    this.state.day.pkRound = 0;
    this.log("白天發言開始");
    await this.startSpeakerTimer();
  }

  async startSpeakerTimer() {
    const speakerId = this.state.day.speakQueue[this.state.day.speakIndex];
    if (!speakerId) {
      await this.afterSpeakDone();
      return;
    }
    this.state.day.speakEndsAt = Date.now() + SPEAK_SECONDS * 1000;
    await this.ctx.storage.setAlarm(this.state.day.speakEndsAt);
    await this.persist();
    this.broadcastAll();
  }

  async handleEndSpeak(ws) {
    const p = this.getPlayerByWs(ws);
    if (!p) return;
    const speakerId = this.state.day.speakQueue[this.state.day.speakIndex];
    if (p.id !== speakerId && p.id !== this.state.hostId) return;
    if (
      this.state.phase !== PHASE.DAY_SPEAK &&
      this.state.phase !== PHASE.PK_SPEAK &&
      this.state.phase !== PHASE.LAST_WORDS
    ) {
      return;
    }
    await this.advanceSpeaker();
  }

  async advanceSpeaker() {
    this.state.day.speakIndex += 1;
    if (this.state.day.speakIndex >= this.state.day.speakQueue.length) {
      await this.afterSpeakDone();
      return;
    }
    await this.startSpeakerTimer();
  }

  async afterSpeakDone() {
    this.state.day.speakEndsAt = null;
    if (this.state.phase === PHASE.LAST_WORDS) {
      if (this.state.day.pendingShot) {
        this.state.phase = PHASE.HUNTER_SHOT;
        await this.persist();
        this.broadcastAll();
        return;
      }
      await this.startDaySpeak();
      return;
    }
    if (this.state.phase === PHASE.PK_SPEAK) {
      this.state.phase = PHASE.PK_VOTE;
      this.state.day.votes = {};
      await this.persist();
      this.broadcastAll();
      return;
    }
    // Day speak -> vote or manual
    if (this.state.voteMode === "manual") {
      this.state.phase = PHASE.DAY_VOTE; // host picks
      await this.persist();
      this.broadcastAll();
      return;
    }
    this.state.phase = PHASE.DAY_VOTE;
    this.state.day.votes = {};
    await this.persist();
    this.broadcastAll();
  }

  async handleDayVote(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || !p.alive) return;
    if (this.state.phase !== PHASE.DAY_VOTE && this.state.phase !== PHASE.PK_VOTE) return;
    if (this.state.voteMode === "manual" && this.state.phase === PHASE.DAY_VOTE) return;

    let targetId = data.targetId;
    if (targetId === "abstain" || targetId === null) targetId = null;
    else {
      const t = this.state.players.find((x) => x.id === targetId && x.alive);
      if (!t) return;
      if (this.state.phase === PHASE.PK_VOTE) {
        if (!this.state.day.pkCandidates.includes(targetId)) return;
      }
    }
    this.state.day.votes[p.id] = targetId;
    await this.persist();
    this.broadcastAll();

    const voters = this.alivePlayers();
    if (voters.every((v) => Object.prototype.hasOwnProperty.call(this.state.day.votes, v.id))) {
      await this.resolveDayVote();
    }
  }

  async resolveDayVote() {
    const tally = {};
    for (const v of Object.values(this.state.day.votes)) {
      if (!v) continue;
      tally[v] = (tally[v] || 0) + 1;
    }
    const sorted = Object.entries(tally).sort((a, b) => b[1] - a[1]);
    if (!sorted.length) {
      this.log("投票無人被放逐 → 平安夜入夜");
      await this.enterNightReady();
      return;
    }
    const topScore = sorted[0][1];
    const tied = sorted.filter(([, c]) => c === topScore).map(([id]) => id);

    if (tied.length > 1) {
      if (this.state.phase === PHASE.PK_VOTE || this.state.day.pkRound >= 1) {
        this.log("PK 再次平票 → 平安夜");
        await this.enterNightReady();
        return;
      }
      this.state.day.pkCandidates = tied;
      this.state.day.pkRound = 1;
      this.state.phase = PHASE.PK_SPEAK;
      this.state.day.speakQueue = [...tied];
      this.state.day.speakIndex = 0;
      this.log("平票進入 PK");
      await this.startSpeakerTimer();
      return;
    }

    const exiledId = tied[0];
    await this.exilePlayer(exiledId, "exile");
  }

  async handleToggleVoteMode(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.id !== this.state.hostId) return;
    if (data.mode === "electronic" || data.mode === "manual") {
      this.state.voteMode = data.mode;
      this.log(`投票模式：${data.mode}`);
      await this.persist();
      this.broadcastAll();
    }
  }

  async handleManualExile(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.id !== this.state.hostId) return;
    if (this.state.voteMode !== "manual") return;
    if (this.state.phase !== PHASE.DAY_VOTE) return;
    if (!data.targetId) {
      this.log("手動：平安夜");
      await this.enterNightReady();
      return;
    }
    await this.exilePlayer(data.targetId, "exile");
  }

  async exilePlayer(playerId, cause) {
    const pl = this.state.players.find((p) => p.id === playerId && p.alive);
    if (!pl) {
      await this.enterNightReady();
      return;
    }
    pl.alive = false;
    this.state.day.deaths = [{ id: pl.id, cause }];
    this.log(`${pl.nickname} 被放逐`);

    const win = this.checkWin();
    if (win) {
      await this.endGame(win);
      return;
    }

    // Last words then possible shot
    this.state.day.lastWordsQueue = [pl.id];
    if (canShootRole(pl.role)) {
      this.state.day.pendingShot = { shooterId: pl.id, reason: "exile" };
    } else {
      this.state.day.pendingShot = null;
    }
    await this.startLastWords();
  }

  async handleHunterShoot(ws, data) {
    const p = this.getPlayerByWs(ws);
    if (!p || this.state.phase !== PHASE.HUNTER_SHOT) return;
    if (!this.state.day.pendingShot || this.state.day.pendingShot.shooterId !== p.id) return;

    const target = this.state.players.find((x) => x.id === data.targetId && x.alive);
    if (!target) {
      this.send(ws, { type: "error", message: "Invalid target" });
      return;
    }
    target.alive = false;
    this.log(`${p.nickname} 開槍帶走 ${target.nickname}`);
    this.state.day.pendingShot = null;

    const win = this.checkWin();
    if (win) {
      await this.endGame(win);
      return;
    }

    // Chain shoot if target can shoot and died to hunter (counts as shot death — can shoot)
    if (canShootRole(target.role)) {
      this.state.day.pendingShot = { shooterId: target.id, reason: "hunter" };
      await this.persist();
      this.broadcastAll();
      return;
    }

    // Continue flow
    if (this.state.day.lastWordsQueue.length) {
      await this.startLastWords();
      return;
    }
    // If we were in dawn flow
    if (this.state.dayNumber > 0 && this.state.day.speakQueue.length === 0) {
      await this.startDaySpeak();
      return;
    }
    await this.enterNightReady();
  }

  checkWin() {
    const alive = this.alivePlayers();
    const wolves = alive.filter((p) => isWolf(p.role));
    const goods = alive.filter((p) => !isWolf(p.role));
    const villagers = goods.filter((p) => p.role === ROLES.VILLAGER);
    const gods = goods.filter((p) => GOD_ROLES.has(p.role));

    if (wolves.length === 0) return "good";
    if (villagers.length === 0) return "wolf"; // 屠边：村民
    if (gods.length === 0) return "wolf"; // 屠边：神职
    // Also classic: wolves >= goods
    if (wolves.length >= goods.length) return "wolf";
    return null;
  }

  async endGame(winner) {
    this.state.phase = PHASE.GAME_OVER;
    this.state.winner = winner;
    this.state.day.speakEndsAt = null;
    this.log(winner === "good" ? "好人陣營勝利！" : "狼人陣營勝利！");
    // Reveal all roles in broadcast via special flag
    await this.persist();
    for (const [ws, att] of this.sessions) {
      const view = this.buildView(att.playerId);
      view.reveal = this.state.players.map((p) => ({
        id: p.id,
        nickname: p.nickname,
        role: p.role,
        alive: p.alive,
      }));
      this.send(ws, { type: "state", state: view });
    }
  }

  async handleRematch(ws) {
    const p = this.getPlayerByWs(ws);
    if (!p || p.id !== this.state.hostId) {
      this.send(ws, { type: "error", message: "Only host can rematch" });
      return;
    }
    const roomId = this.state.roomId;
    const hostId = this.state.hostId;
    const kept = this.state.players.map((pl, i) => ({
      id: pl.id,
      nickname: pl.nickname,
      color: pl.color,
      x: 0.82 + Math.random() * 0.1,
      y: 0.2 + (i % 8) * 0.08,
      zone: "waiting",
      connected: pl.connected,
      role: null,
      alive: true,
      seat: null,
      mathPoisoned: false,
      lastSeerResult: null,
    }));
    this.state = createInitialState(roomId);
    this.state.players = kept;
    this.state.hostId = hostId;
    this.log("再來一局 — 請重新走到就緒區");
    await this.persist();
    this.broadcastAll();
  }
}
