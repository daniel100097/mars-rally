"""IAU/USGS Gazetteer of Planetary Nomenclature (public domain) -> public/data/places.json
Usage: python3 -I tools/bake-places.py path/to/MARS_nomenclature_center_pts.dbf
Download: https://asc-planetarynames-data.s3.us-west-2.amazonaws.com/MARS_nomenclature_center_pts.zip"""
import json, os, struct, sys

raw = open(sys.argv[1], 'rb').read()
n, head, size = struct.unpack('<IHH', raw[4:12])
fields, o = [], 32
while raw[o] != 0x0D:
    fields.append((raw[o:o + 11].split(b'\0')[0].decode(), raw[o + 16])); o += 32
rows = []
for i in range(n):
    r, p, d = raw[head + i * size:head + (i + 1) * size], 1, {}
    for name, ln in fields:
        d[name] = r[p:p + ln].decode('utf-8', 'replace').strip(); p += ln
    rows.append(d)
if '-v' in sys.argv: print([f[0] for f in fields], rows[0])
out = []
for d in rows:
    lon = float(d['center_lon']); lon = (lon + 180) % 360 - 180
    out.append([d['name'], d['type'].split(',')[0], round(float(d['center_lat']), 3), round(lon, 3), round(float(d['diameter'] or 0), 1)])
out.sort(key=lambda r: -r[4])
path = os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), '../public/data/places.json')
json.dump(out, open(path, 'w'), ensure_ascii=False, separators=(',', ':'))
print(len(out), 'places', os.path.getsize(path) // 1024, 'KB', out[:2])
