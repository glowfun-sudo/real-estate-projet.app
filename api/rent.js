// Vercel Serverless Function: GET /api/rent?m=YYYYMM
// 국토교통부 아파트 전월세 실거래가 자료 — 서울 25개 구, 한 번에 한 달씩
// (6개월을 한 번에 받으면 300번 넘게 호출해 시간 초과가 나서 달별로 나눔. 페이지가 달마다 하나씩 요청)
// 전세(월세 0) 3.3㎡당 중위 보증금, 중위 보증금, 월세 비중, 권역별 전세 3.3㎡당 중위 보증금
// 국토부 서버 장애 때는 data/rent-snapshot.json(마지막 정상 데이터)으로 대신 응답(stale 표시)
// 공공데이터포털 인증키: DATA_GO_KR_KEY

const SEOUL_GU = [
  ['11110', '도심권'], ['11140', '도심권'], ['11170', '도심권'],
  ['11200', '동북권'], ['11215', '동북권'], ['11230', '동북권'], ['11260', '동북권'], ['11290', '동북권'],
  ['11305', '동북권'], ['11320', '동북권'], ['11350', '동북권'],
  ['11380', '서북권'], ['11410', '서북권'], ['11440', '서북권'],
  ['11470', '서남권'], ['11500', '서남권'], ['11530', '서남권'], ['11545', '서남권'], ['11560', '서남권'],
  ['11590', '서남권'], ['11620', '서남권'],
  ['11650', '동남권'], ['11680', '동남권'], ['11710', '동남권'], ['11740', '동남권'],
];
const REGIONS = ['도심권', '동북권', '서북권', '서남권', '동남권'];
const PAGE = 1000;

const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)); return m ? m[1].trim() : ''; };
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const keyParam = (k) => (/%[0-9A-Fa-f]{2}/.test(k) ? k : encodeURIComponent(k));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);
const ym = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

function friendlyError(msg = '') {
  if (/SERVICE_KEY_IS_NOT_REGISTERED/.test(msg)) return '인증키에 아파트 전월세 실거래가 자료 활용신청(또는 승인 반영)이 필요합니다';
  if (/LIMITED_NUMBER_OF_SERVICE_REQUESTS/.test(msg)) return '공공데이터포털 호출 한도 초과 (잠시 후 다시 시도)';
  if (/HTTP_ERROR/.test(msg)) return '국토교통부 실거래가 서버 일시 장애 (HTTP_ERROR)';
  return msg;
}

async function fetchText(url, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status} ${text.slice(0, 160)}`);
    return text;
  } finally { clearTimeout(t); }
}

async function fetchRetry(url, ms) {
  // 순간 호출 제한·게이트웨이 오류(HTTP_ERROR)·타임아웃이면 1s→2s→4s 쉬고 재시도
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const text = await fetchText(url, ms);
      const gw = /<OpenAPI_ServiceResponse[\s\S]*?<errMsg>([^<]+)<\/errMsg>/.exec(text);
      if (gw) throw new Error(gw[1].trim());
      return text;
    } catch (e) {
      last = e;
      const transient = /429|LIMITED_NUMBER|HTTP_ERROR|abort|timeout|ECONNRESET|5\d\d/i.test(String(e && e.message || e) + (e && e.name));
      if (!transient || i === 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
  throw last;
}

async function page(key, lawd, month, no) {
  const url = 'https://apis.data.go.kr/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent' +
    `?serviceKey=${keyParam(key)}&LAWD_CD=${lawd}&DEAL_YMD=${month}&pageNo=${no}&numOfRows=${PAGE}`;
  const xml = await fetchRetry(url);
  const code = tag(xml, 'resultCode');
  if (code && !['000', '00'].includes(code)) throw new Error(`${code} ${tag(xml, 'resultMsg')}`);
  const rows = (xml.match(/<item>[\s\S]*?<\/item>/g) || []).map((it) => ({
    deposit: Number(tag(it, 'deposit').replace(/,/g, '')) || 0, // 만원
    rent: Number(tag(it, 'monthlyRent').replace(/,/g, '')) || 0, // 만원
    area: Number(tag(it, 'excluUseAr')) || 0,
  })).filter((r) => r.deposit || r.rent);
  return { rows, total: Number(tag(xml, 'totalCount')) || rows.length };
}

async function rentsFor(key, lawd, month) {
  const first = await page(key, lawd, month, 1);
  const rows = [...first.rows];
  const pages = Math.ceil(first.total / PAGE);
  for (let p = 2; p <= pages; p++) rows.push(...(await page(key, lawd, month, p)).rows);
  return rows;
}

function recentMonths(n) {
  const now = kstNow();
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  return out;
}

function fromSnapshot(month, reason) {
  try {
    const snap = require('../data/rent-snapshot.json');
    const i = snap.months.indexOf(month);
    if (i < 0) return null;
    return {
      ok: true, stale: true, snapshotAt: snap.snapshotAt, staleReason: reason, month,
      jeonsePerPyeong: snap.jeonsePerPyeong[i], jeonseMedianDeposit: snap.jeonseMedianDeposit[i],
      jeonseCount: snap.jeonseCount[i], wolseShare: snap.wolseShare[i], totalCount: snap.totalCount[i],
      regions: Object.fromEntries(snap.regions.map((r) => [r.name, r.values[i]])),
    };
  } catch (e) { return null; }
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const key = process.env.DATA_GO_KR_KEY;
  if (!key) { res.status(200).send(JSON.stringify({ ok: false, error: 'NO_KEY' })); return; }

  const allowed = recentMonths(13);
  const q = (req.query && req.query.m) || new URL(req.url || '/', 'http://x').searchParams.get('m');
  const month = allowed.includes(q) ? q : allowed[allowed.length - 2]; // 기본값: 전월
  const isRecent = allowed.slice(-2).includes(month); // 당월·전월은 신고가 계속 들어옴

  try {
    try { await page(key, SEOUL_GU[0][0], month, 1); }
    catch (e) { throw new Error(friendlyError(e.message)); }

    const jeonse = [];
    const byRegion = Object.fromEntries(REGIONS.map((r) => [r, []]));
    let total = 0, wolse = 0, failed = 0;

    for (let i = 0; i < SEOUL_GU.length; i += 5) {
      const batch = SEOUL_GU.slice(i, i + 5);
      const settled = await Promise.allSettled(batch.map(([code, region]) => rentsFor(key, code, month).then((rows) => ({ region, rows }))));
      for (const r of settled) {
        if (r.status !== 'fulfilled') { failed++; continue; }
        for (const x of r.value.rows) {
          total++;
          if (x.rent > 0) { wolse++; continue; }
          if (!x.area) continue;
          const pp = Math.round((x.deposit / x.area) * 3.3058);
          jeonse.push({ deposit: x.deposit, pp });
          byRegion[r.value.region].push(pp);
        }
      }
    }
    if (failed > SEOUL_GU.length / 2) throw new Error(`전월세 실거래가 조회 실패 ${failed}/${SEOUL_GU.length}`);
    if (!total) throw new Error('전월세 응답에 계약이 한 건도 없음');

    res.setHeader('Cache-Control', isRecent ? 's-maxage=43200, stale-while-revalidate=86400' : 's-maxage=604800, stale-while-revalidate=604800');
    res.status(200).send(JSON.stringify({
      ok: true, updatedAt: new Date().toISOString(), month,
      jeonsePerPyeong: median(jeonse.map((x) => x.pp)),
      jeonseMedianDeposit: median(jeonse.map((x) => x.deposit)),
      jeonseCount: jeonse.length,
      wolseShare: total ? Math.round((wolse / total) * 1000) / 10 : null,
      totalCount: total,
      regions: Object.fromEntries(REGIONS.map((r) => [r, median(byRegion[r])])),
      failedCalls: failed,
    }));
  } catch (e) {
    const reason = friendlyError(String(e && e.message || e));
    const snap = fromSnapshot(month, reason);
    res.setHeader('Cache-Control', 's-maxage=600');
    res.status(200).send(JSON.stringify(snap || { ok: false, month, error: reason }));
  }
};
