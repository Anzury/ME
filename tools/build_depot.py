"""Modélise le dépôt de la carte 3D de l'en-tête dans Blender et l'exporte.

Ce script s'exécute avec le Python de Blender (testé avec Blender 5.3), sans interface :

    blender --background --python tools/build_depot.py

Il écrit deux fichiers, à committer :

    models/depot.blend        le modèle, à ouvrir dans Blender pour le regarder ou le retoucher
    static/scene/depot.bin    le maillage que static/map.js dessine sur la carte, compressé

Le dépôt est un entrepôt : une halle à trois quais, un bureau accolé, une cour avec une remorque à
quai, un chariot élévateur et des caisses en attente, et l'étoile qui désigne le dépôt sur la carte,
posée sur le toit et dressée sur un mât.

Un modèle retouché à la main se réexporte sans être reconstruit :

    blender --background models/depot.blend --python tools/build_depot.py -- --export

L'export suit deux conventions, à respecter dans un modèle retouché :

  - seuls les objets de la collection « depot » (et de ses sous-collections) sont exportés ;
  - chaque face porte une des matières de MATERIALS : c'est le nom de la matière qui choisit la
    couleur sur la carte, celle qui est réglée dans Blender ne sert qu'à l'aperçu.

Le modèle est en mètres, à sa taille réelle : la rue vers +X, le haut vers +Z, et l'origine au sol,
au milieu du terrain. La carte l'agrandit autant que les camions vus de près, pour que ceux-ci
tiennent devant ses quais, et le pose sur le terrain que tools/build_scene.py lui a dégagé au bord
de la rue : agrandi, le modèle doit tenir dans ce terrain (DEPOT_LOT, dans ce script-là).

Options, après « -- » : --export (ne pas reconstruire le modèle), --preview image.png (rendre un
aperçu du dépôt).
"""

import argparse
import math
import struct
import sys
import zlib
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parent.parent
BLEND = ROOT / "models" / "depot.blend"
OUT = ROOT / "static" / "scene" / "depot.bin"
QUANTUM = 0.001  # pas des coordonnées exportées, en mètres

# Les matières, dans l'ordre de leurs numéros dans le fichier exporté. static/map.js donne sa couleur
# à chacune d'après son nom ; les couleurs ci-dessous (rouge, vert, bleu) ne servent qu'à l'aperçu.
MATERIALS = {
    "wall": (0.93, 0.92, 0.84),  # bardage de la halle, murs du bureau
    "roof": (0.74, 0.73, 0.64),  # toits
    "accent": (0.65, 0.32, 0.10),  # bandeaux, auvents, chariot : la couleur du dépôt
    "star": (0.65, 0.32, 0.10),  # les étoiles : la couleur du dépôt, sans ombre
    "dark": (0.14, 0.14, 0.12),  # soubassements, cadres des quais, mâts, pneus
    "door": (0.60, 0.61, 0.56),  # rideaux des quais
    "inside": (0.06, 0.06, 0.05),  # l'intérieur de la halle, vu par le quai ouvert
    "window": (0.30, 0.38, 0.36),  # vitres et lanterneaux : éclairés la nuit
    "light": (1.00, 0.95, 0.75),  # lampes de la cour
    "mark": (0.97, 0.97, 0.92),  # marquage au sol
    "metal": (0.72, 0.73, 0.69),  # remorque, climatiseurs, muret, fourches
    "crate": (0.78, 0.62, 0.34),  # caisses en attente
    "crate2": (0.88, 0.76, 0.52),  # une caisse sur deux, en plus clair
}
SLOT = {name: index for index, name in enumerate(MATERIALS)}

# Dimensions, en mètres. « rear » et « front » se comptent vers la rue (X), « right » et « left » le
# long de la rue (Y). Le terrain mesure 18 m vers la rue sur 22 m le long de celle-ci.
LOT = {"rear": -9.0, "front": 9.0, "right": -11.0, "left": 11.0}
HALL = {"rear": -8.4, "front": 0.6, "right": -10.4, "left": 4.6, "eaves": 6.1, "top": 6.6}
OFFICE = {"rear": -6.4, "front": 2.2, "right": 4.6, "left": 10.4, "eaves": 3.85, "top": 4.2}
# Les quais : le milieu de chacun, la largeur et les deux hauteurs d'une porte, et le quai ouvert.
DOCKS = {"centres": (-7.5, -2.9, 1.7), "width": 3.4, "sill": 1.1, "head": 4.6, "open": 1}
CRATE = (0.73, 0.78, 0.52)  # une caisse : celle des camions (voir tools/build_truck.py)
SIGN = {"at": (8.2, 10.1), "mast": 10.6, "radius": 2.0}  # le mât de l'étoile, au coin de la cour


# ── Modélisation ─────────────────────────────────────────────────────────────────────────


def material(name):
    """La matière `name`, créée avec sa couleur d'aperçu si elle n'existe pas encore."""
    found = bpy.data.materials.get(name)
    if found:
        return found
    created = bpy.data.materials.new(name)
    red, green, blue = MATERIALS[name]
    created.diffuse_color = (red, green, blue, 1.0)
    shader = nodes_of(created).get("Principled BSDF")
    if shader:
        shader.inputs["Base Color"].default_value = (red, green, blue, 1.0)
        shader.inputs["Roughness"].default_value = 0.8
        if name in ("light", "star"):
            shader.inputs["Emission Color"].default_value = (red, green, blue, 1.0)
            shader.inputs["Emission Strength"].default_value = 1.0
    return created


def nodes_of(datablock):
    """Les nœuds d'une matière ou d'un monde (avant Blender 5, il faut d'abord les activer)."""
    if datablock.node_tree is None:
        datablock.use_nodes = True
    return datablock.node_tree.nodes


def collection(name, parent=None):
    created = bpy.data.collections.new(name)
    (parent or bpy.context.scene.collection).children.link(created)
    return created


def add_object(name, mesh_builder, into, location=(0.0, 0.0, 0.0), turn=0.0):
    """Crée l'objet `name` dans la collection `into`, tourné de `turn` degrés autour de la verticale ;
    `mesh_builder` remplit son maillage."""
    bm = bmesh.new()
    mesh_builder(bm)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for slot in MATERIALS:
        mesh.materials.append(material(slot))
    created = bpy.data.objects.new(name, mesh)
    created.location = location
    created.rotation_euler = (0.0, 0.0, math.radians(turn))
    into.objects.link(created)
    return created


def box(bm, x, y, z, slot, bevel=0.0, top=None):
    """Un pavé entre deux coins, d'une seule matière ; son dessus prend la matière `top` si elle est
    donnée, et ses arêtes sont chanfreinées si `bevel` l'est."""
    corners = [bm.verts.new((px, py, pz)) for px in x for py in y for pz in z]
    faces = [
        bm.faces.new([corners[index] for index in quad])
        for quad in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3))
    ]
    for face in faces:
        face.material_index = SLOT[slot]
    if top:
        faces[5].material_index = SLOT[top]
    if bevel:
        edges = list(dict.fromkeys(edge for face in faces for edge in face.edges))  # sans doublon, dans l'ordre
        bmesh.ops.bevel(bm, geom=edges, offset=bevel, segments=1, affect="EDGES", material=SLOT[slot])
    return faces


def wheel(bm, centre, radius, width, slot="dark"):
    """Une roue : un cylindre à dix pans, d'axe parallèle à la rue."""
    before = set(bm.faces)
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=10,
        radius1=radius,
        radius2=radius,
        depth=width,
        matrix=Matrix.Translation(centre) @ Matrix.Rotation(math.radians(90), 4, "X"),
    )
    for face in bm.faces:
        if face not in before:
            face.material_index = SLOT[slot]


def star(bm, matrix, radius, thickness, slot="star"):
    """Une étoile à cinq branches, épaisse : dans le plan XY de `matrix`, une pointe vers +X."""
    rings = []
    for z in (-thickness / 2, thickness / 2):
        ring = []
        for index in range(10):
            reach = radius * (0.42 if index % 2 else 1.0)
            angle = index * math.pi / 5
            ring.append(bm.verts.new(matrix @ Vector((reach * math.cos(angle), reach * math.sin(angle), z))))
        hub = bm.verts.new(matrix @ Vector((0.0, 0.0, z)))
        for index in range(10):
            bm.faces.new((hub, ring[index], ring[(index + 1) % 10])).material_index = SLOT[slot]
        rings.append(ring)
    for index in range(10):
        after = (index + 1) % 10
        side = bm.faces.new((rings[0][index], rings[0][after], rings[1][after], rings[1][index]))
        side.material_index = SLOT[slot]


def block(bm, shape, plinth):
    """Un corps de bâtiment : ses murs, son soubassement sombre et le bandeau qui porte son toit."""
    x, y = (shape["rear"], shape["front"]), (shape["right"], shape["left"])
    box(bm, x, y, (0.0, shape["eaves"]), "wall")
    box(bm, (x[0] - 0.05, x[1] + 0.05), (y[0] - 0.05, y[1] + 0.05), (0.0, plinth), "dark")
    box(bm, (x[0] - 0.12, x[1] + 0.12), (y[0] - 0.12, y[1] + 0.12), (shape["eaves"], shape["top"]), "accent", top="roof")


def build_hall(bm):
    """La halle : ses murs, ses fenêtres hautes, et sur son toit les lanterneaux, les climatiseurs et l'étoile."""
    h = HALL
    block(bm, h, 0.5)
    # Des fenêtres hautes sur le côté et à l'arrière, et une descente d'eau à chaque coin arrière.
    for index in range(4):
        x = h["rear"] + 1.3 + index * 2.1
        box(bm, (x, x + 1.3), (h["right"] - 0.05, h["right"]), (4.3, 5.1), "window")
    for index in range(5):
        y = h["right"] + 1.6 + index * 2.7
        box(bm, (h["rear"] - 0.05, h["rear"]), (y, y + 1.5), (4.3, 5.1), "window")
    for y in (h["right"] + 0.25, h["left"] - 0.35):
        box(bm, (h["rear"] - 0.14, h["rear"]), (y, y + 0.12), (0.5, h["eaves"]), "dark")
    # Sur le toit : l'étoile du dépôt, à plat, puis deux lanterneaux et deux climatiseurs.
    top = h["top"]
    star(bm, Matrix.Translation((-3.9, -5.6, top + 0.12)), 3.2, 0.24)
    for y in (-0.3, 2.3):
        box(bm, (-7.3, -0.5), (y, y + 1.1), (top, top + 0.28), "window", 0.05)
    for x, y in ((-7.9, -10.0), (-2.0, -10.0)):
        box(bm, (x, x + 1.4), (y, y + 1.1), (top, top + 0.85), "metal", 0.04, top="dark")


def build_docks(bm):
    """Les quais : pour chacun un cadre sombre, un seuil et ses butoirs, et un rideau, fermé ou
    relevé sur l'intérieur de la halle. Un auvent les couvre tous."""
    h, d = HALL, DOCKS
    front, half = h["front"], d["width"] / 2
    for number, centre in enumerate(d["centres"]):
        box(bm, (front, front + 0.4), (centre - half - 0.25, centre + half + 0.25), (d["head"], d["head"] + 0.35), "dark")
        for side in (-1, 1):
            edge = centre + side * (half + 0.125)
            box(bm, (front, front + 0.4), (edge - 0.125, edge + 0.125), (d["sill"], d["head"]), "dark")
            pad = centre + side * (half - 0.45)
            box(bm, (front + 0.1, front + 0.3), (pad - 0.18, pad + 0.18), (0.68, 1.04), "dark")
        box(bm, (front, front + 0.1), (centre - half - 0.25, centre + half + 0.25), (0.5, d["sill"]), "metal")
        # Le rideau : des lames, toutes là si le quai est fermé, une seule en haut s'il est ouvert.
        slats = 5
        step = (d["head"] - d["sill"]) / slats
        if number == d["open"]:
            box(bm, (front + 0.01, front + 0.04), (centre - half, centre + half), (d["sill"], d["head"] - step), "inside")
        for slat in range(slats - 1 if number == d["open"] else 0, slats):
            low = d["sill"] + slat * step
            box(bm, (front + 0.02, front + (0.12 if slat % 2 else 0.08)), (centre - half, centre + half), (low, low + step - 0.04), "door")
    box(bm, (front, front + 2.6), (h["right"] + 0.3, h["left"] - 0.3), (5.05, 5.25), "accent", top="roof")


def build_office(bm):
    """Le bureau, plus bas que la halle : sa porte sous un auvent, ses fenêtres, et une antenne."""
    o = OFFICE
    block(bm, o, 0.4)
    front, left = o["front"], o["left"]
    box(bm, (front, front + 0.06), (5.2, 6.3), (0.05, 2.35), "window")
    box(bm, (front, front + 1.2), (4.95, 6.55), (2.5, 2.62), "accent")
    for y in (6.9, 8.6):
        box(bm, (front, front + 0.05), (y, y + 1.3), (1.05, 2.45), "window")
    for index in range(3):
        x = o["rear"] + 1.1 + index * 2.6
        box(bm, (x, x + 1.6), (left, left + 0.05), (1.05, 2.45), "window")
    box(bm, (-5.6, -4.4), (8.6, 9.7), (o["top"], o["top"] + 0.7), "metal", 0.04, top="dark")
    box(bm, (-1.0, -0.92), (9.4, 9.48), (o["top"], o["top"] + 2.4), "dark")
    box(bm, (-1.3, -0.62), (9.41, 9.47), (o["top"] + 1.9, o["top"] + 1.96), "dark")


def build_sign(bm):
    """Le mât du dépôt : deux étoiles croisées à son sommet, pour qu'il se lise de tous côtés."""
    x, y = SIGN["at"]
    mast, radius = SIGN["mast"], SIGN["radius"]
    box(bm, (x - 0.35, x + 0.35), (y - 0.35, y + 0.35), (0.0, 0.35), "dark")
    box(bm, (x - 0.16, x + 0.16), (y - 0.16, y + 0.16), (0.35, mast), "dark")
    centre = Matrix.Translation((x, y, mast + radius * 0.82))
    upright = Matrix.Rotation(math.radians(-90), 4, "Y")  # la pointe vers le haut
    star(bm, centre @ upright, radius, 0.3)
    star(bm, centre @ Matrix.Rotation(math.radians(90), 4, "Z") @ upright, radius, 0.3)


def build_yard(bm):
    """La cour : un muret sur trois côtés, le marquage des quais et du stationnement, deux lampadaires."""
    lot, h, o = LOT, HALL, OFFICE
    box(bm, (lot["rear"], lot["rear"] + 0.25), (lot["right"], lot["left"]), (0.0, 0.6), "metal")
    for y in (lot["right"], lot["left"] - 0.25):
        box(bm, (lot["rear"], lot["front"] - 2.5), (y, y + 0.25), (0.0, 0.6), "metal")
    # Une ligne entre deux quais, et de chaque côté.
    centres, half = DOCKS["centres"], DOCKS["width"] / 2
    edges = [centres[0] - half - 0.55, *((a + b) / 2 for a, b in zip(centres, centres[1:])), centres[-1] + half + 0.55]
    for y in edges:
        box(bm, (h["front"] + 0.7, lot["front"] - 1.2), (y - 0.07, y + 0.07), (0.0, 0.03), "mark")
    # Trois places de stationnement devant le bureau.
    for index in range(4):
        y = o["right"] + 0.9 + index * 1.55
        box(bm, (o["front"] + 0.5, o["front"] + 3.4), (y - 0.06, y + 0.06), (0.0, 0.03), "mark")
    for x, y in ((lot["front"] - 0.7, lot["right"] + 0.7), (lot["front"] - 0.7, h["left"] + 0.3)):
        box(bm, (x - 0.08, x + 0.08), (y - 0.08, y + 0.08), (0.0, 5.7), "dark")
        box(bm, (x - 1.3, x + 0.08), (y - 0.05, y + 0.05), (5.6, 5.7), "dark")
        box(bm, (x - 1.6, x - 0.9), (y - 0.2, y + 0.2), (5.46, 5.6), "light")


def build_trailer(bm):
    """Une remorque à quai, sur le premier quai : sa caisse, son châssis, ses roues et ses béquilles."""
    centre, rear = DOCKS["centres"][0], HALL["front"] + 0.45
    front = rear + 7.4
    box(bm, (rear, front), (centre - 1.27, centre + 1.27), (1.15, 3.9), "metal", 0.05)
    for side in (-1, 1):
        y = centre + side * 1.27
        box(bm, (rear + 0.3, front - 0.3), (min(y, y + side * 0.03), max(y, y + side * 0.03)), (2.3, 2.75), "accent")
    box(bm, (rear + 0.3, front - 0.6), (centre - 0.5, centre + 0.5), (0.85, 1.15), "dark")
    for x in (rear + 1.3, rear + 2.5):
        for side in (-1, 1):
            wheel(bm, (x, centre + side * 1.02, 0.5), 0.5, 0.34)
    for side in (-1, 1):
        y = centre + side * 0.8
        box(bm, (front - 1.6, front - 1.45), (y - 0.07, y + 0.07), (0.0, 0.85), "dark")


def build_crates(bm):
    """Des caisses en attente dans la cour, sur leurs palettes : deux piles, de la taille de celles des camions."""
    long, wide, tall = CRATE
    for (x, y), (along, across, layers) in (((2.3, 0.4), (3, 2, 2)), ((6.4, 3.0), (2, 2, 3))):
        box(bm, (x - 0.06, x + along * (long + 0.05)), (y - 0.06, y + across * (wide + 0.05)), (0.0, 0.14), "dark")
        for layer in range(layers):
            for row in range(along):
                for column in range(across):
                    if layer == layers - 1 and (row + column) % 2:
                        continue  # la dernière couche est entamée
                    px, py, pz = x + row * (long + 0.05), y + column * (wide + 0.05), 0.14 + layer * (tall + 0.01)
                    slot = "crate2" if (layer + row + column) % 2 else "crate"
                    box(bm, (px, px + long), (py, py + wide), (pz, pz + tall), slot, 0.03)


def build_forklift(bm):
    """Un chariot élévateur, l'avant vers +X, une caisse sur ses fourches levées."""
    box(bm, (-1.0, 0.55), (-0.55, 0.55), (0.3, 1.0), "accent", 0.05)
    box(bm, (-1.18, -0.78), (-0.52, 0.52), (0.35, 1.3), "dark", 0.05)
    box(bm, (-0.62, -0.2), (-0.3, 0.3), (1.0, 1.42), "dark", 0.04)
    for x in (-0.92, 0.45):
        for y in (-0.5, 0.43):
            box(bm, (x, x + 0.07), (y, y + 0.07), (1.0, 2.15), "dark")
    box(bm, (-0.98, 0.56), (-0.56, 0.56), (2.15, 2.22), "dark")
    for y in (-0.44, 0.34):
        box(bm, (0.6, 0.72), (y, y + 0.1), (0.15, 2.7), "dark")
    box(bm, (0.6, 0.72), (-0.44, 0.44), (2.6, 2.7), "dark")
    box(bm, (0.72, 0.8), (-0.5, 0.5), (0.95, 1.7), "dark")
    for y in (-0.36, 0.24):
        box(bm, (0.8, 1.85), (y, y + 0.12), (1.0, 1.06), "metal")
    long, wide, tall = CRATE
    box(bm, (0.88, 0.88 + long), (-wide / 2, wide / 2), (1.06, 1.06 + tall), "crate", 0.03)
    for x, radius in ((0.3, 0.3), (-0.75, 0.26)):
        for side in (-1, 1):
            wheel(bm, (x, side * 0.58, radius), radius, 0.2)


def build_depot():
    """Remplace le contenu du fichier par le dépôt : collection « depot »."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    depot = collection("depot")
    add_object("hall", build_hall, depot)
    add_object("docks", build_docks, depot)
    add_object("office", build_office, depot)
    add_object("sign", build_sign, depot)
    add_object("yard", build_yard, depot)
    add_object("trailer", build_trailer, depot)
    add_object("crates", build_crates, depot)
    # Le chariot roule vers le quai ouvert, sa caisse devant lui.
    add_object("forklift", build_forklift, depot, (5.4, DOCKS["centres"][DOCKS["open"]] + 0.5, 0.0), 168)
    setup_preview()


def setup_preview():
    """Un sol, un soleil et une caméra, dans une collection à part : de quoi rendre un aperçu."""
    preview = collection("preview")
    ground = bpy.data.meshes.new("ground")
    ground.from_pydata([(-90, -90, 0), (90, -90, 0), (90, 90, 0), (-90, 90, 0)], [], [(0, 1, 2, 3)])
    paper = bpy.data.materials.new("ground")
    surface = nodes_of(paper)["Principled BSDF"]
    surface.inputs["Base Color"].default_value = (0.80, 0.80, 0.78, 1.0)
    surface.inputs["Roughness"].default_value = 1.0
    ground.materials.append(paper)
    preview.objects.link(bpy.data.objects.new("ground", ground))

    sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
    sun.data.energy = 2.4
    sun.data.angle = math.radians(8)
    sun.rotation_euler = (math.radians(38), 0.0, math.radians(35))
    preview.objects.link(sun)

    camera = bpy.data.objects.new("camera", bpy.data.cameras.new("camera"))
    camera.data.lens = 85
    preview.objects.link(camera)
    offset = Vector((math.cos(math.radians(38)), math.sin(math.radians(38)), 0.75)).normalized() * 96
    camera.location = Vector((0.0, 0.0, 4.5)) + offset
    camera.rotation_euler = (-offset).to_track_quat("-Z", "Y").to_euler()

    scene = bpy.context.scene
    scene.camera = camera
    world = bpy.data.worlds.new("world")
    sky = nodes_of(world)["Background"]
    sky.inputs["Color"].default_value = (0.86, 0.88, 0.95, 1.0)
    sky.inputs["Strength"].default_value = 0.45
    scene.world = world
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x, scene.render.resolution_y = 1200, 760


# ── Export ───────────────────────────────────────────────────────────────────────────────


def export(path):
    """Écrit le maillage de la collection « depot » : des triangles, une matière par sommet.

    Le format est celui des arbres (voir tools/build_trees.py), avec un seul modèle : « MDL1 », le
    pas des coordonnées en mètres (flottant de 32 bits), le nombre de matières et le nombre de
    modèles (un octet chacun) ; puis le nom de chaque matière (un octet de longueur, puis le nom) ;
    puis le nom du modèle (de même) et son nombre de sommets (entier de 32 bits) ; enfin les sommets,
    dix octets chacun : la position (trois entiers de 16 bits), la normale (trois octets signés, 127
    pour 1) et le numéro de la matière. Les sommets vont par trois : un triangle. Le tout est
    compressé (deflate brut), comme static/scene/lorient.bin. static/map.js lit ce format.
    """
    root = bpy.data.collections.get("depot")
    if root is None:
        sys.exit("Le fichier n'a pas de collection « depot » : rien à exporter.")
    depsgraph = bpy.context.evaluated_depsgraph_get()

    def quantize(value):
        steps = round(value / QUANTUM)
        if not -32768 <= steps <= 32767:
            sys.exit("Le modèle dépasse l'étendue du format : augmenter QUANTUM.")
        return steps

    names, vertices = [], bytearray()
    low, high = Vector((math.inf,) * 3), Vector((-math.inf,) * 3)
    for item in sorted((item for item in root.all_objects if item.type == "MESH"), key=lambda item: item.name):
        evaluated = item.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        mesh.calc_loop_triangles()
        world = evaluated.matrix_world
        turn = world.to_3x3().inverted_safe().transposed()
        for triangle in mesh.loop_triangles:
            slots = mesh.materials
            name = slots[triangle.material_index].name if triangle.material_index < len(slots) else None
            if name not in MATERIALS:
                sys.exit(f"{item.name} : la matière « {name} » n'est pas une des matières du dépôt.")
            if name not in names:
                names.append(name)
            for corner, vertex in enumerate(triangle.vertices):
                position = world @ mesh.vertices[vertex].co
                normal = (turn @ Vector(triangle.split_normals[corner])).normalized()
                low = Vector(map(min, low, position))
                high = Vector(map(max, high, position))
                vertices += struct.pack(
                    "<3h3bB",
                    *(quantize(value) for value in position),
                    *(round(value * 127) for value in normal),
                    names.index(name),
                )
        evaluated.to_mesh_clear()
    count = len(vertices) // 10
    if not count:
        sys.exit("La collection « depot » est vide : rien à exporter.")

    packed = bytearray(b"MDL1")
    packed += struct.pack("<fBB", QUANTUM, len(names), 1)
    for name in names:
        packed += struct.pack("<B", len(name)) + name.encode("ascii")
    packed += struct.pack("<B", len("depot")) + b"depot" + struct.pack("<I", count)
    packed += vertices
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    compressed = deflate.compress(bytes(packed)) + deflate.flush()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(compressed)
    span = " x ".join(f"{b - a:.1f}" for a, b in zip(low, high))
    print(f"Dépôt : {count // 3} triangles, {len(names)} matières, {span} m.")
    print(f"Emprise au sol : de {low.x:.1f} à {high.x:.1f} m vers la rue, de {low.y:.1f} à {high.y:.1f} m le long.")
    print(f"{path.relative_to(ROOT).as_posix()} : {len(compressed) / 1024:.1f} Ko ({len(packed) / 1024:.1f} Ko décompressé).")


def render_preview(path):
    """Rend une image du dépôt, vu depuis la rue."""
    scene = bpy.context.scene
    scene.render.filepath = str(path)
    scene.render.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)
    print(f"Aperçu : {path}")


def main():
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="build_depot.py", description="Modélise et exporte le dépôt de la carte 3D.")
    parser.add_argument("--export", action="store_true", help="exporter le fichier ouvert sans reconstruire le modèle")
    parser.add_argument("--preview", type=Path, help="rendre un aperçu du dépôt dans cette image")
    args = parser.parse_args(arguments)

    if not args.export:
        build_depot()
        BLEND.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(BLEND), compress=True)
        print(f"{BLEND.relative_to(ROOT).as_posix()} : modèle enregistré.")
    export(OUT)
    if args.preview:
        render_preview(args.preview.resolve())


if __name__ == "__main__":
    main()
