// Vercel Serverless Function: /api/ranking
// コースごとのクリアタイム世界ランキング（タイムが小さいほど上位）
// 必要な環境変数（Vercel の Storage で Upstash Redis を接続すると自動で入ります）
//   KV_REST_API_URL / KV_REST_API_TOKEN  または  UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
// ADOMINで一応はいれるようにした

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const TOP = 20;
const KEEP = 200;

async function redis(cmds) {
  const r = await fetch(URL_ + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map((x) => x.result);
}

const okPid = (p) => typeof p === 'string' && /^[a-z0-9]{6,32}$/.test(p);
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f\t]/g, '').trim().slice(0, 10);

// 同じ pid の記録を全コースで新しい名前に付け替える
async function renameAll(pid, name) {
  let cur = '0';
  for (let n = 0; n < 50; n++) {
    const [r] = await redis([['SCAN', cur, 'MATCH', 'rank:*', 'COUNT', 200]]);
    cur = String(r[0]);
    for (const key of r[1]) {
      const [flat] = await redis([['ZRANGE', key, 0, -1, 'WITHSCORES']]);
      const cmds = [];
      for (let i = 0; i < flat.length; i += 2) {
        const [nm, car, p] = flat[i].split('\t');
        if (p === pid && nm !== name) {
          cmds.push(['ZREM', key, flat[i]], ['ZADD', key, 'LT', String(flat[i + 1]), name + '\t' + car + '\t' + pid]);
        }
      }
      if (cmds.length) await redis(cmds);
    }
    if (cur === '0') break;
  }
}

// 同じ pid の記録を全コースから削除する
async function resetAll(pid) {
  let cur = '0';
  for (let n = 0; n < 50; n++) {
    const [r] = await redis([['SCAN', cur, 'MATCH', 'rank:*', 'COUNT', 200]]);
    cur = String(r[0]);
    for (const key of r[1]) {
      const [flat] = await redis([['ZRANGE', key, 0, -1]]);
      const cmds = flat.filter((m) => m.split('\t')[2] === pid).map((m) => ['ZREM', key, m]);
      if (cmds.length) await redis(cmds);
    }
    if (cur === '0') break;
  }
}

// 管理用：端末IDの無い古い記録（旧版で送られたもの）を全コースから削除する
async function purgeLegacy() {
  let cur = '0', removed = 0;
  for (let n = 0; n < 50; n++) {
    const [r] = await redis([['SCAN', cur, 'MATCH', 'rank:*', 'COUNT', 200]]);
    cur = String(r[0]);
    for (const key of r[1]) {
      const [flat] = await redis([['ZRANGE', key, 0, -1]]);
      const cmds = flat.filter((m) => !m.split('\t')[2]).map((m) => ['ZREM', key, m]);
      if (cmds.length) { await redis(cmds); removed += cmds.length; }
    }
    if (cur === '0') break;
  }
  return removed;
}

const okCourse = (c) => typeof c === 'string' && /^[a-z]{2,20}_\d{1,5}$/.test(c);

async function list(course) {
  const [flat] = await redis([['ZRANGE', 'rank:' + course, 0, TOP - 1, 'WITHSCORES']]);
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    const [name, car] = flat[i].split('\t');
    out.push({ name, car: +car || 0, time: +flat[i + 1] });
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'storage not configured' });
  try {
    if (req.method === 'GET') {
      const course = String(req.query.course || '');
      if (!okCourse(course)) return res.status(400).json({ error: 'bad course' });
      return res.status(200).json({ list: await list(course) });
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
      const name = cleanName(b.name);
      const pid = okPid(b.pid) ? b.pid : '';
      if (b.action === 'purgeLegacy') {
        const ak = process.env.ADMIN_KEY;
        if (!ak || b.key !== ak) return res.status(403).json({ error: 'forbidden' });
        return res.status(200).json({ removed: await purgeLegacy() });
      }
      if (b.action === 'reset') {
        if (!pid) return res.status(400).json({ error: 'bad request' });
        await resetAll(pid);
        return res.status(200).json({ ok: true });
      }
      if (name === 'あなた') return res.status(400).json({ error: 'bad name' });
      if (b.action === 'rename') {
        if (!pid || !name) return res.status(400).json({ error: 'bad request' });
        await renameAll(pid, name);
        return res.status(200).json({ ok: true });
      }
      const time = Number(b.time);
      const car = Math.floor(Number(b.car));
      if (!okCourse(b.course) || !name || !(time >= 40 && time <= 3600) || !(car >= 0 && car <= 30)) {
        return res.status(400).json({ error: 'bad request' });
      }
      const key = 'rank:' + b.course;
      if (pid) await renameAll(pid, name);
      // LT: 既存の自己ベストより速いときだけ更新
      await redis([
        ['ZADD', key, 'LT', time.toFixed(2), name + '\t' + car + (pid ? '\t' + pid : '')],
        ['ZREMRANGEBYRANK', key, KEEP, -1],
      ]);
      return res.status(200).json({ list: await list(b.course) });
    }
    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: 'server error' });
  }
}
