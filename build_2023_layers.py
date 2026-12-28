"""Build the app's static 2023 cotton layers from the province-wide cluster map.

Inputs (data_sources/):
  cotton_area_agreement_by_district_2023.csv   mapped (cluster 13) and official areas
  sample_fields_2023.geojson                   output of gee/02_sample_fields_2023.js

Writes docs/data/{sindh_district_stats.json, sindh_districts.geojson,
field_points.json, fields/*.geojson}. Only 2023 carries a cotton area: no other
season has been mapped, so other years hold nulls instead of estimates.
"""
import csv, glob, json, os, re

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC, OUT = os.path.join(ROOT, "data_sources"), os.path.join(ROOT, "docs", "data")
CSV_NAME = {"Shaheed Benazirabad": "Nawabshah (Shaheed Benazirabad)", "Umerkot": "Umer Kot"}
NOTES = {
    "Hyderabad": "Sum of Hyderabad, Matiari, Tando Allahyar and Tando Muhammad Khan",
    "Dadu": "Sum of Dadu and Jamshoro",
    "Jacobabad": "Sum of Jacobabad and Kashmore",
    "Larkana": "Sum of Larkana and Kambar Shahdadkot",
}


def slug(name):
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def dump(obj, *path, **kw):
    with open(os.path.join(OUT, *path), "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, **kw)


def centroid(ring):
    a = cx = cy = 0.0
    x0, y0 = ring[0]
    pts = [(x - x0, y - y0) for x, y in ring]
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        c = x1 * y2 - x2 * y1
        a, cx, cy = a + c, cx + (x1 + x2) * c, cy + (y1 + y2) * c
    return round(y0 + cy / (3 * a), 5), round(x0 + cx / (3 * a), 5)


def main():
    with open(os.path.join(SRC, "cotton_area_agreement_by_district_2023.csv")) as f:
        area = {r["district_GAUL2015"]: r for r in csv.DictReader(f)}
    with open(os.path.join(OUT, "sindh_districts.geojson"), encoding="utf-8") as f:
        districts = json.load(f)
    with open(os.path.join(SRC, "sample_fields_2023.geojson"), encoding="utf-8") as f:
        samples = json.load(f)["features"]

    gaul = {d["properties"]["ADM2_NAME"]: d["properties"]["district_name"] for d in districts["features"]}
    by_district = {}
    for s in samples:
        by_district.setdefault(gaul[s["properties"]["ADM2_NAME"]], []).append(s)

    for old in glob.glob(os.path.join(OUT, "fields", "*.geojson")):
        os.remove(old)

    stats, points, fid = {}, [], 0
    for d in districts["features"]:
        p = d["properties"]
        name = p["district_name"]
        karachi = "Karachi" in name
        row = None if karachi else area[CSV_NAME.get(name, name)]
        crop = p["total_agri_area_ha"]
        # The four Karachi units and Malir hold no mapped cotton (total 0.0 ha at this precision).
        cotton = 0.0 if karachi else round(float(row["mapped_c13_kha"]) * 1000)
        official = None if karachi else round(float(row["official_kha"]) * 1000)
        pct = round(100 * cotton / crop, 1) if crop else 0.0

        features = []
        for s in by_district.get(name, []):
            ring = s["geometry"]["coordinates"][0]
            lat, lon = centroid(ring)
            features.append({"type": "Feature", "id": fid, "geometry": s["geometry"], "properties": {
                "id": fid, "district": name, "area_ha": round(s["properties"]["area_ha"], 1),
                "centroid_lat": lat, "centroid_lon": lon}})
            points.append({"id": fid, "district": name, "lat": lat, "lon": lon})
            fid += 1
        if features:
            dump({"type": "FeatureCollection", "features": features}, "fields", slug(name) + ".geojson",
                 separators=(",", ":"))

        stats[name] = {
            "district_name": name, "province": "Sindh", "total_agri_area_ha": crop, "mapped_year": 2023,
            "sample_fields": len(features),
            "official_2023_24": {
                "area_ha": official,
                "note": "Official area for all Karachi districts together: 740 ha" if karachi else NOTES.get(name),
            },
            "years": [{
                "year": y,
                "cotton_area_ha": cotton if y == 2023 else None,
                "cotton_pct": pct if y == 2023 else None,
                "status": "mapped" if y == 2023 else "not_mapped",
            } for y in range(2018, 2027)],
        }
        for k in [k for k in p if k.startswith("cotton_")]:
            del p[k]
        p["cotton_area_ha_2023"], p["cotton_pct_2023"] = cotton, pct

    dump(stats, "sindh_district_stats.json", indent=1)
    dump(districts, "sindh_districts.geojson", separators=(",", ":"))
    dump(points, "field_points.json", separators=(",", ":"))
    print(len(points), "sample fields;", sum(s["years"][5]["cotton_area_ha"] for s in stats.values()), "ha mapped")


if __name__ == "__main__":
    main()
