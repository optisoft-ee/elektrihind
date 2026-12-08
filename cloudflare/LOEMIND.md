# elektrihind-api (Cloudflare Worker)

Vaheserver, mille kaudu leht laht.net/elektrihind loeb lehe avamisel värsked andmed.
Worker tõmbab need Eleringist ja ENTSO-E-st, hoiab vahemälus ja lisab CORS-päised.

| Tee | Allikas | Vahemälus |
|---|---|---|
| `/hind.csv` | Elering, Nord Pooli hinnad | 15 min |
| `/susteem.csv` | Elering, tootmine ja tarbimine | 10 min |
| `/tootmisliigid.csv` | ENTSO-E, tootmine liikide kaupa | 15 min |
| `/ulekanded.csv` | ENTSO-E, plaanitud ülekanded | 30 min |
| `/meta.json` | millal iga andmestik viimati tõmmati | – |

CSV-de veerud on samad mis repo `data/` kaustas:

| Fail | Veerud |
|---|---|
| `hind.csv` | `aeg,bors_eur_mwh,fi,lv,lt,se4` |
| `ulekanded.csv` | `aeg,fi_ee,fi_ee_max,lv_ee,se4_lt,lv_lt` |

- `se4` on Rootsi SE4 päev-ette hind ENTSO-E-st (A44), tunni keskmine, €/MWh. Teised hinnad tulevad Eleringist.
- `lv_lt` on Läti–Leedu päev-ette plaanitud ülekanne (A09) netona, tunni keskmine MW. Positiivne tähendab voolu Lätist Leetu.
- Kui mõni ENTSO-E päring ei vasta, jääb ainult selle veerg tühjaks ja ülejäänud read kirjutatakse ikka.
  Worker saadab ENTSO-E-le korraga kõige rohkem kaks päringut. Kui allikas ei vasta, annab Worker
viimase õnnestunud koopia (kuni 48 h vana) ja märgib vea päisesse `X-Viga`.
Kui Worker ise ei vasta, loeb leht repo `data/*.csv` faile.

## Paigaldus (üks kord)

Vaja on Node.js-i ja tasuta Cloudflare'i kontot.

```bash
cd cloudflare              # see kaust repos
npx wrangler login
npx wrangler kv namespace create CACHE
#  → kopeeri väljastatud id faili wrangler.toml (PANE_SIIA_KV_ID asemele)
npx wrangler secret put ENTSOE_TOKEN
#  → kleebi ENTSO-E token
npx wrangler deploy
#  → väljastab aadressi, nt https://elektrihind-api.<konto>.workers.dev
```

Kontroll: ava brauseris `https://elektrihind-api.<konto>.workers.dev/tootmisliigid.csv`.
Esimene päring võib võtta mõne sekundi, järgmised tulevad vahemälust.

Seejärel repo juurkaustas:

```bash
python3 rakenda_lehele.py https://elektrihind-api.<konto>.workers.dev
git add index.html cloudflare && git commit -m "Lehe avamisel värsked andmed Workerist" && git push
```

## Valikuline: GitHubi töövoog iga tund

Workeri ajastus (`7 * * * *`) soojendab iga tund vahemälu. Kui lisad saladuse
`GITHUB_TOKEN`, käivitab see ka repo töövoo „Andmete uuendus“, nii et `data/`
kaust (varukoopia ja ajalugu) püsib värske ka siis, kui GitHubi oma ajastus jääb vahele.

1. GitHub → Settings → Developer settings → Fine-grained tokens → uus token:
   ainult repo `optisoft-ee/elektrihind`, õigus **Actions: Read and write**.
2. `npx wrangler secret put GITHUB_TOKEN` ja kleebi token.

## Märkused

- Token ei jõua kunagi lehele: see on ainult Workeri saladus.
- `ALLOWED_ORIGINS` (wrangler.toml) määrab, millised saidid tohivad brauseris andmeid lugeda.
- Vahemälu tõttu teeb Worker allikatesse kõige rohkem paarsada päringut päevas,
  sõltumata külastajate arvust. Tasuta paketi piirid (100 000 päringut ja 1000 KV kirjutust päevas) on kaugel.
- Kui Elering peaks Cloudflare'i aadresse blokeerima, vastab `/hind.csv` veaga 502
  ja leht kasutab repo faile, nii et midagi ei lähe katki.
