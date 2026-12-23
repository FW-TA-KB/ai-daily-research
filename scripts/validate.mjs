import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDate, normalizeUrl, readJson, root, seoulTimestamp, shiftDate } from './collect.mjs';

export const categories = ['AI 디자인', '모델·툴', '오픈소스', '프롬프트', '스타일', '밈', 'LLM', '후반 제작'];
const freshness = ['24h', '48h', '최근 보완', '날짜 미확인'];
const statuses = ['확인', '참고', '보류'];
const accessTiers = ['open', 'paid', 'limited'];
const weights = { freshness: 20, utility: 30, differentiation: 20, visual: 15, reliability: 10, community: 5 };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const timestamp = value => typeof value === 'string' && isDate(value.slice(0, 10))
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const roundedRatio = (count, total) => total ? +((count / total).toFixed(4)) : 0;
const json = value => JSON.stringify(value, null, 2) + '\n';
const same = (a, b) => record(a) && record(b) ? Object.keys(a).length === Object.keys(b).length
  && Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key])) : JSON.stringify(a) === JSON.stringify(b);
const priorityOf = item => item.status === '참고' || item.is_design_reference_only || item.score.total < 65
  ? '참고' : item.score.total < 80 ? '일반' : '주목';
const publishedItems = day => day.items.filter(item => item.status !== '보류');

function recalculate(day) {
  const verified = day.items.filter(item => item.status === '확인');
  const evidence = verified.filter(item => item.visual_url).length;
  const knownOrigin = verified.filter(item => typeof item.is_official_or_creator === 'boolean');
  return {
    ...day.metrics,
    raw_urls_discovered: day.metrics.raw_urls_discovered ?? null,
    verified_count: verified.length,
    reference_count: day.items.filter(item => item.status === '참고').length,
    hold_count: day.holds.length + day.items.filter(item => item.status === '보류').length,
    excluded_count: day.metrics.excluded_count ?? null,
    freshness_24h_count: verified.filter(item => item.freshness === '24h').length,
    freshness_48h_count: verified.filter(item => item.freshness === '48h').length,
    freshness_recent_count: verified.filter(item => item.freshness === '최근 보완').length,
    official_or_creator_ratio: knownOrigin.length === verified.length
      ? roundedRatio(knownOrigin.filter(item => item.is_official_or_creator).length, verified.length) : null,
    visual_evidence_ratio: roundedRatio(evidence, verified.length),
    category_counts: Object.fromEntries(categories.map(category => [category, verified.filter(item => item.category === category
      && !(category === 'AI 디자인' && item.is_design_reference_only)).length])),
    source_groups_checked: day.metrics.source_groups_checked ?? [],
    failed_sources: day.metrics.failed_sources ?? [],
    coverage_notes: day.metrics.coverage_notes ?? ''
  };
}

// URL과 dedup_key가 각각 이어지는 후보도 같은 중복 그룹으로 취급한다.
function deduplicate(items, holds, issue) {
  const entries = [...items.map(item => ({ item, hold: false })), ...holds.map(item => ({ item, hold: true }))];
  const keys = new Map();
  const parent = entries.map((_, i) => i);
  function find(i) {
    while (i !== parent[i]) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  entries.forEach(({ item }, i) => {
    for (const key of [nonempty(item.source_url) && `url:${item.source_url}`, nonempty(item.dedup_key) && `key:${item.dedup_key.trim()}`]) {
      if (!key) continue;
      if (keys.has(key)) parent[find(i)] = find(keys.get(key));
      else keys.set(key, i);
    }
  });
  const groups = new Map();
  entries.forEach((entry, i) => {
    const group = find(i);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ ...entry, i });
  });
  const remove = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const total = entry => !entry.hold && Number.isFinite(entry.item.score?.total) ? entry.item.score.total : -1;
    group.sort((a, b) => total(b) - total(a)
      || statuses.indexOf(a.item.status ?? '보류') - statuses.indexOf(b.item.status ?? '보류') || a.i - b.i);
    const [winner, ...losers] = group;
    issue(`중복 후보 ${group.length}건: ${group.map(({item}) => item.title).join(' / ')} → ${winner.item.title} 유지`);
    for (const loser of losers) remove.add(loser.i);
  }
  return { items: items.filter((_, i) => !remove.has(i)), holds: holds.filter((_, i) => !remove.has(i + items.length)) };
}

export function validateDay(input, date, { fix = false } = {}) {
  const errors = [];
  const changes = [];
  const issue = message => (fix ? changes : errors).push(message);
  const required = (accepted, message) => { if (!accepted) errors.push(message); };
  if (!record(input)) return { errors: ['최상위 JSON 객체 필요'], changes };
  const day = structuredClone(input);
  required(isDate(date) && day.date === date, '파일명과 date가 일치해야 합니다.');
  required(day.timezone === 'Asia/Seoul', 'timezone은 Asia/Seoul이어야 합니다.');
  required(timestamp(day.generated_at), 'generated_at은 시간대가 명시된 ISO 시각이어야 합니다.');
  required(day.guide_version === '2.0', 'guide_version은 "2.0"이어야 합니다.');
  required(Array.isArray(day.items), 'items 배열 필요');
  required(Array.isArray(day.holds), 'holds 배열 필요');
  if (day.metrics === undefined) { issue('metrics 객체 생성'); day.metrics = {}; }
  required(record(day.metrics), 'metrics 객체 필요');
  if (!Array.isArray(day.items) || !Array.isArray(day.holds) || !record(day.metrics)) return { day, errors, changes };

  for (const field of ['raw_urls_discovered', 'excluded_count']) {
    required(day.metrics[field] == null || (Number.isInteger(day.metrics[field]) && day.metrics[field] >= 0), `metrics.${field}: 음이 아닌 정수 또는 null 필요`);
  }
  if (day.metrics.source_groups_checked != null) required(Array.isArray(day.metrics.source_groups_checked) && day.metrics.source_groups_checked.every(nonempty), 'metrics.source_groups_checked: 문자열 배열 필요');
  if (day.metrics.failed_sources != null) required(Array.isArray(day.metrics.failed_sources) && day.metrics.failed_sources.every(entry => nonempty(entry) || record(entry)), 'metrics.failed_sources: 문자열 또는 객체 배열 필요');
  if (day.metrics.coverage_notes != null) required(typeof day.metrics.coverage_notes === 'string', 'metrics.coverage_notes: 문자열 필요');

  function url(object, field, label, optional = false) {
    if (optional && (object[field] == null || object[field] === '')) return;
    const normalized = normalizeUrl(object[field]);
    if (!normalized) errors.push(`${label}.${field}: 공개 HTTP(S) URL 필요`);
    else if (object[field] !== normalized) {
      issue(`${label}.${field}: URL 정규화`);
      object[field] = normalized;
    }
  }

  day.items.forEach((item, i) => {
    const label = `items[${i}]`;
    if (!record(item)) { errors.push(`${label}: 객체 필요`); return; }
    for (const field of ['title', 'dedup_key', 'author', 'summary']) required(nonempty(item[field]), `${label}.${field}: 문자열 필요`);
    required(categories.includes(item.category), `${label}.category: 허용 분야 필요`);
    required(statuses.includes(item.status), `${label}.status: 허용 상태 필요`);
    required(freshness.includes(item.freshness), `${label}.freshness: 허용 최신성 필요`);
    required(item.original_published_at === null || isDate(item.original_published_at) || timestamp(item.original_published_at), `${label}.original_published_at: ISO 날짜·시각 또는 null 필요`);
    required(timestamp(item.collected_at), `${label}.collected_at: 시간대가 명시된 ISO 시각 필요`);
    required(item.sub_area == null || typeof item.sub_area === 'string', `${label}.sub_area: 문자열 필요`);
    required(item.entity == null || nonempty(item.entity), `${label}.entity: 비어 있지 않은 문자열 필요`);
    required(item.access_tier == null || accessTiers.includes(item.access_tier), `${label}.access_tier: open | paid | limited 필요`);
    required(item.access_label == null || nonempty(item.access_label), `${label}.access_label: 비어 있지 않은 문자열 필요`);
    if (item.specs != null) {
      required(Array.isArray(item.specs) && item.specs.length >= 2 && item.specs.length <= 4
        && item.specs.every(row => record(row) && nonempty(row.label) && nonempty(row.text)), `${label}.specs: 2~4개의 {label, text} 배열 필요`);
    }
    required(Array.isArray(item.tags) && item.tags.every(nonempty), `${label}.tags: 문자열 배열 필요`);
    for (const field of ['is_design_reference_only', 'is_official_or_creator']) required(item[field] === undefined
      || typeof item[field] === 'boolean', `${label}.${field}: 불리언 필요`);
    url(item, 'source_url', label);
    url(item, 'visual_url', label, true);
    required(Array.isArray(item.additional_urls), `${label}.additional_urls: 배열 필요`);
    if (Array.isArray(item.additional_urls)) item.additional_urls.forEach((link, j) => {
      if (!record(link) || !nonempty(link.label)) errors.push(`${label}.additional_urls[${j}]: label과 url 필요`);
      else url(link, 'url', `${label}.additional_urls[${j}]`);
    });
    if (!record(item.score)) { errors.push(`${label}.score: 객체 필요`); return; }
    let total = 0;
    for (const [key, max] of Object.entries(weights)) {
      const score = item.score[key];
      if (!Number.isFinite(score) || score < 0 || score > max) errors.push(`${label}.score.${key}: 0~${max}의 숫자 필요`);
      else total += score;
    }
    total = +total.toFixed(8);
    if (item.score.total !== total) { issue(`${label}.score.total → ${total}`); item.score.total = total; }
    const priority = priorityOf(item);
    if (item.priority !== priority) { issue(`${label}.priority → ${priority}`); item.priority = priority; }
  });

  day.holds.forEach((item, i) => {
    const label = `holds[${i}]`;
    if (!record(item)) { errors.push(`${label}: 객체 필요`); return; }
    required(nonempty(item.title) && nonempty(item.reason), `${label}: title과 reason 필요`);
    required(categories.includes(item.category), `${label}.category: 허용 분야 필요`);
    url(item, 'source_url', label);
  });
  if (day.items.some(item => !record(item)) || day.holds.some(item => !record(item))) return { day, errors, changes };
  // 잘못된 점수/필수값으로 중복 제거 대상을 결정하지 않는다.
  if (errors.length && fix) return { day, errors, changes };
  if (day.items.some(item => typeof item.dedup_key !== 'string')) return { day, errors, changes };
  Object.assign(day, deduplicate(day.items, day.holds, issue));
  day.items.forEach((item, i) => {
    const id = `${date}-${String(i + 1).padStart(3, '0')}`;
    if (item.id !== id) { issue(`items[${i}].id → ${id}`); item.id = id; }
  });
  const expected = recalculate(day);
  for (const [key, value] of Object.entries(expected)) if (!same(value, day.metrics[key])) issue(`metrics.${key} 재계산`);
  day.metrics = expected;
  return { day, errors, changes };
}

export function summarize(day) {
  const featured = day.items.filter(item => item.status === '확인' && item.priority === '주목')
    .sort((a, b) => b.score.total - a.score.total);
  const { verified_count, reference_count, hold_count, freshness_24h_count, category_counts } = day.metrics;
  return {
    date: day.date, generated_at: day.generated_at, verified_count, reference_count, hold_count,
    design_count: category_counts['AI 디자인'], featured_count: featured.length,
    freshness_24h_ratio: roundedRatio(freshness_24h_count, verified_count),
    top_titles: featured.slice(0, 3).map(item => item.title)
  };
}

export async function runValidation({ date, fix = false, write = true, dataDir = path.join(root, 'data') } = {}) {
  const names = await readdir(dataDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const dates = names.filter(name => name.endsWith('.json') && isDate(name.slice(0, -5))).map(name => name.slice(0, -5)).sort();
  if (!dates.length || (date && !dates.includes(date))) throw new Error(date ? `data/${date}.json 없음` : '검사할 data/YYYY-MM-DD.json 파일이 없습니다.');
  const reports = new Map();
  const errors = [];
  const warnings = [];
  const changes = [];
  for (const day of dates) {
    const active = !date || date === day;
    try {
      const input = await readJson(path.join(dataDir, `${day}.json`));
      const result = validateDay(input, day, { fix: fix && active });
      if (result.errors.length) {
        for (const message of result.errors) (active ? errors : warnings).push(`${day}: ${message}`);
      } else {
        reports.set(day, result);
        for (const message of result.changes) changes.push(`${day}: ${message}`);
      }
    } catch (error) { (active ? errors : warnings).push(`${day}: ${error.message}`); }
  }

  const occurrences = new Map();
  for (const [day, { day: content }] of reports) {
    for (const item of publishedItems(content)) {
      const earlier = occurrences.get(item.source_url) ?? [];
      const recent = earlier.filter(prev => prev >= shiftDate(day, -14));
      if ((!date || date === day) && recent.length) warnings.push(`${day}: 최근 14일 기수록 (${recent.join(', ')}) · ${item.source_url}`);
      occurrences.set(item.source_url, [...recent, day]);
    }
  }

  const shouldIndex = !date || fix;
  const days = [...reports.values()].reverse().map(({ day }) => summarize(day));
  let indexChanged = false;
  if (!errors.length && shouldIndex && days.length) {
    const file = path.join(dataDir, 'index.json');
    const payload = { latest_date: days[0].date, days };
    let previous;
    try { previous = await readJson(file); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    indexChanged = !timestamp(previous?.updated_at) || !same(payload, { latest_date: previous?.latest_date, days: previous?.days });
    if (write && fix) for (const [day, result] of reports) {
      if ((!date || date === day) && result.changes.length) await writeFile(path.join(dataDir, `${day}.json`), json(result.day));
    }
    if (write && indexChanged) await writeFile(file, json({ updated_at: seoulTimestamp(), ...payload }));
  }
  return { errors, warnings, changes, dayCount: date && errors.length === 0 ? 1 : reports.size, indexChanged, shouldIndex };
}

export function reportValidation(result, { dryRun = false } = {}) {
  for (const message of result.errors) console.error(`오류 · ${message}`);
  for (const message of result.warnings) console.warn(`경고 · ${message}`);
  for (const message of result.changes) console.log(`${dryRun ? '보정 예정' : '보정'} · ${message}`);
  const index = result.shouldIndex && !result.errors.length
    ? ` · 인덱스 ${result.indexChanged ? dryRun ? '갱신 예정' : '갱신' : '최신'}` : '';
  console.log(`검증 통과 ${result.dayCount}일 · 오류 ${result.errors.length} · 경고 ${result.warnings.length}${index}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  const dates = args.filter(arg => arg !== '--fix');
  try {
    if (dates.length > 1 || (dates.length && !isDate(dates[0])) || args.length - dates.length > 1) {
      throw new Error('사용법: node scripts/validate.mjs [YYYY-MM-DD] [--fix]');
    }
    const result = await runValidation({ date: dates[0], fix: args.includes('--fix') });
    reportValidation(result);
    if (result.errors.length) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
