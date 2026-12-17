#!/usr/bin/env python3
"""Generate app/src/main/assets/www/data/shore-<lake>.js for the non-Erie waters.

Shoreline: the outer ring of the lake's OpenStreetMap water polygon (fetched
through Nominatim with polygon_geojson), Douglas-Peucker simplified.
Islands: the polygon's inner rings above a size threshold, simplified more
finely, named from OSM place=island/islet features (Overpass) when one lies
inside. (c) OpenStreetMap contributors, ODbL 1.0.

Usage: python3 tools/gen-shores.py [cache_dir]   (needs shapely, network)
"""
import json, math, os, sys, time, urllib.parse, urllib.request
from shapely.geometry import shape, Polygon, Point
from shapely import transform as stransform
import numpy as np

UA = "CMG-shore-generator/1.0 (+https://github.com/jimgrok-maker/cmg)"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "app", "src", "main", "assets", "www", "data")
CACHE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, ".shore-cache")

# id: (Nominatim query, OSM id, ring tolerance deg, island tolerance deg, min island km2, decimals)
LAKES = {
    "ontario":    ("Lake Ontario", 1206310, 0.0008, 0.0003, 0.02, 4),
    "huron":      ("Lake Huron", 1205151, 0.0008, 0.0003, 0.1, 4),
    "michigan":   ("Lake Michigan", 1205149, 0.0008, 0.0003, 0.02, 4),
    "superior":   ("Lake Superior", 4039486, 0.0008, 0.0003, 0.1, 4),
    "chesapeake": ("Chesapeake Bay", 11884052, 0.0008, 0.0003, 0.02, 4),
    "mosquito":   ("Mosquito Creek Lake, Ohio", 4055548, 0.0001, 0.00005, 0.005, 5),
    "buckeye":    ("Buckeye Lake, Ohio", 105967, 0.0001, 0.00005, 0.005, 5),
    "alum":       ("Alum Creek Lake, Ohio", 286904, 0.0001, 0.00005, 0.005, 5),
    "grand":      ("Grand Lake St. Marys", 2552396, 0.0001, 0.00005, 0.005, 5),
    "indian":     ("Indian Lake, Logan County", 345900, 0.0001, 0.00005, 0.005, 5),
    "guilford":   ("Guilford Lake, Ohio", 196077627, 0.0001, 0.00005, 0.005, 5),
}

def get(url, path):
    if os.path.exists(path):
        return json.load(open(path))
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=300) as r:
        data = json.load(r)
    json.dump(data, open(path, "w"))
    time.sleep(1.5)
    return data

def km2(poly, lat0):
    k = math.cos(math.radians(lat0))
    return stransform(poly, lambda c: c * np.array([111.32 * k, 110.57])).area

def ring_out(coords, dec):
    out, last = [], None
    for x, y in coords:
        p = [round(x, dec), round(y, dec)]
        if p != last:
            out.append(p)
        last = p
    if out[0] != out[-1]:
        out.append(out[0])
    return out

def main():
    os.makedirs(CACHE, exist_ok=True)
    summary = {}
    for lid, (q, osm_id, tol, itol, min_km2, dec) in LAKES.items():
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
            {"format": "json", "polygon_geojson": 1, "limit": 5, "countrycodes": "us,ca", "q": q})
        res = get(url, os.path.join(CACHE, lid + ".json"))
        hit = [x for x in res if int(x["osm_id"]) == osm_id][0]
        g = shape(hit["geojson"])
        parts = [g] if g.geom_type == "Polygon" else list(g.geoms)
        lat0 = parts[0].centroid.y
        main = max(parts, key=lambda p: km2(p, lat0))
        outer = Polygon(main.exterior).simplify(tol, preserve_topology=True)
        holes = []
        for h in main.interiors:
            hp = Polygon(h)
            a = km2(hp, lat0)
            if a < min_km2:
                continue
            s = hp.simplify(itol, preserve_topology=True)
            if s.is_empty or len(s.exterior.coords) < 4:
                continue
            holes.append((a, hp, s))
        holes.sort(key=lambda t: -t[0])
        # Island names from OSM place=island/islet features inside each hole.
        minx, miny, maxx, maxy = main.bounds
        oq = ('[out:json][timeout:180];(node["place"~"^(island|islet)$"]["name"]({s},{w},{n},{e});'
              'way["place"~"^(island|islet)$"]["name"]({s},{w},{n},{e});'
              'relation["place"~"^(island|islet)$"]["name"]({s},{w},{n},{e}););out center;').format(
                  s=miny, w=minx, n=maxy, e=maxx)
        names = {}
        for host in ("https://overpass.kumi.systems", "https://overpass-api.de", "https://overpass.kumi.systems"):
            try:
                names = get(host + "/api/interpreter?" + urllib.parse.urlencode({"data": oq}),
                            os.path.join(CACHE, lid + "-names.json"))
                break
            except Exception as e:  # names are cosmetic; fall back to "Island"
                print("  overpass", host, "failed:", e, file=sys.stderr)
                time.sleep(20)
        named = []
        for el in names.get("elements", []):
            c = el.get("center") or ({"lat": el.get("lat"), "lon": el.get("lon")} if "lat" in el else None)
            if c:
                named.append((Point(c["lon"], c["lat"]), el["tags"]["name"]))
        islands, used = [], {}
        for i, (a, hp, s) in enumerate(holes):
            name = next((n for p, n in named if hp.contains(p)), None) or "Island"
            base = "".join(ch.lower() if ch.isalnum() else "-" for ch in name).strip("-") or "island"
            used[base] = used.get(base, 0) + 1
            iid = lid + "-" + base + ("" if used[base] == 1 else "-" + str(used[base]))
            islands.append({"id": iid, "name": name, "ring": ring_out(s.exterior.coords, dec)})
        ring = ring_out(outer.exterior.coords, dec)
        m_ring = round(tol * 111000, -1)
        m_isl = round(itol * 111000)
        head = ("// {q}: shoreline = outer ring of OpenStreetMap {t} {i} (via Nominatim), simplified ~{mr:.0f} m\n"
                "// (Douglas-Peucker {tol} deg); islands = its inner rings over {mk} km2, simplified ~{mi} m.\n"
                "// (c) OpenStreetMap contributors, ODbL 1.0. Generated by tools/gen-shores.py; do not hand-edit.\n").format(
                    q=q.split(",")[0], t=hit.get("osm_type"), i=osm_id, mr=m_ring, tol=tol, mk=min_km2, mi=m_isl)
        body = ("(function () {\n"
                "  var lake = (window.CMG_LAKES || []).filter(function (l) { return l.id === %s; })[0];\n"
                "  if (!lake) return;\n"
                "  lake.ring = %s;\n"
                "  lake.islands = [\n%s\n  ];\n"
                "})();\n") % (json.dumps(lid), json.dumps(ring, separators=(",", ":")),
                              ",\n".join("    " + json.dumps(x, separators=(",", ":")) for x in islands))
        path = os.path.join(OUT, "shore-%s.js" % lid)
        open(path, "w").write(head + body)
        summary[lid] = {"ring": len(ring), "islands": len(islands), "named": sum(x["name"] != "Island" for x in islands),
                        "bytes": os.path.getsize(path)}
        print(lid, summary[lid], flush=True)

if __name__ == "__main__":
    main()
