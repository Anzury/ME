#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["shapely>=2.0"]
# ///
"""Construit la scène 3D de l'en-tête : une instance CVRP de Lorient, sa solution et la ville autour.

    uv run tools/build_scene.py --mamut-root ~/code/MAMUT-routing

L'instance est générée et résolue avec MAMUT-routing-tools (son générateur d'instance, puis
`mamut-tools solve`), et les tournées suivent les rues grâce à son moteur de graphe routier. La ville
vient de deux sources ouvertes : les bâtiments et leurs hauteurs de la BD TOPO de l'IGN, le trait de
côte, l'eau, les espaces verts, les arbres, les rues et les voies ferrées d'OpenStreetMap.

La carte occupe toute la largeur de la page : la ville est donc reprise bien au-delà de la solution,
sur un disque assez grand pour que la vue d'ensemble n'en montre jamais le bord (voir DATA_RADIUS).

Le résultat tient en deux fichiers, à committer :

    static/scene/lorient.json   l'instance, les clients, les tournées et le dessin de repli
    static/scene/lorient.bin    la géométrie (bâtiments, eau, rues, arbres, tracé des tournées), compressée

Ce script ne sert qu'à régénérer la scène : le site lui-même se construit sans lui (voir build.py).
Les téléchargements sont gardés dans .cache/scene/, un fichier par emprise ; supprimer ce dossier
force à tout reprendre.
"""

import argparse
import json
import math
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import zlib
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "static" / "scene"
CACHE = ROOT / ".cache" / "scene"

# L'instance : ces paramètres sont ceux du générateur de MAMUT-routing-tools et de `mamut-tools solve`.
INSTANCE = {
    "city": "Lorient",
    "n": 100,
    "method": "poi_categories",  # clients placés sur de vrais commerces et écoles d'OpenStreetMap
    "seed": 56,
    "avg_route_size": 3,
    "depot_mode": "center",
    # Faux : un client se rattache au point de rue le plus proche de lui, et non au carrefour le plus
    # proche. Les tournées s'arrêtent alors devant chaque client (l'option « only intersections » de
    # l'interface de MAMUT-routing-tools, décochée).
    "only_intersections": False,
    "metric": "fastest",  # coût d'un arc : le temps de trajet, en secondes
    "solver_seed": 1,
    "time_limit_s": 30,
}

# L'emprise des données téléchargées : Lorient et les communes voisines, près de neuf kilomètres
# autour du centre de la ville. La scène elle-même est un disque découpé dans cette emprise (voir
# scene_disc) : il y tient tant que le centre de la solution reste à un kilomètre de celui de la ville.
SCENE = {"south": 47.676, "west": -3.496, "north": 47.835, "east": -3.261}
# Rayon du disque de ville, en mètres, autour du centre de la solution. static/map.js empêche la
# caméra de voir au-delà : ce rayon fixe donc aussi jusqu'où la vue peut reculer. À 7,5 km, un écran
# large voit la solution entière en vue d'ensemble.
DATA_RADIUS = 7500
# Au-delà de ce rayon, la ville ne se voit le plus souvent que de loin : ses bâtiments sont simplifiés
# et placés sur une grille d'un mètre, les plus petits et les dessertes sont omis.
DETAIL_RADIUS = 3300
UNIT = 0.5  # pas de la grille sur laquelle les coordonnées sont arrondies, en mètres
# Les limites de vitesse d'une tournée se lisent sur le graphe routier : son tracé y est comparé tous
# les SAMPLE mètres, et un tronçon de rue ne compte que s'il passe à moins de ROAD_REACH mètres.
SAMPLE = 10
ROAD_REACH = 8
# Les arbres de la partie de la ville vue de près. Un bois en reçoit un tous les TREE_WOOD_STEP
# mètres ; un parc, un jardin ou un cimetière, un tous les TREE_PARK_STEP mètres, une maille sur deux
# restant vide ; un alignement d'arbres, un tous les TREE_ROW_STEP mètres.
TREE_WOOD_STEP = 10
TREE_PARK_STEP = 24
TREE_ROW_STEP = 9
# La part de résineux d'un bois, d'après son feuillage dans OpenStreetMap (None : non renseigné).
CONIFERS = {"needleleaved": 0.9, "mixed": 0.4, "broadleaved": 0.03, None: 0.15}
# Un arbre semé reste à cette distance, en mètres, des grands axes, des rues et des dessertes.
ROAD_CLEARANCE = {0: 9, 1: 6, 2: 3.5}
# Les caisses livrées à un client s'empilent sur le toit de son bâtiment : celui où il se trouve, ou
# le plus proche à moins de PILE_REACH mètres. Le tas se tient à PILE_MARGIN mètres au moins du bord
# du toit, si le toit est assez grand. Sans bâtiment, il est posé au sol, là où est le client.
PILE_REACH = 6
PILE_MARGIN = 3
# Le dépôt est un modèle (tools/build_depot.py) posé sur un terrain, au bord d'une rue que prennent
# les tournées en le quittant. DEPOT_LOT : la profondeur du terrain, puis sa largeur le long de la
# rue, en mètres. Le modèle, que static/map.js agrandit comme les camions vus de près (deux fois), doit
# y tenir. DEPOT_SETBACK : la distance de l'axe de la rue au terrain. DEPOT_CLEARANCE : la marge,
# autour du terrain, où les bâtiments et les arbres sont retirés.
DEPOT_LOT = (36, 44)
DEPOT_SETBACK = 6
DEPOT_CLEARANCE = 1.5
EARTH_RADIUS = 6371008.8
LON0 = (SCENE["west"] + SCENE["east"]) / 2
LAT0 = (SCENE["south"] + SCENE["north"]) / 2
KX = math.radians(1) * EARTH_RADIUS * math.cos(math.radians(LAT0))
KY = math.radians(1) * EARTH_RADIUS

# Les programmes lancés par ce script échangent leurs textes en UTF-8, quel que soit le système.
UTF8 = {**os.environ, "PYTHONUTF8": "1"}
USER_AGENT = "scene-builder/1.0"
OVERPASS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
BBOX = f"{SCENE['south']},{SCENE['west']},{SCENE['north']},{SCENE['east']}"
QUERY_BASE = f"""[out:json][timeout:180][bbox:{BBOX}];
(
  way["natural"="coastline"];
  way["natural"~"^(water|wood|scrub)$"];
  relation["natural"~"^(water|wood)$"];
  way["waterway"~"^(riverbank|dock)$"];
  relation["waterway"~"^(riverbank|dock)$"];
  way["leisure"~"^(park|garden|pitch|golf_course)$"];
  relation["leisure"~"^(park|garden)$"];
  way["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|basin)$"];
  relation["landuse"~"^(forest|grass|meadow|basin)$"];
  way["man_made"~"^(pier|breakwater|groyne)$"];
  way["railway"="rail"];
);
out geom qt;
"""
ROAD_CLASSES = {
    # 0 : grands axes, 1 : rues, 2 : dessertes et voies piétonnes
    **dict.fromkeys(("motorway", "trunk", "primary", "secondary"), 0),
    **dict.fromkeys(("motorway_link", "trunk_link", "primary_link", "secondary_link"), 0),
    **dict.fromkeys(("tertiary", "tertiary_link", "unclassified", "residential", "living_street"), 1),
    **dict.fromkeys(("service", "pedestrian"), 2),
}
QUERY_ROADS = f"""[out:json][timeout:180][bbox:{BBOX}];
way["highway"~"^({"|".join(ROAD_CLASSES)})$"];
out geom qt;
"""
QUERY_TREES = f"""[out:json][timeout:180][bbox:{BBOX}];
(
  node["natural"="tree"];
  way["natural"="tree_row"];
);
out geom qt;
"""
BDTOPO = "https://data.geopf.fr/wfs/ows"


# ── Étape 1 : l'instance et sa solution (exécutée par le Python de MAMUT-routing) ────────────


def road_segments(graph):
    """Les tronçons d'un graphe routier détaillé, où chaque arête est un segment de rue.

    Renvoie leurs deux bouts, en mètres dans le repère du graphe, la limite de vitesse de chacun en
    km/h, la fonction qui place un point (longitude, latitude) dans ce repère, et la limite retenue
    faute de mieux. La limite d'un tronçon est celle que MAMUT-routing-tools donne à sa classe de
    route : c'est avec elle que la métrique « fastest » calcule les temps de trajet de l'instance.
    """
    import numpy as np
    from mamut_routing_tools.geo import LLA, enu_from_lla
    from mamut_routing_tools.roadgraph.build import SPEED_ROADS_URBAN
    from mamut_routing_tools.roadgraph.classes import ROAD_CLASSES

    def place(lon, lat):
        enu = enu_from_lla(LLA(lat, lon), graph.ref_lla)
        return (enu.east, enu.north)

    return {
        "tails": np.array([graph.node_enu[tail][:2] for tail, _ in graph.edges], dtype=float),
        "heads": np.array([graph.node_enu[head][:2] for _, head in graph.edges], dtype=float),
        "limits": np.array([SPEED_ROADS_URBAN[road_class] for road_class in graph.edge_class], dtype=float),
        "place": place,
        "default": SPEED_ROADS_URBAN[ROAD_CLASSES["residential"]],
    }


def arc_limits(roads, arc):
    """Les limites de vitesse le long d'un arc, et sa longueur en mètres.

    L'arc est comparé au graphe tous les SAMPLE mètres : chaque point prend la limite du tronçon le
    plus proche parmi ceux qui vont dans le même sens que lui, ce qui écarte les rues que l'arc ne
    fait que croiser. Le résultat liste les changements de limite : des couples (distance depuis le
    début de l'arc en mètres, limite en km/h), le premier à la distance 0.
    """
    import numpy as np

    points = np.array([roads["place"](lon, lat) for lon, lat in arc], dtype=float)
    # Seuls les tronçons voisins de l'arc sont comparés.
    low, high = points.min(axis=0) - 30, points.max(axis=0) + 30
    tails, heads = roads["tails"], roads["heads"]
    near = (np.maximum(tails, heads) >= low).all(axis=1) & (np.minimum(tails, heads) <= high).all(axis=1)
    tails, deltas, limits = tails[near], (heads - tails)[near], roads["limits"][near]
    lengths = np.maximum(np.hypot(deltas[:, 0], deltas[:, 1]), 1e-9)

    samples, done = [], 0.0  # la distance de chaque point comparé, et sa limite (None s'il est loin de tout)
    for a, b in zip(points, points[1:]):
        step = b - a
        length = float(np.hypot(step[0], step[1]))
        count = max(1, round(length / SAMPLE)) if length and len(limits) else 0
        for index in range(count):
            point = a + step * (index + 0.5) / count
            along = np.clip(((point - tails) * deltas).sum(axis=1) / lengths**2, 0, 1)
            offsets = tails + along[:, None] * deltas - point
            gaps = np.hypot(offsets[:, 0], offsets[:, 1])
            gaps[np.abs(deltas @ step) < 0.8 * lengths * length] = np.inf  # tronçons d'un autre sens
            best = int(np.argmin(gaps))
            samples.append((done + length * index / count, limits[best] if gaps[best] <= ROAD_REACH else None))
        done += length

    # Un point loin de tout tronçon garde la limite du point qui le précède.
    known = [limit for _, limit in samples if limit is not None]
    current = known[0] if known else roads["default"]
    changes = [[0, int(current)]]
    for distance, limit in samples:
        current = current if limit is None else limit
        if changes[-1][1] != int(current):
            changes.append([round(distance, 1), int(current)])
    return changes, done


def stage_instance(mamut_root, out_path, resolve):
    """Génère l'instance, la résout et trace chaque arc de la solution sur le graphe routier."""
    from mamut_routing_tools.generation.single import GenerationRequest, generate_single_instance
    from mamut_routing_tools.geometry.materialize import (
        candidate_route_segment,
        graph_node_maps,
        node_coordinates_map,
    )
    from mamut_routing_tools.roadgraph.build import load_road_graph, road_graph_candidates
    from mamut_routing_tools.workspace import instances_dir, resolve_workspace

    # `mamut-tools` est à côté de Python dans l'environnement ; sous Windows, il porte une extension.
    tools = next(
        path
        for path in (Path(sys.executable).with_name(name) for name in ("mamut-tools", "mamut-tools.exe"))
        if path.exists()
    )
    osm_path = mamut_root / "osmdata" / f"{INSTANCE['city']}.osm"
    workspace = CACHE / "workspace"

    def run(*command):
        result = subprocess.run(
            [str(part) for part in command], capture_output=True, text=True, encoding="utf-8", env=UTF8
        )
        if result.returncode != 0:
            sys.exit(f"{' '.join(str(part) for part in command)}\n{result.stderr}")
        return result.stdout

    # L'instance est générée par la fonction que lance `mamut-tools generate single`, appelée ici
    # directement : la ligne de commande ne propose pas l'option `only_intersections`. Comme elle,
    # une instance de même nom mais de contenu différent reçoit un autre nom, donc une autre solution.
    generated = generate_single_instance(
        GenerationRequest(
            city=INSTANCE["city"],
            osm_path=osm_path,
            method=INSTANCE["method"],
            n_customers=INSTANCE["n"],
            seed=INSTANCE["seed"],
            avg_route_size=INSTANCE["avg_route_size"],
            depot_mode=INSTANCE["depot_mode"],
            only_intersections=INSTANCE["only_intersections"],
        ),
        instances_dir(resolve_workspace(workspace)),
        on_existing="rename",
    )
    folder = Path(generated["folder"])
    meta = json.loads((folder / generated["files"]["meta"]).read_text(encoding="utf-8"))
    metric = INSTANCE["metric"]
    instance_path = folder / generated["files"]["vrp_json"][metric]
    instance = json.loads(instance_path.read_text(encoding="utf-8"))

    # La solution est gardée : un solveur limité en temps ne redonne pas forcément la même.
    solution_path = CACHE / f"{generated['base_name']}.{metric}.solution.json"
    if resolve or not solution_path.exists():
        solution_path.write_text(
            run(
                tools, "solve", instance_path,
                "--time-limit-s", INSTANCE["time_limit_s"], "--seed", INSTANCE["solver_seed"],
            ),
            encoding="utf-8",
        )  # fmt: skip
    solution = json.loads(solution_path.read_text(encoding="utf-8"))
    if not solution.get("ok") or solution.get("validation") != "valid":
        sys.exit(f"La solution n'a pas été validée par le vérificateur : {solution_path}")

    # Les tournées du solveur numérotent le dépôt 0 et les clients 1..n ; les métadonnées, elles,
    # numérotent les nœuds à partir de 1.
    ordered = sorted(meta["nodes"], key=lambda node: int(node["instance_node_id"]))
    lonlat = node_coordinates_map(meta)
    options = meta.get("map_options") or {}
    candidates = [
        (graph, *graph_node_maps(graph, lonlat))
        for graph in road_graph_candidates(
            osm_path,
            only_intersections=bool(options.get("only_intersections", True)),
            trim_to_connected=bool(options.get("trim_to_connected_graph", True)),
        )
    ]
    road_cache = (meta.get("road_cache") or {}).get(metric) or {}
    # Les limites de vitesse se lisent sur le graphe le plus détaillé, où aucune rue ne manque.
    roads = road_segments(load_road_graph(osm_path, only_intersections=False, trim_to_connected=False))

    def arc(a, b):
        """Le tracé de l'arc a -> b le long des rues, et s'il a fallu se rabattre sur une ligne droite."""
        cached = road_cache.get(f"{a['graph_vertex_id']}_{b['graph_vertex_id']}")
        if cached:
            return [[float(x), float(y)] for x, y in cached], False
        ida, idb = int(a["instance_node_id"]), int(b["instance_node_id"])
        segment = candidate_route_segment(candidates, ida, idb, lonlat[ida], lonlat[idb], metric)
        if segment is not None:
            return segment, False
        return [lonlat[ida], lonlat[idb]], True

    routes, straight = [], 0
    for stops in solution["routes"]:
        sequence = [ordered[0], *(ordered[stop] for stop in stops), ordered[0]]
        arcs, speeds = [], []
        for a, b in zip(sequence, sequence[1:]):
            line, fallback = arc(a, b)
            straight += fallback
            arcs.append(line)
            changes, length = arc_limits(roads, line)
            speeds.append({"length": length, "limits": changes})
        load = sum(int(ordered[stop]["demand"]) for stop in stops)
        routes.append({"stops": stops, "load": load, "arcs": arcs, "speeds": speeds})

    report = solution.get("metadata", {}).get("bks_metadata", {})
    payload = {
        "name": generated["base_name"],
        "tools": run(tools, "--version").split("(")[0].strip(),
        "solver": f"PyVRP {report.get('solver_version', '')}".strip(),
        "cost": solution["cost"],
        "capacity": int(instance["vehicle_capacity"]),
        "straight_arcs": straight,
        "nodes": [
            {
                "lon": float(node["poi_lon"]),
                "lat": float(node["poi_lat"]),
                "demand": int(node["demand"]),
                "category": node.get("poi_category") or "",
                "name": node.get("poi_name") or "",
            }
            for node in ordered
        ],
        "routes": routes,
    }
    out_path.write_text(json.dumps(payload), encoding="utf-8")


# ── Étape 2 : la ville ───────────────────────────────────────────────────────────────────


def cached(name, fetch):
    """Renvoie le JSON du fichier de cache `name`, après l'avoir téléchargé s'il manque.

    Le nom du fichier porte l'emprise : changer SCENE déclenche un nouveau téléchargement.
    """
    path = CACHE / f"{name}@{BBOX}.json"
    if not path.exists():
        print(f"Téléchargement de {path.name}…", file=sys.stderr)
        path.write_text(json.dumps(fetch()), encoding="utf-8")
    return json.loads(path.read_text(encoding="utf-8"))


def fetch_overpass(query):
    """Interroge Overpass, en changeant de serveur et en patientant quand ils sont saturés."""
    for attempt in range(8):
        for url in OVERPASS:
            request = urllib.request.Request(
                url, data=query.encode(), headers={"User-Agent": USER_AGENT, "Content-Type": "text/plain; charset=utf-8"}
            )
            try:
                with urllib.request.urlopen(request, timeout=400) as response:
                    return json.load(response)
            except (OSError, ValueError) as error:
                print(f"  {url} : {error}", file=sys.stderr)
        time.sleep(10 * (attempt + 1))
    sys.exit("Aucun serveur Overpass n'a répondu.")


def fetch_bdtopo():
    """Télécharge les bâtiments de la BD TOPO (IGN) sur l'emprise, page par page."""
    features, start, page = [], 0, 5000
    while True:
        query = urllib.parse.urlencode(
            {
                "SERVICE": "WFS", "VERSION": "2.0.0", "REQUEST": "GetFeature",
                "TYPENAMES": "BDTOPO_V3:batiment", "OUTPUTFORMAT": "application/json",
                "SRSNAME": "EPSG:4326", "BBOX": f"{BBOX},urn:ogc:def:crs:EPSG::4326",
                "SORTBY": "cleabs", "COUNT": page, "STARTINDEX": start,
            }
        )  # fmt: skip
        request = urllib.request.Request(f"{BDTOPO}?{query}", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=180) as response:
            got = json.load(response)["features"]
        features += [
            {"properties": {key: f["properties"].get(key) for key in ("hauteur", "nombre_d_etages", "construction_legere")},
             "geometry": f["geometry"]}
            for f in got
        ]  # fmt: skip
        if len(got) < page:
            return {"features": features}
        start += page


def xy(lon, lat):
    """Longitude et latitude -> mètres dans un repère local centré sur la scène."""
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def lonlat(x, y):
    return (LON0 + x / KX, LAT0 + y / KY)


def way_points(element):
    return [xy(point["lon"], point["lat"]) for point in element.get("geometry", [])]


def osm_polygon(element):
    """Le polygone d'un chemin fermé ou d'une relation multipolygone d'OpenStreetMap (ou None)."""
    from shapely import make_valid
    from shapely.geometry import LineString, Polygon
    from shapely.ops import polygonize, unary_union

    if element["type"] == "way":
        points = way_points(element)
        if len(points) < 4 or points[0] != points[-1]:
            return None
        return make_valid(Polygon(points))
    rings = {"outer": [], "inner": []}
    for member in element.get("members", []):
        points = way_points(member)
        if member["type"] == "way" and len(points) >= 2:
            rings["inner" if member.get("role") == "inner" else "outer"].append(LineString(points))
    if not rings["outer"]:
        return None
    outer = unary_union(list(polygonize(unary_union(rings["outer"]))))
    if rings["inner"]:
        outer = outer.difference(unary_union(list(polygonize(unary_union(rings["inner"])))))
    return outer


def polygons_of(geometry):
    """Les polygones simples contenus dans une géométrie quelconque."""
    if geometry is None or geometry.is_empty:
        return []
    if geometry.geom_type == "Polygon":
        return [geometry]
    if geometry.geom_type in ("MultiPolygon", "GeometryCollection"):
        return [polygon for part in geometry.geoms for polygon in polygons_of(part)]
    return []


def lines_of(geometry):
    if geometry is None or geometry.is_empty:
        return []
    if geometry.geom_type == "LineString":
        return [geometry]
    if geometry.geom_type in ("MultiLineString", "GeometryCollection"):
        return [line for part in geometry.geoms for line in lines_of(part)]
    return []


def sea(coastlines, frame):
    """La mer à l'intérieur du cadre, à partir du trait de côte d'OpenStreetMap.

    Le trait de côte et le bord du cadre découpent le cadre en faces. OpenStreetMap trace la côte
    avec la terre à gauche et l'eau à droite : une face est de la mer quand elle se trouve à droite
    des segments de côte qui la bordent.
    """
    import numpy as np
    from shapely import contains_xy
    from shapely.geometry import LineString
    from shapely.ops import polygonize, unary_union

    if not coastlines:
        return []
    lines = [LineString(points) for points in coastlines]
    faces = polygonize(unary_union([unary_union(lines).intersection(frame), frame.boundary]))
    right, left = [], []
    for points in coastlines:
        for (ax, ay), (bx, by) in zip(points, points[1:]):
            length = math.hypot(bx - ax, by - ay)
            if length < 2:
                continue
            mx, my, nx, ny = (ax + bx) / 2, (ay + by) / 2, (by - ay) / length, -(bx - ax) / length
            right.append((mx + nx, my + ny))
            left.append((mx - nx, my - ny))
    right, left = np.array(right), np.array(left)
    return [
        face
        for face in faces
        if contains_xy(face, right[:, 0], right[:, 1]).sum() > contains_xy(face, left[:, 0], left[:, 1]).sum()
    ]


def grid(points, step=1):
    """Arrondit des points sur la grille (un pas sur `step`) et retire les doublons consécutifs."""
    out = []
    for x, y in points:
        point = (round(x / UNIT / step) * step, round(y / UNIT / step) * step)
        if not out or out[-1] != point:
            out.append(point)
    return out


def ring_parts(polygon, step=1):
    """Les anneaux d'un polygone (contour puis trous) sur la grille, sans leur point de fermeture."""
    parts = []
    for ring in (polygon.exterior, *polygon.interiors):
        points = grid(ring.coords, step)
        if len(points) > 1 and points[0] == points[-1]:
            points.pop()
        if len(points) >= 3:
            parts.append(points)
        elif not parts:
            return []  # contour dégénéré : le polygone entier est abandonné
    return parts


def polygon_layer(polygons, tolerance, min_area, attr=0, step=1):
    features = []
    for polygon in polygons:
        for simple in polygons_of(polygon.simplify(tolerance)):
            if simple.area >= min_area and (parts := ring_parts(simple, step)):
                features.append((attr, parts))
    return features


def line_layer(lines, tolerance, attr=0):
    features = []
    for line in lines:
        points = grid(line.simplify(tolerance).coords)
        if len(points) >= 2:
            features.append((attr, [points]))
    return features


def morton(feature):
    """Clé de tri qui range côte à côte les objets voisins : les écarts à encoder restent petits."""
    x, y = feature[1][0][0]
    x, y, key = x + 32768, y + 32768, 0
    for bit in range(16):
        key |= ((x >> bit) & 1) << (2 * bit) | ((y >> bit) & 1) << (2 * bit + 1)
    return key


def pack(layers):
    """Sérialise les couches : des entiers de longueur variable, chaque point codé par son écart au précédent.

    Format, pour chaque couche dans l'ordre : nombre d'objets, puis par objet un attribut (hauteur,
    classe de rue ou numéro de tournée), le nombre de parties (anneaux ou tronçons) et, par partie,
    son nombre de points suivi des écarts en x et en y. static/map.js lit ce format.
    """
    out = bytearray(b"LSC1")

    def uint(value):
        while value >= 0x80:
            out.append((value & 0x7F) | 0x80)
            value >>= 7
        out.append(value)

    def sint(value):
        uint(value * 2 if value >= 0 else -value * 2 - 1)

    for features in layers:
        uint(len(features))
        cx = cy = 0
        for attr, parts in features:
            uint(attr)
            uint(len(parts))
            for points in parts:
                uint(len(points))
                for x, y in points:
                    sint(x - cx)
                    sint(y - cy)
                    cx, cy = x, y
    return bytes(out)


def depot_site(instance, footprints, roads, water):
    """Choisit le terrain du dépôt : son contour, son centre et la direction de la rue vue du terrain,
    en degrés depuis l'est.

    Le terrain borde une des rues que prennent les tournées en quittant le dépôt, d'un côté ou de
    l'autre, le dépôt devant lui. Parmi ces emplacements, celui qui coûte le moins de bâtiments est
    retenu, de préférence sans couper d'autre rue ni toucher à l'eau, et à l'écart des clients.
    """
    from shapely.geometry import LineString, Point, Polygon
    from shapely.ops import unary_union

    nodes = instance["nodes"]
    depot = xy(nodes[0]["lon"], nodes[0]["lat"])
    customers = [Point(xy(node["lon"], node["lat"])) for node in nodes[1:]]
    depth, width = DEPOT_LOT
    around = Point(depot).buffer(depth + width)
    built = unary_union([polygon for polygon in footprints if polygon.intersects(around)])
    streets = unary_union([line for line in roads if line.intersects(around)])
    # Les directions des rues au départ du dépôt, sans doublon (à 20 degrés près).
    angles = []
    for route in instance["routes"]:
        for arc in (route["arcs"][0], route["arcs"][-1][::-1]):
            line = LineString([xy(lon, lat) for lon, lat in arc])
            if line.length < 20:
                continue
            (ax, ay), (bx, by) = line.interpolate(0).coords[0], line.interpolate(20).coords[0]
            angle = math.atan2(by - ay, bx - ax) % math.pi
            if all(abs(math.remainder(angle - other, math.pi)) > math.radians(20) for other in angles):
                angles.append(angle)
    best = None
    for angle in angles:
        ux, uy = math.cos(angle), math.sin(angle)
        for side in (1, -1):
            nx, ny = -uy * side, ux * side  # de la rue vers le fond du terrain
            # Le terrain glisse le long de la rue, tant que le dépôt reste devant lui.
            for shift in range(6 - width // 2, width // 2 - 5, 4):
                fx = depot[0] + ux * shift + nx * DEPOT_SETBACK
                fy = depot[1] + uy * shift + ny * DEPOT_SETBACK
                lot = Polygon(
                    (fx + ux * along * width / 2 + nx * back * depth, fy + uy * along * width / 2 + ny * back * depth)
                    for along, back in ((-1, 0), (1, 0), (1, 1), (-1, 1))
                )
                cost = lot.intersection(built).area + 2 * abs(shift)
                cost += 40 * lot.buffer(-1).intersection(streets).length + 20 * lot.intersection(water).area
                if any(lot.distance(customer) < 8 for customer in customers):
                    cost += 1e6
                if best is None or cost < best[0]:
                    centre = (fx + nx * depth / 2, fy + ny * depth / 2)
                    best = (cost, lot, centre, math.degrees(math.atan2(-ny, -nx)))
    if best is None:
        sys.exit("Dépôt : aucune rue au bord de laquelle poser son terrain.")
    return best[1:]


def build_trees(base, planted, core, water, solid, roads, rails, lot):
    """Les arbres de la partie de la ville vue de près : la couche, puis leur nombre par origine.

    Trois origines : les arbres et les alignements relevés dans OpenStreetMap, placés tels quels ;
    les bois, remplis d'arbres ; les parcs, jardins et cimetières, plantés plus clair. Un arbre semé
    ne tombe ni dans l'eau, ni sur un bâtiment, une rue ou une voie ferrée, ni contre un arbre relevé.
    Aucun arbre ne reste sur le terrain du dépôt, `lot`. Le tirage est toujours le même : deux
    exécutions donnent les mêmes arbres.

    La couche a deux objets, les feuillus puis les résineux, chacun fait d'une seule suite de points.
    """
    import numpy as np
    import shapely
    from shapely.geometry import LineString
    from shapely.ops import unary_union
    from shapely.strtree import STRtree

    dice = np.random.default_rng(INSTANCE["seed"])
    nowhere = np.empty((0, 2))

    def sow(area, step, share):
        """Des points dans `area` : une grille de pas `step`, chaque maille décalée au hasard, dont
        seule la part `share` est gardée."""
        area = area.intersection(core)
        if area.is_empty:
            return nowhere
        west, south, east, north = area.bounds
        xs, ys = np.meshgrid(np.arange(west, east, step), np.arange(south, north, step))
        points = np.column_stack((xs.ravel(), ys.ravel())) + dice.uniform(0.1, 0.9, (xs.size, 2)) * step
        points = points[dice.random(len(points)) < share]
        shapely.prepare(area)
        return points[shapely.contains_xy(area, points[:, 0], points[:, 1])]

    def clear(points, obstacles, distance):
        """Les points situés à plus de `distance` mètres de tous les obstacles."""
        if not len(points) or not len(obstacles):
            return points
        near = STRtree(obstacles).query(shapely.points(points), predicate="dwithin", distance=distance)
        keep = np.ones(len(points), dtype=bool)
        keep[near[0]] = False
        return points[keep]

    # Les arbres relevés : un point par arbre, et un point tous les TREE_ROW_STEP mètres d'un alignement.
    mapped = {False: [], True: []}  # feuillus, résineux
    for element in planted:
        conifer = element.get("tags", {}).get("leaf_type") == "needleleaved"
        if element["type"] == "node":
            mapped[conifer].append(xy(element["lon"], element["lat"]))
        elif len(points := way_points(element)) >= 2:
            row = LineString(points)
            count = max(1, round(row.length / TREE_ROW_STEP))
            mapped[conifer] += [row.interpolate((index + 0.5) / count, normalized=True).coords[0] for index in range(count)]
    shapely.prepare(core)
    for conifer, points in mapped.items():
        points = np.array(points).reshape(-1, 2)
        points = points[shapely.contains_xy(core, points[:, 0], points[:, 1])]
        mapped[conifer] = points[~shapely.contains_xy(lot, points[:, 0], points[:, 1])]

    # Les arbres semés, dans les bois (rangés par part de résineux) puis dans les parcs.
    woods, parks = {}, []
    for element in base:
        tags = element.get("tags", {})
        wooded = tags.get("natural") == "wood" or tags.get("landuse") == "forest"
        park = tags.get("leisure") in ("park", "garden") or tags.get("landuse") in ("cemetery", "village_green")
        if (wooded or park) and (polygon := osm_polygon(element)) is not None and not polygon.is_empty:
            if wooded:
                woods.setdefault(CONIFERS.get(tags.get("leaf_type"), CONIFERS[None]), []).append(polygon)
            else:
                parks.append(polygon)
    sown = {False: [nowhere], True: [nowhere]}
    for share, polygons in sorted(woods.items()):
        points = sow(unary_union(polygons), TREE_WOOD_STEP, 0.85)
        conifer = dice.random(len(points)) < share
        sown[False].append(points[~conifer])
        sown[True].append(points[conifer])
    forest = unary_union([polygon for polygons in woods.values() for polygon in polygons])
    points = sow(unary_union(parks).difference(forest), TREE_PARK_STEP, 0.5)
    conifer = dice.random(len(points)) < 0.1
    sown[False].append(points[~conifer])
    sown[True].append(points[conifer])

    known = shapely.points(np.concatenate([mapped[False], mapped[True]]))
    shapely.prepare(water)
    features, counts = [], {"relevés": 0, "semés": 0}
    for conifer in (False, True):
        points = np.concatenate(sown[conifer])
        points = points[~shapely.contains_xy(water, points[:, 0], points[:, 1])]
        points = points[~shapely.contains_xy(lot, points[:, 0], points[:, 1])]
        points = clear(points, solid, 2.5)
        for road_class, distance in ROAD_CLEARANCE.items():
            points = clear(points, roads[road_class], distance)
        points = clear(points, rails, 5)
        points = clear(points, known, 4)
        counts["relevés"] += len(mapped[conifer])
        counts["semés"] += len(points)
        # Sur la grille de la scène, sans doublon, les voisins côte à côte.
        cells = {(round(x / UNIT), round(y / UNIT)) for x, y in np.concatenate([mapped[conifer], points])}
        features.append((int(conifer), [sorted(cells, key=lambda cell: morton((0, [[cell]])))]))
    return features, counts


def scene_disc(instance):
    """Le disque de ville, son centre, et le rayon du plus petit cercle qui contient toute la solution."""
    from shapely.geometry import Point

    points = [xy(lon, lat) for route in instance["routes"] for arc in route["arcs"] for lon, lat in arc]
    # Plus petit cercle englobant, par approximations successives (Bădoiu et Clarkson) : le centre
    # fait à chaque tour un pas, de plus en plus court, vers le point qui en est le plus éloigné.
    cx, cy = points[0]
    for step in range(1, 2000):
        fx, fy = max(points, key=lambda point: math.hypot(point[0] - cx, point[1] - cy))
        cx, cy = cx + (fx - cx) / (step + 1), cy + (fy - cy) / (step + 1)
    reach = max(math.hypot(x - cx, y - cy) for x, y in points)
    (west, south), (east, north) = xy(SCENE["west"], SCENE["south"]), xy(SCENE["east"], SCENE["north"])
    if min(cx - west, east - cx, cy - south, north - cy) < DATA_RADIUS:
        sys.exit("Le disque de la scène déborde de l'emprise téléchargée : agrandir SCENE.")
    return Point(cx, cy).buffer(DATA_RADIUS, quad_segs=48), (cx, cy), reach


def build_city(disc, centre, instance):
    """Lit les données ouvertes et renvoie les couches de la ville, l'eau pour le dessin de repli,
    les toits (voir build_piles) et le terrain du dépôt (voir depot_site)."""
    from shapely.geometry import LineString, Point, Polygon, box
    from shapely.ops import linemerge, unary_union
    from shapely.prepared import prep

    base = cached("osm-base", lambda: fetch_overpass(QUERY_BASE))["elements"]
    roads = cached("osm-roads", lambda: fetch_overpass(QUERY_ROADS))["elements"]
    planted = cached("osm-trees", lambda: fetch_overpass(QUERY_TREES))["elements"]
    buildings = cached("bdtopo-batiment", fetch_bdtopo)["features"]

    (west, south), (east, north) = xy(SCENE["west"], SCENE["south"]), xy(SCENE["east"], SCENE["north"])
    frame = box(west, south, east, north)  # la mer se calcule sur toute l'emprise
    core = Point(centre).buffer(DETAIL_RADIUS, quad_segs=48)  # la partie de la ville vue de près
    inside, near = prep(disc), prep(core)

    water, green, pier_areas, pier_lines, rails, coast = [], [], [], [], [], []
    for element in base:
        tags = element.get("tags", {})
        if tags.get("natural") == "coastline":
            coast.append(way_points(element))
        elif tags.get("railway") == "rail":
            if tags.get("tunnel") != "yes" and len(points := way_points(element)) >= 2:
                rails.append(LineString(points))
        elif "man_made" in tags:
            polygon = osm_polygon(element) if tags.get("area") != "no" else None
            if polygon is not None and polygon.area > 30:
                pier_areas.append(polygon)
            elif len(points := way_points(element)) >= 2:
                pier_lines.append(LineString(points))
        elif (polygon := osm_polygon(element)) is not None:
            wet = tags.get("natural") == "water" or "waterway" in tags or tags.get("landuse") == "basin"
            (water if wet else green).append(polygon)

    # L'eau est gardée sur toute l'emprise : au-delà du disque, le fond de la carte reste ainsi de la
    # bonne couleur. Le reste est découpé au disque.
    water = unary_union([*sea(coast, frame), *water]).intersection(frame)
    green = unary_union(green).intersection(disc).difference(water)
    pier_areas = unary_union(pier_areas).intersection(disc)

    by_class = {0: [], 1: [], 2: []}
    for element in roads:
        tags = element["tags"]
        if tags.get("tunnel") == "yes" or len(points := way_points(element)) < 2:
            continue
        by_class[ROAD_CLASSES[tags["highway"]]].append(LineString(points))
    road_features = []
    for road_class, lines in by_class.items():
        # Les dessertes ne sont gardées que dans la partie vue de près.
        merged = lines_of(linemerge(lines).intersection(core if road_class == 2 else disc))
        road_features += line_layer(merged, 1.0 if road_class == 2 else 1.5, road_class)

    # Les contours des bâtiments, chacun avec sa hauteur par pas de 50 cm.
    footprints = []
    for feature in buildings:
        properties = feature["properties"]
        height = properties.get("hauteur") or 3.0 * (properties.get("nombre_d_etages") or 1)
        if properties.get("construction_legere"):
            height = min(height, 4.0)
        attr = max(2, min(255, round(height * 2)))
        for rings in feature["geometry"]["coordinates"]:
            shell, *holes = ([xy(point[0], point[1]) for point in ring] for ring in rings)
            polygon = Polygon(shell, holes)
            if not polygon.is_valid:
                polygon = polygon.buffer(0)
            if not polygon.is_empty:
                footprints.append((polygon, attr))

    # Le terrain du dépôt, débarrassé de ses bâtiments : ceux qui le débordent sont coupés à son bord.
    streets = [line for lines in by_class.values() for line in lines]
    lot, lot_centre, lot_heading = depot_site(instance, [polygon for polygon, _ in footprints], streets, water)
    cleared = lot.buffer(DEPOT_CLEARANCE, join_style="mitre")
    razed = 0
    # `solid` : les bâtiments de la partie vue de près ; `roofs` : ceux d'entre eux que la carte
    # dessine, chacun avec sa hauteur en mètres.
    building_features, solid, roofs = [], [], []
    for polygon, attr in footprints:
        if polygon.intersects(cleared):
            polygon = polygon.difference(cleared)
            razed += 1
        if polygon.is_empty or not inside.contains(polygon.centroid):
            continue
        # Tolérance de simplification en mètres, surface minimale en m², pas de grille.
        close = near.contains(polygon.centroid)
        if close:
            solid.append(polygon)
        detail = (0.5, 12, 1) if close else (1.5, 40, round(1 / UNIT))
        drawn = polygon_layer([polygon], *detail[:2], attr, detail[2])
        if close and drawn:
            roofs += [(part, attr / 2) for part in polygons_of(polygon) if part.area >= detail[1]]
        building_features += drawn
    building_features.sort(key=morton)
    tree_features, trees = build_trees(base, planted, core, water, solid, by_class, rails, cleared)
    depth, width = DEPOT_LOT
    print(f"Dépôt : terrain de {width} m sur {depth}, {razed} bâtiments retirés ou coupés.", file=sys.stderr)
    site = {
        "at": [round(value, 6) for value in lonlat(*lot_centre)],
        "heading": round(lot_heading, 1),
        "lot": [depth, width],
    }
    print(f"Arbres : {trees['relevés']} relevés dans OpenStreetMap, {trees['semés']} semés.", file=sys.stderr)

    layers = [
        polygon_layer(polygons_of(water), 1.5, 150),
        polygon_layer(polygons_of(green), 2.5, 500),
        polygon_layer(polygons_of(pier_areas), 0.5, 30),
        line_layer(lines_of(linemerge(pier_lines).intersection(disc)), 0.5),
        line_layer(lines_of(linemerge(rails).intersection(disc)), 1.0),
        sorted(road_features, key=morton),
        building_features,
        tree_features,
    ]
    return layers, water, roofs, site


def build_piles(nodes, roofs):
    """Où s'empilent les caisses livrées à chaque nœud : longitude, latitude, hauteur du sol en mètres.

    Sur le toit du bâtiment du client, au point le plus proche de lui où le tas tient à l'écart des
    bords ; à défaut de bâtiment, au sol, là où est le client. `roofs` vient de build_city.
    """
    import shapely
    from shapely.geometry import Point
    from shapely.ops import nearest_points
    from shapely.strtree import STRtree

    polygons = [polygon for polygon, _ in roofs]
    tree = STRtree(polygons)
    piles = []
    for node in nodes:
        point = Point(xy(node["lon"], node["lat"]))
        nearest = tree.nearest(point) if polygons else None
        if nearest is None or polygons[nearest].distance(point) > PILE_REACH:
            piles.append([round(node["lon"], 6), round(node["lat"], 6), 0])
            continue
        roof, height = roofs[nearest]
        inner = roof.buffer(-PILE_MARGIN)
        if inner.is_empty:
            # Un toit trop petit pour la marge : le tas se met au plus loin de ses bords.
            spot = Point(shapely.maximum_inscribed_circle(roof).coords[0])
        else:
            spot = nearest_points(inner, point)[0]
        lon, lat = lonlat(spot.x, spot.y)
        piles.append([round(lon, 6), round(lat, 6), height if height % 1 else int(height)])
    return piles


# ── Étape 3 : les tournées et le dessin de repli ─────────────────────────────────────────


def extend_limits(changes, speeds, done, drawn):
    """Ajoute à `changes` les limites de vitesse d'un arc, et renvoie la distance où il finit.

    `changes` liste les changements de limite d'une tournée : des couples (distance depuis le dépôt
    en mètres, limite en km/h). L'arc commence à `done` mètres du dépôt et son tracé final mesure
    `drawn` mètres ; `speeds` vient d'arc_limits, qui compte les distances sur le tracé d'origine.
    """
    scale = drawn / speeds["length"] if speeds["length"] else 0
    for distance, limit in speeds["limits"]:
        at = round(done + distance * scale)
        if changes and changes[-1][0] == at:
            changes.pop()  # tronçon de moins d'un mètre : la limite suivante le remplace
        if not changes or changes[-1][1] != limit:
            changes.append([at, limit])
    return done + drawn


def build_routes(instance):
    """La couche des tournées (une partie par arc), puis pour chaque tournée sa longueur en mètres et
    ses limites de vitesse (voir extend_limits)."""
    from shapely.geometry import LineString

    features, lengths, limits = [], [], []
    for index, route in enumerate(instance["routes"]):
        parts, length, changes, done = [], 0.0, [], 0.0
        for arc, speeds in zip(route["arcs"], route["speeds"]):
            line = LineString([xy(lon, lat) for lon, lat in arc])
            length += line.length
            points = grid(line.simplify(1.0).coords)
            parts.append(points)
            # Les distances se comptent sur le tracé final, comme le fait static/map.js.
            drawn = sum(math.dist(a, b) for a, b in zip(points, points[1:])) * UNIT
            done = extend_limits(changes, speeds, done, drawn)
        features.append((index, parts))
        lengths.append(length)
        limits.append(changes)
    return features, lengths, limits


def build_poster(instance, water, centre, half=DATA_RADIUS, size=1000):
    """Le dessin de repli : la ville vue de dessus, le nord en haut, dans un SVG carré de côté `size`.

    Il couvre le carré qui entoure le disque de ville. Il s'affiche tant que la carte 3D n'est pas
    chargée, et la remplace sans JavaScript ou sans WebGL.
    """
    from shapely.geometry import LineString, box

    (cx, cy), scale = centre, size / (2 * half)

    def to_svg(x, y):
        return (round(size / 2 + (x - cx) * scale, 1), round(size / 2 - (y - cy) * scale, 1))

    def path(points, close=False):
        return "M" + "L".join(f"{x:g} {y:g}" for x, y in (to_svg(x, y) for x, y in points)) + ("Z" if close else "")

    nodes = [xy(node["lon"], node["lat"]) for node in instance["nodes"]]
    route_of = {stop: index for index, route in enumerate(instance["routes"]) for stop in route["stops"]}
    square = box(cx - half, cy - half, cx + half, cy + half)
    return {
        "size": size,
        "water": "".join(
            path(list(ring.coords)[:-1], close=True)
            for polygon in polygons_of(water.intersection(square).simplify(1.4 / scale))
            if polygon.area * scale * scale > 6
            for ring in (polygon.exterior, *polygon.interiors)
        ),
        "routes": [
            path(LineString([xy(lon, lat) for arc in route["arcs"] for lon, lat in arc]).simplify(0.5 / scale).coords)
            for route in instance["routes"]
        ],
        "customers": [[*to_svg(*nodes[index]), route_of[index]] for index in range(1, len(nodes))],
        "depot": list(to_svg(*nodes[0])),
    }


def main():
    parser = argparse.ArgumentParser(description="Construit la scène 3D de l'en-tête dans static/scene/.")
    parser.add_argument(
        "--mamut-root",
        type=Path,
        default=os.environ.get("MAMUT_ROUTING_ROOT"),
        help="dossier du dépôt MAMUT-routing, avec son environnement .venv (ou variable MAMUT_ROUTING_ROOT)",
    )
    parser.add_argument("--resolve", action="store_true", help="relance le solveur au lieu de reprendre la solution gardée")
    parser.add_argument("--stage", choices=["instance"], help=argparse.SUPPRESS)
    parser.add_argument("--out", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not args.mamut_root:
        parser.error("indiquer le dépôt MAMUT-routing avec --mamut-root")
    mamut_root = args.mamut_root.expanduser().resolve()
    CACHE.mkdir(parents=True, exist_ok=True)

    if args.stage == "instance":
        stage_instance(mamut_root, args.out, args.resolve)
        return

    # L'instance se calcule avec le Python de MAMUT-routing, qui a mamut-routing-tools et PyVRP. Il
    # est dans .venv/bin sous Linux et macOS, dans .venv/Scripts sous Windows.
    instance_path = CACHE / "instance.json"
    pythons = [mamut_root / ".venv" / "bin" / "python", mamut_root / ".venv" / "Scripts" / "python.exe"]
    python = next((path for path in pythons if path.exists()), None)
    if python is None:
        sys.exit(f"Environnement introuvable dans {mamut_root} : y lancer `uv sync`.")
    command = [python, __file__, "--mamut-root", mamut_root]
    command += ["--stage", "instance", "--out", instance_path, *(["--resolve"] if args.resolve else [])]
    subprocess.run([str(part) for part in command], check=True, env=UTF8)
    instance = json.loads(instance_path.read_text(encoding="utf-8"))
    if instance["straight_arcs"]:
        print(f"Attention : {instance['straight_arcs']} arcs tracés en ligne droite, faute de chemin.", file=sys.stderr)

    disc, centre, reach = scene_disc(instance)
    layers, water, roofs, site = build_city(disc, centre, instance)
    route_features, lengths, limits = build_routes(instance)
    packed = pack([*layers, route_features])
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    compressed = deflate.compress(packed) + deflate.flush()

    route_of = {stop: index for index, route in enumerate(instance["routes"]) for stop in route["stops"]}
    nodes = instance["nodes"]
    piles = build_piles(nodes, roofs)
    scene = {
        "name": instance["name"],
        "city": INSTANCE["city"],
        "problem": "CVRP",
        "metric": INSTANCE["metric"],
        "customers": len(nodes) - 1,
        "capacity": instance["capacity"],
        "cost": instance["cost"],
        "tools": instance["tools"],
        "solver": instance["solver"],
        "time_limit_s": INSTANCE["time_limit_s"],
        "generated": date.today().isoformat(),
        "origin": [LON0, LAT0],
        "unit": UNIT,  # pas de la grille, en mètres
        "scale": [KX / UNIT, KY / UNIT],  # pas de grille par degré de longitude et de latitude
        "centre": [round(value, 6) for value in lonlat(*centre)],
        "radius": DATA_RADIUS,  # rayon du disque de ville, en mètres : la caméra ne voit pas au-delà
        "reach": round(reach),  # rayon du plus petit cercle qui contient la solution, en mètres
        "layers": ["water", "green", "pier_areas", "pier_lines", "rails", "roads", "buildings", "trees", "routes"],
        "depot": [round(nodes[0]["lon"], 6), round(nodes[0]["lat"], 6)],
        # Le terrain du dépôt, où static/map.js pose son modèle : son centre (`at`), la direction de
        # la rue vue du terrain, en degrés depuis l'est (`heading`), puis sa profondeur et sa largeur
        # le long de la rue, en mètres (`lot`).
        "site": site,
        # Un client : longitude, latitude, demande, tournée, catégorie, nom, puis l'endroit où
        # s'empilent les caisses qu'il reçoit (longitude, latitude, hauteur du sol : celle du toit
        # de son bâtiment, ou zéro).
        "nodes": [
            [
                round(node["lon"], 6),
                round(node["lat"], 6),
                node["demand"],
                route_of[index],
                node["category"],
                node["name"],
                piles[index],
            ]
            for index, node in enumerate(nodes)
            if index
        ],
        # `order` : les clients de la tournée dans l'ordre de visite, par leur rang dans `nodes`.
        # static/map.js s'en sert pour vider chaque camion de la bonne quantité à chaque arrêt.
        # `limits` : les limites de vitesse le long de la tournée, des couples (distance depuis le
        # dépôt en mètres, limite en km/h à partir de là). Les camions de l'animation les respectent.
        "routes": [
            {
                "stops": len(route["stops"]),
                "load": route["load"],
                "length": round(length),
                "order": [stop - 1 for stop in route["stops"]],
                "limits": changes,
            }
            for route, length, changes in zip(instance["routes"], lengths, limits)
        ],
        "poster": build_poster(instance, water, centre),
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "lorient.bin").write_bytes(compressed)
    (OUT / "lorient.json").write_text(
        json.dumps(scene, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8"
    )
    def weight(features):
        return len(zlib.compress(pack([features]), 9)) / 1024

    counts = ", ".join(
        f"{name} {len(features)} ({weight(features):.0f} Ko)"
        for name, features in zip(scene["layers"], [*layers, route_features])
    )
    print(f"{scene['name']} : {scene['customers']} clients, {len(scene['routes'])} tournées, coût {scene['cost']:g}.")
    print(f"Couches : {counts}.")
    on_roof = sum(1 for pile in piles[1:] if pile[2])
    print(f"Caisses livrées : {on_roof} tas sur un toit, {len(piles) - 1 - on_roof} au sol.")
    print(f"static/scene/lorient.bin : {len(compressed) / 1024:.0f} Ko ({len(packed) / 1024:.0f} Ko décompressé).")


if __name__ == "__main__":
    main()
