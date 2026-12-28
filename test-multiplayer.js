// 联机冒烟测试：2 个 headless 客户端
// A 创建房间 -> B 加入 -> 验证快照 -> A 射击 B -> 验证击杀 -> 验证 B 重生
const { io } = require('socket.io-client');

const URL = 'http://127.0.0.1:8081';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : ''));
}

async function main() {
  const A = io(URL), B = io(URL);
  await Promise.all([once(A, 'connect'), once(B, 'connect')]);
  check('两个客户端均连接成功', A.connected && B.connected);

  // A 创建房间
  const created = await emitAck(A, 'createRoom', '玩家A');
  check('A 创建房间', created.ok, 'room=' + created.roomId);
  const roomId = created.roomId;

  // 掩体系统验证
  check('房间生成掩体', Array.isArray(created.obstacles) && created.obstacles.length > 0,
    '掩体数=' + (created.obstacles ? created.obstacles.length : 0));

  // B 加入
  const joined = await emitAck(B, 'joinRoom', roomId, '玩家B');
  check('B 加入房间', joined.ok);

  // 等一个快照，验证两个玩家都在
  const state1 = await nextState(A);
  check('快照包含 2 名玩家', state1.players.length === 2,
    'players=' + state1.players.map(p => p.name).join(','));

  // B 站桩，A 移动靠近 B 并持续向 B 方向射击
  const pa = () => state1.players.find(p => p.id === created.playerId);
  const pb = () => state1.players.find(p => p.id === joined.playerId);
  const a = pa(), b = pb();
  check('A、B 位置已分配', a && b && a.x !== 0, 'A@(' + a.x + ',' + a.y + ') B@(' + b.x + ',' + b.y + ')');

  // A 追击 B（最多 20 秒）：卡住时垂直绕行避开掩体；kill 监听先挂上
  const killPromise = onceWithTimeout(B, 'kill', 45000);
  A.emit('input', { up: false, down: false, left: false, right: false, fire: false, aimDx: 1, aimDy: 0 });
  const step = 600;
  let dist = Infinity;
  let killedDuringChase = false;
  let stuck = 0, lastDist = Infinity, evadeUntil = 0, evadeDir = 1;
  for (let i = 0; i < step; i++) {
    const s = await nextState(A);
    const aa = s.players.find(p => p.id === created.playerId);
    const bb = s.players.find(p => p.id === joined.playerId);
    if (!aa || !bb) break;
    if (!bb.alive) { killedDuringChase = true; break; }
    const dx = bb.x - aa.x, dy = bb.y - aa.y;
    const len = Math.hypot(dx, dy) || 1;
    dist = len;
    // 卡住检测：距离不降反升
    if (len > lastDist + 3) stuck++; else stuck = 0;
    lastDist = len;
    if (i >= evadeUntil && stuck > 10) { evadeDir = -evadeDir; evadeUntil = i + 24; }
    // 移动方向（必要时绕行）
    let mvx = dx / len, mvy = dy / len;
    if (i < evadeUntil && stuck > 10) {
      const px = -mvy * evadeDir, py = mvx * evadeDir;
      mvx = px; mvy = py;
    }
    A.emit('input', {
      up: mvy < -0.3, down: mvy > 0.3, left: mvx < -0.3, right: mvx > 0.3,
      fire: true, aimDx: dx / len, aimDy: dy / len,
    });
    if (dist < 320) break;
  }
  check('A 接近 B（或追击中已击杀）', killedDuringChase || dist < 420,
    '距离=' + Math.round(dist) + (killedDuringChase ? '（追击中已击杀）' : ''));

  // 等待击杀事件（B 被 A 击杀）
  const kill = await killPromise;
  check('B 被 A 击杀（kill 事件）', !!kill && kill.killer === created.playerId && kill.victim === joined.playerId,
    kill ? 'killer=' + kill.killerName + ' victim=' + kill.victimName + ' killerKills=' + kill.killerKills : 'kill 事件超时');

  // 验证击杀后状态：B alive=false
  const state2 = await nextState(A);
  const b2 = state2.players.find(p => p.id === joined.playerId);
  check('击杀后 B 处于阵亡状态', b2 && !b2.alive, 'hp=' + b2.hp);

  // 等待 B 重生
  await new Promise(r => setTimeout(r, 3200));
  const state3 = await nextState(A);
  const b3 = state3.players.find(p => p.id === joined.playerId);
  check('B 已重生（alive=true）', b3 && b3.alive);

  A.close(); B.close();
  const failed = results.filter(r => !r.ok);
  console.log('==== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 ====');
  process.exit(failed.length ? 1 : 0);
}

function once(sock, ev) {
  return new Promise(res => sock.once(ev, res));
}
function onceWithTimeout(sock, ev, ms) {
  return new Promise(res => {
    const t = setTimeout(() => res(null), ms);
    sock.once(ev, (d) => { clearTimeout(t); res(d); });
  });
}
function emitAck(sock, ev, ...args) {
  return new Promise(res => sock.emit(ev, ...args, res));
}
function nextState(sock) {
  return once(sock, 'state');
}

main().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
