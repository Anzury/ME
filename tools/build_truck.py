"""Modélise le camion des tournées dans Blender et l'exporte pour la carte 3D de l'en-tête.

Ce script s'exécute avec le Python de Blender (testé avec Blender 5.3), sans interface :

    blender --background --python tools/build_truck.py

Il écrit deux fichiers, à committer :

    models/truck.blend        le modèle, à ouvrir dans Blender pour le regarder ou le retoucher
    static/scene/truck.bin    le maillage que static/map.js dessine sur la carte, compressé

Le camion est un porteur à plateau chargé de caisses. Sur la carte, la cabine prend la couleur de la
tournée et les caisses quittent le camion une à une au fil des livraisons, pour s'empiler chez le
client : la dernière du nom est la première déchargée. La carte dessine les caisses déchargées
d'après la première du camion : elles ont toutes la même forme.

Un modèle retouché à la main se réexporte sans être reconstruit :

    blender --background models/truck.blend --python tools/build_truck.py -- --export

L'export suit trois conventions, à respecter dans un modèle retouché :

  - seuls les objets de la collection « truck » (et de ses sous-collections) sont exportés ;
  - les objets dont le nom commence par « crate » sont les caisses, déchargées dans l'ordre inverse
    de leurs noms, et leur origine est le centre de leur base ;
  - chaque face porte une des matières de MATERIALS : c'est le nom de la matière qui choisit la
    couleur sur la carte, celle qui est réglée dans Blender ne sert qu'à l'aperçu.

Le modèle est en mètres, à sa taille réelle : l'avant vers +X, la gauche vers +Y, le haut vers +Z, et
l'origine au sol sous le milieu du camion. La carte l'agrandit pour qu'il reste lisible.

Options, après « -- » : --export (ne pas reconstruire le modèle), --preview image.png (rendre un
aperçu du camion plein), --load 0.4 (part du chargement gardée dans l'aperçu).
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
BLEND = ROOT / "models" / "truck.blend"
OUT = ROOT / "static" / "scene" / "truck.bin"
QUANTUM = 0.001  # pas des coordonnées exportées, en mètres

# Les matières, dans l'ordre de leurs numéros dans le fichier exporté. static/map.js donne sa couleur
# à chacune d'après son nom ; les couleurs ci-dessous (rouge, vert, bleu) ne servent qu'à l'aperçu.
MATERIALS = {
    "body": (0.35, 0.26, 0.91),  # cabine : la couleur de la tournée
    "trim": (0.93, 0.94, 0.97),  # plateau et ridelles
    "dark": (0.13, 0.14, 0.22),  # châssis, pare-chocs, pneus
    "glass": (0.10, 0.13, 0.26),  # vitres
    "hub": (0.80, 0.82, 0.88),  # jantes
    "light": (1.00, 0.95, 0.75),  # phares
    "tail": (0.95, 0.22, 0.25),  # feux arrière
    "cargo": (0.35, 0.26, 0.91),  # caisses : la couleur de la tournée
    "cargo2": (0.55, 0.48, 0.95),  # une caisse sur deux, en plus clair
}
SLOT = {name: index for index, name in enumerate(MATERIALS)}

# Dimensions, en mètres.
CAB = {"rear": 1.55, "front": 3.55, "floor": 0.60, "belt": 1.72, "roof": 2.98, "rake": 0.43, "half": 1.30}
BED = {"rear": -3.60, "front": 1.42, "half": 1.36, "under": 0.95, "floor": 1.12, "side": 1.52, "head": 2.75}
WHEEL = {"radius": 0.52, "inner": 0.98, "outer": 1.50, "axles": (2.60, -2.00), "segments": 16}
# Les caisses : assez nombreuses pour que chaque client d'une tournée en reçoive au moins une, et
# d'autant plus que sa demande est grande (static/map.js les répartit).
CRATES = {"along": 6, "across": 3, "layers": 3, "height": 0.52, "gap": 0.08, "bevel": 0.04}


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
        shader.inputs["Roughness"].default_value = 0.6
        if name in ("light", "tail"):
            shader.inputs["Emission Color"].default_value = (red, green, blue, 1.0)
            shader.inputs["Emission Strength"].default_value = 1.5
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


def add_object(name, mesh_builder, into, location=(0.0, 0.0, 0.0)):
    """Crée l'objet `name` dans la collection `into` ; `mesh_builder` remplit son maillage."""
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
    into.objects.link(created)
    return created


def box(bm, x, y, z, slot, bevel=0.0):
    """Un pavé entre deux coins, d'une seule matière, aux arêtes chanfreinées si `bevel` est donné."""
    corners = [bm.verts.new((px, py, pz)) for px in x for py in y for pz in z]
    faces = [
        bm.faces.new([corners[index] for index in quad])
        for quad in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3))
    ]
    for face in faces:
        face.material_index = SLOT[slot]
    if bevel:
        edges = list(dict.fromkeys(edge for face in faces for edge in face.edges))  # sans doublon, dans l'ordre
        bmesh.ops.bevel(bm, geom=edges, offset=bevel, segments=1, affect="EDGES", material=SLOT[slot])
    return faces


def mirrored(bm, x, y, z, slot, bevel=0.0):
    """Le même pavé à gauche et à droite du camion."""
    box(bm, x, y, z, slot, bevel)
    box(bm, x, (-y[1], -y[0]), z, slot, bevel)


def build_cab(bm):
    """La cabine : un profil vu de côté, étiré sur la largeur, puis ses vitres creusées dans les faces."""
    c = CAB
    profile = [
        (c["rear"], c["floor"]),
        (c["front"], c["floor"]),
        (c["front"], c["belt"]),
        (c["front"] - c["rake"], c["roof"]),
        (c["rear"], c["roof"]),
        (c["rear"], c["belt"]),
    ]
    left = [bm.verts.new((x, c["half"], z)) for x, z in profile]
    right = [bm.verts.new((x, -c["half"], z)) for x, z in profile]
    count = len(profile)
    for index in range(count):
        after = (index + 1) % count
        bm.faces.new((left[index], right[index], right[after], left[after]))
    # Chaque flanc en deux faces, sous et au-dessus de la ceinture de caisse : celle du haut reçoit la vitre.
    for side in (left, right):
        bm.faces.new((side[0], side[1], side[2], side[5]))
        bm.faces.new((side[5], side[2], side[3], side[4]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    for face in bm.faces:
        face.material_index = SLOT["body"]
    edges = [edge for edge in bm.edges if edge.calc_face_angle(0.0) > math.radians(15)]
    bmesh.ops.bevel(bm, geom=edges, offset=0.07, segments=1, affect="EDGES", material=SLOT["body"])

    bm.normal_update()  # les faces nées du chanfrein n'ont pas encore de normale
    above = (c["belt"] + c["roof"]) / 2
    windscreen = max(
        (face for face in bm.faces if face.normal.x > 0.5 and face.calc_center_median().z > c["belt"]),
        key=lambda face: face.calc_area(),
    )
    sides = [
        face
        for face in bm.faces
        if abs(face.normal.y) > 0.9 and abs(face.calc_center_median().z - above) < 0.2 and face.calc_area() > 1.0
    ]
    windows = [windscreen, *sides]
    bmesh.ops.inset_individual(bm, faces=windows, thickness=0.13, depth=-0.04)
    for face in windows:
        face.material_index = SLOT["glass"]

    # La calandre, les rétroviseurs et la casquette au-dessus du pare-brise.
    box(bm, (c["front"] - 0.03, c["front"] + 0.04), (-0.78, 0.78), (0.92, 1.50), "dark")
    mirrored(bm, (c["front"] - 0.30, c["front"] - 0.18), (c["half"] - 0.02, c["half"] + 0.22), (2.02, 2.42), "dark")
    brow = c["front"] - c["rake"]  # le haut du pare-brise
    box(bm, (brow - 0.12, brow + 0.16), (-1.12, 1.12), (c["roof"] - 0.05, c["roof"] + 0.07), "dark", 0.03)


def build_chassis(bm):
    """Le châssis : longerons, pare-chocs, réservoirs et barre anti-encastrement, avec les feux."""
    c, b = CAB, BED
    box(bm, (b["rear"] + 0.15, c["front"] - 0.05), (-0.60, 0.60), (0.50, b["under"]), "dark")
    box(bm, (c["front"] - 0.05, c["front"] + 0.19), (-1.33, 1.33), (0.40, 0.82), "dark", 0.04)
    mirrored(bm, (c["front"] + 0.16, c["front"] + 0.22), (0.74, 1.16), (0.50, 0.72), "light")
    mirrored(bm, (-0.95, 1.25), (0.70, 1.22), (0.42, 0.90), "dark", 0.04)
    box(bm, (b["rear"] - 0.02, b["rear"] + 0.12), (-1.25, 1.25), (0.52, 0.84), "dark")
    mirrored(bm, (b["rear"] - 0.05, b["rear"] + 0.02), (0.82, 1.20), (0.58, 0.78), "tail")


def build_wheels(bm):
    """Quatre roues : des cylindres couchés, le flanc lissé, la jante dessinée sur la face extérieure."""
    w = WHEEL
    width = w["outer"] - w["inner"]
    for x in w["axles"]:
        for side in (1, -1):
            centre = Vector((x, side * (w["inner"] + w["outer"]) / 2, w["radius"]))
            before = set(bm.faces)
            bmesh.ops.create_cone(
                bm,
                cap_ends=True,
                segments=w["segments"],
                radius1=w["radius"],
                radius2=w["radius"],
                depth=width,
                matrix=Matrix.Translation(centre) @ Matrix.Rotation(math.radians(90), 4, "X"),
            )
            faces = [face for face in bm.faces if face not in before]
            bmesh.ops.recalc_face_normals(bm, faces=faces)
            for face in faces:
                face.material_index = SLOT["dark"]
                face.smooth = abs(face.normal.y) < 0.5  # la bande de roulement
            cap = next(face for face in faces if face.normal.y * side > 0.5)
            bmesh.ops.inset_individual(bm, faces=[cap], thickness=0.17, depth=0.0)
            bmesh.ops.inset_individual(bm, faces=[cap], thickness=0.02, depth=-0.06)
            cap.material_index = SLOT["hub"]


def build_bed(bm):
    """Le plateau, sa cloison derrière la cabine, ses ridelles et son hayon."""
    b = BED
    box(bm, (b["rear"], b["front"]), (-b["half"], b["half"]), (b["under"], b["floor"]), "trim")
    box(bm, (b["front"] - 0.08, b["front"]), (-b["half"], b["half"]), (b["floor"], b["head"]), "trim")
    mirrored(bm, (b["rear"], b["front"] - 0.08), (b["half"] - 0.07, b["half"]), (b["floor"], b["side"]), "trim")
    box(bm, (b["rear"], b["rear"] + 0.07), (-b["half"] + 0.07, b["half"] - 0.07), (b["floor"], b["side"]), "trim")
    # Les montants de la cloison, de la couleur de la cabine.
    mirrored(bm, (b["front"] - 0.10, b["front"] + 0.02), (b["half"] - 0.12, b["half"] + 0.02), (b["floor"], b["head"] + 0.04), "body")
    box(bm, (b["front"] - 0.10, b["front"] + 0.02), (-b["half"], b["half"]), (b["head"] - 0.06, b["head"] + 0.04), "body")


def build_truck():
    """Remplace le contenu du fichier par le camion : collections « truck » et « cargo »."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    truck = collection("truck")
    add_object("cab", build_cab, truck)
    add_object("chassis", build_chassis, truck)
    add_object("wheels", build_wheels, truck)
    add_object("bed", build_bed, truck)

    b, k = BED, CRATES
    cargo = collection("cargo", truck)
    inside = (b["rear"] + 0.07, b["front"] - 0.08)
    cell_x = (inside[1] - inside[0]) / k["along"]
    cell_y = 2 * (b["half"] - 0.07) / k["across"]
    size = (cell_x - k["gap"], cell_y - k["gap"], k["height"])
    number = 0
    # De l'avant vers l'arrière, une couche après l'autre : le déchargement commence en haut, à l'arrière.
    for layer in range(k["layers"]):
        for row in range(k["along"]):
            for column in range(k["across"]):
                number += 1
                slot = "cargo2" if (layer + row + column) % 2 else "cargo"
                base = (
                    inside[1] - (row + 0.5) * cell_x,
                    (b["half"] - 0.07) - (column + 0.5) * cell_y,
                    b["floor"] + layer * (k["height"] + 0.01),
                )
                add_object(
                    f"crate.{number:02d}",
                    lambda bm, slot=slot: box(
                        bm, (-size[0] / 2, size[0] / 2), (-size[1] / 2, size[1] / 2), (0.0, size[2]), slot, k["bevel"]
                    ),
                    cargo,
                    base,
                )
    setup_preview()


def setup_preview():
    """Un sol, un soleil et une caméra, dans une collection à part : de quoi rendre un aperçu."""
    preview = collection("preview")
    ground = bpy.data.meshes.new("ground")
    ground.from_pydata([(-60, -60, 0), (60, -60, 0), (60, 60, 0), (-60, 60, 0)], [], [(0, 1, 2, 3)])
    paper = bpy.data.materials.new("ground")
    surface = nodes_of(paper)["Principled BSDF"]
    surface.inputs["Base Color"].default_value = (0.80, 0.80, 0.78, 1.0)
    surface.inputs["Roughness"].default_value = 1.0
    ground.materials.append(paper)
    preview.objects.link(bpy.data.objects.new("ground", ground))

    sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
    sun.data.energy = 2.4
    sun.data.angle = math.radians(8)
    sun.rotation_euler = (math.radians(38), 0.0, math.radians(-35))
    preview.objects.link(sun)

    camera = bpy.data.objects.new("camera", bpy.data.cameras.new("camera"))
    camera.data.lens = 85
    preview.objects.link(camera)
    aim_camera(camera, azimuth=38, elevation=30, distance=30)

    scene = bpy.context.scene
    scene.camera = camera
    world = bpy.data.worlds.new("world")
    sky = nodes_of(world)["Background"]
    sky.inputs["Color"].default_value = (0.86, 0.88, 0.95, 1.0)
    sky.inputs["Strength"].default_value = 0.45
    scene.world = world
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x, scene.render.resolution_y = 1200, 760


def aim_camera(camera, azimuth, elevation, distance, target=(0.0, 0.0, 1.4)):
    """Place la caméra autour du camion : `azimuth` compté depuis l'avant, `elevation` depuis le sol."""
    a, e = math.radians(azimuth), math.radians(elevation)
    offset = Vector((math.cos(a) * math.cos(e), math.sin(a) * math.cos(e), math.sin(e))) * distance
    camera.location = Vector(target) + offset
    camera.rotation_euler = (-offset).to_track_quat("-Z", "Y").to_euler()


# ── Export ───────────────────────────────────────────────────────────────────────────────


def objects_of(root):
    """Les objets maillés d'une collection et de ses sous-collections, dans l'ordre de leurs noms."""
    found = [item for item in root.all_objects if item.type == "MESH"]
    return sorted(found, key=lambda item: item.name)


def export(path):
    """Écrit le maillage de la collection « truck » : des triangles, une matière et une caisse par sommet.

    Format, en petit-boutiste : « TRK1 », le nombre de sommets (entier de 32 bits), le pas des
    coordonnées en mètres (flottant de 32 bits), le nombre de matières et le nombre de caisses (un
    octet chacun) ; puis le nom de chaque matière (un octet de longueur, puis le nom) ; puis l'origine
    de chaque caisse (trois entiers de 16 bits) ; enfin, par sommet, douze octets : la position (trois
    entiers de 16 bits), la normale (trois octets signés, 127 pour 1), le numéro de la matière, celui
    de la caisse (0 hors des caisses) et un octet nul. Les sommets vont par trois : un triangle.
    Le tout est compressé (deflate brut), comme static/scene/lorient.bin. static/map.js lit ce format.
    """
    root = bpy.data.collections.get("truck")
    if root is None:
        sys.exit("Le fichier n'a pas de collection « truck » : rien à exporter.")
    depsgraph = bpy.context.evaluated_depsgraph_get()
    crates = [item.name for item in objects_of(root) if item.name.startswith("crate")]
    if len(crates) > 255:
        sys.exit("Trop de caisses : le format en admet 255.")

    def quantize(value):
        steps = round(value / QUANTUM)
        if not -32768 <= steps <= 32767:
            sys.exit("Le modèle dépasse l'étendue du format : augmenter QUANTUM.")
        return steps

    names, anchors, vertices, triangles = [], [], bytearray(), 0
    low, high = Vector((math.inf,) * 3), Vector((-math.inf,) * 3)
    for item in objects_of(root):
        evaluated = item.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        mesh.calc_loop_triangles()
        world = evaluated.matrix_world
        turn = world.to_3x3().inverted_safe().transposed()
        crate = crates.index(item.name) + 1 if item.name in crates else 0
        if crate:
            anchors.append(world.translation.copy())
        for triangle in mesh.loop_triangles:
            slots = mesh.materials
            name = slots[triangle.material_index].name if triangle.material_index < len(slots) else None
            if name not in MATERIALS:
                sys.exit(f"{item.name} : la matière « {name} » n'est pas une des matières du camion.")
            if name not in names:
                names.append(name)
            for corner, vertex in enumerate(triangle.vertices):
                position = world @ mesh.vertices[vertex].co
                normal = (turn @ Vector(triangle.split_normals[corner])).normalized()
                low = Vector(map(min, low, position))
                high = Vector(map(max, high, position))
                vertices += struct.pack(
                    "<3h3b3B",
                    *(quantize(value) for value in position),
                    *(round(value * 127) for value in normal),
                    names.index(name),
                    crate,
                    0,
                )
            triangles += 1
        evaluated.to_mesh_clear()

    packed = bytearray(b"TRK1")
    packed += struct.pack("<IfBB", triangles * 3, QUANTUM, len(names), len(crates))
    for name in names:
        packed += struct.pack("<B", len(name)) + name.encode("ascii")
    for anchor in anchors:
        packed += struct.pack("<3h", *(quantize(value) for value in anchor))
    packed += vertices
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    compressed = deflate.compress(bytes(packed)) + deflate.flush()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(compressed)
    span = " x ".join(f"{value:.2f}" for value in high - low)
    print(f"Camion : {triangles} triangles, {len(crates)} caisses, {len(names)} matières, {span} m.")
    print(f"{path.relative_to(ROOT).as_posix()} : {len(compressed) / 1024:.1f} Ko ({len(packed) / 1024:.0f} Ko décompressé).")


def render_preview(path, load, azimuth, elevation):
    """Rend une image du camion, chargé à la part `load` de sa capacité."""
    scene = bpy.context.scene
    root = bpy.data.collections["truck"]
    crates = [item for item in objects_of(root) if item.name.startswith("crate")]
    kept = load * len(crates)
    hidden = [item for index, item in enumerate(crates) if index >= math.ceil(kept - 1e-9)]
    for item in hidden:
        item.hide_render = True
    if scene.camera:
        aim_camera(scene.camera, azimuth, elevation, distance=30)
    scene.render.filepath = str(path)
    scene.render.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)
    for item in hidden:
        item.hide_render = False
    print(f"Aperçu : {path}")


def main():
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="build_truck.py", description="Modélise et exporte le camion de la carte 3D.")
    parser.add_argument("--export", action="store_true", help="exporter le fichier ouvert sans reconstruire le modèle")
    parser.add_argument("--preview", type=Path, help="rendre un aperçu du camion dans cette image")
    parser.add_argument("--load", type=float, default=1.0, help="part du chargement gardée dans l'aperçu (0 à 1)")
    parser.add_argument("--azimuth", type=float, default=38.0, help="angle de la caméra de l'aperçu, depuis l'avant")
    parser.add_argument("--elevation", type=float, default=30.0, help="hauteur de la caméra de l'aperçu, en degrés")
    args = parser.parse_args(arguments)

    if not args.export:
        build_truck()
        BLEND.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(BLEND), compress=True)
        print(f"{BLEND.relative_to(ROOT).as_posix()} : modèle enregistré.")
    export(OUT)
    if args.preview:
        render_preview(args.preview.resolve(), args.load, args.azimuth, args.elevation)


if __name__ == "__main__":
    main()
