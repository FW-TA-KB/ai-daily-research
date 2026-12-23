import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const root = path.dirname(import.meta.dirname);
export const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const shiftDate = (value, days) => new Date(Date.parse(value) + days * 86_400_000).toISOString().slice(0, 10);
export const seoulTimestamp = () => new Date(Date.now() + 9 * 3_600_000).toISOString().replace('Z', '+09:00');
export const readJson = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

export function normalizeUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try { url = new URL(value, base); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const [main, fragment] = [url.href.split('#', 1)[0], url.hash || (url.href.endsWith('#') ? '#' : '')];
  const query = main.indexOf('?');
  if (query === -1) return url.href;
  const parts = main.slice(query + 1).split('&');
  const kept = parts.filter(part => {
    const key = part.split('=', 1)[0];
    try { return !/^utm_/i.test(decodeURIComponent(key)); } catch { return !/^utm_/i.test(key); }
  });
  return kept.length === parts.length ? url.href : main.slice(0, query) + (kept.length ? `?${kept.join('&')}` : '') + fragment;
}

const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', rsquo: '’', ndash: '–', mdash: '—' };
const decode = value => value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, key) => {
  if (key[0] !== '#') return entities[key.toLowerCase()] ?? match;
  const n = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
});
const plain = value => decode(String(value ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' '))
  .replace(/\s+/g, ' ').trim();
const xmlField = (entry, name) => entry.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`, 'i'))?.[1];
const attribute = (tag, key) => {
  const match = tag.match(new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i'));
  return match ? decode(match[1] ?? match[2] ?? match[3]) : null;
};

function rss(text) {
  if (!/<(?:rss|feed|rdf:RDF)(?=[\s>])/i.test(text)) throw new Error('RSS/Atom 본문이 아닙니다.');
  return [...text.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/gi)].map(([, , entry]) => {
    const alternate = [...entry.matchAll(/<link\b[^>]*>/gi)].map(([tag]) => tag)
      .find(tag => attribute(tag, 'href') && [null, 'alternate'].includes(attribute(tag, 'rel')));
    return {
      url: (alternate && attribute(alternate, 'href')) || plain(xmlField(entry, 'link')) || plain(xmlField(entry, 'guid')),
      title: plain(xmlField(entry, 'title')),
      date: plain(xmlField(entry, 'published') ?? xmlField(entry, 'pubDate') ?? xmlField(entry, 'dc:date') ?? xmlField(entry, 'updated')) || null,
      author: plain(xmlField(entry, 'name') ?? xmlField(entry, 'dc:creator') ?? xmlField(entry, 'author')) || null
    };
  });
}

const get = (value, key) => key?.split('.').reduce((entry, part) => entry?.[part], value);
function api(text, source) {
  const document = JSON.parse(text.replace(/^\uFEFF/, ''));
  const rows = source.items_path ? get(document, source.items_path) : document;
  if (!Array.isArray(rows)) throw new Error('JSON 항목 경로가 배열을 가리키지 않습니다.');
  const fields = source.fields;
  return rows.map(row => {
    const value = get(row, fields.url);
    const date = get(row, fields.date);
    const unix = typeof date === 'number' ? new Date(date * (Math.abs(date) < 1e12 ? 1000 : 1)) : null;
    return {
      url: typeof value === 'string' && fields.url_template ? fields.url_template.replace('{value}', () => value) : value,
      title: plain(get(row, fields.title)),
      date: unix ? (Number.isNaN(+unix) ? null : unix.toISOString()) : date ?? null,
      author: plain(get(row, fields.author)) || null
    };
  });
}

function html(text, source, base) {
  if (!/<(?:html|body|a)\b/i.test(text)) throw new Error('HTML 본문이 아닙니다.');
  const pattern = new RegExp(source.link_pattern, 'i');
  const tagPattern = source.tag_pattern && new RegExp(source.tag_pattern, 'i');
  const links = [...text.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .matchAll(/(<a(?=\s)[^>]*>)([\s\S]*?)<\/a\s*>/gi)].flatMap(([, tag, content]) => {
    const url = normalizeUrl(attribute(tag, 'href'), base);
    return url && pattern.test(url) && (!tagPattern || tagPattern.test(tag))
      ? [{ url, title: plain(content) || attribute(tag, 'aria-label'), date: null, author: null }] : [];
  });
  if (source.include_self) links.push({url: base, title: source.name, date: null, author: null, listing: true});
  if (!links.length) throw new Error('링크 패턴과 일치하는 항목이 없습니다.');
  return links;
}

async function fetchSource(source) {
  const accept = {rss: 'application/rss+xml, application/atom+xml, application/xml, text/xml', json: 'application/json', html: 'text/html'}[source.type];
  if (!accept) throw new Error(`미지원 유형: ${source.type}`);
  const response = await fetch(source.url, {
    signal: AbortSignal.timeout(10_000),
    headers: { 'User-Agent': 'AI-Daily-Research/2.0 (public source reader)', Accept: accept }
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.text();
  const base = response.url || source.url;
  const rows = source.type === 'rss' ? rss(body) : source.type === 'json' ? api(body, source) : html(body, source, base);
  const records = new Map();
  for (const row of rows) {
    const url = normalizeUrl(row.url, base);
    if (url && !records.has(url)) records.set(url, { ...row, url, title: row.title || null });
  }
  if (rows.length && !records.size) throw new Error('응답에 유효한 HTTP(S) 링크가 없습니다.');
  return [...records.values()].slice(0, source.limit ?? 30);
}

async function archiveUrls(date) {
  const dir = path.join(root, 'data');
  const files = await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const urls = new Set();
  const warnings = [];
  const first = shiftDate(date, -14);
  for (const file of files.filter(file => file.endsWith('.json') && isDate(file.slice(0, -5))
    && file.slice(0, -5) >= first && file.slice(0, -5) < date).sort()) {
    try {
      const day = await readJson(path.join(dir, file));
      for (const item of day.items) {
        const url = normalizeUrl(item.source_url);
        if (url && item.status !== '보류') urls.add(url);
      }
    } catch (error) { warnings.push(`${file}: ${error.message}`); }
  }
  return { urls, warnings };
}

async function main(args) {
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--date' || !isDate(args[1]))) {
    throw new Error('사용법: node scripts/collect.mjs [--date YYYY-MM-DD]');
  }
  const date = args[1] ?? seoulTimestamp().slice(0, 10);
  const config = await readJson(path.join(root, 'sources.json'));
  const sources = config.sources.filter(source => source.enabled !== false);
  const archive = await archiveUrls(date);
  const settled = await Promise.allSettled(sources.map(fetchSource));
  const records = new Map();
  const failed = [];
  const successful = [];
  settled.forEach((result, i) => {
    const { id, name, group, url: endpoint } = sources[i];
    if (result.status === 'rejected') {
      const error = result.reason;
      failed.push({ id, name, group, url: endpoint, error: [error.message, error.cause?.code].filter(Boolean).join(' · ') });
      return;
    }
    successful.push({ id, name, group, count: result.value.length });
    for (const { url, title, date, author, listing } of result.value) {
      const sighting = { source_id: id, title, original_published_at: date, author, ...(listing ? {listing: true} : {}) };
      if (!records.has(url)) records.set(url, { source_url: url, already_seen: archive.urls.has(url), sightings: [] });
      records.get(url).sightings.push(sighting);
    }
  });
  const items = [...records.values()];
  const seen = items.filter(item => item.already_seen).length;
  const mmdd = iso => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(2, 4)}`;
  const output = {
    date, timezone: 'Asia/Seoul', collected_at: seoulTimestamp(), guide_version: '2.0',
    raw_urls_discovered: items.length, already_seen_count: seen, candidate_count: items.length - seen,
    source_groups_checked: [...new Set(sources.map(source => source.group))], successful_sources: successful,
    failed_sources: failed, archive_warnings: archive.warnings, items,
    watched_accounts: config.watched_accounts ?? {},
    search_queries: config.search_queries.map(query => ({
      ...query,
      query: query.query
        .replaceAll('{since}', shiftDate(date, -2))
        .replaceAll('{until}', shiftDate(date, 1))
        .replaceAll('{mmdd_today}', mmdd(date))
        .replaceAll('{mmdd_yesterday}', mmdd(shiftDate(date, -1)))
    }))
  };
  const dir = path.join(root, '_cache');
  const name = `raw-${date}.json`;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), JSON.stringify(output, null, 2) + '\n');
  console.log(`_cache/${name} · 성공 ${successful.length}/${sources.length} · 고유 원시 URL ${items.length} · 기수록 ${seen} · 새 후보 ${items.length - seen}`);
  for (const source of failed) console.warn(`실패 · ${source.name}: ${source.error}`);
  for (const warning of archive.warnings) console.warn(`아카이브 확인 실패 · ${warning}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  await main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
