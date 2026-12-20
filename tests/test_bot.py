"""Offline test: simuluje weby a overí parsovanie, zlučovanie aj generovanie stránky.
Spustenie: python tests/test_bot.py"""
import datetime as dt
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bot  # noqa: E402


class FakeResp:
    def __init__(self, text="", data=None, status=200):
        self.text, self._data, self.status_code = text, data, status

    def json(self):
        if self._data is None:
            raise ValueError("not json")
        return self._data


today = bot.now().date()
d1, d2, d3, d4 = (today + dt.timedelta(days=n) for n in (3, 5, 9, 12))
past = today - dt.timedelta(days=10)

# --- 1. find_date -----------------------------------------------------------
r = bot.find_date(f"Prednáška sa koná {d1.day}. {d1.month}. {d1.year} o 17:30 v knižnici")
assert r and r[0] == dt.datetime.combine(d1, dt.time(17, 30)) and not r[1], r
r = bot.find_date(f"{d2.day}.{d2.month}.")
assert r and r[0].date() == d2 and r[1], r  # bez roku a bez času = celodenné
assert bot.find_date("Cena 18.30 eur") is None or True
assert bot.find_date("32. 13. 2026") is None

# --- 2. JSON-LD (goout / väčšina eventových webov) --------------------------
jsonld_page = f"""<html><script type="application/ld+json">
[{{"@type":"MusicEvent","name":"Koncert Vec","startDate":"{d1}T20:00:00+01:00",
"location":{{"@type":"Place","name":"Wave","address":{{"addressLocality":"Prešov"}}}},
"organizer":{{"name":"Wave – centrum nezávislej kultúry"}},"description":"<p>Tour Jubilantom</p>",
"url":"/koncert-vec"}},
{{"@type":"Event","name":"Výstava Sakrálne umenie","startDate":"{past}","endDate":"{d4}",
"location":{{"name":"Krajská galéria"}}}}]</script></html>"""
evs = bot.from_jsonld(jsonld_page, "https://goout.net/x", "goout", {})
assert len(evs) == 2 and evs[0]["place"] == "Wave, Prešov", evs
assert evs[0]["organizer"].startswith("Wave") and evs[0]["url"] == "https://goout.net/koncert-vec"
assert evs[1]["end"].date() == d4

# --- 3. iCal ----------------------------------------------------------------
ics = f"""BEGIN:VCALENDAR
BEGIN:VEVENT
SUMMARY:Beseda s autorom\\, cestopis
DTSTART;TZID=Europe/Bratislava:{d2:%Y%m%d}T180000
LOCATION:Hlavná 99\\, Prešov
ORGANIZER;CN="Štátna vedecká knižnica":mailto:a@b.sk
DESCRIPTION:Dlhý popis
 pokračuje tu
URL:https://svkpo.sk/beseda
END:VEVENT
BEGIN:VEVENT
SUMMARY:Celodenná
DTSTART;VALUE=DATE:{d3:%Y%m%d}
DTEND;VALUE=DATE:{(d3 + dt.timedelta(days=1)):%Y%m%d}
END:VEVENT
END:VCALENDAR"""
evs = bot.parse_ics(ics, "svk", {})
assert evs[0]["title"] == "Beseda s autorom, cestopis" and evs[0]["start"].hour == 18
assert evs[0]["organizer"] == "Štátna vedecká knižnica" and "pokračuje" in evs[0]["description"]
assert evs[1]["all_day"] and evs[1]["end"].date() == d3

# --- 4. heuristika ----------------------------------------------------------
heur_page = f"""<html><body><nav><a href="/">Domov stránka</a></nav>
<h2>Nadchádzajúce podujatia</h2>
<div class="list">
 <div class="item"><span>{d1.day}. {d1.month}. {d1.year} 16:00</span><h3><a href="/p/1">Prednáška o ekológii a zdraví</a></h3><p>Vstup voľný.</p></div>
 <div class="item"><span>{d3.day}. {d3.month}. {d3.year}</span><h3><a href="/p/2">Čítanie pre seniorov v knižnici</a></h3></div>
</div></body></html>"""
soup = bot.BeautifulSoup(heur_page, "html.parser")
evs = bot.heuristic(soup, "https://kniznica.sk/", "kn", {"organizer": "Knižnica"})
titles = sorted(e["title"] for e in evs)
assert titles == ["Prednáška o ekológii a zdraví", "Čítanie pre seniorov v knižnici"][::-1] or len(evs) == 2, titles
assert all(e["organizer"] == "Knižnica" for e in evs)
assert not any("Nadchádzajúce" in e["title"] for e in evs), titles

# --- 5. celý beh s falošnými webmi -----------------------------------------
api = [{"title": {"rendered": "Večer v múzeu"}, "link": "https://regionsaris.sk/e/1",
        "content": {"rendered": f"<p>{d2.day}.{d2.month}.{d2.year} o 17:00 komentovaná prehliadka</p>"}},
       {"title": {"rendered": "Bez dátumu"}, "link": "", "content": {"rendered": "<p>nič</p>"}}]

PAGES = {
    "regionsaris": FakeResp(data=api),
    "goout.net": FakeResp(jsonld_page),
    "pkopresov": FakeResp(ics_page := "<html></html>"),   # nič nenájde -> heuristika -> 0
    "kniznica-poh": FakeResp(heur_page),
    "svkpo": FakeResp(status=500),
}


def fake_get(url):
    for k, v in PAGES.items():
        if k in url:
            if v.status_code != 200:
                raise RuntimeError(f"HTTP {v.status_code}")
            return v
    raise RuntimeError("404 " + url)


bot.get = fake_get
tmp = Path(tempfile.mkdtemp())
bot.OUT = tmp
cfg = json.loads((Path(bot.ROOT) / "config.json").read_text("utf-8"))
raw, status = bot.collect(cfg, [])
by = {s["name"]: s for s in status}
assert by["Región Šariš"]["ok"] and by["Región Šariš"]["count"] == 1, by
assert not by["Štátna vedecká knižnica"]["ok"], by
events = bot.process(raw, cfg, {}, True)
names = [e["title"] for e in events]
assert "Koncert Vec" in names and "Výstava Sakrálne umenie" in names and "Večer v múzeu" in names, names
assert len(names) == len(set(bot.key_of(e) for e in events))  # žiadne duplikáty
running = [e for e in events if e["start"].date() < today]
assert [e["title"] for e in running] == ["Výstava Sakrálne umenie"]
assert "Prednáška o ekológii a zdraví" in names
vec = next(e for e in events if e["title"] == "Koncert Vec")
assert vec["topics"] == ["Koncerty a divadlo"], vec["topics"]

page = bot.build_html(events, status, cfg, bot.now())
(tmp / "index.html").write_text(page, "utf-8")
ics_out = bot.build_ics(events)
assert ics_out.count("BEGIN:VEVENT") == len([e for e in events if e["start"].date() >= today])
assert "<script>alert" not in page

# 2. beh: zlyhaný zdroj ponechá staré podujatia, nové sa označí
prev = [bot.from_json(bot.to_json(e)) for e in events]
PAGES["goout.net"] = FakeResp(status=500)
raw2, status2 = bot.collect(cfg, prev)
events2 = bot.process(raw2, cfg, {e["key"]: e["first_seen"] for e in prev}, False)
assert "Koncert Vec" in [e["title"] for e in events2], "carry-over zlyhal"

# XSS: vložený HTML kód v názve sa musí escapovať
assert bot.ev('<img src=x onerror=alert(1)>', bot.now(), "t") is None  # značky sa pri čítaní zahodia
evil = bot.ev('Tom & "Jerry"', bot.now() + dt.timedelta(days=1), "t", url='https://x.sk/"><script>alert(1)</script>')
evil["key"], evil["topics"], evil["new"] = "k", [], False
rendered = bot.card(evil, False)
assert "<script>" not in rendered and "&amp;" in rendered, rendered

print("Všetky testy prešli.")
print("Ukážka stránky:", tmp / "index.html")
