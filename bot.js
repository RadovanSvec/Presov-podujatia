import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'docs');
const TZ = 'Europe/Bratislava';
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'sk-SK,sk;q=0.9,cs;q=0.8,en;q=0.7',
};

const DAYS = ['Pondelok', 'Utorok', 'Streda', 'Štvrtok', 'Piatok', 'Sobota', 'Nedeľa'];
const MONTHS = [
  'januára', 'februára', 'marca', 'apríla', 'mája', 'júna',
  'júla', 'augusta', 'septembra', 'októbra', 'novembra', 'decembra',
];
const MONTH_MAP = {
  januar: 1, januara: 1,
  februar: 2, februara: 2,
  marec: 3, marca: 3,
  april: 4, aprila: 4,
  maj: 5, maja: 5,
  jun: 6, juna: 6,
  jul: 7, jula: 7,
  august: 8, augusta: 8,
  september: 9, septembra: 9,
  oktober: 10, oktobra: 10,
  november: 11, novembra: 11,
  december: 12, decembra: 12,
};
const OTHER = 'Iné';

// Generic button/link captions and non-event entries that must never become titles
const BAD_TITLES = new Set([
  'viac info',
  'viac informacii',
  'viac o podujati',
  'detail',
  'detail podujatia',
  'citat viac',
  'zistit viac',
  'podrobnosti',
  'vstupenky',
  'kupit vstupenky',
  'program',
  'viac',
  'darcekova poukazka',
  'nadchadzajuce podujatia',
  'aktualne podujatia',
  'kalendar podujati',
  'pozri viac',
]);

// Known pure venue names that heuristic scrapers sometimes mistake for titles
const VENUE_ONLY_TITLES = new Set([
  'stromoradie',
  'kino scala',
  'kino scala presov',
  'wave',
  'wave presov',
  'wave centrum nezavislej kultury',
  'hlavna ulica',
  'velka scena',
  'mala scena',
  'historicka budova',
  'pko presov',
  'park kultury a oddychu',
  'msks sabinov',
]);

const STOP_WORDS = new Set([
  'a', 'aj', 'ale', 'and', 'ako', 'bez', 'cez', 'do', 'ho', 'ich', 'in', 'je',
  'k', 'ku', 'na', 'nad', 'o', 'od', 'po', 'pod', 'pre', 'pri', 's', 'sa', 'si',
  'so', 'the', 'u', 'v', 'vo', 'z', 'za', 'zo', 'presov', 'presove', 'show',
  'comedy', 'koncert', 'divadlo', 'vystava', 'podujatie', 'special', 'live',
]);

// ---------------------------------------------------------------- datetime ---
// Naive local datetimes in Europe/Bratislava are stored as UTC timestamps so
// arithmetic never shifts with the host machine's timezone.

function makeNaive(year, month, day, hour = 0, minute = 0, second = 0) {
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return d;
}

function toLocalNaive(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  const hour = map.hour === 24 ? 0 : map.hour;
  return new Date(Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second));
}

function nowNaive() {
  return toLocalNaive(new Date());
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toIsoNaive(d) {
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  );
}

function toDateStr(d) {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function toCompactDate(d) {
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

function toCompactDateTime(d) {
  return `${toCompactDate(d)}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
}

function addDays(d, days) {
  return new Date(d.getTime() + days * 86400000);
}

function addHours(d, hours) {
  return new Date(d.getTime() + hours * 3600000);
}

function startOfDay(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0));
}

function weekdayMondayFirst(d) {
  return (d.getUTCDay() + 6) % 7;
}

// ----------------------------------------------------------------- helpers ---

function fold(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isBadTitle(title) {
  const norm = fold(title)
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm || norm.length < 3) return true;
  if (BAD_TITLES.has(norm)) return true;
  if (VENUE_ONLY_TITLES.has(norm)) return true;
  if (/^(viac|detail|citat|kupit|podrobnosti)\b/.test(norm) && norm.split(' ').length <= 3) {
    return true;
  }
  return false;
}

function extractTextWithSpaces($, el) {
  const parts = [];
  function walk(node) {
    if (!node) return;
    if (node.type === 'text') {
      parts.push(node.data || '');
      return;
    }
    if (node.type === 'tag') {
      const name = node.name?.toLowerCase();
      if (name === 'script' || name === 'style' || name === 'noscript') return;
      parts.push(' ');
      if (node.children) {
        for (const child of node.children) walk(child);
      }
      parts.push(' ');
    } else if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  walk(el);
  return parts.join('');
}

function clean(s, limit = null) {
  const raw = String(s ?? '');
  const $ = cheerio.load(`<div>${raw}</div>`, null, false);
  let text = extractTextWithSpaces($, $('div').get(0));
  text = text.replace(/\s+/g, ' ').trim();
  if (limit && text.length > limit) {
    const sliced = text.slice(0, limit);
    const idx = sliced.lastIndexOf(' ');
    text = (idx > 0 ? sliced.slice(0, idx) : sliced) + '…';
  }
  return text;
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function safeUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return '';
  } catch {
    return '';
  }
}

function resolveUrl(base, rel) {
  if (!rel) return '';
  try {
    return new URL(String(rel), base).href;
  } catch {
    return '';
  }
}

function isBotChallenge(htmlText) {
  if (!htmlText) return false;
  return (
    htmlText.includes('Počkajte prosím, kým sa overí vaša žiadosť') ||
    htmlText.includes('cf-browser-verification') ||
    htmlText.includes('_cf_chl_opt')
  );
}

async function fetchText(url, { accept = BROWSER_HEADERS.Accept } = {}) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          ...BROWSER_HEADERS,
          Accept: accept,
        },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        if (res.status === 429 && i === 0) {
          await new Promise((r) => setTimeout(r, 1200));
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      if (isBotChallenge(text)) {
        throw new Error('Anti-bot JS challenge');
      }
      return text;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function fetchJson(url) {
  const txt = await fetchText(url, { accept: 'application/json,text/plain,*/*' });
  return JSON.parse(txt);
}

const DATE_RE = /(?<!\d)(\d{1,2})\s*\.\s*(\d{1,2})\s*\.(?:\s*(\d{4}))?(?!\d)/g;
const WORD_DATE_RE =
  /(?<!\d)(\d{1,2})\s*\.\s*(janu[aá]ra?|febru[aá]ra?|marca?|marec|apr[ií]la?|m[aá]ja?|j[uú]na?|j[uú]la?|augusta?|septembra?|september|okt[oó]bra?|okt[oó]ber|novembra?|november|decembra?|december)(?:\s+(\d{4}))?/gi;
const TIME_RE = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/;
const TIME2_RE = /\b(?:o|od)\s+([01]?\d|2[0-3])[.:]([0-5]\d)\s*(?:h|hod)?/i;

function findDate(text, ref = null, { rollover = true } = {}) {
  const src = String(text ?? '');
  const refDay = startOfDay(ref || nowNaive());

  // 1. Numeric Slovak date: 21. 12. 2026 or 21.12.
  const re = new RegExp(DATE_RE.source, 'g');
  let m;
  while ((m = re.exec(src)) !== null) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const hasYear = Boolean(m[3]);
    const year = hasYear ? Number(m[3]) : refDay.getUTCFullYear();
    let date = makeNaive(year, month, day);
    if (!date) continue;
    if (rollover && !hasYear && date < addDays(refDay, -60)) {
      date = makeNaive(year + 1, month, day);
      if (!date) continue;
    }
    const window = src.slice(re.lastIndex, re.lastIndex + 80);
    const t = TIME_RE.exec(window) || TIME2_RE.exec(window);
    if (t) {
      const dt = makeNaive(
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        Number(t[1]),
        Number(t[2]),
      );
      return [dt, false];
    }
    return [date, true];
  }

  // 2. Named Slovak month: 10. január 2027 / 12. januára
  const wre = new RegExp(WORD_DATE_RE.source, 'gi');
  while ((m = wre.exec(src)) !== null) {
    const day = Number(m[1]);
    const month = MONTH_MAP[fold(m[2])];
    if (!month) continue;
    const hasYear = Boolean(m[3]);
    const year = hasYear ? Number(m[3]) : refDay.getUTCFullYear();
    let date = makeNaive(year, month, day);
    if (!date) continue;
    if (rollover && !hasYear && date < addDays(refDay, -60)) {
      date = makeNaive(year + 1, month, day);
      if (!date) continue;
    }
    const window = src.slice(wre.lastIndex, wre.lastIndex + 80);
    const t = TIME_RE.exec(window) || TIME2_RE.exec(window);
    if (t) {
      const dt = makeNaive(
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        Number(t[1]),
        Number(t[2]),
      );
      return [dt, false];
    }
    return [date, true];
  }

  return null;
}

const END_DATE_PHRASE_RE =
  /(?:(?:bude\s+)?trv[aá]\s+(?:a[žz]\s+)?do|potrv[aá]\s+(?:a[žz]\s+)?do|a[žz]\s+do|výstava\s+do|otvoren[aáeé]\s+do|\bdo)\s+(\d{1,2}\s*\.\s*\d{1,2}\s*\.(?:\s*\d{4})?|\d{1,2}\s*\.\s*(?:janu[aá]ra?|febru[aá]ra?|marca?|marec|apr[ií]la?|m[aá]ja?|j[uú]na?|j[uú]la?|augusta?|septembra?|september|okt[oó]bra?|okt[oó]ber|novembra?|november|decembra?|december)(?:\s+\d{4})?)/gi;

const DATE_RANGE_SEP_RE =
  /(\d{1,2}\s*\.\s*\d{1,2}\s*\.(?:\s*\d{4})?|\d{1,2}\s*\.\s*(?:janu[aá]ra?|febru[aá]ra?|marca?|marec|apr[ií]la?|m[aá]ja?|j[uú]na?|j[uú]la?|augusta?|septembra?|september|okt[oó]bra?|okt[oó]ber|novembra?|november|decembra?|december)(?:\s+\d{4})?)\s*[–—-]\s*(\d{1,2}\s*\.\s*\d{1,2}\s*\.(?:\s*\d{4})?|\d{1,2}\s*\.\s*(?:janu[aá]ra?|febru[aá]ra?|marca?|marec|apr[ií]la?|m[aá]ja?|j[uú]na?|j[uú]la?|augusta?|septembra?|september|okt[oó]bra?|okt[oó]ber|novembra?|november|decembra?|december)(?:\s+\d{4})?)/gi;

const MAX_YEARLESS_SPAN_DAYS = 150;

function findEndDate(text, startDate = null) {
  const src = String(text ?? '');
  const ref = startDate || nowNaive();
  const refDay = startOfDay(ref);

  // 1. Explicit date range "10. 12. 2026 – 4. 4. 2027"
  const rre = new RegExp(DATE_RANGE_SEP_RE.source, 'gi');
  let m;
  while ((m = rre.exec(src)) !== null) {
    const first = findDate(m[1], ref, { rollover: false });
    const hasEndYear = /\d{4}/.test(m[2]);
    const second = findDate(m[2], first ? first[0] : ref, { rollover: false });
    if (!second) continue;

    let endDate = startOfDay(second[0]);
    const anchorDay = first ? startOfDay(first[0]) : refDay;
    if (!hasEndYear && toDateStr(endDate) < toDateStr(anchorDay)) {
      const rolled = makeNaive(
        endDate.getUTCFullYear() + 1,
        endDate.getUTCMonth() + 1,
        endDate.getUTCDate(),
      );
      if (rolled && rolled <= addDays(anchorDay, MAX_YEARLESS_SPAN_DAYS)) {
        endDate = rolled;
      } else {
        continue;
      }
    }

    if (startDate) {
      const startDay = startOfDay(startDate);
      if (toDateStr(endDate) < toDateStr(startDay)) continue;
      if (!hasEndYear && endDate > addDays(startDay, MAX_YEARLESS_SPAN_DAYS)) continue;
    } else if (!hasEndYear && endDate < addDays(refDay, -60)) {
      continue;
    }
    return endDate;
  }

  // 2. Explicit Slovak end-date phrase "bude trvať až do 11. januára 2027" / "potrvá do 28. 2. 2027"
  const pre = new RegExp(END_DATE_PHRASE_RE.source, 'gi');
  while ((m = pre.exec(src)) !== null) {
    const hasYear = /\d{4}/.test(m[1]);
    const parsed = findDate(m[1], ref, { rollover: false });
    if (!parsed) continue;
    let endDate = startOfDay(parsed[0]);
    if (startDate) {
      const startDay = startOfDay(startDate);
      if (!hasYear && toDateStr(endDate) < toDateStr(startDay)) {
        const rolled = makeNaive(
          endDate.getUTCFullYear() + 1,
          endDate.getUTCMonth() + 1,
          endDate.getUTCDate(),
        );
        if (rolled && rolled <= addDays(startDay, MAX_YEARLESS_SPAN_DAYS)) {
          endDate = rolled;
        } else {
          continue;
        }
      }
      if (toDateStr(endDate) < toDateStr(startDay)) continue;
      if (!hasYear && endDate > addDays(startDay, MAX_YEARLESS_SPAN_DAYS)) continue;
    } else if (!hasYear && endDate < addDays(refDay, -60)) {
      const rolled = makeNaive(
        endDate.getUTCFullYear() + 1,
        endDate.getUTCMonth() + 1,
        endDate.getUTCDate(),
      );
      if (rolled && rolled <= addDays(refDay, MAX_YEARLESS_SPAN_DAYS)) {
        endDate = rolled;
      } else {
        continue;
      }
    }
    return endDate;
  }

  return null;
}

function parseDt(v) {
  if (!v) return [null, false];
  const s = String(v).trim();
  const hasTime = /[T ]\d{2}:\d{2}/.test(s);

  // Date-only YYYY-MM-DD
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const d = makeNaive(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    return [d, true];
  }

  // Naive local YYYY-MM-DD[T ]HH:MM(:SS)? without timezone offset
  const naiveMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(s);
  if (naiveMatch) {
    const d = makeNaive(
      Number(naiveMatch[1]),
      Number(naiveMatch[2]),
      Number(naiveMatch[3]),
      Number(naiveMatch[4]),
      Number(naiveMatch[5]),
      Number(naiveMatch[6] || 0),
    );
    return [d, !hasTime];
  }

  // ISO with explicit timezone OR RFC-2822 / JS Date.toString() (used by goout.net JSON-LD)
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return [null, false];
  return [toLocalNaive(parsed), !hasTime];
}

function parseAny(v) {
  if (typeof v !== 'string' || !v.trim()) return [null, false];
  const s = v.trim();
  if (/^\d{8}$/.test(s)) {
    const d = makeNaive(Number(s.slice(0, 4)), Number(s.slice(4, 6)), Number(s.slice(6, 8)));
    return d ? [d, true] : [null, false];
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return parseDt(s);
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  const candidate = slash ? `${slash[1]}.${slash[2]}.${slash[3]}` : s;
  const found = findDate(candidate);
  return found || [null, false];
}

function makeEvent({
  title,
  start,
  source,
  all_day = false,
  end = null,
  place = '',
  organizer = '',
  description = '',
  url = '',
  community = false,
}) {
  const cleanedTitle = clean(title);
  if (!cleanedTitle || !start || isBadTitle(cleanedTitle)) return null;
  return {
    title: cleanedTitle,
    start,
    end: end || null,
    all_day: Boolean(all_day),
    place: clean(place),
    organizer: clean(organizer),
    description: clean(description, 500),
    url: url || '',
    sources: [source],
    community: Boolean(community),
  };
}

// ---------------------------------------------------------------- adapters ---

function fromJsonLd(page, base, source, defaults) {
  const $ = cheerio.load(page);
  const found = [];

  function walk(o) {
    if (Array.isArray(o)) {
      for (const x of o) walk(x);
    } else if (o && typeof o === 'object') {
      const t = o['@type'];
      const types = Array.isArray(t) ? t : [t];
      if (types.some((x) => typeof x === 'string' && x.endsWith('Event'))) {
        found.push(o);
      }
      for (const k of ['@graph', 'itemListElement', 'item', 'subEvent']) {
        if (k in o) walk(o[k]);
      }
    }
  }

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = $(el).text();
      if (raw) walk(JSON.parse(raw));
    } catch {
      // Ignore invalid JSON-LD blocks
    }
  });

  const out = [];
  for (const o of found) {
    const [start, allDay] = parseDt(o.startDate);
    const [end] = parseDt(o.endDate);
    let loc = o.location || {};
    if (Array.isArray(loc)) loc = loc[0] || {};
    let place = '';
    if (loc && typeof loc === 'object') {
      place = loc.name || '';
      const addr = loc.address;
      if (addr && typeof addr === 'object' && addr.addressLocality) {
        place = [place, addr.addressLocality].filter(Boolean).join(', ');
      }
    } else if (loc) {
      place = String(loc);
    }
    let org = o.organizer || {};
    if (Array.isArray(org)) org = org[0] || {};
    const orgName = org && typeof org === 'object' ? org.name || '' : String(org);
    const desc = String(o.description || '')
      .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')
      .replace(/\n+/g, ' ');
    const item = makeEvent({
      title: o.name,
      start,
      source,
      all_day: allDay,
      end,
      place,
      organizer: orgName || defaults.organizer || '',
      description: desc,
      url: o.url ? resolveUrl(base, o.url) : '',
    });
    if (item) out.push(item);
  }
  return out;
}

function unescapeIcs(v) {
  return String(v ?? '')
    .replace(/\\n/g, ' ')
    .replace(/\\N/g, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';');
}

function parseIcsDt(k, v) {
  const val = String(v ?? '').trim();
  const upperK = String(k ?? '').toUpperCase();
  const allDay =
    (upperK.includes('VALUE=DATE') && !upperK.includes('VALUE=DATE-TIME')) || val.length === 8;
  if (allDay) {
    const d = makeNaive(Number(val.slice(0, 4)), Number(val.slice(4, 6)), Number(val.slice(6, 8)));
    return [d, true];
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(val);
  if (!m) return [null, false];
  const [, y, mo, da, h, mi, se, z] = m;
  if (z === 'Z') {
    const utcDate = new Date(
      Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(se)),
    );
    return [toLocalNaive(utcDate), false];
  }
  const d = makeNaive(Number(y), Number(mo), Number(da), Number(h), Number(mi), Number(se));
  return [d, false];
}

function parseIcs(text, source, defaults) {
  const unfolded = String(text ?? '').replace(/\r?\n[ \t]/g, '');
  const out = [];
  const blockRe = /BEGIN:VEVENT([\s\S]*?)END:VEVENT/g;
  let bm;
  while ((bm = blockRe.exec(unfolded)) !== null) {
    const props = {};
    for (const line of bm[1].trim().split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const k = line.slice(0, idx);
      const v = line.slice(idx + 1);
      const propName = k.split(';')[0].toUpperCase();
      if (!(propName in props)) props[propName] = [k, v];
    }
    if (!props.DTSTART) continue;
    let [start, allDay] = parseIcsDt(props.DTSTART[0], props.DTSTART[1]);
    let end = props.DTEND ? parseIcsDt(props.DTEND[0], props.DTEND[1])[0] : null;
    if (allDay && end) end = addDays(end, -1);
    // Normalize midnight-to-23:59 multi-day iCal entries (e.g. lipany.sk) as all-day
    if (
      start &&
      end &&
      !allDay &&
      start.getUTCHours() === 0 &&
      start.getUTCMinutes() === 0 &&
      toDateStr(end) > toDateStr(start)
    ) {
      allDay = true;
    }
    let org = '';
    if (props.ORGANIZER) {
      const om = /CN="?([^";:]+)/.exec(props.ORGANIZER[0]);
      org = om ? om[1] : '';
    }
    const item = makeEvent({
      title: unescapeIcs(props.SUMMARY ? props.SUMMARY[1] : ''),
      start,
      source,
      all_day: allDay,
      end,
      place: unescapeIcs(props.LOCATION ? props.LOCATION[1] : ''),
      organizer: org || defaults.organizer || '',
      description: unescapeIcs(props.DESCRIPTION ? props.DESCRIPTION[1] : ''),
      url: props.URL ? props.URL[1].trim() : '',
    });
    if (item) out.push(item);
  }
  return out;
}

async function fetchTribe(url, source, defaults) {
  const u = new URL(url);
  const todayStr = toDateStr(nowNaive());
  const api = `${u.protocol}//${u.host}/wp-json/tribe/events/v1/events?per_page=50&start_date=${todayStr}`;
  const data = await fetchJson(api);
  const out = [];
  for (const e of data.events || []) {
    const [start] = parseDt(e.start_date);
    const [end] = parseDt(e.end_date);
    let venue = e.venue || {};
    if (Array.isArray(venue)) venue = venue[0] || {};
    const orgs = Array.isArray(e.organizer) ? e.organizer : [];
    const org = orgs
      .filter((o) => o && typeof o === 'object')
      .map((o) => clean(o.organizer || ''))
      .filter(Boolean)
      .join(', ');
    const item = makeEvent({
      title: e.title,
      start,
      source,
      all_day: Boolean(e.all_day),
      end,
      place: [venue.venue, venue.city].filter(Boolean).join(', '),
      organizer: org || defaults.organizer || '',
      description: e.description || e.excerpt || '',
      url: e.url || '',
    });
    if (item) out.push(item);
  }
  return out;
}

function heuristic(page, base, source, defaults) {
  const $ = cheerio.load(page);
  $('script, style, nav, footer, header, noscript, form, .elementor-button-wrapper').remove();
  const seen = new Set();
  const out = [];

  $('h1, h2, h3, h4, h5, a').each((_, el) => {
    const $el = $(el);
    const title = extractTextWithSpaces($, el).replace(/\s+/g, ' ').trim();
    if (title.length < 8 || title.length > 140) return;
    if (isBadTitle(title)) return;
    if (new RegExp(DATE_RE.source).test(title) && title.length < 25) return;

    let node = el;
    let info = null;
    for (let i = 0; i < 4; i++) {
      node = node.parent;
      if (!node || node.type !== 'tag') break;
      const txt = extractTextWithSpaces($, node).replace(/\s+/g, ' ').trim();
      const dates = [
        ...txt.matchAll(new RegExp(DATE_RE.source, 'g')),
        ...txt.matchAll(new RegExp(WORD_DATE_RE.source, 'gi')),
      ];
      if (!dates.length && txt.length < 500) continue;
      const isRange =
        dates.length === 2 &&
        Math.abs(dates[1].index - (dates[0].index + dates[0][0].length)) < 40;
      const tagName = node.name?.toLowerCase();
      const isHeading = ['h2', 'h3', 'h4', 'h5'].includes(tagName);
      const nHeadings = $(node).find('h2, h3, h4, h5').length + (isHeading ? 1 : 0);
      if ((dates.length === 1 || isRange) && txt.length < 500 && nHeadings <= 1) {
        info = { node, txt };
      }
      break;
    }
    if (!info) return;
    const res = findDate(info.txt);
    if (!res) return;
    const key = `${fold(title)}|${toDateStr(res[0])}`;
    if (seen.has(key)) return;
    seen.add(key);

    let href = '';
    if (el.name?.toLowerCase() === 'a' && $el.attr('href')) {
      href = $el.attr('href');
    } else {
      const link = $(info.node).find('a[href]').first();
      if (link.length) href = link.attr('href') || '';
    }
    const url = href ? resolveUrl(base, href) : base;
    const end = findEndDate(info.txt, res[0]);
    const desc = info.txt
      .replace(title, '')
      .replace(new RegExp(DATE_RE.source, 'g'), '')
      .replace(new RegExp(WORD_DATE_RE.source, 'gi'), '')
      .replace(TIME_RE, '');
    const item = makeEvent({
      title,
      start: res[0],
      source,
      all_day: res[1],
      end: end && toDateStr(end) > toDateStr(res[0]) ? end : null,
      place: '',
      organizer: defaults.organizer || '',
      description: desc,
      url,
    });
    if (item) out.push(item);
  });

  return out;
}

// Dedicated parser for podujatia.pkopresov.sk (.tt-evt-li cards)
async function adapterPko(src) {
  const page = await fetchText(src.url);
  const $ = cheerio.load(page);
  const out = [];

  $('.tt-evt-li').each((_, el) => {
    const $card = $(el);
    const $nameLink = $card.find('a.tt-evt-li__name').first();
    const href = $nameLink.attr('href') || '';
    if (href.includes('/voucher-detail/')) return; // Skip gift vouchers

    const title = clean($nameLink.text());
    const dateTxt = clean($card.find('.tt-evt-li__sub-info--BeginDate').text());
    const timeTxt = clean($card.find('.tt-evt-li__sub-info--BeginTime').text());
    const place = clean($card.find('.tt-evt-li__sub-info--BuildingName').text());
    const tags = $card
      .find('.tt-evt-li__sub-info--CategoriesAndTags .tt-desc-tag')
      .map((__, t) => clean($(t).text()))
      .get()
      .filter(Boolean);

    const found = findDate(`${dateTxt} ${timeTxt}`);
    if (!found) return;
    const [start, allDay] = found;

    const item = makeEvent({
      title,
      start,
      source: src.name,
      all_day: allDay,
      end: null,
      place,
      organizer: src.organizer || 'Park kultúry a oddychu Prešov',
      description: tags.join(', '),
      url: resolveUrl(src.url, href),
    });
    if (item) out.push(item);
  });

  if (out.length) return [out, 'PKO Prešov parser'];
  const fallback = heuristic(page, src.url, src.name, src);
  return [fallback, 'odhad z textu stránky (menej presné)'];
}

// Dedicated parser for www.svkpo.sk/events calendar grid (current + next 2 months)
async function adapterSvkpo(src) {
  const baseUrl = src.url.replace(/\/?$/, '');
  const now = nowNaive();
  const byId = new Map();

  for (let offset = 0; offset < 3; offset++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const year = d.getUTCFullYear();
    const month = pad2(d.getUTCMonth() + 1);
    const url = offset === 0 ? baseUrl : `${baseUrl}/?year=${year}&month=${month}`;
    let page;
    try {
      page = await fetchText(url);
    } catch {
      if (offset === 0) throw new Error('ŠVK kalendár sa nepodarilo načítať');
      continue;
    }
    const $ = cheerio.load(page);
    $('.calendar-day-event').each((_, dayEl) => {
      const dayText = clean($(dayEl).find('.day-number').first().text());
      const dm = /^(\d{1,2})\s*\.\s*(\d{1,2})/.exec(dayText);
      if (!dm) return;
      const date = makeNaive(year, Number(dm[2]), Number(dm[1]));
      if (!date) return;

      $(dayEl)
        .find('.calendar-event a[href*="/events/detail/"]')
        .each((__, a) => {
          const href = resolveUrl(baseUrl, $(a).attr('href') || '');
          const title = clean($(a).text());
          if (!href || !title || isBadTitle(title)) return;
          const idKey = href.split('?')[0];
          if (byId.has(idKey)) {
            const existing = byId.get(idKey);
            if (date < existing.start) existing.start = date;
            if (!existing.end || date > existing.end) existing.end = date;
          } else {
            byId.set(idKey, {
              title,
              start: date,
              end: date,
              url: href,
            });
          }
        });
    });
  }

  const out = [];
  for (const e of byId.values()) {
    const isMultiDay = toDateStr(e.end) > toDateStr(e.start);
    const item = makeEvent({
      title: e.title,
      start: e.start,
      source: src.name,
      all_day: true,
      end: isMultiDay ? e.end : null,
      place: 'Štátna vedecká knižnica v Prešove',
      organizer: src.organizer || 'Štátna vedecká knižnica v Prešove',
      description: '',
      url: e.url,
    });
    if (item) out.push(item);
  }
  return [out, 'ŠVK kalendár'];
}

// Dedicated parser for DJZ Prešov (djz.sk) with auto fallback
async function adapterDjz(src) {
  const [autoEvents, autoHow] = await adapterAuto(src);
  if (autoEvents.length && !autoHow.startsWith('odhad')) {
    return [autoEvents, autoHow];
  }

  const page = await fetchText(src.url);
  const $ = cheerio.load(page);
  const out = [];
  const seen = new Set();
  const ref = nowNaive();

  // Track active Slovak month heading as we walk program rows/cards
  let activeYear = ref.getUTCFullYear();
  let activeMonth = ref.getUTCMonth() + 1;

  $('h1, h2, h3, tr, .program-item, .event, article').each((_, el) => {
    const tag = el.name?.toLowerCase();
    const txt = extractTextWithSpaces($, el).replace(/\s+/g, ' ').trim();
    if (!txt) return;

    if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
      const hm = /(janu[aá]r|febru[aá]r|marec|apr[ií]l|m[aá]j|j[uú]n|j[uú]l|august|september|okt[oó]ber|november|december)(?:\s+(\d{4}))?/i.exec(txt);
      if (hm && txt.length < 40) {
        activeMonth = MONTH_MAP[fold(hm[1])] || activeMonth;
        if (hm[2]) activeYear = Number(hm[2]);
        return;
      }
    }

    if (txt.length < 10 || txt.length > 400) return;
    let found = findDate(txt, ref);
    if (!found) {
      const dayOnly = /^(\d{1,2})\.\s*\D/.exec(txt);
      if (dayOnly) {
        const d = makeNaive(activeYear, activeMonth, Number(dayOnly[1]));
        if (d) {
          const t = TIME_RE.exec(txt);
          found = t
            ? [makeNaive(activeYear, activeMonth, Number(dayOnly[1]), Number(t[1]), Number(t[2])), false]
            : [d, true];
        }
      }
    }
    if (!found) return;

    const $link = $(el).find('a[href]').first();
    const title = clean($link.text() || $(el).find('h3, h4, strong').first().text());
    if (!title || isBadTitle(title)) return;
    const key = `${fold(title)}|${toDateStr(found[0])}`;
    if (seen.has(key)) return;
    seen.add(key);

    let place = 'DJZ Prešov';
    if (/veľká scéna/i.test(txt)) place = 'DJZ Prešov – Veľká scéna';
    else if (/malá scéna/i.test(txt)) place = 'DJZ Prešov – Malá scéna';
    else if (/historická budova/i.test(txt)) place = 'DJZ Prešov – Historická budova';

    const item = makeEvent({
      title,
      start: found[0],
      source: src.name,
      all_day: found[1],
      end: null,
      place,
      organizer: src.organizer || 'Divadlo Jonáša Záborského v Prešove',
      description: txt.replace(title, '').slice(0, 260),
      url: resolveUrl(src.url, $link.attr('href') || ''),
    });
    if (item) out.push(item);
  });

  if (out.length) return [out, 'DJZ program parser'];
  return [autoEvents, autoHow];
}

async function adapterAuto(src) {
  const { url, name } = src;
  const page = await fetchText(url);
  const $ = cheerio.load(page);
  let out = [];
  const how = [];

  const feeds = [];
  $('link[href]').each((_, el) => {
    const type = $(el).attr('type') || '';
    if (type.includes('calendar')) feeds.push(resolveUrl(url, $(el).attr('href')));
  });
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (/\.ics(\?|$)|ical=1|outlook-ical|iCalFeed/i.test(href)) {
      feeds.push(resolveUrl(url, href));
    }
  });

  for (const f of [...new Set(feeds)].slice(0, 3)) {
    if (!f) continue;
    try {
      const got = parseIcs(await fetchText(f, { accept: 'text/calendar,*/*' }), name, src);
      if (got.length) {
        out = out.concat(got);
        how.push('iCal');
      }
    } catch {
      // Ignore individual feed failures
    }
  }

  try {
    const got = await fetchTribe(url, name, src);
    if (got.length) {
      out = out.concat(got);
      how.push('Events Calendar');
    }
  } catch {
    // Not a Tribe Events site
  }

  const ld = fromJsonLd(page, url, name, src);
  if (ld.length) {
    out = out.concat(ld);
    how.push('JSON-LD');
  }

  if (!out.length) {
    out = heuristic(page, url, name, src);
    how.push('odhad z textu stránky (menej presné)');
  }

  return [out, how.join(', ')];
}

async function adapterJsonLd(src) {
  const page = await fetchText(src.url);
  return [fromJsonLd(page, src.url, src.name, src), 'JSON-LD'];
}

async function adapterIcal(src) {
  const text = await fetchText(src.url, { accept: 'text/calendar,*/*' });
  return [parseIcs(text, src.name, src), 'iCal'];
}

async function adapterRegionsaris(src) {
  let items = null;
  let lastErr;
  for (const url of [src.url, src.url.replace('/wp-json', '/en/wp-json')]) {
    try {
      items = await fetchJson(url);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!Array.isArray(items)) throw lastErr || new Error('Invalid Región Šariš response');

  const out = [];
  let fetched = 0;
  for (const it of items) {
    const title = clean(it?.title?.rendered);
    const link = it?.link || '';
    const text = clean(it?.content?.rendered);
    let start = null;
    let end = null;
    let allDay = false;
    let place = '';

    for (const bag of [it?.acf, it?.meta]) {
      if (bag && typeof bag === 'object' && !Array.isArray(bag)) {
        for (const [k, v] of Object.entries(bag)) {
          if (typeof v !== 'string') continue;
          if (!start && /date|datum|start|kedy/i.test(k) && !/end|koniec|_do\b|^do$/i.test(k)) {
            const [s, ad] = parseAny(v);
            if (s) {
              start = s;
              allDay = ad;
            }
          }
          if (!end && /end|koniec|_do\b|^do$|\bto$/i.test(k)) {
            const [ed] = parseAny(v);
            if (ed) end = startOfDay(ed);
          }
        }
      }
    }

    if (!start) {
      const r = findDate(text.slice(0, 400));
      if (r) [start, allDay] = r;
    }

    let pageText = '';
    if ((!start || !place) && link && fetched < 60) {
      try {
        fetched += 1;
        const page = await fetchText(link);
        const $ = cheerio.load(page);
        $('script, style, noscript').remove();
        const rawLines = $.root()
          .text()
          .split(/\r?\n/)
          .map((ln) => ln.trim())
          .filter(Boolean);
        pageText = rawLines.join('\n');
        for (let i = 0; i < rawLines.length; i++) {
          const ln = rawLines[i];
          if (/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(ln)) {
            if (!start) {
              const nxt = rawLines.slice(i + 1, i + 6).join(' ');
              const t = TIME_RE.exec(nxt);
              const foundDay = findDate(ln);
              if (foundDay) {
                const day = foundDay[0];
                start = makeNaive(
                  day.getUTCFullYear(),
                  day.getUTCMonth() + 1,
                  day.getUTCDate(),
                  t ? Number(t[1]) : 0,
                  t ? Number(t[2]) : 0,
                );
                allDay = !t;
              }
            }
            const nxtLine = rawLines[i + 1] || '';
            if (
              nxtLine.length > 3 &&
              nxtLine.length < 80 &&
              !new RegExp(DATE_RE.source).test(nxtLine)
            ) {
              place = nxtLine;
            }
            break;
          }
        }
      } catch {
        // Ignore detail page errors
      }
    }

    if (start && end && toDateStr(end) < toDateStr(start)) {
      end = null;
    }

    if (start && !end) {
      let detectedEnd = findEndDate(`${title} ${text}`, start);
      if (!detectedEnd && pageText && toDateStr(start) >= toDateStr(addDays(nowNaive(), -90))) {
        detectedEnd = findEndDate(pageText, start);
      }
      if (detectedEnd && toDateStr(detectedEnd) > toDateStr(start)) {
        end = detectedEnd;
      }
    }

    let org = '';
    const om = /(?:Zdroj|Source|Organizátor|Organizer)\s*:\s*([^\n]{3,80})/.exec(pageText || text);
    if (om) org = om[1];

    const item = makeEvent({
      title,
      start,
      source: src.name,
      all_day: allDay,
      end,
      place,
      organizer: org,
      description: text,
      url: link,
    });
    if (item) out.push(item);
  }
  return [out, 'Región Šariš API'];
}

async function adapterManual(src) {
  const filePath = path.join(ROOT, src.file || 'manual_events.json');
  const out = [];
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const items = JSON.parse(raw);
    for (const e of items) {
      const [start, allDay] = parseDt(e.time ? `${e.date}T${e.time}` : e.date);
      const [end] = parseDt(e.end_date);
      const item = makeEvent({
        title: e.title,
        start,
        source: 'Pridané verejnosťou',
        all_day: allDay,
        end,
        place: e.place || '',
        organizer: e.organizer || '',
        description: e.description || '',
        url: e.url || '',
        community: true,
      });
      if (item) out.push(item);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return [out, 'manual_events.json'];
}

const ADAPTERS = {
  auto: adapterAuto,
  jsonld: adapterJsonLd,
  ical: adapterIcal,
  regionsaris: adapterRegionsaris,
  pko: adapterPko,
  svkpo: adapterSvkpo,
  djz: adapterDjz,
  manual: adapterManual,
};

// ----------------------------------------------------------------- process ---

function keyOf(e) {
  const base = fold(e.title).replace(/[^a-z0-9]+/g, '') + toCompactDate(e.start);
  return crypto.createHash('sha1').update(base).digest('hex').slice(0, 12);
}

function titleTokens(title) {
  const norm = fold(title)
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b20\d{2}\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return new Set(
    norm
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)),
  );
}

function isAllCaps(s) {
  const letters = String(s || '').replace(/[^a-zA-ZÀ-ž]+/g, '');
  return letters.length > 4 && letters === letters.toUpperCase();
}

function rangesOverlap(a, b) {
  const aStart = toDateStr(a.start);
  const aEnd = toDateStr(a.end || a.start);
  const bStart = toDateStr(b.start);
  const bEnd = toDateStr(b.end || b.start);
  return aStart <= bEnd && bStart <= aEnd;
}

function isMultiDay(e) {
  return Boolean(e.end && toDateStr(e.end) > toDateStr(e.start));
}

function isDuplicateEvent(a, b) {
  const sameStartDay = toDateStr(a.start) === toDateStr(b.start);
  const overlappingMultiDay = (isMultiDay(a) || isMultiDay(b)) && rangesOverlap(a, b);
  if (!sameStartDay && !overlappingMultiDay) return false;

  // Same URL (ignoring trailing slash/query)
  if (a.url && b.url) {
    const ua = a.url.split('?')[0].replace(/\/+$/, '');
    const ub = b.url.split('?')[0].replace(/\/+$/, '');
    if (ua === ub) return true;
  }

  // Exact core normalized title
  const ca = fold(a.title)
    .replace(/\b20\d{2}\b/g, '')
    .replace(/[^a-z0-9]+/g, '');
  const cb = fold(b.title)
    .replace(/\b20\d{2}\b/g, '')
    .replace(/[^a-z0-9]+/g, '');
  if (ca && ca === cb) return true;

  // Fuzzy token overlap on meaningful words (catches "&" vs "a", subtitles, diacritics)
  const ta = titleTokens(a.title);
  const tb = titleTokens(b.title);
  if (ta.size >= 2 && tb.size >= 2) {
    let overlap = 0;
    for (const w of ta) {
      if (tb.has(w)) overlap++;
    }
    const minSize = Math.min(ta.size, tb.size);
    const sameTimeOrAllDay =
      overlappingMultiDay ||
      a.all_day ||
      b.all_day ||
      toCompactDateTime(a.start) === toCompactDateTime(b.start);
    if (sameTimeOrAllDay && overlap / minSize >= 0.75) {
      return true;
    }
  }

  return false;
}

function mergeInto(target, incoming) {
  if (isAllCaps(target.title) && !isAllCaps(incoming.title)) {
    target.title = incoming.title;
  }
  if ((incoming.description || '').length > (target.description || '').length) {
    target.description = incoming.description;
  }
  for (const f of ['place', 'organizer', 'url']) {
    target[f] = target[f] || incoming[f];
  }
  if (isMultiDay(target) || isMultiDay(incoming)) {
    if (incoming.start < target.start) {
      target.start = incoming.start;
      target.all_day = target.all_day || incoming.all_day;
    }
    if (incoming.end && (!target.end || incoming.end > target.end)) {
      target.end = incoming.end;
    }
  } else if (target.all_day && !incoming.all_day) {
    target.start = incoming.start;
    target.all_day = false;
  } else if (incoming.end && (!target.end || incoming.end > target.end)) {
    target.end = incoming.end;
  }
  if (incoming.community) target.community = true;
  target.sources = [...new Set([...target.sources, ...incoming.sources])].sort();
}

function topicsOf(e, topics) {
  const text = fold([e.title, e.description, e.place].join(' '));
  return Object.entries(topics)
    .filter(([, kws]) => kws.some((k) => text.includes(fold(k))))
    .map(([name]) => name);
}

const OTHER_CITY = 'Okolie';
const PRESOV_VENUES = [
  'wave',
  'kino scala',
  'stromoradie',
  'pko',
  'djz',
  'divadlo jonasa zaborskeho',
  'divadlo alexandra duchnovica',
  'alexander duchnovic',
  'velka scena',
  'mala scena',
  'historicka budova',
  'hlavna ulica',
  'trojica',
  'm arena',
  'nc max',
  'hvezdaren',
  'planetarium',
  'evanjelicke kolegium',
  'frantiskansky kostol',
  'statna vedecka kniznica',
  'kniznica p. o. hviezdoslava',
  'krajska galeria',
  'krajske muzeum',
  'tripolitana',
  'druzba',
  'spojka roastery',
  'bosakova banka',
  'rakociho palac',
];

function cityOf(e, cities = ['Prešov', 'Lipany', 'Sabinov']) {
  const place = fold(e.place);
  const org = fold([e.organizer, ...(e.sources || [])].join(' '));
  const text = fold([e.title, e.description].join(' '));

  // 1. Direct match in venue/place field (highest confidence)
  if (place.includes('lipan') || place.includes('lipiansk')) return 'Lipany';
  if (place.includes('sabinov')) return 'Sabinov';
  if (place.includes('presov')) return 'Prešov';
  if (place && PRESOV_VENUES.some((v) => place.includes(v))) return 'Prešov';

  // 2. If place explicitly names another town/castle outside Prešov/Lipany/Sabinov
  if (
    place.includes('kapusany') ||
    place.includes('kapusiansky') ||
    place.includes('hrad saris') ||
    place.includes('velky saris') ||
    place.includes('kosice') ||
    place.includes('stropkov') ||
    place.includes('hanusovce') ||
    place.includes('bardejov')
  ) {
    return OTHER_CITY;
  }

  // 3. Fallback to organizer/sources (e.g. Mesto Lipany, MsKS Sabinov, PKO Prešov)
  if (org.includes('lipan')) return 'Lipany';
  if (org.includes('sabinov')) return 'Sabinov';
  if (org.includes('presov') || PRESOV_VENUES.some((v) => org.includes(v))) return 'Prešov';

  // 4. Fallback to title/description text
  if (text.includes('lipan') || text.includes('lipiansk')) return 'Lipany';
  if (text.includes('sabinov')) return 'Sabinov';
  if (text.includes('presov') || PRESOV_VENUES.some((v) => text.includes(v))) return 'Prešov';

  return cities.includes(e.city) ? e.city : OTHER_CITY;
}

function isFreeEvent(e) {
  const txt = fold([e.title, e.description].join(' '));
  const explicitFree =
    /\b(?:vstup(?:\s*:|\s+je)?\s*(?:voln\w*|zadarmo|zdarma|dobrovoln\w*)|volny\s+vstup|vstupne(?:\s*:|\s+je)?\s*(?:voln\w*|dobrovoln\w*|zadarmo|zdarma|0\s*(?:€|eur))|bezplatn\w*)/.test(
      txt,
    );
  const anyFreeWord = /\b(?:zdarma|zadarmo|dobrovoln\w*)\b/.test(txt);
  if (!explicitFree && !anyFreeWord) return false;
  // Avoid marking paid events where only kids/seniors get free admission
  const hasPaidPrice = /\b[1-9]\d*(?:[.,]\d+)?\s*(?:€|eur\b)/.test(txt);
  if (hasPaidPrice && !explicitFree) return false;
  if (hasPaidPrice && /\b(?:deti|ztp|student|senior)\b.{0,25}\b(?:zdarma|zadarmo)\b/.test(txt)) {
    return false;
  }
  return true;
}

const NOTE_TYPES = {
  info: 'Poznámka',
  price: 'Vstupné',
  change: 'Zmena',
  cancelled: 'Už sa nekoná',
};

function isCommunityEvent(e) {
  return Boolean(
    e.community ||
      (e.sources || []).some((s) => s === 'Pridané verejnosťou' || s === 'Ručne pridané'),
  );
}

function sanitizeNoteText(val, maxLen) {
  return String(val ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function loadEventNotes(filePath = path.join(ROOT, 'event_notes.json')) {
  const map = new Map();
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) return map;
    for (const n of items) {
      if (!n || typeof n !== 'object') continue;
      const key = String(n.key || '').trim().toLowerCase();
      const text = sanitizeNoteText(n.text, 300);
      if (!/^[a-f0-9]{8,24}$/.test(key) || !text) continue;
      const type = Object.hasOwn(NOTE_TYPES, n.type) ? n.type : 'info';
      const author = sanitizeNoteText(n.author, 60);
      const createdRaw = String(n.created || '').trim();
      const created = /^\d{4}-\d{2}-\d{2}$/.test(createdRaw) ? createdRaw : '';
      const entry = { type, text };
      if (author) entry.author = author;
      if (created) entry.created = created;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(entry);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[VAROVANIE] event_notes.json sa nepodarilo načítať: ${err.message}`);
    }
  }
  return map;
}

function fmtNoteDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!m) return '';
  return `${Number(m[3])}. ${Number(m[2])}. ${m[1]}`;
}

function toJsonEvent(e) {
  return {
    title: e.title,
    start: toIsoNaive(e.start),
    end: e.end ? toIsoNaive(e.end) : null,
    all_day: e.all_day,
    place: e.place,
    city: e.city || OTHER_CITY,
    organizer: e.organizer,
    description: e.description,
    url: e.url,
    sources: e.sources,
    key: e.key,
    topics: e.topics,
    free: Boolean(e.free),
    community: isCommunityEvent(e),
    notes: Array.isArray(e.notes) ? e.notes : [],
    first_seen: e.first_seen,
    new: e.new,
  };
}

function fromJsonEvent(d) {
  const [start] = parseDt(d.start);
  const [end] = d.end ? parseDt(d.end) : [null];
  return { ...d, start, end };
}

async function collect(cfg, previous) {
  const events = [];
  const status = [];

  for (const src of cfg.sources) {
    try {
      const adapter = ADAPTERS[src.type || 'auto'];
      const [got, note] = await adapter(src);
      status.push({
        name: src.name,
        url: src.url || '',
        ok: true,
        count: got.length,
        note,
      });
      for (const e of got) {
        e._local = src.local !== false;
        events.push(e);
      }
    } catch (ex) {
      status.push({
        name: src.name,
        url: src.url || '',
        ok: false,
        count: 0,
        note: `${ex?.name || 'Error'}: ${ex?.message || ex}`.slice(0, 220),
      });
      console.error(`[CHYBA] ${src.name}: ${ex?.message || ex}`);
    }
  }

  const failed = new Set(status.filter((s) => !s.ok).map((s) => s.name));
  if (failed.size > 0) {
    const have = new Set(events.map(keyOf));
    for (const p of previous) {
      if (
        p.start &&
        !isBadTitle(p.title) &&
        (p.sources || []).some((s) => failed.has(s)) &&
        !have.has(keyOf(p))
      ) {
        events.push({ ...p, _local: true });
      }
    }
  }

  return [events, status];
}

function processEvents(events, cfg, prevSeen, firstRun, notesByKey = null) {
  const today = startOfDay(nowNaive());
  const todayStr = toDateStr(today);
  const horizon = addDays(today, cfg.days_ahead ?? 75);
  const places = (cfg.places || []).map(fold);
  const deduped = [];

  for (const raw of events) {
    if (!raw?.start || isBadTitle(raw.title)) continue;
    const e = { ...raw };
    if (!e.end) {
      const detectedEnd = findEndDate(`${e.title} ${e.description || ''}`, e.start);
      if (detectedEnd && toDateStr(detectedEnd) > toDateStr(e.start)) {
        e.end = detectedEnd;
      }
    }
    const end = e.end || e.start;
    if (toDateStr(end) < todayStr || e.start > horizon) continue;
    const isLocal = e._local !== false;
    delete e._local;
    if (!isLocal) {
      const blob = fold([e.place, e.title, e.description].join(' '));
      if (!places.some((p) => blob.includes(p))) continue;
    }

    const match = deduped.find((existing) => isDuplicateEvent(existing, e));
    if (match) {
      mergeInto(match, e);
    } else {
      e.key = keyOf(e);
      deduped.push(e);
    }
  }

  const out = deduped.sort((a, b) => {
    const diff = a.start.getTime() - b.start.getTime();
    if (diff !== 0) return diff;
    return fold(a.title).localeCompare(fold(b.title));
  });

  const cutoff = toDateStr(addDays(today, -(cfg.new_days ?? 7)));
  const cities = cfg.cities || ['Prešov', 'Lipany', 'Sabinov'];
  for (const e of out) {
    e.key = e.key || keyOf(e);
    e.topics = topicsOf(e, cfg.topics || {});
    e.city = cityOf(e, cities);
    e.free = isFreeEvent(e);
    e.community = isCommunityEvent(e);
    e.notes = notesByKey ? notesByKey.get(e.key) || [] : Array.isArray(e.notes) ? e.notes : [];
    e.first_seen = prevSeen[e.key] || todayStr;
    e.new = !firstRun && e.first_seen >= cutoff;
  }

  return out;
}

// ------------------------------------------------------------------ output ---

function fmtDay(d, currentYear) {
  const dayName = DAYS[weekdayMondayFirst(d)];
  const monthName = MONTHS[d.getUTCMonth()];
  const yearPart = d.getUTCFullYear() !== currentYear ? ` ${d.getUTCFullYear()}` : '';
  return `${dayName} ${d.getUTCDate()}. ${monthName}${yearPart}`;
}

function fmtEndLabel(end, currentYear) {
  if (end.getUTCFullYear() - currentYear >= 5) return 'dlhodobo';
  const y = end.getUTCFullYear() !== currentYear ? `${end.getUTCFullYear()}` : '';
  return `do ${end.getUTCDate()}.${end.getUTCMonth() + 1}.${y}`;
}

function renderCard(e, running, currentYear) {
  const multiDay = isMultiDay(e);
  let when = '';
  if (running && e.end) {
    when = fmtEndLabel(e.end, currentYear);
  } else if (e.all_day && multiDay) {
    when = fmtEndLabel(e.end, currentYear);
  } else if (!e.all_day) {
    when = `${pad2(e.start.getUTCHours())}:${pad2(e.start.getUTCMinutes())}`;
  }

  const city = e.city || OTHER_CITY;
  const free = Boolean(e.free ?? isFreeEvent(e));
  const community = isCommunityEvent(e);
  const notes = Array.isArray(e.notes) ? e.notes : [];
  const hasCancelled = notes.some((n) => n.type === 'cancelled');
  let title = escHtml(e.title);
  const href = safeUrl(e.url);
  if (href) {
    title = `<a href="${escHtml(href)}" target="_blank" rel="noopener">${title}</a>`;
  }
  const badges = [];
  if (e.new) badges.push('<span class="new">Nové</span>');
  if (free) badges.push('<span class="free">Vstup voľný</span>');
  if (community) badges.push('<span class="pub">Pridané verejnosťou</span>');
  if (hasCancelled) badges.push('<span class="canc">Už sa nekoná?</span>');

  const bits = [];
  if (!running && !e.all_day && multiDay) {
    bits.push(escHtml(fmtEndLabel(e.end, currentYear)));
  }
  if (e.place) {
    const mapQuery = [e.place, city !== OTHER_CITY ? city : '', 'Slovensko']
      .filter(Boolean)
      .join(', ');
    const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery)}`;
    bits.push(
      `<a class="map" href="${escHtml(mapUrl)}" target="_blank" rel="noopener" title="Otvoriť na mape">${escHtml(e.place)}</a>`,
    );
  }
  bits.push(
    e.organizer
      ? `Organizátor: ${escHtml(e.organizer)}`
      : '<span class="dim">organizátor neuvedený</span>',
  );
  const topics = e.topics && e.topics.length ? e.topics : [OTHER];
  const blob = fold([e.title, e.description, e.place, e.organizer, city, ...notes.map((n) => n.text)].join(' '));
  const desc = e.description ? `<p class="desc">${escHtml(e.description)}</p>` : '';
  const notesHtml = notes.length
    ? `<div class="notes">${notes
        .map((n) => {
          const tKey = Object.hasOwn(NOTE_TYPES, n.type) ? n.type : 'info';
          const metaParts = ['od verejnosti'];
          if (n.author) metaParts.push(escHtml(n.author));
          if (n.created) metaParts.push(escHtml(fmtNoteDate(n.created)));
          return (
            `<div class="note-item nt-${tKey}">` +
            `<span class="nt-tag">${escHtml(NOTE_TYPES[tKey])}</span> ` +
            `<span class="nt-text">${escHtml(n.text)}</span> ` +
            `<span class="nt-meta">(${metaParts.join(' · ')})</span>` +
            `</div>`
          );
        })
        .join('')}</div>`
    : '';
  const startIso = toIsoNaive(e.start);
  const endIso = e.end ? toIsoNaive(e.end) : '';

  const actions =
    `<div class="acts">` +
    `<button class="act note" type="button" title="Pridať verejnú poznámku (vstupné, zmena, zrušenie)">+ Poznámka</button>` +
    `<button class="act fav" type="button" data-fav="${escHtml(e.key)}" aria-pressed="false">☆ Uložiť</button>` +
    `<button class="act share" type="button" title="Kopírovať odkaz na podujatie">Odkaz</button>` +
    `<button class="act gcal" type="button">Google kalendár</button>` +
    `<button class="act ics" type="button">.ics</button>` +
    `</div>`;

  return (
    `<article id="ev-${escHtml(e.key)}" class="ev${hasCancelled ? ' has-canc' : ''}" data-key="${escHtml(e.key)}" data-start="${escHtml(startIso)}" data-end="${escHtml(endIso)}" ` +
    `data-allday="${e.all_day ? '1' : '0'}" data-new="${e.new ? '1' : '0'}" data-free="${free ? '1' : '0'}" ` +
    `data-title="${escHtml(e.title)}" data-place="${escHtml(e.place || '')}" data-url="${escHtml(href)}" ` +
    `data-topics="${escHtml(topics.join('|'))}" data-city="${escHtml(city)}" data-text="${escHtml(blob)}">` +
    `<div class="when">${escHtml(when)}</div><div class="body">` +
    `<h3>${title}${badges.length ? ' ' + badges.join(' ') : ''}</h3>` +
    `<p class="meta">${bits.join(' · ')}</p>${desc}${notesHtml}` +
    `<div class="foot"><p class="tags">${escHtml(topics.join(' · '))} · ${escHtml(city)} · zdroj: ${escHtml(e.sources.join(', '))}</p>${actions}</div>` +
    `</div></article>`
  );
}

const CSS = `
:root{--bg:#faf8f5;--fg:#1f2328;--mut:#5f6670;--card:#fff;--line:#e7e2da;--acc:#b4442b;--acc-fg:#fff;--ok:#2e7d32;--okbg:#e8f5e9;--pub:#1e5f8c;--pubbg:#e7f2fa;--warn:#8a5300;--warnbg:#fff6e5;--warnline:#f0d6a3;--canc:#a62323;--cancbg:#fdeaea}
@media(prefers-color-scheme:dark){:root{--bg:#16171a;--fg:#ececec;--mut:#a0a6ad;--card:#1f2024;--line:#2f3136;--acc:#f08a6c;--acc-fg:#16171a;--ok:#81c784;--okbg:#1e3022;--pub:#7cc0f0;--pubbg:#1a2b38;--warn:#f0c27b;--warnbg:#2a2216;--warnline:#534022;--canc:#f28b82;--cancbg:#381f20}}
*{box-sizing:border-box}[hidden]{display:none!important}
*:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:1.6rem;margin:.2em 0 .1em}.sub{color:var(--mut);margin:0 0 10px;font-size:.92rem;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
.notice{margin:0 0 12px;padding:9px 12px;border:1px solid var(--warnline);background:var(--warnbg);color:var(--fg);border-radius:8px;font-size:.86rem;line-height:1.45}
.notice strong{color:var(--warn)}
a{color:var(--acc)}.linkbtn{background:none;border:0;padding:0;color:var(--acc);font:inherit;cursor:pointer;text-decoration:underline}
.tools{position:sticky;top:0;background:var(--bg);padding:10px 0;z-index:2;border-bottom:1px solid var(--line)}
input[type=search]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}
#chips,#city-chips,#quick-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:9px}
#city-chips,#quick-chips{margin-top:7px}
.chip{border:1px solid var(--line);background:var(--card);color:var(--fg);padding:5px 11px;border-radius:99px;font:inherit;font-size:.86rem;cursor:pointer;user-select:none}
.chip[aria-pressed=true]{background:var(--acc);border-color:var(--acc);color:var(--acc-fg)}
.chip.city[aria-pressed=true]{background:var(--fg);border-color:var(--fg);color:var(--bg)}
.chip.q[aria-pressed=true]{background:var(--ok);border-color:var(--ok);color:var(--acc-fg)}
.bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-top:9px;font-size:.86rem;color:var(--mut)}
#count{margin:0}.bar-acts{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.day h2{font-size:1.05rem;margin:28px 0 8px;padding-bottom:4px;border-bottom:2px solid var(--line)}
.ev{display:grid;grid-template-columns:104px 1fr;gap:14px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.ev:target{border-color:var(--acc);box-shadow:0 0 0 2px var(--acc)}
.ev.has-canc{border-color:var(--canc)}
.when{font-weight:700;color:var(--acc);font-variant-numeric:tabular-nums;white-space:nowrap}
h3{font-size:1.02rem;margin:0 0 2px}h3 a{color:var(--fg);text-decoration:none}h3 a:hover{text-decoration:underline}
.meta{margin:0;color:var(--mut);font-size:.92rem}.meta a.map{color:var(--mut);text-decoration:underline dotted;text-underline-offset:2px}.meta a.map:hover{color:var(--acc)}
.dim{opacity:.75}.desc{margin:6px 0 0;font-size:.93rem}
.notes{margin:8px 0 0;display:flex;flex-direction:column;gap:5px}
.note-item{font-size:.85rem;line-height:1.4;padding:6px 9px;border-radius:7px;border:1px solid var(--line);background:var(--bg)}
.note-item.nt-cancelled{background:var(--cancbg);border-color:var(--canc)}
.note-item.nt-price{background:var(--pubbg);border-color:var(--pubbg)}
.note-item.nt-change{background:var(--warnbg);border-color:var(--warnline)}
.nt-tag{font-weight:700;font-size:.78rem;text-transform:uppercase;letter-spacing:.02em;color:var(--pub)}
.note-item.nt-cancelled .nt-tag{color:var(--canc)}
.note-item.nt-change .nt-tag{color:var(--warn)}
.nt-meta{color:var(--mut);font-size:.78rem}
.foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px 10px;margin-top:7px}
.tags{margin:0;color:var(--mut);font-size:.79rem}
.acts{display:flex;flex-wrap:wrap;gap:6px}
.act{border:1px solid var(--line);background:transparent;color:var(--mut);padding:2px 8px;border-radius:99px;font:inherit;font-size:.75rem;cursor:pointer}
.act:hover{color:var(--fg);border-color:var(--fg)}
.act.fav[aria-pressed=true]{color:var(--acc);border-color:var(--acc);font-weight:600}
.new,.free,.pub,.canc{font-size:.68rem;padding:2px 7px;border-radius:99px;vertical-align:middle;font-weight:600;white-space:nowrap}
.new{background:var(--acc);color:var(--acc-fg)}
.free{background:var(--okbg);color:var(--ok)}
.pub{background:var(--pubbg);color:var(--pub)}
.canc{background:var(--cancbg);color:var(--canc)}
.empty{text-align:center;padding:32px 16px;color:var(--mut);background:var(--card);border:1px solid var(--line);border-radius:10px;margin-top:16px}
.empty p{margin:0 0 12px}
details{margin-top:36px;color:var(--mut);font-size:.88rem}summary{cursor:pointer}
details li{margin:4px 0}.bad{color:#c0392b}
.credit{margin:20px 0 0;padding-top:14px;border-top:1px solid var(--line);font-size:.86rem;color:var(--mut)}
dialog{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:12px;max-width:520px;width:calc(100% - 24px);max-height:90dvh;overflow-y:auto;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.35)}
dialog::backdrop{background:rgba(0,0,0,.55)}
dialog h2{font-size:1.15rem;margin:0 0 6px}.dlg-sub{margin:0 0 12px;color:var(--mut);font-size:.88rem}
dialog label{display:block;font-size:.83rem;color:var(--mut);margin:8px 0 3px}
dialog input,dialog textarea,dialog select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:.92rem}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.dlg-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;align-items:center}
.btn{border:1px solid var(--line);background:var(--bg);color:var(--fg);padding:8px 14px;border-radius:8px;font:inherit;font-size:.9rem;cursor:pointer;text-decoration:none}
.btn.pri{background:var(--acc);border-color:var(--acc);color:var(--acc-fg);font-weight:600}
.dlg-note{margin:10px 0 0;font-size:.8rem;color:var(--mut)}
@media(max-width:480px){.tools{position:static}.ev{grid-template-columns:1fr;gap:2px}.grid2{grid-template-columns:1fr}.acts{gap:8px}.act{padding:6px 12px;font-size:.82rem;min-height:36px}.chip{padding:7px 12px}}
`;

const JS = `
const topicChips=[...document.querySelectorAll('#chips .chip')],
      cityChips=[...document.querySelectorAll('#city-chips .chip')],
      whenChips=[...document.querySelectorAll('#quick-chips .chip[data-w]')],
      newChip=document.getElementById('chip-new'),
      freeChip=document.getElementById('chip-free'),
      favChip=document.getElementById('chip-fav'),
      q=document.getElementById('q'),
      cnt=document.getElementById('count'),
      copyBtn=document.getElementById('copy-link'),
      resetBtn=document.getElementById('reset-filters'),
      exportFavsBtn=document.getElementById('export-favs'),
      emptyState=document.getElementById('empty-state'),
      emptyReset=document.getElementById('empty-reset'),
      cards=[...document.querySelectorAll('.ev')];
const STORE_KEY='presov_filters_v1',FAV_KEY='presov_favs_v1';
const fold=s=>String(s||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase();
const p2=n=>String(n).padStart(2,'0');
const dStr=d=>d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate());
const addD=(d,n)=>new Date(d.getFullYear(),d.getMonth(),d.getDate()+n);
const cDate=s=>s.slice(0,10).replace(/-/g,'');
const cDateTime=s=>cDate(s)+'T'+s.slice(11,19).replace(/:/g,'');
const REPO=document.body.dataset.repo||'';

const today=(()=>{const t=document.body.dataset.today;if(t){const[y,m,d]=t.split('-').map(Number);return new Date(y,m-1,d);}const n=new Date();return new Date(n.getFullYear(),n.getMonth(),n.getDate());})();
const todayStr=dStr(today);
const weekEndStr=dStr(addD(today,6));
const dow=(today.getDay()+6)%7; // 0=Mon..6=Sun
const wkStart=dow>=4?today:addD(today,4-dow);
const wkEnd=dow>=5?addD(today,6-dow):addD(today,6-dow);
const wkStartStr=dStr(wkStart),wkEndStr=dStr(wkEnd);

const defTopics=topicChips.filter(c=>c.getAttribute('aria-pressed')==='true').map(c=>c.dataset.t);
const defCities=cityChips.map(c=>c.dataset.c);

let favs=new Set();
try{const raw=JSON.parse(localStorage.getItem(FAV_KEY)||'[]');if(Array.isArray(raw))favs=new Set(raw);}catch{}
function saveFavs(){try{localStorage.setItem(FAV_KEY,JSON.stringify([...favs]));}catch{}}
function syncFavUI(){
 favChip.textContent='Moje ('+favs.size+')';
 if(exportFavsBtn)exportFavsBtn.hidden=favs.size===0;
 cards.forEach(e=>{
  const on=favs.has(e.dataset.key),b=e.querySelector('.act.fav');
  if(b){b.setAttribute('aria-pressed',on?'true':'false');b.textContent=on?'★ Uložené':'☆ Uložiť';}
 });
}

function getState(){
 return {
  t:topicChips.filter(c=>c.getAttribute('aria-pressed')==='true').map(c=>c.dataset.t),
  c:cityChips.filter(c=>c.getAttribute('aria-pressed')==='true').map(c=>c.dataset.c),
  w:(whenChips.find(c=>c.getAttribute('aria-pressed')==='true')||{}).dataset?.w||'all',
  n:newChip.getAttribute('aria-pressed')==='true',
  f:freeChip.getAttribute('aria-pressed')==='true',
  fav:favChip.getAttribute('aria-pressed')==='true',
  q:q.value.trim()
 };
}
function setState(st){
 const ts=new Set(st.t||defTopics),cs=new Set(st.c||defCities),w=st.w||'all';
 topicChips.forEach(c=>c.setAttribute('aria-pressed',ts.has(c.dataset.t)?'true':'false'));
 cityChips.forEach(c=>c.setAttribute('aria-pressed',cs.has(c.dataset.c)?'true':'false'));
 whenChips.forEach(c=>c.setAttribute('aria-pressed',c.dataset.w===w?'true':'false'));
 newChip.setAttribute('aria-pressed',st.n?'true':'false');
 freeChip.setAttribute('aria-pressed',st.f?'true':'false');
 favChip.setAttribute('aria-pressed',st.fav?'true':'false');
 q.value=st.q||'';
}
function loadInitialState(){
 const p=new URLSearchParams(location.search);
 if([...p.keys()].some(k=>['t','c','w','n','f','fav','q'].includes(k))){
  setState({
   t:p.has('t')?p.get('t').split('|').filter(Boolean):defTopics,
   c:p.has('c')?p.get('c').split('|').filter(Boolean):defCities,
   w:p.get('w')||'all',n:p.get('n')==='1',f:p.get('f')==='1',fav:p.get('fav')==='1',q:p.get('q')||''
  });
  return;
 }
 try{const s=JSON.parse(localStorage.getItem(STORE_KEY)||'null');if(s&&typeof s==='object')setState(s);}catch{}
}
function persistState(st){
 try{localStorage.setItem(STORE_KEY,JSON.stringify(st));}catch{}
 const p=new URLSearchParams();
 const sameT=st.t.length===defTopics.length&&defTopics.every(x=>st.t.includes(x));
 const sameC=st.c.length===defCities.length&&defCities.every(x=>st.c.includes(x));
 if(!sameT)p.set('t',st.t.join('|'));
 if(!sameC)p.set('c',st.c.join('|'));
 if(st.w&&st.w!=='all')p.set('w',st.w);
 if(st.n)p.set('n','1');
 if(st.f)p.set('f','1');
 if(st.fav)p.set('fav','1');
 if(st.q)p.set('q',st.q);
 const qs=p.toString();
 try{history.replaceState(null,'',location.pathname+(qs?'?'+qs:'')+location.hash);}catch{}
}
function matchesWhen(e,w){
 if(w==='all')return true;
 const s=e.dataset.start.slice(0,10),end=(e.dataset.end||e.dataset.start).slice(0,10);
 if(w==='today')return s<=todayStr&&end>=todayStr;
 if(w==='weekend')return s<=wkEndStr&&end>=wkStartStr;
 if(w==='week')return s<=weekEndStr&&end>=todayStr;
 return true;
}
function apply(save=true){
 const st=getState(),onT=new Set(st.t),onC=new Set(st.c),term=fold(st.q);
 let shown=0;
 cards.forEach(e=>{
  const ok=e.dataset.topics.split('|').some(x=>onT.has(x))
   &&onC.has(e.dataset.city)
   &&matchesWhen(e,st.w)
   &&(!st.n||e.dataset.new==='1')
   &&(!st.f||e.dataset.free==='1')
   &&(!st.fav||favs.has(e.dataset.key))
   &&(!term||e.dataset.text.includes(term));
  e.hidden=!ok;if(ok)shown++;
 });
 document.querySelectorAll('.day').forEach(d=>d.hidden=!d.querySelector('.ev:not([hidden])'));
 if(emptyState)emptyState.hidden=shown>0||cards.length===0;
 cnt.textContent='Zobrazených '+shown+' z '+cards.length+' podujatí';
 if(save)persistState(st);
}

function isolateChip(group,target){
 const onlyThis=group.filter(c=>c.getAttribute('aria-pressed')==='true').length===1&&target.getAttribute('aria-pressed')==='true';
 group.forEach(c=>c.setAttribute('aria-pressed',onlyThis||c===target?'true':'false'));
 apply();
}
[...topicChips,...cityChips].forEach(c=>{
 c.addEventListener('click',()=>{c.setAttribute('aria-pressed',c.getAttribute('aria-pressed')==='true'?'false':'true');apply();});
 c.addEventListener('dblclick',()=>{isolateChip(topicChips.includes(c)?topicChips:cityChips,c);});
});
whenChips.forEach(c=>c.addEventListener('click',()=>{
 whenChips.forEach(x=>x.setAttribute('aria-pressed',x===c?'true':'false'));apply();
}));
[newChip,freeChip,favChip].forEach(c=>c.addEventListener('click',()=>{
 c.setAttribute('aria-pressed',c.getAttribute('aria-pressed')==='true'?'false':'true');apply();
}));
q.addEventListener('input',()=>apply());
resetBtn.addEventListener('click',()=>{setState({t:defTopics,c:defCities,w:'all',n:false,f:false,fav:false,q:''});apply();});
emptyReset?.addEventListener('click',()=>resetBtn.click());
copyBtn.addEventListener('click',async()=>{
 const txt=location.href;
 try{await navigator.clipboard.writeText(txt);copyBtn.textContent='Skopírované!';setTimeout(()=>copyBtn.textContent='Kopírovať odkaz',1500);}
 catch{prompt('Skopíruj odkaz:',txt);}
});

// Per-event favorites + Google Calendar + single-event .ics download
function gcalDates(el){
 const s=el.dataset.start,e=el.dataset.end,all=el.dataset.allday==='1';
 if(all){
  const sd=cDate(s);
  const edBase=e?new Date(e.slice(0,10)+'T00:00:00'):new Date(s.slice(0,10)+'T00:00:00');
  const ed=dStr(addD(edBase,1)).replace(/-/g,'');
  return sd+'/'+ed;
 }
 const st=cDateTime(s);
 let en;
 if(e&&e.slice(0,10)>s.slice(0,10))en=cDateTime(e);
 else{const dt=new Date(s);dt.setHours(dt.getHours()+2);en=dStr(dt).replace(/-/g,'')+'T'+p2(dt.getHours())+p2(dt.getMinutes())+'00';}
 return st+'/'+en;
}
function icsEsc(v){return String(v||'').replace(/\\\\/g,'\\\\\\\\').replace(/;/g,'\\\\;').replace(/,/g,'\\\\,').replace(/\\n/g,'\\\\n');}
function eventToIcsLines(el){
 const [ds,de]=gcalDates(el).split('/'),all=el.dataset.allday==='1';
 const lines=['BEGIN:VEVENT',
  'UID:'+el.dataset.key+'@presov-podujatia',
  all?'DTSTART;VALUE=DATE:'+ds:'DTSTART:'+ds,
  all?'DTEND;VALUE=DATE:'+de:'DTEND:'+de,
  'SUMMARY:'+icsEsc(el.dataset.title)];
 if(el.dataset.place)lines.push('LOCATION:'+icsEsc(el.dataset.place));
 if(el.dataset.url)lines.push('URL:'+el.dataset.url);
 lines.push('END:VEVENT');
 return lines;
}
function triggerIcsDownload(lines,filename){
 const cal=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//presov-podujatia//SK',...lines,'END:VCALENDAR'];
 const blob=new Blob([cal.join('\\r\\n')+'\\r\\n'],{type:'text/calendar;charset=utf-8'});
 const a=document.createElement('a');a.href=URL.createObjectURL(blob);
 a.download=filename;document.body.appendChild(a);a.click();
 setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},200);
}
exportFavsBtn?.addEventListener('click',()=>{
 const favCards=cards.filter(el=>favs.has(el.dataset.key));
 if(!favCards.length)return;
 triggerIcsDownload(favCards.flatMap(eventToIcsLines),'moje-podujatia.ics');
});
cards.forEach(el=>{
 el.querySelector('.act.fav')?.addEventListener('click',()=>{
  const k=el.dataset.key;if(favs.has(k))favs.delete(k);else favs.add(k);
  saveFavs();syncFavUI();if(favChip.getAttribute('aria-pressed')==='true')apply(false);
 });
 el.querySelector('.act.share')?.addEventListener('click',async()=>{
  const btn=el.querySelector('.act.share');
  const url=location.origin+location.pathname+'#ev-'+el.dataset.key;
  try{await navigator.clipboard.writeText(url);if(btn){btn.textContent='Skopírované!';setTimeout(()=>btn.textContent='Odkaz',1500);}}
  catch{prompt('Odkaz na podujatie:',url);}
 });
 el.querySelector('.act.gcal')?.addEventListener('click',()=>{
  const p=new URLSearchParams({action:'TEMPLATE',text:el.dataset.title,dates:gcalDates(el),ctz:'Europe/Bratislava'});
  if(el.dataset.place)p.set('location',el.dataset.place);
  if(el.dataset.url)p.set('details',el.dataset.url);
  window.open('https://calendar.google.com/calendar/render?'+p.toString(),'_blank','noopener');
 });
 el.querySelector('.act.ics')?.addEventListener('click',()=>triggerIcsDownload(eventToIcsLines(el),(el.dataset.key||'podujatie')+'.ics'));
});

// Quick-add (Facebook / WhatsApp text paste) modal
const dlg=document.getElementById('add-dlg'),openDlg=document.getElementById('open-add'),
      pasteBox=document.getElementById('ad-paste'),fTitle=document.getElementById('ad-title'),
      fDate=document.getElementById('ad-date'),fTime=document.getElementById('ad-time'),
      fEnd=document.getElementById('ad-end'),fPlace=document.getElementById('ad-place'),
      fOrg=document.getElementById('ad-org'),fUrl=document.getElementById('ad-url'),
      fDesc=document.getElementById('ad-desc'),copyJson=document.getElementById('ad-copy'),
      ghBtn=document.getElementById('ad-gh');
openDlg?.addEventListener('click',()=>dlg?.showModal());
document.getElementById('ad-close')?.addEventListener('click',()=>dlg?.close());
dlg?.addEventListener('click',ev=>{if(ev.target===dlg)dlg.close();});

const mMap={januar:1,januara:1,februar:2,februara:2,marec:3,marca:3,april:4,aprila:4,maj:5,maja:5,jun:6,juna:6,jul:7,jula:7,august:8,augusta:8,september:9,septembra:9,oktober:10,oktobra:10,november:11,novembra:11,december:12,decembra:12};
function parsePaste(raw){
 const txt=String(raw||'').trim();if(!txt)return;
 const urlM=/https?:\\/\\/\\S+/i.exec(txt);if(urlM&&!fUrl.value)fUrl.value=urlM[0].replace(/[).,;]+$/,'');
 const lines=txt.split(/\\r?\\n/).map(s=>s.trim()).filter(s=>s&&!/^https?:\\/\\//i.test(s));
 if(lines.length&&!fTitle.value)fTitle.value=lines[0].slice(0,120);
 const dRe=/(?<!\\d)(\\d{1,2})\\s*\\.\\s*(\\d{1,2})\\s*\\.(?:\\s*(\\d{4}))?(?!\\d)/g;
 const dates=[];let dm;const yr=today.getFullYear();
 while((dm=dRe.exec(txt))!==null){const d=Number(dm[1]),m=Number(dm[2]),y=dm[3]?Number(dm[3]):yr;if(m>=1&&m<=12&&d>=1&&d<=31)dates.push(y+'-'+p2(m)+'-'+p2(d));}
 if(!dates.length){
  const wm=/(?<!\\d)(\\d{1,2})\\s*\\.\\s*(janu[aá]ra?|febru[aá]ra?|marca?|marec|apr[ií]la?|m[aá]ja?|j[uú]na?|j[uú]la?|augusta?|septembra?|september|okt[oó]bra?|okt[oó]ber|novembra?|november|decembra?|december)(?:\\s+(\\d{4}))?/i.exec(txt);
  if(wm){const mo=mMap[fold(wm[2])];if(mo)dates.push((wm[3]?Number(wm[3]):yr)+'-'+p2(mo)+'-'+p2(Number(wm[1])));}
 }
 if(dates[0]&&!fDate.value)fDate.value=dates[0];
 if(dates[1]&&dates[1]>dates[0]&&!fEnd.value)fEnd.value=dates[1];
 const tm=/\\b([01]?\\d|2[0-3]):([0-5]\\d)\\b/.exec(txt);if(tm&&!fTime.value)fTime.value=p2(tm[1])+':'+tm[2];
 const km=/(?:kde|miesto)\\s*[:?]?\\s*([^\\n]{3,90})/i.exec(txt);if(km&&!fPlace.value)fPlace.value=km[1].trim();
 if(!fDesc.value)fDesc.value=txt.replace(/https?:\\/\\/\\S+/gi,'').replace(/\\s+/g,' ').trim().slice(0,400);
}
function buildManualObj(){
 const o={title:fTitle.value.trim(),date:fDate.value.trim()};
 if(fTime.value.trim())o.time=fTime.value.trim();
 if(fEnd.value.trim())o.end_date=fEnd.value.trim();
 if(fPlace.value.trim())o.place=fPlace.value.trim();
 if(fOrg.value.trim())o.organizer=fOrg.value.trim();
 if(fDesc.value.trim())o.description=fDesc.value.trim();
 if(fUrl.value.trim())o.url=fUrl.value.trim();
 return o;
}
function syncGhHref(){
 const o=buildManualObj();
 const p=new URLSearchParams({
  template:'pridat-podujatie.yml',
  labels:'manual-event',
  title:'Pridať: '+(o.title||'podujatie'),
  'event-title':o.title||'',
  'event-date':o.date||'',
  'event-time':o.time||'',
  'event-end':o.end_date||'',
  'event-place':o.place||'',
  'event-org':o.organizer||'',
  'event-url':o.url||'',
  'event-desc':o.description||''
 });
 ghBtn.href='https://github.com/'+(REPO||'RadovanSvec/Presov-podujatia')+'/issues/new?'+p.toString();
}
pasteBox?.addEventListener('input',()=>{parsePaste(pasteBox.value);syncGhHref();});
[fTitle,fDate,fTime,fEnd,fPlace,fOrg,fUrl,fDesc].forEach(el=>el?.addEventListener('input',syncGhHref));
copyJson?.addEventListener('click',async()=>{
 const o=buildManualObj();if(!o.title||!o.date){copyJson.textContent='Vyplň názov a dátum';setTimeout(()=>copyJson.textContent='Kopírovať JSON',1600);return;}
 const j=JSON.stringify(o,null,2);
 try{await navigator.clipboard.writeText(j);copyJson.textContent='JSON skopírovaný!';setTimeout(()=>copyJson.textContent='Kopírovať JSON',1600);}
 catch{prompt('Skopíruj JSON do manual_events.json:',j);}
});
syncGhHref();

// Public note per existing event modal
const ntDlg=document.getElementById('note-dlg'),
      ntEvName=document.getElementById('nt-ev-name'),
      ntType=document.getElementById('nt-type'),
      ntText=document.getElementById('nt-text'),
      ntAuthor=document.getElementById('nt-author'),
      ntGh=document.getElementById('nt-gh'),
      ntCopy=document.getElementById('nt-copy');
let activeNoteEv={key:'',ref:'',title:''};
const NT_LABEL_TO_TYPE={'Informácia':'info','Vstupné':'price','Zmena (čas, miesto...)':'change','Už sa nekoná / zrušené':'cancelled'};
function syncNoteHref(){
 const label=ntType?.value||'Informácia';
 const p=new URLSearchParams({
  template:'pridat-poznamku.yml',
  labels:'event-note',
  title:'Poznámka: '+(activeNoteEv.title||'podujatie'),
  'event-key':activeNoteEv.key||'',
  'event-ref':activeNoteEv.ref||'',
  'note-type':label,
  'note-text':(ntText?.value||'').trim(),
  'note-author':(ntAuthor?.value||'').trim()
 });
 if(ntGh)ntGh.href='https://github.com/'+(REPO||'RadovanSvec/Presov-podujatia')+'/issues/new?'+p.toString();
}
cards.forEach(el=>{
 el.querySelector('.act.note')?.addEventListener('click',()=>{
  const title=el.dataset.title||'',date=(el.dataset.start||'').slice(0,10);
  activeNoteEv={key:el.dataset.key||'',title,ref:title+(date?' ('+date+')':'')};
  if(ntEvName)ntEvName.textContent=activeNoteEv.ref;
  if(ntType)ntType.value='Informácia';
  if(ntText)ntText.value='';
  if(ntAuthor)ntAuthor.value='';
  syncNoteHref();
  ntDlg?.showModal();
 });
});
document.getElementById('nt-close')?.addEventListener('click',()=>ntDlg?.close());
ntDlg?.addEventListener('click',ev=>{if(ev.target===ntDlg)ntDlg.close();});
[ntType,ntText,ntAuthor].forEach(el=>el?.addEventListener('input',syncNoteHref));
ntType?.addEventListener('change',syncNoteHref);
ntCopy?.addEventListener('click',async()=>{
 const text=(ntText?.value||'').trim();
 if(text.length<3){ntCopy.textContent='Napíš aspoň 3 znaky';setTimeout(()=>ntCopy.textContent='Kopírovať JSON',1600);return;}
 const o={key:activeNoteEv.key,event_ref:activeNoteEv.ref,type:NT_LABEL_TO_TYPE[ntType?.value]||'info',text,created:todayStr};
 const a=(ntAuthor?.value||'').trim();if(a)o.author=a;
 try{await navigator.clipboard.writeText(JSON.stringify(o,null,2));ntCopy.textContent='JSON skopírovaný!';}
 catch{ntCopy.textContent='Skopírovanie zlyhalo';}
 setTimeout(()=>ntCopy.textContent='Kopírovať JSON',1600);
});

syncFavUI();
loadInitialState();
apply(false);
`;

function buildHtml(events, status, cfg, updated) {
  const todayStr = toDateStr(updated);
  const currentYear = updated.getUTCFullYear();
  const repo = cfg.repo || 'RadovanSvec/Presov-podujatia';
  const names = [...Object.keys(cfg.topics || {}), OTHER];
  const defaultOn = new Set(cfg.default_topics || Object.keys(cfg.topics || {}));

  const chips = names
    .map(
      (n) =>
        `<button class="chip" type="button" data-t="${escHtml(n)}" aria-pressed="${defaultOn.has(n) ? 'true' : 'false'}" title="Dvojklik: len táto téma">${escHtml(n)}</button>`,
    )
    .join('');

  const cityNames = [...(cfg.cities || ['Prešov', 'Lipany', 'Sabinov']), OTHER_CITY];
  const cityChips = cityNames
    .map(
      (c) =>
        `<button class="chip city" type="button" data-c="${escHtml(c)}" aria-pressed="true" title="Dvojklik: len toto mesto">${escHtml(c)}</button>`,
    )
    .join('');

  const running = events
    .filter((e) => toDateStr(e.start) < todayStr && toDateStr(e.end || e.start) >= todayStr)
    .sort((a, b) => {
      const ae = (a.end || a.start).getTime();
      const be = (b.end || b.start).getTime();
      if (ae !== be) return ae - be;
      return fold(a.title).localeCompare(fold(b.title));
    });
  const upcoming = events.filter((e) => toDateStr(e.start) >= todayStr);
  const parts = [];

  if (running.length) {
    parts.push(
      '<section class="day"><h2>Práve prebieha</h2>' +
        running.map((e) => renderCard(e, true, currentYear)).join('') +
        '</section>',
    );
  }

  let day = null;
  for (const e of upcoming) {
    const dStr = toDateStr(e.start);
    if (dStr !== day) {
      if (day !== null) parts.push('</section>');
      parts.push(`<section class="day"><h2>${escHtml(fmtDay(e.start, currentYear))}</h2>`);
      day = dStr;
    }
    parts.push(renderCard(e, false, currentYear));
  }
  if (day !== null) parts.push('</section>');
  if (!parts.length) {
    parts.push('<p>Zatiaľ som nenašla žiadne podujatia. Pozri „Stav zdrojov“ nižšie.</p>');
  }

  const st = status
    .map((s) => {
      const url = safeUrl(s.url);
      const label = url
        ? `<a href="${escHtml(url)}">${escHtml(s.name)}</a>`
        : escHtml(s.name);
      return (
        `<li>${s.ok ? '✓' : '<span class="bad">✗</span>'} ` +
        `${label}: ${s.count} podujatí${s.note ? ` (${escHtml(s.note)})` : ''}</li>`
      );
    })
    .join('');

  const updatedText =
    `${updated.getUTCDate()}. ${updated.getUTCMonth() + 1}. ${updated.getUTCFullYear()} ` +
    `o ${pad2(updated.getUTCHours())}:${pad2(updated.getUTCMinutes())}`;

  const siteUrl = String(cfg.site_url || 'https://podujatia.agregat.cc').replace(/\/+$/, '');
  const pageTitle = 'Podujatia v Prešove a okolí';
  const pageDesc =
    'Automaticky aktualizovaný prehľad podujatí v Prešove, Lipanoch, Sabinove a okolí – prednášky, koncerty, divadlo, výstavy a kalendár (iCal).';

  let analyticsHtml = '';
  if (typeof cfg.analytics_script === 'string' && cfg.analytics_script.trim()) {
    const raw = cfg.analytics_script.trim();
    analyticsHtml = raw.startsWith('<')
      ? raw
      : `<script defer src="${escHtml(raw)}"></script>`;
  } else if (cfg.umami && cfg.umami.src && cfg.umami.website_id) {
    analyticsHtml = `<script defer src="${escHtml(cfg.umami.src)}" data-website-id="${escHtml(cfg.umami.website_id)}"></script>`;
  }

  const jsonLdEvents = events.slice(0, 50).map((e, idx) => {
    const item = {
      '@type': 'Event',
      name: e.title,
      startDate: e.all_day ? toDateStr(e.start) : toIsoNaive(e.start),
      url: safeUrl(e.url) || `${siteUrl}/#ev-${e.key}`,
    };
    if (e.end) item.endDate = e.all_day ? toDateStr(e.end) : toIsoNaive(e.end);
    if (e.place || e.city) {
      item.location = {
        '@type': 'Place',
        name: e.place || e.city,
        address: e.city && e.city !== OTHER_CITY ? e.city : 'Prešov',
      };
    }
    if (e.organizer) {
      item.organizer = { '@type': 'Organization', name: e.organizer };
    }
    if (e.description) item.description = e.description.slice(0, 300);
    return { '@type': 'ListItem', position: idx + 1, item };
  });
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: pageTitle,
    url: `${siteUrl}/`,
    itemListElement: jsonLdEvents,
  };

  return `<!doctype html>
<html lang="sk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(pageTitle)}</title>
<meta name="description" content="${escHtml(pageDesc)}">
<link rel="canonical" href="${escHtml(siteUrl)}/">
<link rel="alternate" type="application/rss+xml" title="${escHtml(pageTitle)}" href="${escHtml(siteUrl)}/feed.xml">
<meta property="og:type" content="website">
<meta property="og:locale" content="sk_SK">
<meta property="og:title" content="${escHtml(pageTitle)}">
<meta property="og:description" content="${escHtml(pageDesc)}">
<meta property="og:url" content="${escHtml(siteUrl)}/">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${escHtml(pageTitle)}">
<meta name="twitter:description" content="${escHtml(pageDesc)}">
${analyticsHtml ? analyticsHtml + '\n' : ''}<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
<style>${CSS}</style></head>
<body data-today="${escHtml(todayStr)}" data-repo="${escHtml(repo)}"><div class="wrap">
<h1>Podujatia v Prešove a okolí</h1>
<p class="sub"><span>Aktualizované ${updatedText}</span> ·
<a href="events.ics">Odoberať v kalendári</a> ·
<button id="open-add" class="linkbtn" type="button">+ Pridať podujatie</button></p>
<div class="notice" role="note"><strong>Upozornenie:</strong> Prehľad sa zbiera automaticky z verejných zdrojov bez ľudskej kontroly, preto majú údaje iba informatívny charakter. Termín, miesto, vstupné alebo prípadné zrušenie si pred návštevou vždy overte u organizátora. Položky a poznámky označené ako <em>pridané verejnosťou</em> pochádzajú od návštevníkov.</div>
<div class="tools"><input id="q" type="search" aria-label="Hľadať podujatia" placeholder="Hľadať (napr. prednáška, knižnica, koncert)">
<div id="chips">${chips}</div>
<div id="city-chips">${cityChips}</div>
<div id="quick-chips">
<button class="chip q" type="button" data-w="all" aria-pressed="true">Všetko</button>
<button class="chip q" type="button" data-w="today" aria-pressed="false">Dnes</button>
<button class="chip q" type="button" data-w="weekend" aria-pressed="false">Tento víkend</button>
<button class="chip q" type="button" data-w="week" aria-pressed="false">Tento týždeň</button>
<button id="chip-new" class="chip q" type="button" aria-pressed="false">Len nové</button>
<button id="chip-free" class="chip q" type="button" aria-pressed="false">Vstup voľný</button>
<button id="chip-fav" class="chip q" type="button" aria-pressed="false">Moje (0)</button>
</div>
<div class="bar"><p id="count" aria-live="polite"></p><div class="bar-acts">
<button id="export-favs" class="linkbtn" type="button" hidden>Stiahnuť Moje (.ics)</button>
<button id="copy-link" class="linkbtn" type="button">Kopírovať odkaz</button>
<button id="reset-filters" class="linkbtn" type="button">Reset</button>
</div></div></div>
<main>${parts.join('')}<div id="empty-state" class="empty" hidden><p>Žiadne podujatia nezodpovedajú zvoleným filtrom.</p><button id="empty-reset" class="btn" type="button">Zrušiť všetky filtre</button></div></main>
<details><summary>Stav zdrojov</summary><ul>${st}</ul>
<p>Tip: dvojklikom na tému alebo mesto zobrazíš iba tú jednu položku. Tlačidlom „+ Poznámka“ pri podujatí môžeš doplniť napr. výšku vstupného alebo upozorniť, že sa už nekoná.</p></details>
<footer class="credit">Vytvorené <a href="https://www.facebook.com/OZagregat" target="_blank" rel="noopener">Agregat o.z.</a></footer>
<dialog id="add-dlg">
<h2>Pridať podujatie (aj z Facebooku)</h2>
<p class="dlg-sub">Vlož text alebo odkaz z Facebooku / WhatsAppu — dátum, čas a odkaz sa doplnia automaticky. Pridané podujatie bude na stránke označené ako <strong>Pridané verejnosťou</strong>.</p>
<label for="ad-paste">Text / odkaz z Facebooku alebo WhatsAppu</label>
<textarea id="ad-paste" rows="3" placeholder="Vlož sem skopírovaný príspevok alebo odkaz…"></textarea>
<label for="ad-title">Názov *</label><input id="ad-title" type="text" placeholder="Napr. Beseda v knižnici">
<div class="grid2">
<div><label for="ad-date">Dátum od *</label><input id="ad-date" type="date"></div>
<div><label for="ad-time">Čas (voliteľné)</label><input id="ad-time" type="time"></div>
</div>
<div class="grid2">
<div><label for="ad-end">Dátum do (viacdňové)</label><input id="ad-end" type="date"></div>
<div><label for="ad-place">Miesto</label><input id="ad-place" type="text" placeholder="Wave, Prešov"></div>
</div>
<div class="grid2">
<div><label for="ad-org">Organizátor</label><input id="ad-org" type="text"></div>
<div><label for="ad-url">Odkaz (FB / web)</label><input id="ad-url" type="url" placeholder="https://…"></div>
</div>
<label for="ad-desc">Popis</label><textarea id="ad-desc" rows="2"></textarea>
<div class="dlg-acts">
<a id="ad-gh" class="btn pri" href="#" target="_blank" rel="noopener">Pridať cez GitHub</a>
<button id="ad-copy" class="btn" type="button">Kopírovať JSON</button>
<button id="ad-close" class="btn" type="button">Zavrieť</button>
</div>
<p class="dlg-note">Návrhy od verejnosti sa najskôr zobrazia na schválenie v GitHub Issues; po pridaní sa označia ako <strong>Pridané verejnosťou</strong>.</p>
</dialog>
<dialog id="note-dlg">
<h2>Pridať verejnú poznámku</h2>
<p class="dlg-sub" id="nt-ev-name"></p>
<label for="nt-type">Typ poznámky</label>
<select id="nt-type">
<option value="Informácia">Informácia</option>
<option value="Vstupné">Vstupné</option>
<option value="Zmena (čas, miesto...)">Zmena (čas, miesto...)</option>
<option value="Už sa nekoná / zrušené">Už sa nekoná / zrušené</option>
</select>
<label for="nt-text">Poznámka *</label>
<textarea id="nt-text" rows="3" maxlength="300" placeholder="Napr. Vstupné je 10 € na mieste. Alebo: Podujatie bolo zrušené."></textarea>
<label for="nt-author">Meno alebo zdroj (voliteľné)</label>
<input id="nt-author" type="text" maxlength="60" placeholder="Napr. FB organizátora (nechaj prázdne pre anonymné)">
<div class="dlg-acts">
<a id="nt-gh" class="btn pri" href="#" target="_blank" rel="noopener">Odoslať cez GitHub</a>
<button id="nt-copy" class="btn" type="button">Kopírovať JSON</button>
<button id="nt-close" class="btn" type="button">Zavrieť</button>
</div>
<p class="dlg-note">Poznámka sa po odoslaní a schválení zobrazí pri tomto podujatí s označením <strong>od verejnosti</strong>.</p>
</dialog>
</div><script>${JS}</script></body></html>`;
}

function icsEscape(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function buildIcs(events) {
  const todayStr = toDateStr(nowNaive());
  const stamp = toCompactDateTime(nowNaive());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//presov-podujatia//SK',
    'X-WR-CALNAME:Podujatia Prešov',
    'X-WR-TIMEZONE:Europe/Bratislava',
  ];

  for (const e of events) {
    const activeEnd = e.end || e.start;
    if (toDateStr(activeEnd) < todayStr) continue;
    lines.push('BEGIN:VEVENT', `UID:${e.key}@presov-podujatia`, `DTSTAMP:${stamp}`);
    if (e.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${toCompactDate(e.start)}`);
      if (isMultiDay(e)) {
        // RFC 5545 exclusive end date for all-day events
        lines.push(`DTEND;VALUE=DATE:${toCompactDate(addDays(startOfDay(e.end), 1))}`);
      }
    } else {
      lines.push(`DTSTART:${toCompactDateTime(e.start)}`);
      const endDt = isMultiDay(e) ? e.end : addHours(e.start, 2);
      lines.push(`DTEND:${toCompactDateTime(endDt)}`);
    }
    lines.push(`SUMMARY:${icsEscape(e.title)}`);
    if (e.place) lines.push(`LOCATION:${icsEscape(e.place)}`);
    const notesText = Array.isArray(e.notes) && e.notes.length
      ? '\n' +
        e.notes
          .map(
            (n) =>
              `Poznámka od verejnosti (${NOTE_TYPES[n.type] || 'Poznámka'}): ${n.text}`,
          )
          .join('\n')
      : '';
    const desc =
      (e.description || '') +
      (e.organizer ? `\nOrganizátor: ${e.organizer}` : '') +
      notesText;
    if (desc.trim()) lines.push(`DESCRIPTION:${icsEscape(desc.trim())}`);
    if (e.url) lines.push(`URL:${e.url}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

function buildRobotsTxt(siteUrl = 'https://podujatia.agregat.cc') {
  const base = String(siteUrl).replace(/\/+$/, '');
  return `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`;
}

function buildSitemapXml(siteUrl = 'https://podujatia.agregat.cc', updated = nowNaive()) {
  const base = String(siteUrl).replace(/\/+$/, '');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `  <url>\n` +
    `    <loc>${escHtml(base)}/</loc>\n` +
    `    <lastmod>${toDateStr(updated)}</lastmod>\n` +
    `    <changefreq>daily</changefreq>\n` +
    `    <priority>1.0</priority>\n` +
    `  </url>\n` +
    `</urlset>\n`
  );
}

function buildRssFeed(events, siteUrl = 'https://podujatia.agregat.cc', updated = nowNaive()) {
  const base = String(siteUrl).replace(/\/+$/, '');
  const buildDate = new Date(updated.getTime()).toUTCString();
  const items = events
    .slice(0, 50)
    .map((e) => {
      const link = `${base}/#ev-${e.key}`;
      const when = e.all_day
        ? toDateStr(e.start)
        : `${toDateStr(e.start)} ${pad2(e.start.getUTCHours())}:${pad2(e.start.getUTCMinutes())}`;
      const descParts = [when, e.place, e.organizer, e.description].filter(Boolean);
      const pubDate = new Date(e.start.getTime()).toUTCString();
      return (
        `    <item>\n` +
        `      <title>${escHtml(e.title)}</title>\n` +
        `      <link>${escHtml(link)}</link>\n` +
        `      <guid isPermaLink="true">${escHtml(link)}</guid>\n` +
        `      <pubDate>${escHtml(pubDate)}</pubDate>\n` +
        `      <description>${escHtml(descParts.join(' · '))}</description>\n` +
        `    </item>`
      );
    })
    .join('\n');

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n` +
    `  <channel>\n` +
    `    <title>Podujatia v Prešove a okolí</title>\n` +
    `    <link>${escHtml(base)}/</link>\n` +
    `    <description>Automaticky aktualizovaný prehľad podujatí v Prešove, Lipanoch, Sabinove a okolí.</description>\n` +
    `    <language>sk</language>\n` +
    `    <lastBuildDate>${escHtml(buildDate)}</lastBuildDate>\n` +
    `    <atom:link href="${escHtml(base)}/feed.xml" rel="self" type="application/rss+xml"/>\n` +
    `${items}\n` +
    `  </channel>\n` +
    `</rss>\n`
  );
}

export async function runBot() {
  const cfgRaw = await fs.readFile(path.join(ROOT, 'config.json'), 'utf-8');
  const cfg = JSON.parse(cfgRaw);
  await fs.mkdir(OUT, { recursive: true });

  const prevPath = path.join(OUT, 'events.json');
  let previous = [];
  const prevSeen = {};
  let firstRun = true;

  try {
    const prevData = JSON.parse(await fs.readFile(prevPath, 'utf-8'));
    previous = (prevData.events || []).map(fromJsonEvent).filter((e) => e.start);
    for (const e of previous) {
      if (e.key && e.first_seen) prevSeen[e.key] = e.first_seen;
    }
    firstRun = false;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[VAROVANIE] starý events.json sa nepodarilo načítať: ${err.message}`);
    }
  }

  const notesByKey = await loadEventNotes();
  const [raw, status] = await collect(cfg, previous);
  const events = processEvents(raw, cfg, prevSeen, firstRun, notesByKey);
  const updated = nowNaive();
  const siteUrl = cfg.site_url || 'https://podujatia.agregat.cc';
  const payload = {
    updated: toIsoNaive(updated),
    status,
    events: events.map(toJsonEvent),
  };

  await fs.writeFile(path.join(OUT, 'index.html'), buildHtml(events, status, cfg, updated), 'utf-8');
  await fs.writeFile(path.join(OUT, 'events.ics'), buildIcs(events), 'utf-8');
  await fs.writeFile(path.join(OUT, 'robots.txt'), buildRobotsTxt(siteUrl), 'utf-8');
  await fs.writeFile(path.join(OUT, 'sitemap.xml'), buildSitemapXml(siteUrl, updated), 'utf-8');
  await fs.writeFile(path.join(OUT, 'feed.xml'), buildRssFeed(events, siteUrl, updated), 'utf-8');
  await fs.writeFile(prevPath, JSON.stringify(payload, null, 1), 'utf-8');

  return payload;
}

export {
  isBadTitle,
  isDuplicateEvent,
  isFreeEvent,
  isCommunityEvent,
  loadEventNotes,
  findDate,
  findEndDate,
  cityOf,
  parseDt,
  parseIcs,
  fromJsonLd,
  processEvents,
  buildHtml,
  buildIcs,
  buildRobotsTxt,
  buildSitemapXml,
  buildRssFeed,
  toJsonEvent,
  fromJsonEvent,
};

// Run directly from CLI: `node bot.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBot()
    .then((res) => {
      console.log(`Hotovo: ${res.events.length} podujatí.`);
      for (const s of res.status) {
        console.log(`  ${s.ok ? 'OK ' : 'ERR'} ${s.name}: ${s.count} (${s.note})`);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
