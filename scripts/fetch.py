"""Tõmbab Eleringi ja ENTSO-E andmed ning kirjutab need data/*.csv failidesse.

Käivitatakse GitHub Actionsis iga tund. Kui mõni allikas ei vasta, jääb selle
eelmine fail alles ja viga märgitakse data/meta.json faili.
"""
import csv
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Tallinn")
DATA = os.path.join(os.path.dirname(__file__), "..", "data")
ELERING = "https://dashboard.elering.ee/api"
ENTSOE = "https://web-api.tp.entsoe.eu/api"
TOKEN = os.environ.get("ENTSOE_TOKEN", "")

Z = {
    "EE": "10Y1001A1001A39I",
    "FI": "10YFI-1--------U",
    "LV": "10YLV-1001A00074",
    "LT": "10YLT-1001A0008Q",
    "SE4": "10Y1001A1001A47J",
}
PSR = {
    "B19": "tuul", "B18": "tuul", "B16": "paike", "B01": "bio", "B11": "hudro", "B12": "hudro",
    "B07": "polevkivi", "B04": "gaas", "B08": "turvas", "B17": "jaatmed",
    "B03": "muu", "B15": "muu", "B20": "muu", "B25": "salvesti",
}
LIIGID = ["tuul", "paike", "bio", "hudro", "polevkivi", "gaas", "turvas", "jaatmed", "muu", "salvesti"]


def get(url, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "optisoft-elektrihind/1.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode("utf-8")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(3 * (i + 1))
    raise RuntimeError(f"{url.split('?')[0]}: {last}")


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def hour_key(dt):
    return dt.astimezone(TZ).strftime("%Y-%m-%dT%H:00")


def r2(v):
    return None if v is None else round(v, 2)


def write_csv(name, header, rows):
    path = os.path.join(DATA, name)
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(header)
        for row in rows:
            w.writerow(["" if v is None else v for v in row])


# ---------- Elering ----------

def entsoe_se4_hind(start, end):
    """Rootsi SE4 päev-ette hind (A44), tunni keskmine, €/MWh. Kui on mitu resolutsiooni, kasutatakse kõige peenemat."""
    fmt = lambda d: d.astimezone(timezone.utc).strftime("%Y%m%d%H%M")  # noqa: E731
    xml = entsoe({"documentType": "A44", "in_Domain": Z["SE4"], "out_Domain": Z["SE4"],
                  "periodStart": fmt(start), "periodEnd": fmt(end)})
    by_step = defaultdict(dict)
    for _, t, v, step in periods(xml, value="price.amount"):
        by_step[step][t] = v
    if not by_step:
        raise RuntimeError("ENTSO-E ei andnud SE4 hindu")
    h = defaultdict(list)
    for t, v in by_step[min(by_step)].items():
        h[hour_key(t)].append(v)
    return {k: r2(sum(a) / len(a)) for k, a in h.items()}


def elering_hind(start, end):
    try:
        se4 = entsoe_se4_hind(start, end)
    except Exception as e:  # noqa: BLE001
        print(f"HOIATUS se4 hind: {e}", file=sys.stderr)
        se4 = {}
    d = json.loads(get(f"{ELERING}/nps/price?start={iso(start)}&end={iso(end)}"))["data"]
    acc = {c: defaultdict(list) for c in ("ee", "fi", "lv", "lt")}
    for c in acc:
        for p in d.get(c, []):
            acc[c][hour_key(datetime.fromtimestamp(p["timestamp"], timezone.utc))].append(p["price"])
    rows = []
    for k in sorted(acc["ee"]):
        mean = lambda c: r2(sum(acc[c][k]) / len(acc[c][k])) if acc[c].get(k) else None  # noqa: E731
        rows.append([k, mean("ee"), mean("fi"), mean("lv"), mean("lt"), se4.get(k)])
    if not rows:
        raise RuntimeError("Elering ei andnud hindu")
    write_csv("hind.csv", ["aeg", "bors_eur_mwh", "fi", "lv", "lt", "se4"], rows)
    return rows


def elering_kesk30(local_midnight):
    """Eesti börsihinna keskmine ja tunnihindade mediaan viimase 30 täispäeva kohta (kuni eilseni), €/MWh."""
    algus = local_midnight - timedelta(days=30)
    hinnad, tunnid = [], defaultdict(list)
    for i in range(0, 30, 10):  # 10 päeva kaupa, et päring ei läheks liiga suureks
        a, b = algus + timedelta(days=i), algus + timedelta(days=i + 10)
        d = json.loads(get(f"{ELERING}/nps/price?start={iso(a)}&end={iso(b)}"))["data"]
        for p in d.get("ee", []):
            t = datetime.fromtimestamp(p["timestamp"], timezone.utc)
            if a <= t < b:
                hinnad.append(p["price"])
                tunnid[hour_key(t)].append(p["price"])
    if len(tunnid) < 24 * 25:
        raise RuntimeError(f"30 päeva hindu liiga vähe ({len(tunnid)} tundi)")
    tk = sorted(sum(v) / len(v) for v in tunnid.values())
    n = len(tk)
    med = tk[n // 2] if n % 2 else (tk[n // 2 - 1] + tk[n // 2]) / 2
    kuni = (local_midnight - timedelta(days=1)).strftime("%Y-%m-%d")
    write_csv("kesk30.csv", ["alates", "kuni", "tunde", "keskmine_eur_mwh", "mediaan_eur_mwh"],
              [[algus.strftime("%Y-%m-%d"), kuni, n, r2(sum(hinnad) / len(hinnad)), r2(med)]])


def elering_susteem(start, end):
    d = json.loads(get(f"{ELERING}/system/with-plan?start={iso(start)}&end={iso(end)}"))["data"]

    def agg(points, fields):
        m = defaultdict(lambda: defaultdict(list))
        for p in points:
            k = hour_key(datetime.fromtimestamp(p["timestamp"], timezone.utc))
            for f in fields:
                if p.get(f) is not None:
                    m[k][f].append(p[f])
        return {k: {f: r2(sum(v) / len(v)) for f, v in o.items()} for k, o in m.items()}

    real = agg(d.get("real", []), ["production", "consumption", "production_renewable", "solar_energy_production"])
    plan = agg(d.get("plan", []), ["production", "consumption", "production_renewable", "solar_energy_forecast"])
    rows = []
    for k in sorted(real):
        o = real[k]
        rows.append([k, "tegelik", o.get("production"), o.get("consumption"), o.get("production_renewable"), o.get("solar_energy_production")])
    for k in sorted(plan):
        o = plan[k]
        if o.get("production") is None and o.get("production_renewable") is None:
            continue
        rows.append([k, "prognoos", o.get("production"), o.get("consumption"), o.get("production_renewable"), o.get("solar_energy_forecast")])
    if not rows:
        raise RuntimeError("Elering ei andnud süsteemiandmeid")
    write_csv("susteem.csv", ["aeg", "liik", "tootmine", "tarbimine", "taastuv", "paike"], rows)


def elering_allikad(now):
    a = datetime(now.year - 1, now.month, 1, tzinfo=TZ)
    mid = datetime(now.year, now.month, 1, tzinfo=TZ) - timedelta(days=170)
    rows = {}
    for s, e in ((a, mid), (mid, now)):
        d = json.loads(get(f"{ELERING}/balance/total?start={iso(s)}&end={iso(e)}")).get("data") or []
        for x in d:
            kuu = datetime.fromtimestamp(x["timestamp"], timezone.utc).astimezone(TZ).strftime("%Y-%m")
            rows[kuu] = [kuu, x.get("renewable_wind"), x.get("renewable_solar"), x.get("renewable_bio"),
                         x.get("renewable_hydro"), x.get("renewable_total"), x.get("input_local")]
    if len(rows) < 6:
        raise RuntimeError(f"Eleringi kuubilansis ainult {len(rows)} kuud")
    write_csv("allikad.csv", ["kuu", "tuul", "paike", "bio", "hudro", "kokku", "kohalik_tootmine"], [rows[k] for k in sorted(rows)])


# ---------- ENTSO-E ----------

def entsoe(params):
    if not TOKEN:
        raise RuntimeError("ENTSOE_TOKEN puudub")
    q = urllib.parse.urlencode({"securityToken": TOKEN, **params})
    return get(f"{ENTSOE}?{q}")


def periods(xml, skip_out=False, value="quantity"):
    """Annab (psrType, aeg, väärtus, samm_minutites) iga punkti kohta. A03 kõver täidetakse eelmise väärtusega."""
    root = ET.fromstring(xml)
    ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
    for ts in root.iter(f"{ns}TimeSeries"):
        if skip_out and ts.find(f"{ns}outBiddingZone_Domain.mRID") is not None:
            continue
        psr_el = ts.find(f".//{ns}psrType")
        psr = psr_el.text if psr_el is not None else None
        for p in ts.iter(f"{ns}Period"):
            ti = p.find(f"{ns}timeInterval")
            st = datetime.fromisoformat(ti.find(f"{ns}start").text.replace("Z", "+00:00"))
            en = datetime.fromisoformat(ti.find(f"{ns}end").text.replace("Z", "+00:00"))
            res = p.find(f"{ns}resolution").text
            step = {"PT15M": 15, "PT30M": 30, "PT60M": 60}.get(res, 60)
            n = round((en - st).total_seconds() / 60 / step)
            pts = {int(x.find(f"{ns}position").text): float(x.find(f"{ns}{value}").text) for x in p.iter(f"{ns}Point")}
            last = None
            for i in range(1, n + 1):
                if i in pts:
                    last = pts[i]
                if last is None:
                    continue
                yield psr, st + timedelta(minutes=(i - 1) * step), last, step


def entsoe_tootmine(start, now, end):
    def gen(xml):
        acc = defaultdict(lambda: defaultdict(float))
        for psr, t, v, step in periods(xml, skip_out=True):
            col = PSR.get(psr)
            if col:
                acc[hour_key(t)][col] += v * step / 60
        return acc

    fmt = lambda d: d.astimezone(timezone.utc).strftime("%Y%m%d%H%M")  # noqa: E731
    real = gen(entsoe({"documentType": "A75", "processType": "A16", "in_Domain": Z["EE"], "periodStart": fmt(start), "periodEnd": fmt(now)}))
    prog = gen(entsoe({"documentType": "A69", "processType": "A01", "in_Domain": Z["EE"], "periodStart": fmt(start), "periodEnd": fmt(end)}))
    rows = []
    for liik, m in (("tegelik", real), ("prognoos", prog)):
        for k in sorted(m):
            rows.append([k, liik] + [round(m[k][c], 1) if c in m[k] else None for c in LIIGID])
    if not rows:
        raise RuntimeError("ENTSO-E ei andnud tootmisandmeid")
    write_csv("tootmisliigid.csv", ["aeg", "liik"] + LIIGID, rows)


def entsoe_ulekanded(start, end):
    fmt = lambda d: d.astimezone(timezone.utc).strftime("%Y%m%d%H%M")  # noqa: E731

    def sched(frm, to):
        xml = entsoe({"documentType": "A09", "contract_MarketAgreement.Type": "A01", "in_Domain": Z[to],
                      "out_Domain": Z[frm], "periodStart": fmt(start), "periodEnd": fmt(end)})
        # Väärtused 15-minutilisele ruudustikule, et eri resolutsiooniga suunad joonduksid.
        m = defaultdict(float)
        for _, t, v, step in periods(xml):
            for j in range(0, step, 15):
                m[t + timedelta(minutes=j)] += v
        return m

    def net(a, b):
        return {k: a.get(k, 0) - b.get(k, 0) for k in set(a) | set(b)}

    links = {"fi_ee": ("FI", "EE"), "lv_ee": ("LV", "EE"), "se4_lt": ("SE4", "LT"), "lv_lt": ("LV", "LT")}
    series, errors = {}, []
    for name, (a, b) in links.items():
        try:
            series[name] = net(sched(a, b), sched(b, a))
        except Exception as e:  # noqa: BLE001
            errors.append(f"{name}: {e}")
            print(f"HOIATUS {name}: {e}", file=sys.stderr)
        time.sleep(0.5)  # ENTSO-E on aeglane, ära küsi liiga tihedalt
    if not series:
        raise RuntimeError("; ".join(errors) or "ENTSO-E ei andnud ülekandeid")
    h = defaultdict(lambda: defaultdict(list))
    for name, m in series.items():
        for t, v in m.items():
            h[hour_key(t)][name].append(v)
    rows = []
    for k in sorted(h):
        o = h[k]
        avg = lambda n: round(sum(o[n]) / len(o[n])) if o.get(n) else None  # noqa: E731
        rows.append([k, avg("fi_ee"), round(max(o["fi_ee"])) if o.get("fi_ee") else None, avg("lv_ee"), avg("se4_lt"), avg("lv_lt")])
    if not rows:
        raise RuntimeError("ENTSO-E ei andnud ülekandeid")
    write_csv("ulekanded.csv", ["aeg", "fi_ee", "fi_ee_max", "lv_ee", "se4_lt", "lv_lt"], rows)


def main():
    os.makedirs(DATA, exist_ok=True)
    now = datetime.now(timezone.utc)
    local_midnight = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    start = local_midnight - timedelta(days=1)
    end = local_midnight + timedelta(days=2)
    meta_path = os.path.join(DATA, "meta.json")
    try:
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
    except Exception:  # noqa: BLE001
        meta = {}
    meta.setdefault("allikad", {})
    jobs = {
        "hind": lambda: elering_hind(start, end),
        "susteem": lambda: elering_susteem(start, end),
        "allikad": lambda: elering_allikad(now.astimezone(TZ)),
        "kesk30": lambda: elering_kesk30(local_midnight),
        "tootmisliigid": lambda: entsoe_tootmine(start, now, end),
        "ulekanded": lambda: entsoe_ulekanded(start, end),
    }
    failed = 0
    for name, job in jobs.items():
        try:
            job()
            meta["allikad"][name] = {"uuendatud": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "viga": None}
            print(f"OK   {name}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            meta["allikad"].setdefault(name, {})["viga"] = str(e)[:300]
            print(f"VIGA {name}: {e}", file=sys.stderr)
    meta["kaivitatud"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    if failed == len(jobs):
        sys.exit(1)


if __name__ == "__main__":
    main()
