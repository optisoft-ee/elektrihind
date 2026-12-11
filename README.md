# Elektri tunnihind Eestis

Andmelaud: **https://optisoft-ee.github.io/elektrihind/**

Näitab Eesti elektri tunnihinda koos Elektrilevi Võrk 2 võrgutasu ja riiklike tasudega, selgitab, miks hind on just selline (naabrite hinnad, ülekanded, oma tootmine, põlevkivi, tuul ja päike), ning taastuvenergia tootmist.

## Kuidas see töötab

- `scripts/fetch.py` tõmbab andmed [Eleringist](https://dashboard.elering.ee) ja [ENTSO-E Transparency Platformilt](https://transparency.entsoe.eu) ning kirjutab need `data/` kausta CSV-failidena.
- `.github/workflows/uuenda.yml` käivitab skripti iga tund (7 minutit pärast täistundi UTC järgi) ja salvestab muutunud andmed repo'sse.
- `index.html` on staatiline leht (GitHub Pages), mis loeb `data/*.csv` faile ja arvutab tunnihinnad brauseris.

## Seadistus

- Repo **Settings → Secrets and variables → Actions** all peab olema secret `ENTSOE_TOKEN` (ENTSO-E Transparency Platformi API token).
- Tasud on failis `data/tasud.csv` (s/kWh ilma käibemaksuta). Igal real on `kehtib_alates`: kui tasu muutub, lisa uus rida uue kuupäevaga, vana rida jäta alles. Iga tunni hind arvutatakse selle päeva kehtivate tasudega.
- Riigipühad (Võrk 2 öötariif terve päeva) on failis `data/puhad.csv`.
- Uuenduse saab käsitsi käivitada: **Actions → Andmete uuendus → Run workflow**.
