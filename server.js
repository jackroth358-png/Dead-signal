const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/play', (req, res) => res.sendFile(path.join(__dirname, 'public/play.html')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const WORLD = { w: 2400, h: 1600 };
const players = new Map();
const zombies = new Map();
const loot = new Map();
let zombieIdCounter = 1;
let lootIdCounter = 1;

function rand(a, b) { return a + Math.random() * (b - a); }
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function spawnZombie(type = 'walker') {
  const id = zombieIdCounter++;
  const stats = {
    walker:  { hp: 100, speed: 1.4, damage: 12 },
    runner:  { hp: 70,  speed: 2.4, damage: 10 },
    brute:   { hp: 220, speed: 1.0, damage: 25 }
  }[type];

  zombies.set(id, {
    id, type, x: rand(0, WORLD.w), y: rand(0, WORLD.h),
    hp: stats.hp, maxHp: stats.hp, speed: stats.speed, damage: stats.damage,
    angle: 0, state: 'idle', target: null, lastAttack: 0
  });
}
for (let i = 0; i < 25; i++) spawnZombie('walker');
for (let i = 0; i < 6; i++) spawnZombie('runner');
for (let i = 0; i < 3; i++) spawnZombie('brute');

function spawnLoot() {
  const id = lootIdCounter++;
  const types = ['bandage', 'food', 'ammo', 'antibiotics'];
  const type = types[Math.floor(Math.random() * types.length)];
  loot.set(id, { id, type, x: rand(50, WORLD.w - 50), y: rand(50, WORLD.h - 50) });
}
for (let i = 0; i < 40; i++) spawnLoot();

function broadcastAll(obj) {
  const msg = JSON.stringify(obj);
  wss.clients.forEach(ws => { if (ws.readyState === 1) ws.send(msg); });
}

wss.on('connection', (ws) => {
  const id = crypto.randomUUID().slice(0, 8);
  ws.playerId = id;

  players.set(id, {
    id, name: 'Survivor', x: WORLD.w / 2, y: WORLD.h / 2,
    angle: 0, hp: 100, score: 0, hunger: 100, infected: 0,
    bleeding: false, legBroken: false, ammo: 12, meds: 0, food: 1, bandages: 1
  });

  ws.send(JSON.stringify({
    type: 'init', you: id, world: WORLD,
    zombies: [...zombies.values()], players: [...players.values()],
    loot: [...loot.values()]
  }));
  broadcastAll({ type: 'playerJoin', player: players.get(id) });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const p = players.get(id);
    if (!p) return;

    switch (msg.type) {
      case 'move':
        p.x = Math.max(20, Math.min(WORLD.w - 20, msg.x));
        p.y = Math.max(20, Math.min(WORLD.h - 20, msg.y));
        p.angle = msg.angle || 0;
        break;
      case 'setName':
        p.name = String(msg.name || 'Survivor').slice(0, 16);
        break;
      case 'shoot': {
        if (p.ammo <= 0) return;
        p.ammo--;
        const range = 420;
        const dx = Math.cos(p.angle), dy = Math.sin(p.angle);
        let best = null, bestDist = Infinity;
        for (const z of zombies.values()) {
          const zx = z.x - p.x, zy = z.y - p.y;
          const d = Math.hypot(zx, zy);
          if (d > range) continue;
          const dot = (zx * dx + zy * dy) / (d || 1);
          if (dot > 0.985 && d < bestDist) { best = z; bestDist = d; }
        }
        if (best) {
          best.hp -= rand(35, 60);
          if (best.hp <= 0) {
            zombies.delete(best.id);
            p.score += best.type === 'brute' ? 50 : best.type === 'runner' ? 20 : 10;
            if (Math.random() < 0.4) spawnLoot();
            setTimeout(() => spawnZombie(Math.random() < 0.15 ? 'runner' : 'walker'), 4000);
          }
        }
        // Gunshot noise attracts nearby zombies
        for (const z of zombies.values()) {
          if (dist(z, p) < 600) z.state = 'chase', z.target = p.id;
        }
        broadcastAll({ type: 'shot', x: p.x, y: p.y, angle: p.angle, by: id });
        break;
      }
      case 'reload':
        p.ammo = 12;
        break;
      case 'bite': {
        if (Date.now() - p.lastBite < 1000) return;
        p.lastBite = Date.now();
        const dmg = msg.damage || 12;
        p.hp -= dmg;
        p.infected = Math.min(100, p.infected + 25);
        p.bleeding = true;
        if (Math.random() < 0.15) p.legBroken = true;
        if (p.hp <= 0) {
          p.hp = 0;
          broadcastAll({ type: 'playerDied', id, name: p.name });
          setTimeout(() => {
            if (!players.has(id)) return;
            const np = players.get(id);
            np.hp = 100; np.infected = 0; np.x = WORLD.w / 2; np.y = WORLD.h / 2;
            np.bleeding = false; np.legBroken = false; np.hunger = 100;
            broadcastAll({ type: 'playerRespawn', player: np });
          }, 3000);
        }
        break;
      }
      case 'useItem': {
        const item = msg.item;
        if (item === 'bandage' && p.bleeding) { p.bleeding = false; }
        else if (item === 'food') { p.hunger = Math.min(100, p.hunger + 40); }
        else if (item === 'antibiotics') { p.infected = Math.max(0, p.infected - 50); }
        break;
      }
      case 'pickup': {
        const item = loot.get(msg.lootId);
        if (!item) return;
        if (dist(item, p) > 60) return;
        if (item.type === 'ammo') p.ammo = Math.min(12, p.ammo + 6);
        else if (item.type === 'food') p.food++;
        else if (item.type === 'bandage') p.bandages++;
        else if (item.type === 'antibiotics') p.meds++;
        p.score += 5;
        loot.delete(item.id);
        broadcastAll({ type: 'lootTaken', id: item.id });
        setTimeout(spawnLoot, 5000);
        break;
      }
      case 'chat':
        broadcastAll({ type: 'chat', name: p.name, text: String(msg.text).slice(0, 200) });
        break;
    }
  });

  ws.on('close', () => {
    players.delete(id);
    broadcastAll({ type: 'playerLeave', id });
  });
});

setInterval(() => {
  // Zombie AI
  for (const z of zombies.values()) {
    let nearest = null, nd = Infinity;
    for (const p of players.values()) {
      if (p.hp <= 0) continue;
      const d = dist(z, p);
      if (d < nd) { nd = d; nearest = p; }
    }
    if (nearest && nd < 450) {
      z.state = 'chase'; z.target = nearest.id;
      const ang = Math.atan2(nearest.y - z.y, nearest.x - z.x);
      z.angle = ang;
      z.x += Math.cos(ang) * z.speed;
      z.y += Math.sin(ang) * z.speed;
      if (nd < 35 && Date.now() - (z.lastAttack || 0) > 1200) {
        z.lastAttack = Date.now();
        nearest.hp -= z.damage;
        nearest.infected = Math.min(100, nearest.infected + 20);
        nearest.bleeding = true;
        if (Math.random() < 0.1) nearest.legBroken = true;
        if (nearest.hp <= 0) {
          nearest.hp = 0;
          broadcastAll({ type: 'playerDied', id: nearest.id, name: nearest.name });
        }
      }
    } else {
      z.state = 'idle'; z.target = null;
    }
    z.x = Math.max(0, Math.min(WORLD.w, z.x));
    z.y = Math.max(0, Math.min(WORLD.h, z.y));
  }

  // Player realism: bleeding, hunger, infection
  for (const p of players.values()) {
    if (p.hp <= 0) continue;
    if (p.bleeding) p.hp = Math.max(0, p.hp - 0.5);
    p.hunger = Math.max(0, p.hunger - 0.05);
    if (p.hunger <= 0) p.hp = Math.max(0, p.hp - 0.1);
    if (p.infected > 0) p.hp = Math.max(0, p.hp - p.infected / 5000);
    if (p.hp <= 0) {
      broadcastAll({ type: 'playerDied', id: p.id, name: p.name });
    }
  }

  broadcastAll({
    type: 'state',
    players: [...players.values()],
    zombies: [...zombies.values()],
    loot: [...loot.values()]
  });
}, 100);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`DEAD SIGNAL running on port ${PORT}`);
});
