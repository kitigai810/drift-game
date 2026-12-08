// Vercel Serverless Function: /api/ranking
// コースごとのクリアタイム世界ランキング（タイムが小さいほど上位）
// 必要な環境変数（Vercel の Storage で Upstash Redis を接続すると自動で入ります）
//   KV_REST_API_URL / KV_REST_API_TOKEN  または  UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN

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
      const name = String(b.name || '').replace(/[\u0000-\u001f\t]/g, '').trim().slice(0, 10);
      const time = Number(b.time);
      const car = Math.floor(Number(b.car));
      if (!okCourse(b.course) || !name || !(time >= 40 && time <= 3600) || !(car >= 0 && car <= 30)) {
        return res.status(400).json({ error: 'bad request' });
      }
      const key = 'rank:' + b.course;
      // LT: 既存の自己ベストより速いときだけ更新
      await redis([
        ['ZADD', key, 'LT', time.toFixed(2), name + '\t' + car],
        ['ZREMRANGEBYRANK', key, KEEP, -1],
      ]);
      return res.status(200).json({ list: await list(b.course) });
    }
    return res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: 'server error' });
  }
}
