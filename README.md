# Podujatia v Prešove a okolí – bot

Každý deň ráno prejde weby v Prešove a okolí (Región Šariš, PKO Prešov, goout.net, knižnice, divadlá…), zlúči podujatia,
odstráni duplikáty a vytvorí statickú webovú stránku v priečinku `docs/` s popisom, miestom a organizátorom.
Stránka má filter podľa tém a miest, vyhľadávanie, značku **Nové** pri podujatiach za posledných 7 dní,
export obľúbených podujatí aj odber ako kalendár (`events.ics`) alebo RSS (`feed.xml`).

## Lokálne spustenie (Node.js >= 20)

```bash
npm install
npm run update   # stiahne podujatia a vygeneruje docs/
npm start        # spustí lokálny Express server na http://localhost:3000
npm test         # spustí jednotkové testy (node --test)
```

## Nasadenie cez GitHub Pages a automatická aktualizácia

1. Vytvor si verejný repozitár na <https://github.com> (alebo použi fork tohto repozitára).
2. Automatická aktualizácia je nastavená v `.github/workflows/update.yml` (každý deň ráno + ručné spustenie cez **Actions → Aktualizácia podujatí → Run workflow**).
3. V **Settings → Actions → General → Workflow permissions** zvoľ *Read and write permissions*, aby mohol workflow ukladať zmeny do `docs/`.
4. V **Settings → Pages** nastav *Source* = **Deploy from a branch**, *Branch* = **main**, priečinok **/docs**.
5. Kalendár v mobile je možné odoberať z adresy `https://TVOJA-DOMENA/events.ics`.

## Prečo si prvý beh skontrolovať

Weby majú rôznu štruktúru a bot ich číta viacerými adaptérmi. Dolu na stránke je
rozbalovač **Stav zdrojov**: ✓ znamená, že zdroj dal podujatia, ✗ že zlyhal (a prečo).
Ak zdroj jeden deň zlyhá, ostanú zobrazené jeho podujatia z predošlého behu.

## Pridanie zdrojov a podujatí

- **Nový web:** do `config.json` pridaj riadok do `sources`, napr.
  `{"name": "Mesto Sabinov", "type": "auto", "url": "https://...", "organizer": "Mesto Sabinov", "local": false}`.
  Pri `"local": false` sa podujatia ponechajú, len ak text obsahuje niektoré mesto zo zoznamu `places`.
- **Podujatie z Facebooku alebo plagátu:** pridaj ho ručne do `manual_events.json` (alebo cez tlačidlo *+ Pridať podujatie* na stránke):
  `[{"title": "Beseda", "date": "2027-01-15", "time": "17:00", "place": "Knižnica", "organizer": "…", "url": "https://…"}]`
- **Témy a kľúčové slová** sa upravujú v `config.json` (`topics`).

## Obmedzenia

- Bot číta len verejné weby. Facebook udalosti nečíta (to zakazujú jeho podmienky), preto je tu `manual_events.json`.
- Údaje sú z cudzích webov, dôležité veci si over u organizátora.
- Metóda „odhad z textu stránky“ je menej presná než iCal alebo štruktúrované dáta; stránka ju v stave zdrojov označí.
