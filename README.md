# Podujatia v Prešove a okolí – bot

Každý deň ráno prejde weby v Prešove (Región Šariš, PKO Prešov, goout.net, knižnice…), zlúči podujatia,
odstráni duplikáty a vytvorí webovú stránku s popisom, miestom a organizátorom.
Stránka má filter podľa tém (prednášky, koncerty a divadlo, výstavy), vyhľadávanie a značku **Nové**
pri podujatiach, ktoré pribudli za posledných 7 dní. Dá sa tiež odoberať ako kalendár v mobile.

## Nastavenie (asi 10 minút, zadarmo)

1. Vytvor si účet na <https://github.com>.
2. Vpravo hore **+ → New repository**. Názov napr. `podujatia-presov`, viditeľnosť **Public**
   (Pages zadarmo fungujú pre verejné repozitáre). Potvrď **Create repository**.
3. V repozitári klikni **Add file → Upload files** a nahraj tieto súbory z priečinka:
   `bot.py`, `config.json`, `manual_events.json`, `requirements.txt`, `README.md`.
   Potvrď **Commit changes**.
4. Súbor s automatickým spúšťaním vytvor ručne (priečinok s bodkou sa pri nahrávaní často stratí):
   **Add file → Create new file**, do poľa názvu napíš presne `.github/workflows/update.yml`
   (lomky vytvoria priečinky) a vlož obsah súboru `update.yml` z tohto balíka. **Commit changes**.
5. **Settings → Pages**: *Source* = **Deploy from a branch**, *Branch* = **main**, priečinok **/docs** → **Save**.
6. Karta **Actions → Aktualizácia podujatí → Run workflow**. Po minúte-dvoch sa vytvorí priečinok `docs`.
   Ak sa Actions pýtajú na povolenie, povoľ ich. Ak beh skončí chybou pri ukladaní, otvor
   **Settings → Actions → General → Workflow permissions** a zvoľ *Read and write permissions*.
7. Stránka bude na `https://TVOJE-MENO.github.io/podujatia-presov/`. Ďalej sa obnovuje sama každý deň
   (zdroje môžeš vypnúť/zapnúť a pridať v `config.json`).

**Kalendár v mobile:** v kalendári pridaj odoberaný kalendár z adresy
`https://TVOJE-MENO.github.io/podujatia-presov/events.ics`.

## Prečo si prvý beh skontrolovať

Weby majú rôznu štruktúru a bot ich pri prvom behu „skúša čítať“ viacerými spôsobmi. Dolu na stránke je
rozbalovač **Stav zdrojov**: ✓ znamená, že zdroj dal podujatia, ✗ že zlyhal (a prečo).
Ak niektorý zdroj dáva 0 podujatí alebo chybu, pošli mi jeho riadok (alebo log z karty Actions) a doladím ho.
Niektoré weby môžu blokovať prístup z GitHubu; vtedy sa bot dá spustiť aj na tvojom počítači (`pip install -r requirements.txt`, `python bot.py`).

Ak zdroj jeden deň zlyhá, ostanú zobrazené jeho podujatia z predošlého behu.

## Pridanie zdrojov a podujatí

- **Nový web:** do `config.json` pridaj riadok do `sources`, napr.
  `{"name": "Mesto Sabinov", "type": "auto", "url": "https://...", "organizer": "Mesto Sabinov", "local": false}`.
  Pri `"local": false` sa podujatia ponechajú, len ak text obsahuje niektoré mesto zo zoznamu `places`.
- **Podujatie z Facebooku alebo plagátu:** pridaj ho ručne do `manual_events.json`:
  `[{"title": "Beseda", "date": "2027-01-15", "time": "17:00", "place": "Knižnica", "organizer": "…", "url": "https://…"}]`
- **Témy a kľúčové slová** sa upravujú v `config.json` (`topics`).

## Obmedzenia

- Bot číta len verejné weby. Facebook udalosti nečíta (to zakazujú jeho podmienky), preto je tu `manual_events.json`.
- Údaje sú z cudzích webov, dôležité veci si over u organizátora.
- Metóda „odhad z textu stránky“ je menej presná než iCal alebo štruktúrované dáta; stránka ju v stave zdrojov označí.
