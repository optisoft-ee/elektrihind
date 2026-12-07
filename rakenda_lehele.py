"""Muudab repo index.html nii, et leht loeb andmeid kõigepealt Cloudflare Workerist.

Kasutus (repo juurkaustas):
    python3 rakenda_lehele.py https://elektrihind-api.<sinu-konto>.workers.dev

Kui Worker ei vasta 12 sekundi jooksul või annab vea, loeb leht nagu varem
repo data/*.csv faile. Käivita üks kord; teist korda käivitades skript keeldub.
"""
import sys
from pathlib import Path

if len(sys.argv) != 2 or not sys.argv[1].startswith("https://"):
    sys.exit("Kasutus: python3 rakenda_lehele.py https://elektrihind-api.<konto>.workers.dev")
api = sys.argv[1].rstrip("/") + "/"
path = Path("index.html")
html = path.read_text(encoding="utf-8")
if "LIVE_API" in html:
    sys.exit("index.html on juba muudetud (LIVE_API olemas).")

ASENDUSED = [
    # 1. Workeri aadress ja andmestikud, mida sealt loetakse.
    (
        "let cache = {}, meta = null;\n",
        "let cache = {}, meta = null;\n"
        f"const LIVE_API = '{api}';\n"
        "const LIVE = new Set(['hind', 'susteem', 'tootmisliigid', 'ulekanded']);\n"
        "const liveMeta = {};\n",
    ),
    # 2. dash.meta() liidab repo meta.json ja Workeri värskusaja.
    (
        "  meta: () => meta\n",
        "  meta: () => {\n"
        "    if (!Object.keys(liveMeta).length) return meta;\n"
        "    const allikad = {...((meta && meta.allikad) || {}), ...liveMeta};\n"
        "    const ajad = Object.values(allikad).map(a => a && a.uuendatud).filter(Boolean).sort();\n"
        "    return {...(meta || {}), allikad, kaivitatud: ajad[ajad.length - 1] || (meta && meta.kaivitatud)};\n"
        "  }\n",
    ),
    # 3. load(): esmalt Worker, siis repo fail.
    (
        "  try {\n"
        "    const r = await fetch('data/' + FILES[id] + '?t=' + Date.now(), {cache: 'no-store'});\n"
        "    if (!r.ok) throw new Error(r.status);\n"
        "    const rows = d3.csvParse(await r.text());\n",
        "  if (LIVE.has(id) && LIVE_API) {\n"
        "    try {\n"
        "      const r = await fetch(LIVE_API + FILES[id], {cache: 'no-store', signal: AbortSignal.timeout(12000)});\n"
        "      if (!r.ok) throw new Error(r.status);\n"
        "      const rows = d3.csvParse(await r.text());\n"
        "      if (!rows.length) throw new Error('tühi');\n"
        "      store[id] = {status: 'ok', data: rows, columns: rows.columns};\n"
        "      const at = r.headers.get('X-Uuendatud');\n"
        "      liveMeta[id] = {uuendatud: at || new Date().toISOString(), viga: r.headers.get('X-Viga') ? decodeURIComponent(r.headers.get('X-Viga')) : null};\n"
        "      return;\n"
        "    } catch (e) { console.warn('Worker ei vastanud, loen repo faili:', id, e); delete liveMeta[id]; }\n"
        "  }\n"
        "  try {\n"
        "    const r = await fetch('data/' + FILES[id] + '?t=' + Date.now(), {cache: 'no-store'});\n"
        "    if (!r.ok) throw new Error(r.status);\n"
        "    const rows = d3.csvParse(await r.text());\n",
    ),
    # 4. Lehel kiirem kordus (iga 5 min, Worker annab vahemälust).
    (
        "renderAll(); }, 10 * 60 * 1000);",
        "renderAll(); }, 5 * 60 * 1000);",
    ),
    # 5. Selgitustekst.
    (
        "Andmed tõmbab iga tund GitHub Actions ja salvestab repo",
        "Lehe avamisel loetakse värsked andmed Eleringist ja ENTSO-E-st vaheserveri kaudu (vahemälus kuni 15 minutit, ülekanded 30). Varukoopiana tõmbab andmed iga tund ka GitHub Actions ja salvestab repo",
    ),
]

for vana, uus in ASENDUSED:
    n = html.count(vana)
    if n != 1:
        sys.exit(f"Ei leidnud täpselt üht kohta ({n}):\n{vana[:120]}")
    html = html.replace(vana, uus)

path.write_text(html, encoding="utf-8")
print("index.html muudetud. Worker:", api)
