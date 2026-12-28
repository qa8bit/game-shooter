// ============================================================
// 联机射击游戏 - 服务器（权威模式）v3
// 新增：机器人对战 / 房主可调参数 / 弹匣换弹（扳机纪律）
// ============================================================
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.use(express.static('public'));

// ---- 基础参数 ----
const MAP_W = 2200, MAP_H = 1600;
const PLAYER_R = 16, BULLET_R = 4;
const PLAYER_SPEED = 265;
const TICK_MS = 33;        // ~30Hz 玩家快照
const BULLET_TICK = 2;     // 每 2 tick 广播一次子弹（~15Hz）
const BULLET_LIFE = 1.6;

// ---- 可调参数（默认值 + 合法范围） ----
const DEFAULT_CFG = {
  botCount: 3, botSkill: 0.5, maxPlayers: 8,
  playerHP: 100, bulletDamage: 12, fireCooldownMs: 160,
  bulletSpeed: 650, magSize: 18, reloadMs: 1200, respawnMs: 3000,
};
const CFG_RANGE = {
  botCount: [0, 7], botSkill: [0.15, 1], maxPlayers: [2, 8],
  playerHP: [40, 300], bulletDamage: [4, 60], fireCooldownMs: [60, 600],
  bulletSpeed: [350, 1200], magSize: [4, 60], reloadMs: [300, 4000], respawnMs: [500, 8000],
};
function clampCfg(cfg) {
  const out = { ...DEFAULT_CFG };
  if (!cfg || typeof cfg !== 'object') return out;
  for (const k of Object.keys(CFG_RANGE)) {
    const v = cfg[k];
    if (typeof v !== 'number' || !isFinite(v)) continue;
    const [lo, hi] = CFG_RANGE[k];
    out[k] = Math.max(lo, Math.min(hi, v));
    if (k === 'botSkill') out[k] = Math.round(out[k] * 100) / 100;
    else out[k] = Math.round(out[k]);
  }
  return out;
}

const rooms = new Map(); // roomId -> room

const COLORS = ['#4F8CFF', '#F472B6', '#34D399', '#FBBF24', '#A78BFA', '#F87171', '#22D3EE', '#FB923C'];
const BOT_NAMES = ['阿强', '铁柱', '老王', '小明', '大壮', '阿珍', '翠花', '狗蛋', '豪哥', '小美'];

// ---- 掩体生成 ----
function genObstacles() {
  const obs = [];
  let tries = 0;
  while (obs.length < 10 && tries < 300) {
    tries++;
    const w = 70 + Math.random() * 100;
    const h = 70 + Math.random() * 100;
    const x = 90 + Math.random() * (MAP_W - w - 180);
    const y = 90 + Math.random() * (MAP_H - h - 180);
    let ok = true;
    for (const o of obs) {
      if (x < o.x + o.w + 50 && x + w + 50 > o.x && y < o.y + o.h + 50 && y + h + 50 > o.y) { ok = false; break; }
    }
    if (ok) obs.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  }
  return obs;
}

function genRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do {
    id = '';
    for (let i = 0; i < 4; i++) id += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(id));
  return id;
}

function spawnPos(room) {
  for (let tries = 0; tries < 40; tries++) {
    const x = 60 + Math.random() * (MAP_W - 120);
    const y = 60 + Math.random() * (MAP_H - 120);
    let ok = true;
    for (const p of room.players.values()) {
      if (p.alive && Math.hypot(p.x - x, p.y - y) < 130) { ok = false; break; }
    }
    for (const o of room.obstacles) {
      if (x + PLAYER_R > o.x && x - PLAYER_R < o.x + o.w && y + PLAYER_R > o.y && y - PLAYER_R < o.y + o.h) { ok = false; break; }
    }
    if (ok) return { x, y };
  }
  return { x: 60 + Math.random() * (MAP_W - 120), y: 60 + Math.random() * (MAP_H - 120) };
}

// 圆形 vs AABB 碰撞推挤
function circleRectPush(px, py, r, o) {
  const nx = Math.max(o.x, Math.min(px, o.x + o.w));
  const ny = Math.max(o.y, Math.min(py, o.y + o.h));
  const dx = px - nx, dy = py - ny;
  const d2 = dx * dx + dy * dy;
  if (d2 >= r * r) return null;
  if (d2 > 0.0001) {
    const d = Math.sqrt(d2);
    return { x: (dx / d) * (r - d), y: (dy / d) * (r - d) };
  }
  const left = px - o.x, right = o.x + o.w - px;
  const top = py - o.y, bottom = o.y + o.h - py;
  const m = Math.min(left, right, top, bottom);
  if (m === left) return { x: -(r + left), y: 0 };
  if (m === right) return { x: r + right, y: 0 };
  if (m === top) return { x: 0, y: -(r + top) };
  return { x: 0, y: r + bottom };
}

// 线段 vs AABB（Liang-Barsky）
function segmentHitsRect(x1, y1, x2, y2, o) {
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - o.x, o.x + o.w - x1, y1 - o.y, o.y + o.h - y1];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return false; }
    else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
      else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
  }
  return true;
}

// 点到线段距离（用于子弹 vs 玩家）
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx, cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function lineOfSight(room, x1, y1, x2, y2) {
  for (const o of room.obstacles) {
    if (segmentHitsRect(x1, y1, x2, y2, o)) return false;
  }
  return true;
}

// ---- 机器人 ----
function makeBot(room, idx) {
  const pos = spawnPos(room);
  return {
    id: 'bot_' + room.id + '_' + idx,
    bot: true,
    name: '🤖' + BOT_NAMES[idx % BOT_NAMES.length],
    x: pos.x, y: pos.y, angle: Math.random() * Math.PI * 2,
    hp: room.cfg.playerHP, kills: 0, deaths: 0, alive: true, respawnAt: 0,
    lastShot: 0, mag: room.cfg.magSize, magSize: room.cfg.magSize,
    reloading: false, reloadEnd: 0, vx: 0, vy: 0,
    color: COLORS[(room.players.size + idx) % COLORS.length],
    input: { up: false, down: false, left: false, right: false, fire: false, aimDx: 1, aimDy: 0, reload: false },
    ai: {
      target: null, retargetAt: 0, wanderAt: 0, wx: 0, wy: 0,
      strafeDir: Math.random() < 0.5 ? -1 : 1,
      burstLeft: 0, nextBurstAt: 0,
    },
  };
}

function addBots(room) {
  const want = room.cfg.botCount;
  const bots = [...room.players.values()].filter(p => p.bot);
  while (bots.length < want) {
    const b = makeBot(room, room.botsSpawned++);
    room.players.set(b.id, b);
    bots.push(b);
    io.to(room.id).emit('playerJoined', { id: b.id, name: b.name, color: b.color });
  }
}

function removeBots(room) {
  const bots = [...room.players.values()].filter(p => p.bot);
  const want = room.cfg.botCount;
  while (bots.length > want) {
    const b = bots.pop();
    room.players.delete(b.id);
    io.to(room.id).emit('playerLeft', { id: b.id, name: b.name });
  }
}

// 机器人决策（每 tick 调用一次，写入 input 由统一逻辑执行）
function botThink(room, bot, now) {
  const cfg = room.cfg;
  const ai = bot.ai;
  const inp = bot.input;
  const dt = TICK_MS / 1000;
  inp.up = inp.down = inp.left = inp.right = false;
  inp.fire = false;

  if (now >= ai.retargetAt) {
    ai.retargetAt = now + 60 + (1 - cfg.botSkill) * 300; // 反应延迟随技能提升而降低
    let best = null, bestD = Infinity;
    for (const q of room.players.values()) {
      if (q === bot || !q.alive) continue;
      const d = Math.hypot(q.x - bot.x, q.y - bot.y);
      if (d < bestD) { best = q; bestD = d; }
    }
    ai.target = best;
  }
  const t = ai.target;

  if (!t || !t.alive) {
    // 无目标：随机游荡
    if (now >= ai.wanderAt) {
      ai.wanderAt = now + 1400 + Math.random() * 1600;
      ai.wx = 80 + Math.random() * (MAP_W - 160);
      ai.wy = 80 + Math.random() * (MAP_H - 160);
    }
    const dx = ai.wx - bot.x, dy = ai.wy - bot.y;
    const d = Math.hypot(dx, dy);
    if (d > 40) {
      inp.up = dy < 0; inp.down = dy > 0;
      inp.left = dx < 0; inp.right = dx > 0;
    }
    return;
  }

  const dx = t.x - bot.x, dy = t.y - bot.y;
  const dist = Math.hypot(dx, dy) || 1;
  const dirX = dx / dist, dirY = dy / dist;
  const perpX = -dirY * ai.strafeDir, perpY = dirX * ai.strafeDir;

  // 移动：逼近/拉开 + 横移走位
  const des = 200 + (1 - cfg.botSkill) * 180;
  let mx = 0, my = 0;
  if (dist > des + 70) { mx += dirX; my += dirY; }
  else if (dist < des - 70) { mx -= dirX * 0.8; my -= dirY * 0.8; }
  mx += perpX * 0.6; my += perpY * 0.6;

  // 前方障碍探测：被挡就反向横移
  const px = bot.x + mx * 75, py = bot.y + my * 75;
  let blocked = false;
  for (const o of room.obstacles) {
    if (px > o.x && px < o.x + o.w && py > o.y && py < o.y + o.h) { blocked = true; break; }
  }
  if (blocked) {
    ai.strafeDir *= -1;
    mx = perpX * 1.5; my = perpY * 1.5;
  }
  const ml = Math.hypot(mx, my);
  if (ml > 0.15) {
    inp.up = my / ml < -0.25; inp.down = my / ml > 0.25;
    inp.left = mx / ml < -0.25; inp.right = mx / ml > 0.25;
  }

  // 瞄准：预判目标移动 + 技能误差
  if (dist < 1150 && lineOfSight(room, bot.x, bot.y, t.x, t.y)) {
    const lead = dist / cfg.bulletSpeed;
    const tx = t.x + (t.vx || 0) * lead;
    const ty = t.y + (t.vy || 0) * lead;
    const want = Math.atan2(ty - bot.y, tx - bot.x);
    const err = (1 - cfg.botSkill) * 0.4;
    const ang = want + (Math.random() * 2 - 1) * err;
    bot.angle = ang;
    inp.aimDx = Math.cos(ang); inp.aimDy = Math.sin(ang);

    // 扳机纪律：短点射 + 停顿，准星未对齐不开枪
    if (now >= ai.nextBurstAt) {
      ai.burstLeft = 2 + Math.round(cfg.botSkill * 6);
      ai.nextBurstAt = now + 400 + (1 - cfg.botSkill) * 1600;
    }
    if (ai.burstLeft > 0 && bot.mag > 0 && !bot.reloading) {
      const angErr = Math.abs(normalizeAngle(want - bot.angle));
      const tol = 0.06 + (1 - cfg.botSkill) * 0.16;
      if (angErr < tol) { inp.fire = true; ai.burstLeft--; }
    }
  } else {
    ai.burstLeft = 0;
  }

  if (bot.mag <= 0 && !bot.reloading) inp.reload = true;
  if (Math.random() < dt * 0.12) ai.strafeDir *= -1;
}

// ---- 房间 tick ----
function tickRoom(room) {
  const now = Date.now();
  const hasHuman = [...room.players.values()].some(p => !p.bot);
  if (room.players.size === 0 || !hasHuman) { destroyRoom(room); return; }
  room.tick++;
  const dt = TICK_MS / 1000;
  const cfg = room.cfg;

  // 0) 机器人决策
  for (const p of room.players.values()) {
    if (p.bot && p.alive) botThink(room, p, now);
  }

  // 1) 更新玩家（人类 + 机器人共用同一套逻辑）
  for (const p of room.players.values()) {
    if (!p.alive) {
      if (p.respawnAt && now >= p.respawnAt) {
        const pos = spawnPos(room);
        p.x = pos.x; p.y = pos.y;
        p.hp = cfg.playerHP; p.alive = true; p.respawnAt = 0;
        p.mag = cfg.magSize; p.reloading = false;
      }
      continue;
    }

    // 换弹：到时完成 / 手动 R 或打空自动装填
    if (p.reloading && now >= p.reloadEnd) { p.reloading = false; p.mag = cfg.magSize; }
    if ((p.input.reload || p.mag <= 0) && !p.reloading && p.mag < cfg.magSize) {
      p.reloading = true;
      p.reloadEnd = now + cfg.reloadMs;
    }
    p.input.reload = false; // 边沿触发，消费掉

    const inp = p.input;
    let dx = 0, dy = 0;
    if (inp.up) dy -= 1;
    if (inp.down) dy += 1;
    if (inp.left) dx -= 1;
    if (inp.right) dx += 1;
    const oldX = p.x, oldY = p.y;
    if (dx || dy) {
      const len = Math.hypot(dx, dy);
      p.x += (dx / len) * PLAYER_SPEED * dt;
      p.y += (dy / len) * PLAYER_SPEED * dt;
    }
    // 掩体碰撞推挤（2 次迭代保持角落稳定）
    for (let it = 0; it < 2; it++) {
      for (const o of room.obstacles) {
        const push = circleRectPush(p.x, p.y, PLAYER_R, o);
        if (push) { p.x += push.x; p.y += push.y; }
      }
    }
    p.x = Math.max(PLAYER_R, Math.min(MAP_W - PLAYER_R, p.x));
    p.y = Math.max(PLAYER_R, Math.min(MAP_H - PLAYER_R, p.y));
    p.vx = (p.x - oldX) / dt; // 用于机器人预判
    p.vy = (p.y - oldY) / dt;

    if (inp.aimDx || inp.aimDy) p.angle = Math.atan2(inp.aimDy, inp.aimDx);

    // 开火：弹匣有弹且不在换弹中
    if (inp.fire && now - p.lastShot >= cfg.fireCooldownMs && !p.reloading && p.mag > 0) {
      p.lastShot = now;
      const ang = p.angle;
      room.bullets.push({
        id: room.nextBulletId++,
        x: p.x + Math.cos(ang) * (PLAYER_R + 8),
        y: p.y + Math.sin(ang) * (PLAYER_R + 8),
        ox: p.x + Math.cos(ang) * (PLAYER_R + 8),
        oy: p.y + Math.sin(ang) * (PLAYER_R + 8),
        vx: Math.cos(ang) * cfg.bulletSpeed,
        vy: Math.sin(ang) * cfg.bulletSpeed,
        owner: p.id,
        life: BULLET_LIFE,
      });
      p.mag--;
      if (room.bullets.length > 160) room.bullets.splice(0, room.bullets.length - 160);
    }
  }

  // 2) 更新子弹 + 碰撞（玩家 + 掩体）
  for (let i = room.bullets.length - 1; i >= 0; i--) {
    const b = room.bullets[i];
    b.ox = b.x; b.oy = b.y;
    b.x += b.vx * dt; b.y += b.vy * dt;
    b.life -= dt;
    if (b.life <= 0 || b.x < 0 || b.x > MAP_W || b.y < 0 || b.y > MAP_H) {
      room.bullets.splice(i, 1); continue;
    }
    let hitWall = false;
    for (const o of room.obstacles) {
      if (segmentHitsRect(b.ox, b.oy, b.x, b.y, o)) { hitWall = true; break; }
    }
    if (hitWall) { room.bullets.splice(i, 1); continue; }
    for (const p of room.players.values()) {
      if (p.id === b.owner || !p.alive) continue;
      if (distToSegment(p.x, p.y, b.ox, b.oy, b.x, b.y) < PLAYER_R + BULLET_R) {
        room.bullets.splice(i, 1);
        p.hp -= cfg.bulletDamage;
        if (p.hp <= 0) {
          p.hp = 0; p.alive = false; p.respawnAt = now + cfg.respawnMs; p.deaths++;
          const owner = room.players.get(b.owner);
          if (owner) owner.kills++;
          io.to(room.id).emit('kill', {
            killer: b.owner, killerName: owner ? owner.name : '?',
            victim: p.id, victimName: p.name, killerKills: owner ? owner.kills : 0,
          });
        }
        break;
      }
    }
  }

  // 3) 广播：玩家快照每 tick，子弹每 BULLET_TICK tick
  const snapshot = {
    t: now,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, x: Math.round(p.x), y: Math.round(p.y),
      angle: p.angle, hp: Math.max(0, Math.round(p.hp)), alive: p.alive,
      kills: p.kills, deaths: p.deaths, color: p.color,
      mag: p.mag, magSize: p.magSize, reloading: p.reloading, bot: !!p.bot,
    })),
  };
  io.to(room.id).emit('state', snapshot);

  if (room.tick % BULLET_TICK === 0) {
    io.to(room.id).emit('bullets', {
      bullets: room.bullets.map(b => ({ id: b.id, x: Math.round(b.x), y: Math.round(b.y), vx: b.vx, vy: b.vy })),
    });
  }
}

function createRoom() {
  const id = genRoomId();
  const room = {
    id,
    players: new Map(),
    bullets: [],
    obstacles: genObstacles(),
    nextBulletId: 1,
    tick: 0,
    botsSpawned: 0,
    cfg: { ...DEFAULT_CFG },
    hostId: null,
    timer: setInterval(() => tickRoom(room), TICK_MS),
  };
  rooms.set(id, room);
  return room;
}

function destroyRoom(room) {
  clearInterval(room.timer);
  rooms.delete(room.id);
}

function makePlayer(socket, room, name) {
  const pos = spawnPos(room);
  return {
    id: socket.id, name, x: pos.x, y: pos.y, angle: 0, hp: room.cfg.playerHP,
    kills: 0, deaths: 0, alive: true, respawnAt: 0, lastShot: 0,
    mag: room.cfg.magSize, magSize: room.cfg.magSize, reloading: false, reloadEnd: 0,
    vx: 0, vy: 0,
    color: COLORS[room.players.size % COLORS.length],
    input: { up: false, down: false, left: false, right: false, fire: false, aimDx: 1, aimDy: 0, reload: false },
  };
}

function broadcastCfg(room) {
  io.to(room.id).emit('cfg', { ...room.cfg, hostId: room.hostId });
}

// ---- Socket 处理 ----
io.on('connection', (socket) => {
  socket.data.room = null;

  const leaveRoom = () => {
    const room = socket.data.room;
    if (!room) return;
    const p = room.players.get(socket.id);
    if (p) room.players.delete(socket.id);
    socket.leave(room.id);
    socket.data.room = null;
    io.to(room.id).emit('playerLeft', { id: socket.id, name: p ? p.name : '?' });
    if (room.hostId === socket.id) {
      const first = [...room.players.values()].find(q => !q.bot);
      room.hostId = first ? first.id : null;
      broadcastCfg(room);
    }
    if (room.players.size === 0 || ![...room.players.values()].some(q => !q.bot)) destroyRoom(room);
  };

  socket.on('createRoom', (nameRaw, cfgRaw, cb) => {
    const name = String(nameRaw || '').trim().slice(0, 12) || '玩家';
    const room = createRoom();
    room.cfg = clampCfg(cfgRaw);
    const p = makePlayer(socket, room, name);
    room.players.set(socket.id, p);
    room.hostId = socket.id;
    socket.join(room.id);
    socket.data.room = room;
    io.to(room.id).emit('playerJoined', { id: p.id, name: p.name, color: p.color });
    addBots(room);
    if (typeof cb === 'function') cb({
      ok: true, roomId: room.id, playerId: p.id, obstacles: room.obstacles,
      cfg: { ...room.cfg, hostId: room.hostId },
    });
  });

  socket.on('joinRoom', (roomIdRaw, nameRaw, cb) => {
    const roomId = String(roomIdRaw || '').trim().toUpperCase();
    const room = rooms.get(roomId);
    if (!room) return cb && cb({ ok: false, error: '房间不存在' });
    if (room.players.size >= room.cfg.maxPlayers) return cb && cb({ ok: false, error: '房间已满' });
    const name = String(nameRaw || '').trim().slice(0, 12) || '玩家';
    const p = makePlayer(socket, room, name);
    room.players.set(socket.id, p);
    socket.join(room.id);
    socket.data.room = room;
    io.to(room.id).emit('playerJoined', { id: p.id, name: p.name, color: p.color });
    if (typeof cb === 'function') cb({
      ok: true, roomId: room.id, playerId: p.id, obstacles: room.obstacles,
      cfg: { ...room.cfg, hostId: room.hostId },
    });
  });

  socket.on('input', (data) => {
    const room = socket.data.room;
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p || !data) return;
    if (typeof data.up === 'boolean') p.input.up = data.up;
    if (typeof data.down === 'boolean') p.input.down = data.down;
    if (typeof data.left === 'boolean') p.input.left = data.left;
    if (typeof data.right === 'boolean') p.input.right = data.right;
    if (typeof data.fire === 'boolean') p.input.fire = data.fire;
    if (data.reload === true) p.input.reload = true;
    if (typeof data.aimDx === 'number' && typeof data.aimDy === 'number') {
      const len = Math.hypot(data.aimDx, data.aimDy);
      if (len > 0.01) { p.input.aimDx = data.aimDx / len; p.input.aimDy = data.aimDy / len; }
    }
  });

  socket.on('updateCfg', (cfgRaw, cb) => {
    const room = socket.data.room;
    if (!room) return cb && cb({ ok: false, error: '不在房间中' });
    if (room.hostId !== socket.id) return cb && cb({ ok: false, error: '只有房主能调整参数' });
    room.cfg = clampCfg({ ...room.cfg, ...(cfgRaw || {}) });
    for (const p of room.players.values()) {
      p.magSize = room.cfg.magSize;
      p.mag = Math.min(p.mag, room.cfg.magSize);
      p.hp = Math.min(p.hp, room.cfg.playerHP);
    }
    addBots(room);
    removeBots(room);
    broadcastCfg(room);
    if (typeof cb === 'function') cb({ ok: true });
  });

  socket.on('disconnect', leaveRoom);
});

const PORT = process.env.PORT || 8081;
server.listen(PORT, '127.0.0.1', () => {
  console.log('Shooter server v3: http://127.0.0.1:' + PORT);
});
