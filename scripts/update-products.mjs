// 自動更新產品系列：由官網篩選器讀取「系列」名稱，合併入 products.json
// 規則：只新增，唔自動刪除。官網已經冇嘅系列會記入 notOnSite，等你自己決定隱唔隱藏。
// 喺 GitHub Actions 入面跑（Node 22+，唔需要安裝任何套件）。

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FILE = new URL('../products.json', import.meta.url);

// 背囊分類由兩個頁面合併而成：背囊頁 + 袋頁
const SOURCES = {
  samsonite: {
    luggage:  ['https://www.samsonite.com.hk/zh/%E8%A1%8C%E6%9D%8E%E7%AE%B1/'],
    backpack: ['https://www.samsonite.com.hk/zh/%E8%83%8C%E5%9B%8A/', 'https://www.samsonite.com.hk/zh/%E8%A2%8B/'],
  },
  at: {
    luggage:  ['https://www.americantourister.com.hk/zh/luggage/all-size/'],
    backpack: ['https://www.americantourister.com.hk/zh/backpacks/all-size/', 'https://www.americantourister.com.hk/zh/bags/all-type/'],
  },
};
const PART_LABEL = ['背囊頁', '袋頁'];

const LABEL = { samsonite: 'Samsonite', at: 'American Tourister', luggage: '行李箱', backpack: '背囊／袋' };
const NEW_KEEP_DAYS = 60;

// 一種唔得就試下一種（有啲網站對唔同 User-Agent 會俾唔同內容）
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  'Mozilla/5.0 (compatible; pronunciation-trainer-updater/1.0)',
];

// ── 由網頁內容抽取系列名稱 ─────────────────────────────────────────────
// 官網篩選器連結：...?prefn1=collection&prefv1=LITE-BOX%20ALU
// 兼容幾種常見寫法：&amp; / \u0026 / &amp;amp; / 整段被網址編碼（%3D、%26）
function cleanName(raw) {
  let v = raw.replace(/\+/g, ' ');
  try { v = decodeURIComponent(v); } catch { return null; }
  if (/%[0-9a-f]{2}/i.test(v)) { try { v = decodeURIComponent(v); } catch { /* 保持原樣 */ } }
  v = v.replace(/\s+/g, ' ').trim().toUpperCase();
  return v || null;
}

export function parseCollections(html) {
  let t = html.replace(/\\u0026/gi, '&').replace(/&#0*38;|&#x0*26;/gi, '&');
  for (let i = 0; i < 3 && /&amp;/i.test(t); i++) t = t.replace(/&amp;/gi, '&');

  const names = new Set();
  const plain = /prefn(\d+)=collection&prefv\1=([^"'&<>\s)#\\]+)/gi;
  const encoded = /prefn(\d+)%3Dcollection%26prefv\1%3D([^"'<>\s)#\\]+?)(?=%26|["'<>\s)#\\&]|$)/gi;
  for (const re of [plain, encoded]) {
    for (const m of t.matchAll(re)) {
      const n = cleanName(m[2]);
      if (n) names.add(n);
    }
  }
  return [...names];
}

export function sortNames(list) {
  return [...list].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

// MOVE 3 同 MOVE 3.0 當同一款：比對時去掉版本號尾嘅 ".0"
export const canon = n => n.replace(/(\d+)\.0\b/g, '$1').replace(/\s+/g, ' ').trim();
const hasDotZero = n => /\d\.0\b/.test(n);

// 合併多個清單並去重；同一款有兩種寫法時，保留有「.0」嗰個（官網新寫法）
export function mergeNames(...lists) {
  const m = new Map();
  for (const l of lists) for (const n of (l || [])) {
    const k = canon(n), cur = m.get(k);
    if (!cur) m.set(k, n); else if (!hasDotZero(cur) && hasDotZero(n)) m.set(k, n);
  }
  return sortNames([...m.values()]);
}

// 將舊格式（分開「背囊」同「袋」）轉成新格式（袋併入背囊），同時去重。重複執行唔會再改動。
export function migrate(data) {
  let changed = false;
  data.added ??= {};
  data.notOnSite ??= {};
  for (const brand of Object.keys(SOURCES)) {
    const d = (data[brand] ??= {});
    for (const cat of ['luggage', 'backpack']) {
      const before = JSON.stringify(d[cat] ?? []);
      const merged = cat === 'backpack' ? mergeNames(d.backpack, d.bag) : mergeNames(d.luggage);
      if (JSON.stringify(merged) !== before) changed = true;
      d[cat] = merged;
    }
    if ('bag' in d) { delete d.bag; changed = true; }
    if (data.notOnSite[brand] && 'bag' in data.notOnSite[brand]) { delete data.notOnSite[brand].bag; changed = true; }
  }
  for (const key of Object.keys(data.added)) {
    const [b, c, ...rest] = key.split('|');
    if (c !== 'bag') continue;
    const nk = `${b}|backpack|${rest.join('|')}`;
    data.added[nk] ??= data.added[key];
    delete data.added[key];
    changed = true;
  }
  return changed;
}

// ── 讀取網頁 ──────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchOnce(url, ua) {
  // 測試用：MOCK_BASE 會將網址換成本機模擬伺服器
  if (process.env.MOCK_BASE) url = process.env.MOCK_BASE + new URL(url).pathname;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8' },
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      const info = { status: res.status, url: res.url, text };
      if (!res.ok) {
        const err = Object.assign(new Error(`HTTP ${res.status}`), { info });
        if (res.status >= 500 || res.status === 429) { lastErr = err; await sleep(attempt * 2000); continue; }
        throw err;
      }
      return info;
    } catch (e) {
      if (e.info && e.info.status < 500 && e.info.status !== 429) throw e;
      lastErr = e;
      await sleep(attempt * 2000);
    }
  }
  throw lastErr;
}

async function readCategory(url) {
  let lastInfo = null, lastError = null;
  for (const ua of USER_AGENTS) {
    try {
      const info = await fetchOnce(url, ua);
      lastInfo = info;
      const names = parseCollections(info.text);
      if (names.length) return { names, info };
    } catch (e) {
      lastError = e;
      if (e.info) lastInfo = e.info;
    }
  }
  return { names: [], info: lastInfo, error: lastError };
}

// 失敗時列出診斷資料，方便睇出官網俾咗啲咩內容
export function diagnose(info) {
  if (!info) return '（冇收到任何網頁內容）';
  const t = info.text || '';
  const count = re => (t.match(re) || []).length;
  const title = ((t.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '(冇 title)').replace(/\s+/g, ' ').trim().slice(0, 120);
  const snippets = [];
  for (const re of [/prefv/i, /collection/i, /系列/]) {
    const i = t.search(re);
    if (i >= 0) snippets.push(`[${re.source} 附近] ` + t.slice(Math.max(0, i - 100), i + 140).replace(/\s+/g, ' '));
  }
  return [
    `HTTP ${info.status}，最終網址：${info.url}`,
    `網頁長度：${t.length} 字元，title：${title}`,
    `出現次數：collection=${count(/collection/gi)}，prefn=${count(/prefn/gi)}，prefv=${count(/prefv/gi)}，系列=${count(/系列/g)}，` +
      `access denied/captcha/robot 字眼=${count(/access denied|captcha|robot|unusual traffic|forbidden/gi)}`,
    ...(snippets.length ? snippets : ['（頁面入面搵唔到 prefv / collection / 系列 呢啲字）']),
  ].join('\n');
}

// ── 主程式 ────────────────────────────────────────────────────────────────
async function main() {
  const data = JSON.parse(await readFile(FILE, 'utf8'));
  let changed = migrate(data);

  const today = new Date().toISOString().slice(0, 10);
  const lines = ['## 產品系列自動更新結果', ''];
  const problems = [];
  const diags = [];

  for (const brand of Object.keys(SOURCES)) {
    data.notOnSite[brand] ??= {};
    for (const cat of Object.keys(SOURCES[brand])) {
      const tag = `${LABEL[brand]} ${LABEL[cat]}`;
      const urls = SOURCES[brand][cat];
      const foundAll = [];
      let failedParts = 0;

      for (const [i, url] of urls.entries()) {
        const part = urls.length > 1 ? `（${PART_LABEL[i]}）` : '';
        const { names, info, error } = await readCategory(url);
        if (names.length === 0) {
          failedParts++;
          problems.push(error
            ? `${tag}${part}：讀取網頁失敗（${error.message}）`
            : `${tag}${part}：網頁讀到但搵唔到任何系列（官網結構可能改咗或者呢頁冇系列篩選器）`);
          diags.push({ tag: tag + part, text: diagnose(info) });
        } else {
          foundAll.push(...names);
        }
        await sleep(1500);
      }

      const found = mergeNames(foundAll);
      if (found.length === 0) continue;

      const existing = data[brand][cat] ?? [];
      const existingKeys = new Set(existing.map(canon));
      const foundKeys = new Set(found.map(canon));
      const added = found.filter(n => !existingKeys.has(canon(n)));

      if (added.length) {
        data[brand][cat] = mergeNames(existing, added);
        for (const n of added) data.added[`${brand}|${cat}|${n}`] = today;
        changed = true;
      }

      // 只有全部頁面都讀到，先更新「官網搵唔到」清單（讀到一半會誤報）
      let missing = null;
      if (failedParts === 0) {
        missing = existing.filter(n => !foundKeys.has(canon(n)));
        const nowMissing = sortNames(missing);
        if (JSON.stringify(nowMissing) !== JSON.stringify(data.notOnSite[brand][cat] ?? [])) {
          data.notOnSite[brand][cat] = nowMissing;
          changed = true;
        }
      }

      lines.push(`### ${tag}（官網 ${found.length} 個系列${failedParts ? `，有 ${failedParts} 頁讀唔到` : ''}）`);
      lines.push(added.length ? `- ✅ 新增 ${added.length} 個：${added.join('、')}` : '- 冇新增');
      if (missing && missing.length) lines.push(`- ⚠️ 官網暫時搵唔到（仍保留喺 app）${missing.length} 個：${missing.join('、')}`);
      lines.push('');
    }
  }

  // 清走太舊嘅 NEW 記錄
  const cutoff = Date.now() - NEW_KEEP_DAYS * 864e5;
  for (const [k, d] of Object.entries(data.added)) {
    if (new Date(d).getTime() < cutoff) { delete data.added[k]; changed = true; }
  }

  if (changed) {
    data.updated = today;
    await writeFile(FILE, JSON.stringify(data, null, 2) + '\n');
  }

  if (problems.length) {
    lines.push('### ❌ 出現問題', ...problems.map(p => `- ${p}`), '');
    for (const d of diags) lines.push(`<details><summary>診斷資料：${d.tag}</summary>`, '', '```', d.text, '```', '', '</details>', '');
  }
  const summary = lines.join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');

  // 有問題就俾 Actions 顯示紅色，GitHub 會電郵通知
  if (problems.length) process.exitCode = 1;
}

// 直接執行先跑 main（俾測試可以 import parseCollections）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

