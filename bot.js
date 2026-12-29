// Northstar v2 (local only, not uploaded): hold objectives, Dijkstra flow fields,
// contact memory + lead + dodge, team focus fire. Ideas adapted from public repos
// xiaolin-vanguard (MIT) and vaultguard-battle-bot (MIT): flow-field navigation,
// objective assignment, multi-draft local selection. Own implementation.
const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "scout", "scout"];
let rules, map, side, W, H, pass, fields = [], spawnField = null, spawnPt = null;
let memory = new Map(); // id -> {x,y,vx,vy,last,kind,hpFrac}
let unitState = new Map();
let assignCache = null, assignTick = -99, sortedCache = null;

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Dijkstra distance field (in tiles, terrain-weighted) from a tile; 4-connected, no corner cutting
function makeField(gx, gy) {
  // BFS distance field (tiles), 4-connected; terrain preference applied when sampling headings
  const f = new Float32Array(W * H).fill(Infinity);
  const q = new Int32Array(W * H); let qh = 0, qt = 0;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const x = gx + dx, y = gy + dy;
    if (x < 0 || y < 0 || x >= W || y >= H || !pass[y * W + x]) continue;
    const c = Math.hypot(dx, dy) * 0.5;
    if (c < f[y * W + x]) { f[y * W + x] = c; q[qt++] = y * W + x; }
  }
  while (qh < qt) {
    const i = q[qh++], x = i % W;
    const nc = f[i] + 1;
    if (x + 1 < W && pass[i + 1] && nc < f[i + 1]) { f[i + 1] = nc; q[qt++] = i + 1; }
    if (x > 0 && pass[i - 1] && nc < f[i - 1]) { f[i - 1] = nc; q[qt++] = i - 1; }
    if (i + W < W * H && pass[i + W] && nc < f[i + W]) { f[i + W] = nc; q[qt++] = i + W; }
    if (i - W >= 0 && pass[i - W] && nc < f[i - W]) { f[i - W] = nc; q[qt++] = i - W; }
  }
  return f;
}
const fieldAt = (f, x, y) => {
  const tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, H - 1);
  return f[ty * W + tx];
};
// steer down the field: sample a ring, pick lowest field value (with slight forward bias)
function fieldHeading(f, u) {
  let best = null, bestV = Infinity;
  const cur = fieldAt(f, u.x, u.y);
  for (let k = 0; k < 24; k++) {
    const a = k / 24 * 2 * Math.PI;
    const px = u.x + Math.cos(a) * FP * 2.6, py = u.y + Math.sin(a) * FP * 2.6;
    const tx = Math.floor(px / FP), ty = Math.floor(py / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H || !pass[ty * W + tx]) continue;
    const v = fieldAt(f, px, py) - (rules.terrainSpeed[map.terrain[ty * W + tx]] / FP - 1) * 1.2;
    if (v < bestV) { bestV = v; best = [px, py]; }
  }
  if (!best || bestV >= cur - 0.05) return null; // arrived / local min
  return angleTo(u.x, u.y, best[0], best[1]);
}
// approximate LOS: sample tiles, blocked by ruin/building or high ground above sight line, forest count
function losClear(ax, ay, bx, by) {
  const d = dist(ax, ay, bx, by) / FP;
  const steps = Math.max(2, Math.ceil(d * 1.5));
  const ha = map.heights[clamp(Math.floor(ay / FP), 0, H - 1) * W + clamp(Math.floor(ax / FP), 0, W - 1)];
  const hb = map.heights[clamp(Math.floor(by / FP), 0, H - 1) * W + clamp(Math.floor(bx / FP), 0, W - 1)];
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const tx = Math.floor((ax + (bx - ax) * t) / FP), ty = Math.floor((ay + (by - ay) * t) / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
    const idx = ty * W + tx, terr = map.terrain[idx];
    if (terr === 6 || terr === 8) return false;
    if (terr === 1) { forest++; if (forest > 6) return false; }
    const sight = ha + (hb - ha) * t + 14;
    if (map.heights[idx] > sight + 18) return false;
  }
  return true;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    memory = new Map(); unitState = new Map(); assignCache = null; assignTick = -99;
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    fields = (h.objectives || []).map(o => makeField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    const sp = map.spawns[side];
    spawnPt = [(sp[0] + 0.5) * FP, (sp[1] + 0.5) * FP];
    spawnField = makeField(sp[0], sp[1]);
  },
  tick(o) {
    const objs = o.objectives || [];
    const alive = o.units.filter(u => u.alive);
    // --- contact memory with velocity ---
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      const m = memory.get(c.id);
      if (m && o.tick > m.last) {
        const dt = o.tick - m.last;
        const nvx = (c.x - m.x) / dt, nvy = (c.y - m.y) / dt;
        m.vx = m.vx * 0.5 + nvx * 0.5; m.vy = m.vy * 0.5 + nvy * 0.5;
        m.x = c.x; m.y = c.y; m.last = o.tick; m.kind = c.kind; m.hpFrac = c.hpFrac;
      } else memory.set(c.id, { x: c.x, y: c.y, vx: 0, vy: 0, last: o.tick, kind: c.kind, hpFrac: c.hpFrac });
    }
    for (const [id, m] of memory) if (o.tick - m.last > 400) memory.delete(id);
    const memList = [...memory.entries()].map(([id, m]) => ({ id, ...m, age: o.tick - m.last,
      px: m.x + m.vx * Math.min(o.tick - m.last, 60), py: m.y + m.vy * Math.min(o.tick - m.last, 60) }));

    // --- team focus target: killable + reachable ---
    let teamTarget = null, ttScore = Infinity;
    for (const c of o.contacts) {
      if (c.kind === "drone") continue;
      let near = Infinity;
      for (const u of alive) if (u.kind !== "drone") near = Math.min(near, dist(u.x, u.y, c.x, c.y) / FP);
      const s = (c.hpFrac / FP) * 30 + near * 0.7;
      if (s < ttScore) { ttScore = s; teamTarget = c; }
    }

    // --- objective assignment ---
    const myScore = o.score[side], enScore = o.score[1 - side];
    const remain = rules.maxTicks - o.tick;
    const totalW = objs.reduce((s, x) => s + x.weight, 0) || 1;
    const lead = myScore - enScore;
    const defendMode = o.tick > 2000 && lead > remain * totalW * 0.35;
    let sorted, assign;
    if (assignCache && o.tick - assignTick < 15) { assign = assignCache; sorted = sortedCache; }
    else {
      // value of each objective now
      const objVal = objs.map((ob, i) => {
        let v = ob.weight;
        if (ob.owner === side && ob.state === "held") v *= defendMode ? 2.2 : 1.15; // keep what we hold
        if (ob.owner === (1 - side)) v *= 1.25; // contest theirs
        if (ob.state === "contested") v *= 1.5;
        // centre heavy point opens at tick 500 in s3; don't over-commit before then
        if (ob.weight >= 3 && o.tick < 320) v *= 0.45;
        // enemies remembered near it -> needs defenders / is dangerous
        let enNear = 0;
        for (const m of memList) if (m.age < 200 && dist(m.px, m.py, ob.x, ob.y) < ob.radius + FP * 14) enNear++;
        return { i, v, enNear };
      });
      sorted = objVal.slice().sort((a, b) => b.v - a.v);
      // assign ground units: holders first (apc>mbt>engineer>scout), one per objective by value,
      // extras to heaviest contested / threatened objective
      const ground = alive.filter(u => u.kind !== "drone");
      const holderRank = { apc: 0, mbt: 1, engineer: 2, scout: 3, missile: 4, artillery: 5 };
      assign = new Map(); // unitId -> objective index
      const pool = ground.slice().sort((a, b) => (holderRank[a.kind] ?? 9) - (holderRank[b.kind] ?? 9));
      const taken = new Set();
      for (const { i } of sorted) {
        // closest suitable unassigned unit (field distance), preferring holder kinds for heavy points
        let bestU = null, bestC = Infinity;
        for (const u of pool) {
          if (taken.has(u.id) || u.kind === "artillery" || u.kind === "missile") continue;
          const c = fieldAt(fields[i], u.x, u.y) + (holderRank[u.kind] ?? 9) * 6;
          if (c < bestC) { bestC = c; bestU = u; }
        }
        if (bestU) { assign.set(bestU.id, i); taken.add(bestU.id); }
      }
      for (const u of pool) {
        if (taken.has(u.id)) continue;
        // extras: go where fight is: heaviest objective with enemies near, else heaviest
        const fight = sorted.find(s => s.enNear > 0) || sorted[0];
        if (fight) assign.set(u.id, fight.i);
        taken.add(u.id);
      }
      assignCache = assign; sortedCache = sorted; assignTick = o.tick;
    }
    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const st = unitState.get(u.id) || { unstickUntil: 0 };
      unitState.set(u.id, st);
      // own target: team target if in range, else nearest contact (drones only for AA kinds)
      let target = null, tDist = Infinity;
      const canAA = spec.gun.antiAir || (spec.secondary && true);
      for (const c of o.contacts) {
        if (c.kind === "drone" && !spec.gun.antiAir && u.kind !== "engineer") continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const bonus = teamTarget && c.id === teamTarget.id ? FP * 9 : 0;
        if (d - bonus < tDist) { tDist = d - bonus; target = c; }
      }
      if (target) tDist = dist(u.x, u.y, target.x, target.y);
      const mem = target ? memory.get(target.id) : null;

      // --- decide goal ---
      let goalField = null, goalPt = null, holdHere = false;
      const oi = assign.get(u.id);
      const ob = oi !== undefined ? objs[oi] : null;
      if (u.kind === "drone") {
        // spot over heaviest objective / team target, flee AA
        const anchor = teamTarget || (sorted[0] ? objs[sorted[0].i] : null);
        goalPt = anchor ? [anchor.x, anchor.y] : spawnPt;
        let flee = null;
        for (const c of o.contacts) if (dist(u.x, u.y, c.x, c.y) < FP * 17) flee = c;
        if (flee) goalPt = [u.x * 2 - flee.x, u.y * 2 - flee.y];
      } else if (u.kind === "artillery") {
        goalPt = null; // stay back, handled below
        if (target && tDist < FP * 16) goalField = spawnField;
      } else if (u.kind === "missile") {
        if (target && tDist < FP * 10) goalField = spawnField;
        else if (ob) { goalField = fields[oi]; goalPt = [ob.x, ob.y]; }
      } else if (ob) {
        goalField = fields[oi]; goalPt = [ob.x, ob.y];
        const dObj = dist(u.x, u.y, ob.x, ob.y);
        if (dObj < ob.radius * 0.75) holdHere = true; // inside: stay and hold
      }
      // low hp retreat toward spawn (but holders on a held point stay if defendMode)
      const lowHp = u.hp < u.maxHp * 0.3;
      if (lowHp && target && tDist < FP * 22 && !(holdHere && defendMode) && u.kind !== "drone") {
        goalField = spawnField; goalPt = spawnPt; holdHere = false;
      }
      if (u.kind === "mbt" && u.ammo === 0) { goalField = spawnField; goalPt = spawnPt; holdHere = false; }

      // --- dodge incoming artillery ---
      let dodgePt = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.6 && u.kind !== "drone") {
          const a = Math.atan2(u.y - inc.y, u.x - inc.x) + Math.PI / 2;
          dodgePt = [u.x + Math.cos(a) * FP * 6, u.y + Math.sin(a) * FP * 6];
        }
      }

      // --- movement ---
      let want = null, throttle = FP;
      const inRange = target && spec.gun.maxRange && tDist <= spec.gun.maxRange * 0.92 && losClear(u.x, u.y, target.x, target.y);
      if (dodgePt && o.canMove) {
        want = angleTo(u.x, u.y, dodgePt[0], dodgePt[1]);
      } else if (u.kind === "scout" && target && tDist < FP * 20) {
        // kite: keep 12-16 tiles, orbit
        const away = angleTo(target.x, target.y, u.x, u.y);
        const orbit = away + (tDist < FP * 12 ? 0 : tDist > FP * 16 ? 2048 : 1024);
        want = orbit & (FULL - 1);
        if (holdHere && tDist > FP * 14) want = null;
      } else if (holdHere && (!target || inRange || tDist > FP * 26)) {
        want = null; // hold position, shoot
      } else if (inRange && (u.kind === "mbt" || u.kind === "apc") && !lowHp) {
        want = null; // halt to fire (no dispersion)
      } else if (goalField && o.canMove) {
        want = fieldHeading(goalField, u);
        if (want === null && goalPt && dist(u.x, u.y, goalPt[0], goalPt[1]) > FP * 2) want = angleTo(u.x, u.y, goalPt[0], goalPt[1]);
      } else if (goalPt && o.canMove && dist(u.x, u.y, goalPt[0], goalPt[1]) > FP * 3) {
        want = angleTo(u.x, u.y, goalPt[0], goalPt[1]);
      }
      if (want !== null && o.canMove) {
        // friendly separation
        for (const a of alive) {
          if (a.id === u.id || a.kind === "drone" || u.kind === "drone") continue;
          const d = dist(u.x, u.y, a.x, a.y);
          if (d < FP * 1.7 && d > 0) {
            const awayA = angleTo(a.x, a.y, u.x, u.y);
            want = (want + Math.round(angDiff(want, awayA) * 0.45)) & (FULL - 1);
          }
        }
        if (u.blocked && o.tick > st.unstickUntil) st.unstickUntil = o.tick + 14;
        if (o.tick < st.unstickUntil) { order.throttle = -FP; order.steer = FP; }
        else {
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
          order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : throttle;
        }
      }

      // --- weapons ---
      if (target && u.kind !== "drone") {
        const lead = spec.gun.shellSpeed ? clamp(tDist / spec.gun.shellSpeed, 0, 30) : 0;
        const aimX = Math.round(target.x + (mem ? mem.vx * lead : 0));
        const aimY = Math.round(target.y + (mem ? mem.vy * lead : 0));
        // friendly in lane?
        let laneBlocked = false;
        if (spec.gun.mode === "direct") {
          for (const a of alive) {
            if (a.id === u.id || a.kind === "drone") continue;
            const vx = target.x - u.x, vy = target.y - u.y, L2 = vx * vx + vy * vy;
            if (!L2) continue;
            const t = ((a.x - u.x) * vx + (a.y - u.y) * vy) / L2;
            if (t > 0.08 && t < 0.92) {
              const px = u.x + vx * t, py = u.y + vy * t;
              if (dist(a.x, a.y, px, py) < FP * 0.85) { laneBlocked = true; break; }
            }
          }
        }
        if (u.kind === "missile") {
          order.target = target.id;
          order.aimAt = [aimX, aimY];
          if (u.reload === 0 && u.lockTarget === target.id && u.lockTicks >= (spec.gun.lockTicks || 40) &&
              tDist >= spec.gun.minRange && tDist <= spec.gun.maxRange) order.fire = true;
        } else if (spec.gun.mode === "direct") {
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= spec.gun.aimTolerance;
          if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange && !laneBlocked &&
              losClear(u.x, u.y, target.x, target.y)) order.fire = [aimX, aimY];
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && tDist >= spec.gun.minRange && tDist <= spec.gun.maxRange) order.fire = [aimX, aimY];
          else if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
        } else if (spec.secondary) {
          // engineer MG fires along hull
          if (u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
        }
      } else if (u.kind === "artillery" && u.reload === 0) {
        // blind fire on freshest memory cluster
        let best = null;
        for (const m of memList) if (m.age < 120 && m.kind !== "drone") { best = m; break; }
        if (best) {
          const d = dist(u.x, u.y, best.px, best.py);
          if (d >= spec.gun.minRange && d <= spec.gun.maxRange) order.fire = [Math.round(best.px), Math.round(best.py)];
        }
      }
      // engineer abilities: smoke when targeted close, mine on held objective
      if (u.kind === "engineer" && u.charges) {
        if (target && tDist < FP * 15 && u.charges.smoke > 0 && o.tick % 200 === 0) order.ability = "smoke";
        else if (holdHere && u.charges.mine > 0 && o.tick % 300 === 0) order.ability = "mine";
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
