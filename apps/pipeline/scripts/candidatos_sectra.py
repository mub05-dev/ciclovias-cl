"""
Cruza las ciclovías oficiales de SECTRA (Ministerio de Transportes) con las
aristas del grafo y genera GeoJSON de CANDIDATAS para verificar en terreno.

No escribe nada en la base de datos (transacción de solo lectura). Las
candidatas NO son datos confirmados: son una cola de revisión. Lo que Marco
confirme rodando se registra como TramoCalidad (POST /segment-reports).

Fuente: servicio público de ArcGIS "Visor de Ciclovías Chile" (sin licencia
declarada; atribución: Ministerio de Transportes y Telecomunicaciones).

Uso (desde apps/pipeline/scripts, con DATABASE_URL apuntando a la base):
    python candidatos_sectra.py
    python candidatos_sectra.py --buffer 25 --overlap 0.6   # cruce más laxo
    python candidatos_sectra.py --stages existentes diseño  # más etapas

Genera en apps/pipeline/data/ (ignorada por git):
    cola_verificacion_tramos.geojson  UNIDAD DE REVISIÓN: un feature por tramo
                                      oficial, con cobertura en OSM y prioridad
    candidatas_aristas.geojson        detalle: aristas del grafo por categoría

OSM parte cada calle en una arista por cruce, así que revisar arista por
arista no es práctico; la cola se revisa por tramo oficial.

Limitación conocida: las calzadas paralelas de una avenida caen dentro del
mismo buffer, así que varias aristas pueden competir por un mismo tramo
(propiedad `tramo_ratio` > 1.5 => `ambiguo`). Requiere revisión manual.
"""
import argparse
import json
import os
from pathlib import Path

import psycopg2
import requests
from dotenv import load_dotenv

load_dotenv()

LAYER_URL = (
    "https://services6.arcgis.com/feQ9HId8vmgonvvD/arcgis/rest/services/"
    "CICLOV_validVisor_WFL1/FeatureServer/0/query"
)
COMUNAS = ["San Miguel", "Santiago", "Providencia", "Las Condes", "Vitacura"]
SEPARATED = {"parque", "acera", "mediana"}  # físicamente fuera de la calzada
OFFICIAL_FIELDS = [
    "EJE_VIA", "COMUNA", "TIPO", "CARAC_FUNC", "EMPLAZA_TEX", "ETAPA",
    "KM", "YEAR_EJECUCION", "FUENTE_ACTUALIZA",
]
OUT_DIR = Path(__file__).resolve().parents[1] / "data"


def fetch_official(stages):
    """Descarga los tramos oficiales (paginado) en EPSG:4326."""
    comunas = ",".join(f"'{c}'" for c in COMUNAS)
    etapas = ",".join(f"'{s}'" for s in stages)
    features, offset = [], 0
    while True:
        resp = requests.get(
            LAYER_URL,
            params={
                "where": f"COMUNA IN ({comunas}) AND ETAPA IN ({etapas})",
                "outFields": ",".join(OFFICIAL_FIELDS),
                "returnGeometry": "true",
                "outSR": 4326,
                "resultOffset": offset,
                "resultRecordCount": 1000,
                "f": "geojson",
            },
            timeout=60,
        )
        resp.raise_for_status()
        page = resp.json().get("features", [])
        features += [f for f in page if f.get("geometry")]
        if len(page) < 1000:
            return features
        offset += len(page)


# CTEs compartidas: tramos oficiales -> buffer -> pares (tramo, arista) -> buenos.
MATCH_CTES = """
WITH t AS (
  SELECT ord, f->'properties' AS p,
         ST_SetSRID(ST_GeomFromGeoJSON((f->'geometry')::text), 4326) AS g
  FROM json_array_elements(%(feats)s::json) WITH ORDINALITY AS x(f, ord)
), buf AS (
  SELECT ord, ST_Buffer(g::geography, %(buf)s)::geometry AS b FROM t
), good AS (
  SELECT buf.ord, e.id AS eid,
    ST_Length(ST_CollectionExtract(ST_Intersection(e.geom, buf.b), 2)::geography)
      / NULLIF(ST_Length(e.geom::geography), 0) AS frac
  FROM buf JOIN edges e ON ST_Intersects(e.geom, buf.b)
  WHERE ST_Length(ST_CollectionExtract(ST_Intersection(e.geom, buf.b), 2)::geography)
      / NULLIF(ST_Length(e.geom::geography), 0) >= %(overlap)s
)
"""

MATCHED_SQL = MATCH_CTES + """
, ratio AS (
  SELECT g.ord, sum(ST_Length(e.geom::geography)) / 1000 AS mkm
  FROM good g JOIN edges e ON e.id = g.eid GROUP BY g.ord
), best AS (
  SELECT DISTINCT ON (eid) eid, ord, frac FROM good ORDER BY eid, frac DESC, ord
)
SELECT e.id, e.highway, e."scoreTipo", e."lengthM", e.comuna, b.frac,
       t.p, t.ord AS tramo_id, r.mkm, ST_AsGeoJSON(e.geom)::json AS geom,
       tc.type AS reported_type
FROM best b
JOIN edges e ON e.id = b.eid
JOIN t ON t.ord = b.ord
JOIN ratio r ON r.ord = b.ord
LEFT JOIN LATERAL (
  SELECT type FROM tramos_calidad WHERE "edgeId" = e.id
  ORDER BY created_at DESC LIMIT 1
) tc ON true
"""

OSM_ONLY_SQL = MATCH_CTES + """
SELECT e.id, e.highway, e."scoreTipo", e."lengthM", e.comuna,
       ST_AsGeoJSON(e.geom)::json AS geom, tc.type AS reported_type
FROM edges e
LEFT JOIN LATERAL (
  SELECT type FROM tramos_calidad WHERE "edgeId" = e.id
  ORDER BY created_at DESC LIMIT 1
) tc ON true
WHERE e.highway = 'cycleway' AND e.id NOT IN (SELECT eid FROM good)
"""


def classify(highway, emplaza, ratio):
    """Devuelve (categoria, sugerencia_type, prioridad)."""
    if highway == "cycleway":
        return "ya_ciclovia_osm", None, 0
    if ratio is not None and ratio > 1.5:
        return "ambiguo_calzadas_paralelas", None, 3
    if emplaza in SEPARATED:
        return "candidata_separada", "protected", 1
    if emplaza == "calzada":
        return "candidata_calzada", None, 2
    return "candidata_sin_emplazamiento", None, 3


def build_queue(official, matched):
    """Anota cada tramo oficial con cuánto de él ya es ciclovía en OSM."""
    agg = {}
    for row in matched:
        a = agg.setdefault(row["tramo_id"], {"n": 0, "km": 0.0, "cyc_km": 0.0})
        a["n"] += 1
        a["km"] += row["lengthM"] / 1000
        if row["highway"] == "cycleway":
            a["cyc_km"] += row["lengthM"] / 1000
    queue = []
    for i, feat in enumerate(official, start=1):
        p = feat["properties"]
        km = p.get("KM") or 0
        a = agg.get(i, {"n": 0, "km": 0.0, "cyc_km": 0.0})
        cover = min(a["cyc_km"] / km, 1.0) if km else 0.0
        estado = ("cubierto_en_osm" if cover >= 0.7
                  else "parcial" if cover >= 0.2 else "sin_ciclovia_osm")
        separated = p.get("EMPLAZA_TEX") in SEPARATED
        if estado == "cubierto_en_osm":
            prio = 0
        elif separated:
            prio = 1  # fuera de la calzada: casi seguro protegida, confirmar
        elif p.get("EMPLAZA_TEX") == "calzada":
            prio = 2  # pintada o segregada: hay que verla en terreno
        else:
            prio = 3
        queue.append({
            "type": "Feature",
            "geometry": feat["geometry"],
            "properties": {
                "tramo_id": i,
                "eje": p.get("EJE_VIA"),
                "comuna": p.get("COMUNA"),
                "km_oficial": km,
                "tipo": p.get("TIPO"),
                "emplazamiento": p.get("EMPLAZA_TEX"),
                "sentido": p.get("CARAC_FUNC"),
                "anio": p.get("YEAR_EJECUCION"),
                "fuente": p.get("FUENTE_ACTUALIZA"),
                "aristas_emparejadas": a["n"],
                "km_aristas": round(a["km"], 2),
                "km_cycleway_osm": round(a["cyc_km"], 2),
                "cobertura_osm_pct": round(cover * 100),
                "estado": estado,
                "prioridad": prio,
                "type_sugerido": "protected" if prio == 1 else None,
            },
        })
    return queue


def edge_feature(row, category, suggested, priority, extra):
    props = {
        "edge_id": row["id"],
        "highway": row["highway"],
        "score_actual": row["scoreTipo"],
        "largo_m": round(row["lengthM"], 1),
        "comuna": row["comuna"],
        "categoria": category,
        "prioridad": priority,
        "type_sugerido": suggested,
        "ya_reportada": row["reported_type"],
    }
    props.update(extra)
    return {"type": "Feature", "geometry": row["geom"], "properties": props}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--buffer", type=float, default=12, help="metros (def. 12)")
    ap.add_argument("--overlap", type=float, default=0.8,
                    help="fracción mínima de la arista dentro del buffer (def. 0.8)")
    ap.add_argument("--stages", nargs="+", default=["existentes"])
    args = ap.parse_args()

    official = fetch_official(args.stages)
    print(f"Tramos oficiales descargados: {len(official)} ({', '.join(args.stages)})")

    params = {"feats": json.dumps(official), "buf": args.buffer, "overlap": args.overlap}
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    conn.set_session(readonly=True)  # garantía: este script no escribe
    cols = lambda cur: [d[0] for d in cur.description]
    with conn, conn.cursor() as cur:
        cur.execute(MATCHED_SQL, params)
        matched = [dict(zip(cols(cur), r)) for r in cur.fetchall()]
        cur.execute(OSM_ONLY_SQL, params)
        osm_only = [dict(zip(cols(cur), r)) for r in cur.fetchall()]
    conn.close()

    features, summary = [], {}
    for row in matched:
        p = row["p"]
        km = p.get("KM") or 0
        ratio = row["mkm"] / km if km else None
        cat, suggested, prio = classify(row["highway"], p.get("EMPLAZA_TEX"), ratio)
        extra = {
            "tramo_id": row["tramo_id"],
            "tramo_eje": p.get("EJE_VIA"),
            "tramo_tipo": p.get("TIPO"),
            "tramo_emplaza": p.get("EMPLAZA_TEX"),
            "tramo_sentido": p.get("CARAC_FUNC"),
            "tramo_anio": p.get("YEAR_EJECUCION"),
            "tramo_fuente": p.get("FUENTE_ACTUALIZA"),
            "solape_pct": round(row["frac"] * 100),
            "tramo_ratio": round(ratio, 2) if ratio is not None else None,
        }
        features.append(edge_feature(row, cat, suggested, prio, extra))
        s = summary.setdefault(cat, [0, 0.0])
        s[0] += 1
        s[1] += row["lengthM"] / 1000
    for row in osm_only:
        features.append(edge_feature(row, "osm_cycleway_sin_oficial", None, 0, {}))
        s = summary.setdefault("osm_cycleway_sin_oficial", [0, 0.0])
        s[0] += 1
        s[1] += row["lengthM"] / 1000

    queue = build_queue(official, matched)

    OUT_DIR.mkdir(exist_ok=True)
    out_edges = OUT_DIR / "candidatas_aristas.geojson"
    out_official = OUT_DIR / "cola_verificacion_tramos.geojson"
    out_edges.write_text(json.dumps({"type": "FeatureCollection", "features": features}),
                         encoding="utf-8")
    out_official.write_text(json.dumps({"type": "FeatureCollection", "features": queue}),
                            encoding="utf-8")

    print(f"\nCruce: buffer {args.buffer} m, solape >= {args.overlap:.0%}")
    for cat, (n, km) in sorted(summary.items(), key=lambda kv: kv[0]):
        print(f"  {cat:32s} {n:5d} aristas {km:7.1f} km")
    print(f"\nGenerado {out_edges} ({len(features)} aristas)")
    print(f"Generado {out_official} ({len(queue)} tramos)")
    print("\nCola de verificación por tramo (estado x prioridad):")
    tally = {}
    for f in queue:
        p = f["properties"]
        k = (p["prioridad"], p["estado"])
        n, km = tally.get(k, (0, 0.0))
        tally[k] = (n + 1, km + (p["km_oficial"] or 0))
    for (prio, estado), (n, km) in sorted(tally.items()):
        print(f"  prioridad {prio}  {estado:20s} {n:4d} tramos {km:7.1f} km")


if __name__ == "__main__":
    main()
