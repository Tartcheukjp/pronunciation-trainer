// 自動更新產品系列：由官網篩選器讀取「系列」名稱，合併入 products.json
// 規則：只新增，唔自動刪除。官網已經冇嘅系列會記入 notOnSite，等你自己決定隱唔隱藏。
// 喺 GitHub Actions 入面跑（Node 20+，唔需要安裝任何套件）。

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FILE = new URL('../products.json', import.meta.url);

const SOURCES = {
  samsonite: {
    luggage:  'https://www.samsonite.com.hk/zh/%E8%A1%8C%E6%9D%8E%E7%AE%B1/',
    backpack: 'https://www.samsonite.com.hk/zh/%E8%83%8C%E5%9B%8A/',
    bag:      'https://www.samsonite.com.hk/zh/%E8%A2%8B/',
  },
  at: {
    luggage:  'https://www.americantourister.com.hk/zh/luggage/all-size/',
    backpack: 'https://www.americantourister.com.hk/zh/backpacks/all-size/',
    bag:      'https://www.americantourister.com.hk/zh/bags/all-type/',
  },
};

const LABEL = { samsonite: 'Samsonite', at: 'American Tourister', luggage: '行李箱', backpack: '背囊', bag: '袋' };
const NEW_KEEP_DAYS = 60;

// ── 由網頁 HTML 抽取系列名稱 ─────────────────────────────────────────────
// 官網篩選器連結格式：...?prefn1=collection&prefv1=LITE-BOX%20ALU
export function parseCollections(html) {
  const re = /prefn(\d+)=collection(?:&amp;|&)prefv\1=([^"'&<>\s)#]+)/gi;
  const names = new Set();
  for (const m of html.matchAll(re)) {
    let name;
    try { name = decodeURIComponent(m[2].replace(/\+/g, ' ')); } catch { continue; }
    name = name.replace(/\s+/g, ' ').trim().toUpperCase();
    if (name) names.add(name);
  }
  return [...names];
}

// ── 合併邏輯 ──────────────────────────────────────────────────────────────
export function sortNames(list) {
  return [...list].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

async function fetchHtml(url) {
  // 測試用：MOCK_BASE 會將網址換成本機模擬伺服器
  if (process.env.MOCK_BASE) url = process.env.MOCK_BASE + new URL(url).pathname;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, attempt * 2000));
    }
  }
  throw lastErr;
}

async function main() {
  const data = JSON.parse(await readFile(FILE, 'utf8'));
  data.added ??= {};
  data.notOnSite ??= {};

  const today = new Date().toISOString().slice(0, 10);
  const lines = ['## 產品系列自動更新結果', ''];
  const problems = [];
  let changed = false;

  for (const brand of Object.keys(SOURCES)) {
    data.notOnSite[brand] ??= {};
    for (const cat of Object.keys(SOURCES[brand])) {
      const tag = `${LABEL[brand]} ${LABEL[cat]}`;
      let found;
      try {
        found = parseCollections(await fetchHtml(SOURCES[brand][cat]));
      } catch (e) {
        problems.push(`${tag}：讀取網頁失敗（${e.message}）`);
        continue;
      }
      if (found.length === 0) {
        problems.push(`${tag}：網頁讀到但搵唔到任何系列（官網結構可能改咗），今次唔更新呢個分類`);
        continue;
      }

      const existing = data[brand][cat] ?? [];
      const added = found.filter(n => !existing.includes(n));
      const missing = existing.filter(n => !found.includes(n));

      if (added.length) {
        data[brand][cat] = sortNames([...existing, ...added]);
        for (const n of added) data.added[`${brand}|${cat}|${n}`] = today;
        changed = true;
      }
      const prevMissing = JSON.stringify(data.notOnSite[brand][cat] ?? []);
      const nowMissing = sortNames(missing);
      if (JSON.stringify(nowMissing) !== prevMissing) {
        data.notOnSite[brand][cat] = nowMissing;
        changed = true;
      }

      lines.push(`### ${tag}（官網 ${found.length} 個系列）`);
      lines.push(added.length ? `- ✅ 新增 ${added.length} 個：${added.join('、')}` : '- 冇新增');
      if (missing.length) lines.push(`- ⚠️ 官網暫時搵唔到（仍保留喺 app）${missing.length} 個：${missing.join('、')}`);
      lines.push('');
      await new Promise(r => setTimeout(r, 1500));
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
  }
  const summary = lines.join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');

  // 有問題就俾 Actions 顯示紅色，GitHub 會電郵通知
  if (problems.length) process.exitCode = 1;
}

// 直接執行先跑 main（俾測試可以 import parseCollections）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
