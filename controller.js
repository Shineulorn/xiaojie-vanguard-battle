// xiaojie-vanguard — battle.training Armor controller (Season 3)
//
// Written for the promotedby.ai battle.training bot bounty.
// Tactics, in short:
//   * Draft two MBTs + an APC. The APC (2x capture weight) anchors the heavy
//     centre while the MBT pair pushes with it so their guns overlap; early
//     on the squad takes the near flank, then rotates to the centre.
//   * Navigation uses Dijkstra distance fields precomputed in hello() from
//     every objective and from spawn, over tiles the rules say a hull can
//     enter (terrainSpeed > 0 — this is what keeps hulls out of Season 3
//     buildings, class 8). Movement follows the field gradient, so units
//     route around water, rock, ruins and buildings instead of grinding
//     into them.
//   * Focus fire: the whole squad shares one priority target (weakest /
//     highest-value contact), shells are led by target velocity, MBTs halt
//     before firing to kill move dispersion, and a friendly hull in the
//     firing lane holds the shot (Season 3 friendly fire).
//   * Scouts kite at gun range instead of brawling; crippled units reverse
//     away with their front armour to the enemy; artillery warnings and
//     blocked hulls trigger evasive moves.

const FP = 65536;
const FULL = 4096;

let rules, map, side, objectives = [], fields = [], spawnField = null;
let spawn = [0, 0], enemySpawn = [0, 0];
const memory = new Map();      // enemy id -> {c, tick}
const backoffUntil = new Map(); // unit id -> tick

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) =>
  Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function tileCost(tx, ty) {
  const sp = rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0;
  return sp > 0 ? FP / sp : Infinity; // road cheap, forest/ford expensive
}

// Distance field from a goal point: Dijkstra over 4-connected passable
// tiles with terrain costs, using a binary heap. (Kept lean: hello() has a
// CPU budget on the ladder, and this runs once per objective.)
function makeField(gx, gy) {
  const W = map.width, H = map.height;
  const field = new Float64Array(W * H).fill(Infinity);
  let sx = clamp(Math.floor(gx / FP), 0, W - 1), sy = clamp(Math.floor(gy / FP), 0, H - 1);
  if (!passableTile(sx, sy)) {
    outer: for (let r = 1; r < 12; r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
        if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  const heapD = [0], heapI = [sy * W + sx];
  field[sy * W + sx] = 0;
  while (heapD.length) {
    const d = heapD[0], idx = heapI[0];
    const ld = heapD.pop(), li = heapI.pop();
    if (heapD.length) {
      heapD[0] = ld; heapI[0] = li;
      let i = 0;
      for (;;) {
        let l = 2 * i + 1, r = l + 1, m = i;
        if (l < heapD.length && heapD[l] < heapD[m]) m = l;
        if (r < heapD.length && heapD[r] < heapD[m]) m = r;
        if (m === i) break;
        [heapD[i], heapD[m]] = [heapD[m], heapD[i]];
        [heapI[i], heapI[m]] = [heapI[m], heapI[i]];
        i = m;
      }
    }
    if (d > field[idx]) continue;
    const x = idx % W, y = (idx / W) | 0;
    for (let dir = 0; dir < 4; dir++) {
      const nx = x + [1, -1, 0, 0][dir], ny = y + [0, 0, 1, -1][dir];
      if (!passableTile(nx, ny)) continue;
      const ni = ny * W + nx;
      const nd = d + tileCost(nx, ny);
      if (nd < field[ni]) {
        field[ni] = nd;
        heapD.push(nd); heapI.push(ni);
        let i = heapD.length - 1;
        while (i > 0) {
          const par = (i - 1) >> 1;
          if (heapD[par] <= heapD[i]) break;
          [heapD[par], heapD[i]] = [heapD[i], heapD[par]];
          [heapI[par], heapI[i]] = [heapI[i], heapI[par]];
          i = par;
        }
      }
    }
  }
  return field;
}

// Waypoint: walk the field gradient tile by tile (4-connected, so never
// corner-cutting through buildings), then take the furthest path tile that
// is reachable in a straight, passable line.
function segmentClear(ax, ay, bx, by) {
  const steps = Math.max(2, Math.ceil(dist(ax, ay, bx, by) / (FP * 0.45)));
  for (let i = 1; i < steps; i++) {
    const x = ax + (bx - ax) * i / steps, y = ay + (by - ay) * i / steps;
    if (!passableTile(Math.floor(x / FP), Math.floor(y / FP))) return false;
  }
  return true;
}
function fieldWaypoint(field, u) {
  const W = map.width;
  let tx = clamp(Math.floor(u.x / FP), 0, W - 1), ty = clamp(Math.floor(u.y / FP), 0, map.height - 1);
  const path = [];
  for (let step = 0; step < 8; step++) {
    let best = null, bestVal = field[ty * W + tx];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = tx + dx, ny = ty + dy;
      if (!passableTile(nx, ny)) continue;
      if (field[ny * W + nx] < bestVal) { bestVal = field[ny * W + nx]; best = [nx, ny]; }
    }
    if (!best) break;
    path.push(best); tx = best[0]; ty = best[1];
  }
  if (!path.length) return null;
  for (let i = path.length - 1; i > 0; i--) {
    const wp = [path[i][0] * FP + FP / 2, path[i][1] * FP + FP / 2];
    if (segmentClear(u.x, u.y, wp[0], wp[1])) return wp;
  }
  return [path[0][0] * FP + FP / 2, path[0][1] * FP + FP / 2];
}

function drive(u, spec, goal, order, tick, slowNear) {
  if (!goal) return;
  const dGoal = dist(u.x, u.y, goal[0], goal[1]);
  if (dGoal < FP * 0.7) { order.throttle = 0; return; }
  let want = angleTo(u.x, u.y, goal[0], goal[1]);
  // if the tile ahead is impassable, fan out for a passable heading
  const ahead = (a, tiles) => {
    const rad = (a / FULL) * 2 * Math.PI;
    return passableTile(Math.floor((u.x + Math.cos(rad) * FP * tiles) / FP),
                        Math.floor((u.y + Math.sin(rad) * FP * tiles) / FP));
  };
  if (!ahead(want, 1.6) || !ahead(want, 2.6)) {
    for (const off of [170, -170, 341, -341, 512, -512, 683, -683, 1024, -1024, 1365, -1365]) {
      const a = (want + off) & (FULL - 1);
      if (ahead(a, 1.6) && ahead(a, 2.6)) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  let throttle = Math.abs(d) > 640 ? FP * 0.25 : Math.abs(d) > 256 ? FP * 0.6 : FP;
  if (slowNear && dGoal < FP * 3) throttle = Math.min(throttle, FP * 0.45);
  order.throttle = Math.round(throttle);
  if (u.blocked && tick >= (backoffUntil.get(u.id) ?? 0)) backoffUntil.set(u.id, tick + 14);
  if (tick < (backoffUntil.get(u.id) ?? 0)) {
    order.throttle = -Math.round(FP * 0.7);
    order.steer = (u.id & 1) ? FP : -FP;
  }
}

const KIND_VALUE = { artillery: 34, missile: 32, mbt: 26, apc: 20, engineer: 18, scout: 15, drone: 6 };

function pickFocus(contacts, units) {
  let best = null, bestScore = -Infinity;
  for (const c of contacts) {
    let nearest = Infinity;
    for (const u of units) if (u.alive) nearest = Math.min(nearest, dist(u.x, u.y, c.x, c.y));
    const score = (KIND_VALUE[c.kind] ?? 12)
      + (1 - c.hpFrac / FP) * 46          // finish wounded enemies first
      - nearest / FP * 0.55               // prefer targets we can all reach
      + (nearest < FP * 30 ? 10 : 0);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function predict(c, ticks) {
  const rad = (c.heading / FULL) * 2 * Math.PI;
  return [Math.round(c.x + (c.speed / FP) * ticks * Math.cos(rad) * FP),
          Math.round(c.y + (c.speed / FP) * ticks * Math.sin(rad) * FP)];
}

function laneBlocked(u, tx, ty, units) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (!len2) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.25) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives = h.objectives || [];
    fields = objectives.map(o => makeField(o.x, o.y));
    const sp = map.spawns[side], ep = map.spawns[1 - side];
    spawn = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    enemySpawn = [ep[0] * FP + FP / 2, ep[1] * FP + FP / 2];
    spawnField = makeField(spawn[0], spawn[1]);
    memory.clear(); backoffUntil.clear();
  },

  tick(o) {
    const units = o.units.filter(u => u.alive);
    for (const c of o.contacts) memory.set(c.id, { c, tick: o.tick });
    for (const [id, m] of memory) if (o.tick - m.tick > 240) memory.delete(id);

    const focus = pickFocus(o.contacts, units);
    // objective roles: heaviest = centre, the rest are flanks (nearest first)
    const order = objectives.map((ob, i) => i)
      .sort((a, b) => objectives[b].weight - objectives[a].weight);
    const centreIdx = order[0];
    const flankIdx = order.slice(1).sort((a, b) =>
      dist(spawn[0], spawn[1], objectives[a].x, objectives[a].y) -
      dist(spawn[0], spawn[1], objectives[b].x, objectives[b].y));

    const mbts = units.filter(u => u.kind === "mbt" || u.kind === "apc");
    const scouts = units.filter(u => u.kind !== "mbt" && u.kind !== "apc");
    const orders = [];

    for (const u of units) {
      const spec = rules.units[u.kind];
      const ord = { id: u.id };
      const isMbt = u.kind === "mbt" || u.kind === "apc";
      const roleIdx = isMbt ? mbts.indexOf(u) : scouts.indexOf(u);
      const hpFrac = u.hp / u.maxHp;

      // target: shared focus if reachable, else nearest contact
      let target = null, tDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < tDist) { tDist = d; target = c; }
      }
      if (focus && dist(u.x, u.y, focus.x, focus.y) < FP * 38) {
        target = focus; tDist = dist(u.x, u.y, focus.x, focus.y);
      }
      const remembered = !target && memory.size
        ? [...memory.values()].sort((a, b) => b.tick - a.tick)[0].c : null;

      // ---- movement goal -------------------------------------------------
      let goal = null, useField = null;
      const incoming = o.incoming.find(i => dist(u.x, u.y, i.x, i.y) < FP * 4.5 && i.ticks < 30);
      if (incoming) {
        const a = angleTo(incoming.x, incoming.y, u.x, u.y) + 1024; // sidestep
        goal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * FP * 6,
                u.y + Math.sin(a / FULL * 2 * Math.PI) * FP * 6];
      } else if (u.ammo === 0 && isMbt) {
        useField = spawnField; goal = spawn;               // go resupply
      } else if (target && tDist < FP * (isMbt ? 34 : 24)) {
        // combat positioning: MBTs hold 17–24 tiles, scouts kite at 14–17
        const want = FP * (u.kind === "mbt" ? 20 : u.kind === "apc" ? 11 : 15.5);
        const crippled = hpFrac < (isMbt ? 0.22 : 0.4);
        if (crippled && tDist < FP * 18) {
          goal = [u.x * 2 - target.x, u.y * 2 - target.y]; // reverse away, front to enemy
        } else if (tDist > want + FP * 3) {
          goal = [target.x, target.y];
        } else if (tDist < want - FP * 4) {
          goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        } else if (isMbt && u.reload > 14) {
          // while reloading, shuffle sideways to spoil enemy aim
          const a = angleTo(u.x, u.y, target.x, target.y) + (roleIdx ? 1024 : -1024);
          goal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * FP * 3,
                  u.y + Math.sin(a / FULL * 2 * Math.PI) * FP * 3];
        }
        // else: in the pocket — hold position (goal stays null)
      } else {
        // objective play
        let idx;
        if (u.kind === "apc") {
          idx = (o.tick > 260 || flankIdx.length === 0) ? centreIdx : flankIdx[0];
        } else if (isMbt) {
          idx = (o.tick > 320 || flankIdx.length === 0) ? centreIdx : flankIdx[0];
          // if centre is ours and quiet, one MBT may take the far flank
          const centre = objectives[centreIdx];
          if (centre && centre.owner === side && centre.state === "held" && !o.contacts.length
              && roleIdx === 1 && flankIdx.length > 1) idx = flankIdx[1];
        } else {
          idx = flankIdx.length ? flankIdx[Math.min(roleIdx, flankIdx.length - 1)] : centreIdx;
          const ob = objectives[idx];
          // flank secured and no fight: scout ahead toward the centre/enemy
          if (ob && ob.owner === side && ob.state === "held" && o.tick > 900 && !remembered)
            idx = centreIdx;
        }
        if (remembered && o.tick > 1500 && !o.contacts.length && isMbt
            && objectives[centreIdx]?.owner === side) {
          goal = [remembered.x, remembered.y];            // hunt the last sighting
        } else if (idx !== undefined && objectives[idx]) {
          const ob = objectives[idx];
          useField = fields[idx];
          // spread inside the capture radius instead of stacking on one tile
          const off = (roleIdx - 0.5) * FP * 2.2;
          goal = [ob.x + (isMbt ? off : -off), ob.y + (roleIdx ? FP * 1.6 : -FP * 1.6)];
          if (dist(u.x, u.y, ob.x, ob.y) < (ob.radius ?? FP * 5) * 0.75 && !target)
            goal = null;                                   // inside: sit and score
        } else {
          goal = [map.width * FP / 2, map.height * FP / 2];
        }
      }

      if (o.canMove && goal) {
        let wp = goal;
        if (useField && dist(u.x, u.y, goal[0], goal[1]) > FP * 4) {
          wp = fieldWaypoint(useField, u) || goal;
        }
        // separation: don't stack on a friendly hull
        for (const f of units) {
          if (f.id === u.id) continue;
          const d = dist(u.x, u.y, f.x, f.y);
          if (d > 0 && d < FP * 2.4) {
            wp = [wp[0] + (u.x - f.x) / d * FP * 1.5, wp[1] + (u.y - f.y) / d * FP * 1.5];
          }
        }
        drive(u, spec, wp, ord, o.tick, true);
      }

      // MBTs halt to shoot: moving dispersion is the difference between a
      // hit and a miss at 20+ tiles. Face the threat for front armour too.
      if (isMbt && target && tDist <= spec.gun.maxRange && u.reload <= 12) {
        ord.throttle = 0;
        const d = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
        if (Math.abs(d) > 128)
          ord.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
      }

      // ---- weapons -------------------------------------------------------
      if (target && spec.gun.mode === "direct") {
        const flight = Math.max(1, Math.round(tDist / Math.max(1, spec.gun.shellSpeed)));
        const [tx, ty] = predict(target, flight);
        ord.aimAt = [tx, ty];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, tx, ty))) <= spec.gun.aimTolerance;
        const canHit = target.kind !== "drone" || spec.gun.antiAir;
        if (u.reload === 0 && u.ammo !== 0 && aimed && canHit
            && tDist <= spec.gun.maxRange && tDist >= (spec.gun.minRange || 0)
            && !laneBlocked(u, tx, ty, units)) {
          ord.fire = true;
        }
      } else if (remembered && spec.gun.mode === "direct") {
        ord.aimAt = [remembered.x, remembered.y]; // turret pre-aimed at last sighting
      }
      orders.push(ord);
    }
    return { units: orders };
  },
};
