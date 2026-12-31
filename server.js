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
let zombieIdCounter = 1;

function rand(a, b) { return a + Math.random() * (b - a); }
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function spawnZombie() {
  const id = zombieIdCounter++;
  zombies.set(id, {
    id, x: rand(0, WORLD.w), y: rand(0, WORLD.h),
    hp: 100, angle: 0, state: 'idle', target: null
  });
}
for (let i = 0; i < 25; i++) spawnZombie();

function broadcastAll(obj) {
  const msg = JSON.stringify(obj);
  wss.clients.forEach(ws => { if (ws.readyState === 1) ws.send(msg); });
}

wss.on('connection', (ws) => {
  const id = crypto.randomUUID().slice(0, 8);
  ws.playerId = id;

  players.set(id, {
    id, name: 'Survivor', x: WORLD.w / 2, y: WORLD.h / 2,
    angle: 0, hp: 100, score: 0, hunger: 100, infected: 0
  });

  ws.send(JSON.stringify({
    type: 'init', you: id, world: WORLD,
    zombies: [...zombies.values()], players: [...players.values()]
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
          best.hp -= rand(30, 55);
          if (best.hp <= 0) {
            zombies.delete(best.id);
            p.score += 10;
            setTimeout(spawnZombie, 4000);
          }
        }
        broadcastAll({ type: 'shot', x: p.x, y: p.y, angle: p.angle, by: id });
        break;
      }
      case 'bite': {
        p.hp -= 12;
        p.infected = Math.min(100, p.infected + 25);
        if (p.hp <= 0) {
          p.hp = 0;
          broadcastAll({ type: 'playerDied', id, name: p.name });
          setTimeout(() => {
            if (!players.has(id)) return;
            const np = players.get(id);
            np.hp = 100; np.infected = 0; np.x = WORLD.w / 2; np.y = WORLD.h / 2;
            broadcastAll({ type: 'playerRespawn', player: np });
          }, 3000);
        }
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
  for (const z of zombies.values()) {
    let nearest = null, nd = Infinity;
    for (const p of players.values()) {
      if (p.hp <= 0) continue;
      const d = dist(z, p);
      if (d < nd) { nd = d; nearest = p; }
    }
    if (nearest && nd < 350) {
      z.state = 'chase'; z.target = nearest.id;
      const ang = Math.atan2(nearest.y - z.y, nearest.x - z.x);
      z.angle = ang;
      z.x += Math.cos(ang) * 1.6;
      z.y += Math.sin(ang) * 1.6;
    } else {
      z.state = 'idle'; z.target = null;
    }
    z.x = Math.max(0, Math.min(WORLD.w, z.x));
    z.y = Math.max(0, Math.min(WORLD.h, z.y));
  }
  broadcastAll({
    type: 'state',
    players: [...players.values()],
    zombies: [...zombies.values()]
  });
}, 100);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`DEAD SIGNAL running on port ${PORT}`);
});
