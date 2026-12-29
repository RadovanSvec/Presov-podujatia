import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findDate,
  findEndDate,
  isFreeEvent,
  cityOf,
  buildIcs,
  buildHtml,
  buildRobotsTxt,
  buildSitemapXml,
  buildRssFeed,
} from '../bot.js';

function utcDate(y, m, d, h = 0, min = 0) {
  return new Date(Date.UTC(y, m - 1, d, h, min, 0));
}

test('findDate parses numeric Slovak dates and times', () => {
  const ref = utcDate(2026, 12, 29);
  const [dt1, allDay1] = findDate('Koncert sa koná 21. 12. 2026 o 19:00 v PKO.', ref);
  assert.equal(allDay1, false);
  assert.equal(dt1.toISOString(), '2026-12-21T19:00:00.000Z');

  const [dt2, allDay2] = findDate('Výstava začína 15. 1. v galérii.', ref);
  assert.equal(allDay2, true);
  assert.equal(dt2.toISOString(), '2027-01-15T00:00:00.000Z');
});

test('findDate parses named Slovak months', () => {
  const ref = utcDate(2026, 12, 29);
  const [dt, allDay] = findDate('Vernisáž 10. januára 2027 o 17:30', ref);
  assert.equal(allDay, false);
  assert.equal(dt.toISOString(), '2027-01-10T17:30:00.000Z');
});

test('findEndDate parses explicit ranges and Slovak end-date phrases', () => {
  const startDec = utcDate(2026, 12, 10);
  const end1 = findEndDate('Výstava 10. 12. 2026 – 4. 4. 2027 v múzeu', startDec);
  assert.equal(end1?.toISOString(), '2027-04-04T00:00:00.000Z');

  const end2 = findEndDate('Expozícia potrvá až do 11. januára 2027.', startDec);
  assert.equal(end2?.toISOString(), '2027-01-11T00:00:00.000Z');

  // Yearless range crossing New Year
  const startLate = utcDate(2026, 12, 28);
  const end3 = findEndDate('Zimný festival 28. 12. – 3. 1.', startLate);
  assert.equal(end3?.toISOString(), '2027-01-03T00:00:00.000Z');
});

test('findEndDate does NOT bump past single-day events +1 year into 2027', () => {
  // Past event from March 2026 with an unrelated yearless "do 15. 1." in page text
  const pastMarch = utcDate(2026, 3, 10);
  assert.equal(findEndDate('Prihlasovanie do 15. 1. na podujatie.', pastMarch), null);

  // Past event from May 2026 with an earlier range without year
  const pastMay = utcDate(2026, 5, 12);
  assert.equal(findEndDate('Archív: 10. 1. – 12. 1. v Prešove', pastMay), null);

  // December event with unrelated earlier range in sidebar without year
  const decEvent = utcDate(2026, 12, 20);
  assert.equal(findEndDate('Minulý ročník: 15. 5. – 18. 5.', decEvent), null);
});

test('isFreeEvent detects free vs paid events accurately', () => {
  assert.equal(isFreeEvent({ title: 'Koncert', description: 'Vstup voľný' }), true);
  assert.equal(isFreeEvent({ title: 'Beseda', description: 'Vstupné: dobrovoľné' }), true);
  assert.equal(isFreeEvent({ title: 'Bezplatný workshop', description: '' }), true);
  assert.equal(isFreeEvent({ title: 'Divadlo', description: 'Vstupné 12 €' }), false);
  assert.equal(
    isFreeEvent({ title: 'Výstava', description: 'Vstupné 5 €, deti zdarma' }),
    false,
  );
});

test('cityOf resolves Prešov, Lipany, Sabinov, and external cities', () => {
  assert.equal(cityOf({ place: 'Wave, Prešov' }), 'Prešov');
  assert.equal(cityOf({ place: 'Stromoradie' }), 'Prešov');
  assert.equal(cityOf({ place: 'Mestská galéria Lipany' }), 'Lipany');
  assert.equal(cityOf({ place: 'MsKS Sabinov' }), 'Sabinov');
  assert.equal(cityOf({ place: 'Hrad Šariš, Veľký Šariš' }), 'Okolie');
  assert.equal(cityOf({ place: 'Kunsthalle Košice' }), 'Okolie');
});

test('buildIcs generates valid VCALENDAR and excludes past events', () => {
  const ics = buildIcs([
    {
      key: 'past1',
      title: 'Staré podujatie',
      start: utcDate(2020, 1, 1, 18, 0),
      all_day: false,
      place: 'Prešov',
      organizer: 'PKO',
      description: 'Už bolo',
      url: 'https://example.com/past',
    },
    {
      key: 'future1',
      title: 'Budúci koncert',
      start: utcDate(2030, 6, 15, 19, 0),
      all_day: false,
      place: 'PKO, Prešov',
      organizer: 'PKO Prešov',
      description: 'Skvelá hudba',
      url: 'https://example.com/future',
    },
    {
      key: 'multi1',
      title: 'Viacdňová výstava',
      start: utcDate(2030, 7, 1),
      end: utcDate(2030, 7, 3),
      all_day: true,
      place: 'Galéria',
      organizer: '',
      description: '',
      url: '',
    },
  ]);

  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.doesNotMatch(ics, /UID:past1@presov-podujatia/);
  assert.match(ics, /UID:future1@presov-podujatia/);
  assert.match(ics, /SUMMARY:Budúci koncert/);
  assert.match(ics, /LOCATION:PKO\\, Prešov/);
  assert.match(ics, /DTSTART:20300615T190000/);
  assert.match(ics, /DTEND:20300615T210000/);
  // All-day multi-day event uses exclusive DTEND (+1 day -> 20300704)
  assert.match(ics, /DTSTART;VALUE=DATE:20300701/);
  assert.match(ics, /DTEND;VALUE=DATE:20300704/);
});

test('buildHtml, robots, sitemap, and RSS include analytics, SEO, and card anchors', () => {
  const cfg = {
    repo: 'RadovanSvec/Presov-podujatia',
    site_url: 'https://podujatia.agregat.cc',
    umami: {
      src: 'https://umami.agregat.cc/script.js',
      website_id: '3702e850-e00d-493f-90ea-a1087f5f591e',
    },
    cities: ['Prešov', 'Lipany', 'Sabinov'],
    topics: { 'Koncerty a divadlo': ['koncert'] },
    default_topics: ['Koncerty a divadlo'],
  };
  const updated = utcDate(2026, 12, 29, 10, 0);
  const events = [
    {
      key: 'abc123',
      title: 'Testovací koncert',
      start: utcDate(2026, 12, 30, 19, 0),
      all_day: false,
      place: 'PKO Prešov',
      organizer: 'PKO',
      description: 'Vstup voľný',
      url: 'https://example.com/ev',
      topics: ['Koncerty a divadlo'],
      city: 'Prešov',
      sources: ['PKO Prešov'],
      notes: [],
    },
  ];

  const html = buildHtml(events, [{ name: 'PKO', ok: true, count: 1, note: 'OK' }], cfg, updated);
  assert.match(html, /https:\/\/umami\.agregat\.cc\/script\.js/);
  assert.match(html, /data-website-id="3702e850-e00d-493f-90ea-a1087f5f591e"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/podujatia\.agregat\.cc\/">/);
  assert.match(html, /<script type="application\/ld\+json">.*"@type":"ItemList"/);
  assert.match(html, /id="ev-abc123"/);
  assert.match(html, /id="empty-state"/);
  assert.match(html, /id="export-favs"/);

  const robots = buildRobotsTxt(cfg.site_url);
  assert.match(robots, /Sitemap: https:\/\/podujatia\.agregat\.cc\/sitemap\.xml/);

  const sitemap = buildSitemapXml(cfg.site_url, updated);
  assert.match(sitemap, /<loc>https:\/\/podujatia\.agregat\.cc\/<\/loc>/);
  assert.match(sitemap, /<lastmod>2026-12-29<\/lastmod>/);

  const rss = buildRssFeed(events, cfg.site_url, updated);
  assert.match(rss, /<title>Testovací koncert<\/title>/);
  assert.match(rss, /https:\/\/podujatia\.agregat\.cc\/#ev-abc123/);
});
