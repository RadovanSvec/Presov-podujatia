#!/usr/bin/env python3
"""Bot na podujatia v Prešove a okolí.

Prejde zdroje z config.json, zlúči podujatia, odstráni duplikáty a vytvorí:
  docs/index.html   prehľadná stránka (hosťuje ju GitHub Pages)
  docs/events.json  surové dáta
  docs/events.ics   kalendár, ktorý sa dá odoberať v mobile

Spúšťa sa denne cez GitHub Actions, ale funguje aj lokálne: python bot.py
"""
from __future__ import annotations

import datetime as dt
import hashlib
import html
import json
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "docs"
TZ = ZoneInfo("Europe/Bratislava")
UA = "Mozilla/5.0 (compatible; PresovPodujatiaBot/1.0; osobny projekt)"

DAYS = ["Pondelok", "Utorok", "Streda", "Štvrtok", "Piatok", "Sobota", "Nedeľa"]
MONTHS = ["januára", "februára", "marca", "apríla", "mája", "júna", "júla",
          "augusta", "septembra", "októbra", "novembra", "decembra"]
OTHER = "Iné"


# ---------------------------------------------------------------- pomocné ---

def now() -> dt.datetime:
    return dt.datetime.now(TZ).replace(tzinfo=None)


def fold(s) -> str:
    """Malé písmená bez diakritiky, aby sa dalo hľadať 'prednaska' aj 'prednáška'."""
    s = unicodedata.normalize("NFKD", str(s or "").lower())
    return "".join(c for c in s if not unicodedata.combining(c))


def clean(s, limit: int | None = None) -> str:
    s = BeautifulSoup(str(s or ""), "html.parser").get_text(" ")
    s = re.sub(r"\s+", " ", s).strip()
    if limit and len(s) > limit:
        s = s[:limit].rsplit(" ", 1)[0] + "…"
    return s


def get(url: str) -> requests.Response:
    last = None
    for _ in range(2):
        try:
            r = requests.get(
                url,
                headers={"User-Agent": UA, "Accept-Language": "sk,cs;q=0.8,en;q=0.5"},
                timeout=25,
            )
            r.raise_for_status()
            return r
        except Exception as e:  # noqa: BLE001
            last = e
    raise last  # type: ignore[misc]


DATE_RE = re.compile(r"(?<!\d)(\d{1,2})\s*\.\s*(\d{1,2})\s*\.(?:\s*(\d{4}))?(?!\d)")
TIME_RE = re.compile(r"(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)")
TIME2_RE = re.compile(r"\b(?:o|od)\s+([01]?\d|2[0-3])[.:]([0-5]\d)\s*(?:h|hod)?", re.I)


def find_date(text: str, ref: dt.datetime | None = None):
    """Nájde prvý slovenský dátum (21. 12. 2026, 21.12.) a čas v texte."""
    ref_d = (ref or now()).date()
    for m in DATE_RE.finditer(text or ""):
        d, mo = int(m[1]), int(m[2])
        y = int(m[3]) if m[3] else None
        try:
            date = dt.date(y or ref_d.year, mo, d)
        except ValueError:
            continue
        if y is None and date < ref_d - dt.timedelta(days=60):
            try:
                date = date.replace(year=ref_d.year + 1)
            except ValueError:
                continue
        window = text[m.end(): m.end() + 80]
        t = TIME_RE.search(window) or TIME2_RE.search(window)
        if t:
            return dt.datetime.combine(date, dt.time(int(t[1]), int(t[2]))), False
        return dt.datetime.combine(date, dt.time()), True
    return None


def parse_dt(v):
    """ISO dátum/čas -> (naivný lokálny datetime, all_day)."""
    if not v:
        return None, False
    v = str(v).strip()
    has_time = bool(re.search(r"[T ]\d{2}:\d{2}", v))
    try:
        d = dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return None, False
    if d.tzinfo:
        d = d.astimezone(TZ).replace(tzinfo=None)
    return d, not has_time


def parse_any(v):
    """Skúsi ISO, YYYYMMDD, d/m/Y aj slovenský zápis."""
    if not isinstance(v, str) or not v.strip():
        return None, False
    v = v.strip()
    if re.fullmatch(r"\d{8}", v):
        try:
            return dt.datetime.strptime(v, "%Y%m%d"), True
        except ValueError:
            return None, False
    if re.match(r"\d{4}-\d{2}-\d{2}", v):
        return parse_dt(v)
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", v)
    if m:
        v = f"{m[1]}.{m[2]}.{m[3]}"
    r = find_date(v)
    return (r[0], r[1]) if r else (None, False)


def ev(title, start, source, all_day=False, end=None, place="", organizer="",
       description="", url=""):
    title = clean(title)
    if not title or start is None:
        return None
    return {
        "title": title, "start": start, "end": end, "all_day": all_day,
        "place": clean(place), "organizer": clean(organizer),
        "description": clean(description, 500), "url": url or "",
        "sources": [source],
    }


# --------------------------------------------------------------- adaptéry ---
# Každý adaptér vráti (zoznam podujatí, poznámka o použitej metóde).

def from_jsonld(page: str, base: str, source: str, defaults: dict):
    soup = BeautifulSoup(page, "html.parser")
    found: list[dict] = []

    def walk(o):
        if isinstance(o, list):
            for x in o:
                walk(x)
        elif isinstance(o, dict):
            t = o.get("@type")
            types = t if isinstance(t, list) else [t]
            if any(isinstance(x, str) and x.endswith("Event") for x in types):
                found.append(o)
            for k in ("@graph", "itemListElement", "item", "subEvent"):
                if k in o:
                    walk(o[k])

    for s in soup.find_all("script", type="application/ld+json"):
        try:
            walk(json.loads(s.string or s.get_text()))
        except Exception:  # noqa: BLE001
            pass

    out = []
    for o in found:
        start, allday = parse_dt(o.get("startDate"))
        end, _ = parse_dt(o.get("endDate"))
        loc = o.get("location") or {}
        if isinstance(loc, list):
            loc = loc[0] if loc else {}
        place = ""
        if isinstance(loc, dict):
            place = loc.get("name", "") or ""
            addr = loc.get("address")
            if isinstance(addr, dict) and addr.get("addressLocality"):
                place = ", ".join(x for x in (place, addr["addressLocality"]) if x)
        elif loc:
            place = str(loc)
        org = o.get("organizer") or {}
        if isinstance(org, list):
            org = org[0] if org else {}
        org = org.get("name", "") if isinstance(org, dict) else str(org)
        out.append(ev(o.get("name"), start, source, allday, end, place,
                      org or defaults.get("organizer", ""), o.get("description", ""),
                      urljoin(base, str(o.get("url") or ""))))
    return [x for x in out if x]


def _unesc(v: str) -> str:
    return v.replace("\\n", " ").replace("\\N", " ").replace("\\,", ",").replace("\\;", ";")


def _ics_dt(k: str, v: str):
    v = v.strip()
    allday = ("VALUE=DATE" in k.upper() and "VALUE=DATE-TIME" not in k.upper()) or len(v) == 8
    try:
        if allday:
            return dt.datetime.strptime(v[:8], "%Y%m%d"), True
        d = dt.datetime.strptime(v.rstrip("Z"), "%Y%m%dT%H%M%S")
        if v.endswith("Z"):
            d = d.replace(tzinfo=dt.timezone.utc).astimezone(TZ).replace(tzinfo=None)
        return d, False
    except ValueError:
        return None, False


def parse_ics(text: str, source: str, defaults: dict):
    text = re.sub(r"\r?\n[ \t]", "", text)
    out = []
    for block in re.findall(r"BEGIN:VEVENT(.*?)END:VEVENT", text, re.S):
        props: dict[str, tuple[str, str]] = {}
        for line in block.strip().splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            props.setdefault(k.split(";")[0].upper(), (k, v))
        if "DTSTART" not in props:
            continue
        start, allday = _ics_dt(*props["DTSTART"])
        end = _ics_dt(*props["DTEND"])[0] if "DTEND" in props else None
        if allday and end:  # v iCal je koniec celodenných udalostí exkluzívny
            end -= dt.timedelta(days=1)
        org = ""
        if "ORGANIZER" in props:
            m = re.search(r'CN="?([^";:]+)', props["ORGANIZER"][0])
            org = m[1] if m else ""
        out.append(ev(_unesc(props.get("SUMMARY", ("", ""))[1]), start, source, allday, end,
                      _unesc(props.get("LOCATION", ("", ""))[1]),
                      org or defaults.get("organizer", ""),
                      _unesc(props.get("DESCRIPTION", ("", ""))[1]),
                      props.get("URL", ("", ""))[1].strip()))
    return [x for x in out if x]


def fetch_tribe(url: str, source: str, defaults: dict):
    """WordPress plugin The Events Calendar (používa ho veľa samospráv a kultúrnych domov)."""
    u = urlsplit(url)
    api = f"{u.scheme}://{u.netloc}/wp-json/tribe/events/v1/events"
    data = get(f"{api}?per_page=50&start_date={now().date()}").json()
    out = []
    for e in data.get("events", []):
        start, _ = parse_dt(e.get("start_date"))
        end, _ = parse_dt(e.get("end_date"))
        venue = e.get("venue") or {}
        if isinstance(venue, list):
            venue = venue[0] if venue else {}
        orgs = e.get("organizer") or []
        org = ", ".join(clean(o.get("organizer", "")) for o in orgs if isinstance(o, dict)) \
            if isinstance(orgs, list) else ""
        out.append(ev(e.get("title"), start, source, bool(e.get("all_day")), end,
                      ", ".join(x for x in (venue.get("venue"), venue.get("city")) if x),
                      org or defaults.get("organizer", ""),
                      e.get("description") or e.get("excerpt"), e.get("url")))
    return [x for x in out if x]


def heuristic(soup: BeautifulSoup, base: str, source: str, defaults: dict):
    """Núdzová metóda pre weby bez štruktúrovaných dát: nadpis + dátum v jeho blízkosti."""
    for t in soup(["script", "style", "nav", "footer", "header", "noscript", "form"]):
        t.decompose()
    seen, out = set(), []
    for h in soup.find_all(["h1", "h2", "h3", "h4", "h5", "a"]):
        title = clean(h.get_text(" "))
        if not (8 <= len(title) <= 140):
            continue
        if DATE_RE.search(title) and len(title) < 25:
            continue
        node, info = h, None
        for _ in range(4):
            node = node.parent
            if node is None:
                break
            txt = node.get_text(" ", strip=True)
            dates = list(DATE_RE.finditer(txt))
            if not dates and len(txt) < 500:
                continue
            # blok s jedným podujatím: jeden dátum (alebo rozsah "21. 12. – 23. 12.")
            # a najviac jeden nadpis, inak by sme dátum priradili aj nadpisu celej sekcie
            is_range = len(dates) == 2 and dates[1].start() - dates[0].end() < 40
            n_headings = len(node.find_all(["h2", "h3", "h4", "h5"])) + (
                1 if node.name in ("h2", "h3", "h4", "h5") else 0)
            if (len(dates) == 1 or is_range) and len(txt) < 500 and n_headings <= 1:
                info = (node, txt)
            break
        if not info:
            continue
        node, txt = info
        res = find_date(txt)
        if not res:
            continue
        key = (fold(title), res[0].date())
        if key in seen:
            continue
        seen.add(key)
        a = h if h.name == "a" and h.get("href") else node.find("a", href=True)
        url = urljoin(base, a["href"]) if a else base
        desc = TIME_RE.sub("", DATE_RE.sub("", txt.replace(title, "", 1)))
        out.append(ev(title, res[0], source, res[1], None, "", defaults.get("organizer", ""),
                      desc, url))
    return [x for x in out if x]


def adapter_auto(src: dict):
    """Skúsi iCal, potom Events Calendar API, potom JSON-LD, nakoniec heuristiku."""
    url, name = src["url"], src["name"]
    r = get(url)
    soup = BeautifulSoup(r.text, "html.parser")
    out, how = [], []

    feeds = [urljoin(url, link["href"]) for link in soup.find_all("link", href=True)
             if "calendar" in (link.get("type") or "")]
    feeds += [urljoin(url, a["href"]) for a in soup.find_all("a", href=True)
              if re.search(r"\.ics(\?|$)|ical=1|outlook-ical", a["href"])]
    for f in list(dict.fromkeys(feeds))[:3]:
        try:
            got = parse_ics(get(f).text, name, src)
            if got:
                out += got
                how.append("iCal")
        except Exception:  # noqa: BLE001
            pass
    try:
        got = fetch_tribe(url, name, src)
        if got:
            out += got
            how.append("Events Calendar")
    except Exception:  # noqa: BLE001
        pass
    got = from_jsonld(r.text, url, name, src)
    if got:
        out += got
        how.append("JSON-LD")
    if not out:
        out = heuristic(BeautifulSoup(r.text, "html.parser"), url, name, src)
        how.append("odhad z textu stránky (menej presné)")
    return out, ", ".join(how)


def adapter_jsonld(src: dict):
    r = get(src["url"])
    return from_jsonld(r.text, src["url"], src["name"], src), "JSON-LD"


def adapter_ical(src: dict):
    return parse_ics(get(src["url"]).text, src["name"], src), "iCal"


def adapter_regionsaris(src: dict):
    """Región Šariš: WordPress REST API s typom 'podujatie'. Dátum hľadá v poliach,
    v texte a nakoniec na stránke podujatia."""
    items, last = None, None
    for url in (src["url"], src["url"].replace("/wp-json", "/en/wp-json")):
        try:
            items = get(url).json()
            break
        except Exception as e:  # noqa: BLE001
            last = e
    if items is None:
        raise last  # type: ignore[misc]

    out, fetched = [], 0
    for it in items:
        title = clean((it.get("title") or {}).get("rendered"))
        link = it.get("link", "")
        text = clean((it.get("content") or {}).get("rendered"))
        start, allday, place = None, False, ""

        for bag in (it.get("acf"), it.get("meta")):
            if isinstance(bag, dict) and not start:
                for k, v in bag.items():
                    if re.search(r"date|datum|start|kedy", k, re.I):
                        start, allday = parse_any(v) if isinstance(v, str) else (None, False)
                        if start:
                            break
        if not start:
            r = find_date(text[:400])
            if r:
                start, allday = r
        page_text = ""
        if (not start or not place) and link and fetched < 60:
            try:
                fetched += 1
                psoup = BeautifulSoup(get(link).text, "html.parser")
                lines = [ln for ln in psoup.get_text("\n", strip=True).split("\n") if ln]
                page_text = "\n".join(lines)
                for i, ln in enumerate(lines):
                    if re.fullmatch(r"\d{1,2}\.\d{1,2}\.\d{4}", ln):
                        if not start:
                            nxt = " ".join(lines[i + 1:i + 6])
                            t = TIME_RE.search(nxt)
                            day = find_date(ln)[0].date() if find_date(ln) else None
                            if day:
                                start = dt.datetime.combine(
                                    day, dt.time(int(t[1]), int(t[2])) if t else dt.time())
                                allday = not t
                        nxt_line = lines[i + 1] if i + 1 < len(lines) else ""
                        if 3 < len(nxt_line) < 80 and not DATE_RE.search(nxt_line):
                            place = nxt_line
                        break
            except Exception:  # noqa: BLE001
                pass
        org = ""
        m = re.search(r"(?:Zdroj|Source|Organizátor|Organizer)\s*:\s*([^\n]{3,80})",
                      page_text or text)
        if m:
            org = m[1]
        out.append(ev(title, start, src["name"], allday, None, place, org, text, link))
    return [x for x in out if x], "Región Šariš API"


def adapter_manual(src: dict):
    path = ROOT / src.get("file", "manual_events.json")
    out = []
    if path.exists():
        for e in json.loads(path.read_text("utf-8")):
            start, allday = parse_dt(f"{e['date']}T{e['time']}" if e.get("time") else e["date"])
            end, _ = parse_dt(e.get("end_date"))
            out.append(ev(e.get("title"), start, "Ručne pridané", allday, end, e.get("place", ""),
                          e.get("organizer", ""), e.get("description", ""), e.get("url", "")))
    return [x for x in out if x], "manual_events.json"


ADAPTERS = {
    "auto": adapter_auto, "jsonld": adapter_jsonld, "ical": adapter_ical,
    "regionsaris": adapter_regionsaris, "manual": adapter_manual,
}


# --------------------------------------------------------------- spracovanie ---

def key_of(e: dict) -> str:
    base = re.sub(r"[^a-z0-9]+", "", fold(e["title"])) + e["start"].strftime("%Y%m%d")
    return hashlib.sha1(base.encode()).hexdigest()[:12]


def topics_of(e: dict, topics: dict) -> list[str]:
    text = fold(" ".join((e["title"], e["description"], e["place"])))
    return [name for name, kws in topics.items() if any(fold(k) in text for k in kws)]


def to_json(e: dict) -> dict:
    d = dict(e)
    d["start"] = e["start"].isoformat()
    d["end"] = e["end"].isoformat() if e.get("end") else None
    return d


def from_json(d: dict) -> dict:
    e = dict(d)
    e["start"] = dt.datetime.fromisoformat(d["start"])
    e["end"] = dt.datetime.fromisoformat(d["end"]) if d.get("end") else None
    return e


def collect(cfg: dict, previous: list[dict]):
    events, status = [], []
    for src in cfg["sources"]:
        try:
            got, note = ADAPTERS[src.get("type", "auto")](src)
            status.append({"name": src["name"], "url": src.get("url", ""), "ok": True,
                           "count": len(got), "note": note})
            for e in got:
                e["_local"] = src.get("local", True)
            events += got
        except Exception as ex:  # noqa: BLE001
            status.append({"name": src["name"], "url": src.get("url", ""), "ok": False,
                           "count": 0, "note": f"{type(ex).__name__}: {ex}"[:220]})
            print(f"[CHYBA] {src['name']}: {ex}", file=sys.stderr)

    # zdroj zlyhal -> ponechaj jeho minulé (ešte platné) podujatia
    failed = {s["name"] for s in status if not s["ok"]}
    if failed:
        have = {key_of(e) for e in events}
        for p in previous:
            if failed & set(p.get("sources", [])) and key_of(p) not in have:
                p["_local"] = True
                events.append(p)
    return events, status


def process(events: list[dict], cfg: dict, prev_seen: dict, first_run: bool):
    today = now().replace(hour=0, minute=0, second=0, microsecond=0)
    horizon = today + dt.timedelta(days=cfg.get("days_ahead", 75))
    places = [fold(p) for p in cfg.get("places", [])]
    merged: dict[str, dict] = {}

    for e in events:
        end = e.get("end") or e["start"]
        if end.date() < today.date() or e["start"] > horizon:
            continue
        if not e.pop("_local", True):
            blob = fold(" ".join((e["place"], e["title"], e["description"])))
            if not any(p in blob for p in places):
                continue
        k = key_of(e)
        if k in merged:
            m = merged[k]
            if len(e["description"]) > len(m["description"]):
                m["description"] = e["description"]
            for f in ("place", "organizer", "url"):
                m[f] = m[f] or e[f]
            if m["all_day"] and not e["all_day"]:
                m["start"], m["all_day"] = e["start"], False
            m["sources"] = sorted(set(m["sources"]) | set(e["sources"]))
        else:
            e["key"] = k
            merged[k] = e

    out = sorted(merged.values(), key=lambda e: (e["start"], fold(e["title"])))
    cutoff = (today - dt.timedelta(days=cfg.get("new_days", 7))).date().isoformat()
    for e in out:
        e["topics"] = topics_of(e, cfg["topics"])
        e["first_seen"] = prev_seen.get(e["key"]) or today.date().isoformat()
        e["new"] = (not first_run) and e["first_seen"] >= cutoff
    return out


# ------------------------------------------------------------------ výstup ---

def fmt_day(d: dt.date) -> str:
    return f"{DAYS[d.weekday()]} {d.day}. {MONTHS[d.month - 1]}" + \
        (f" {d.year}" if d.year != now().year else "")


def card(e: dict, running: bool) -> str:
    esc = html.escape
    when = ""
    if running:
        when = f"do {e['end'].day}. {e['end'].month}."
    elif not e["all_day"]:
        when = e["start"].strftime("%H:%M")
    title = esc(e["title"])
    if e["url"]:
        title = f'<a href="{esc(e["url"])}" target="_blank" rel="noopener">{title}</a>'
    badge = '<span class="new">Nové</span>' if e["new"] else ""
    bits = []
    if e["place"]:
        bits.append(esc(e["place"]))
    bits.append("Organizátor: " + esc(e["organizer"]) if e["organizer"] else
                '<span class="dim">organizátor neuvedený</span>')
    topics = e["topics"] or [OTHER]
    blob = fold(" ".join((e["title"], e["description"], e["place"], e["organizer"])))
    desc = f'<p class="desc">{esc(e["description"])}</p>' if e["description"] else ""
    return (
        f'<article class="ev" data-topics="{esc("|".join(topics))}" data-text="{esc(blob)}">'
        f'<div class="when">{esc(when)}</div><div class="body">'
        f'<h3>{title} {badge}</h3><p class="meta">{" · ".join(bits)}</p>{desc}'
        f'<p class="tags">{esc(" · ".join(topics))} · zdroj: {esc(", ".join(e["sources"]))}</p>'
        f'</div></article>'
    )


CSS = """
:root{--bg:#faf8f5;--fg:#1f2328;--mut:#5f6670;--card:#fff;--line:#e7e2da;--acc:#b4442b}
@media(prefers-color-scheme:dark){:root{--bg:#16171a;--fg:#ececec;--mut:#a0a6ad;--card:#1f2024;--line:#2f3136;--acc:#f08a6c}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:1.6rem;margin:.2em 0 .1em}.sub{color:var(--mut);margin:0 0 16px;font-size:.92rem}
a{color:var(--acc)}
.tools{position:sticky;top:0;background:var(--bg);padding:10px 0;z-index:2;border-bottom:1px solid var(--line)}
input[type=search]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}
#chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.chip{border:1px solid var(--line);background:var(--card);color:var(--fg);padding:6px 12px;border-radius:99px;font:inherit;font-size:.9rem;cursor:pointer}
.chip[aria-pressed=true]{background:var(--acc);border-color:var(--acc);color:#fff}
#count{color:var(--mut);font-size:.88rem;margin:10px 0 0}
.day h2{font-size:1.05rem;margin:28px 0 8px;padding-bottom:4px;border-bottom:2px solid var(--line)}
.ev{display:grid;grid-template-columns:64px 1fr;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.when{font-weight:700;color:var(--acc);font-variant-numeric:tabular-nums}
h3{font-size:1.02rem;margin:0 0 2px}h3 a{color:var(--fg);text-decoration:none}h3 a:hover{text-decoration:underline}
.meta{margin:0;color:var(--mut);font-size:.92rem}.dim{opacity:.75}
.desc{margin:6px 0 0;font-size:.93rem}.tags{margin:6px 0 0;color:var(--mut);font-size:.8rem}
.new{background:var(--acc);color:#fff;font-size:.68rem;padding:2px 7px;border-radius:99px;vertical-align:middle;font-weight:600}
details{margin-top:36px;color:var(--mut);font-size:.88rem}summary{cursor:pointer}
details li{margin:4px 0}.bad{color:#c0392b}
@media(max-width:480px){.ev{grid-template-columns:1fr;gap:2px}}
"""

JS = """
const chips=[...document.querySelectorAll('.chip')],q=document.getElementById('q'),cnt=document.getElementById('count');
const fold=s=>s.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase();
function apply(){
 const on=new Set(chips.filter(c=>c.getAttribute('aria-pressed')==='true').map(c=>c.dataset.t));
 const term=fold(q.value.trim());let shown=0,all=0;
 document.querySelectorAll('.ev').forEach(e=>{all++;
  const ok=e.dataset.topics.split('|').some(x=>on.has(x))&&(!term||e.dataset.text.includes(term));
  e.hidden=!ok;if(ok)shown++;});
 document.querySelectorAll('.day').forEach(d=>d.hidden=!d.querySelector('.ev:not([hidden])'));
 cnt.textContent='Zobrazených '+shown+' z '+all+' podujatí';
}
chips.forEach(c=>c.addEventListener('click',()=>{c.setAttribute('aria-pressed',c.getAttribute('aria-pressed')==='true'?'false':'true');apply();}));
q.addEventListener('input',apply);apply();
"""


def build_html(events: list[dict], status: list[dict], cfg: dict, updated: dt.datetime) -> str:
    esc = html.escape
    today = updated.date()
    names = list(cfg["topics"].keys()) + [OTHER]
    default_on = set(cfg.get("default_topics", list(cfg["topics"].keys())))
    chips = "".join(
        f'<button class="chip" type="button" data-t="{esc(n)}" aria-pressed="{"true" if n in default_on else "false"}">{esc(n)}</button>'
        for n in names)

    running = [e for e in events if e["start"].date() < today]
    upcoming = [e for e in events if e["start"].date() >= today]
    parts = []
    if running:
        parts.append('<section class="day"><h2>Práve prebieha</h2>'
                     + "".join(card(e, True) for e in running) + "</section>")
    day = None
    for e in upcoming:
        d = e["start"].date()
        if d != day:
            if day is not None:
                parts.append("</section>")
            parts.append(f'<section class="day"><h2>{esc(fmt_day(d))}</h2>')
            day = d
        parts.append(card(e, False))
    if day is not None:
        parts.append("</section>")
    if not parts:
        parts.append('<p>Zatiaľ som nenašla žiadne podujatia. Pozri „Stav zdrojov“ nižšie.</p>')

    st = "".join(
        f'<li>{"✓" if s["ok"] else "<span class=bad>✗</span>"} '
        f'<a href="{esc(s["url"])}">{esc(s["name"])}</a>: '
        f'{s["count"]} podujatí{" (" + esc(s["note"]) + ")" if s["note"] else ""}</li>'
        for s in status)
    return f"""<!doctype html>
<html lang="sk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Podujatia v Prešove a okolí</title><style>{CSS}</style></head>
<body><div class="wrap">
<h1>Podujatia v Prešove a okolí</h1>
<p class="sub">Aktualizované {updated.day}. {updated.month}. {updated.year} o {updated:%H:%M} ·
<a href="events.ics">Odoberať v kalendári</a></p>
<div class="tools"><input id="q" type="search" placeholder="Hľadať (napr. prednáška, knižnica, koncert)">
<div id="chips">{chips}</div><p id="count"></p></div>
<main>{"".join(parts)}</main>
<details><summary>Stav zdrojov</summary><ul>{st}</ul>
<p>Zoznam vzniká automaticky z verejných webov, preto skontroluj dôležité údaje u organizátora.</p></details>
</div><script>{JS}</script></body></html>"""


def ics_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def build_ics(events: list[dict]) -> str:
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//presov-podujatia//SK",
             "X-WR-CALNAME:Podujatia Prešov", "X-WR-TIMEZONE:Europe/Bratislava"]
    stamp = now().strftime("%Y%m%dT%H%M%S")
    for e in events:
        if e["start"].date() < now().date():
            continue
        lines += ["BEGIN:VEVENT", f"UID:{e['key']}@presov-podujatia", f"DTSTAMP:{stamp}"]
        if e["all_day"]:
            lines.append("DTSTART;VALUE=DATE:" + e["start"].strftime("%Y%m%d"))
        else:
            lines.append("DTSTART:" + e["start"].strftime("%Y%m%dT%H%M%S"))
            lines.append("DTEND:" + (e["start"] + dt.timedelta(hours=2)).strftime("%Y%m%dT%H%M%S"))
        lines.append("SUMMARY:" + ics_escape(e["title"]))
        if e["place"]:
            lines.append("LOCATION:" + ics_escape(e["place"]))
        desc = e["description"] + (f"\nOrganizátor: {e['organizer']}" if e["organizer"] else "")
        if desc.strip():
            lines.append("DESCRIPTION:" + ics_escape(desc.strip()))
        if e["url"]:
            lines.append("URL:" + e["url"])
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


def main() -> int:
    cfg = json.loads((ROOT / "config.json").read_text("utf-8"))
    OUT.mkdir(exist_ok=True)
    (OUT / ".nojekyll").touch()
    prev_path = OUT / "events.json"
    previous, prev_seen, first_run = [], {}, True
    if prev_path.exists():
        try:
            previous = [from_json(d) for d in json.loads(prev_path.read_text("utf-8"))["events"]]
            prev_seen = {e["key"]: e.get("first_seen") for e in previous if e.get("key")}
            first_run = False
        except Exception as ex:  # noqa: BLE001
            print(f"[VAROVANIE] starý events.json sa nepodarilo načítať: {ex}", file=sys.stderr)

    raw, status = collect(cfg, previous)
    events = process(raw, cfg, prev_seen, first_run)
    updated = now()

    (OUT / "index.html").write_text(build_html(events, status, cfg, updated), "utf-8")
    (OUT / "events.ics").write_text(build_ics(events), "utf-8")
    prev_path.write_text(json.dumps(
        {"updated": updated.isoformat(), "status": status, "events": [to_json(e) for e in events]},
        ensure_ascii=False, indent=1), "utf-8")

    print(f"Hotovo: {len(events)} podujatí.")
    for s in status:
        print(f"  {'OK ' if s['ok'] else 'ERR'} {s['name']}: {s['count']} ({s['note']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
