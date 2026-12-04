"""Modélise les arbres de la carte 3D de l'en-tête dans Blender et les exporte.

Ce script s'exécute avec le Python de Blender (testé avec Blender 5.3), sans interface :

    blender --background --python tools/build_trees.py

Il écrit deux fichiers, à committer :

    models/trees.blend        les modèles, à ouvrir dans Blender pour les regarder ou les retoucher
    static/scene/trees.bin    les maillages que static/map.js dessine sur la carte, compressés

Il y a deux arbres, à grandes facettes comme les bâtiments de la carte : un feuillu (« broadleaf »)
et un résineux (« conifer »). La carte les plante là où tools/build_scene.py a trouvé des arbres, en
variant leur taille et leur orientation.

Des modèles retouchés à la main se réexportent sans être reconstruits :

    blender --background models/trees.blend --python tools/build_trees.py -- --export

L'export suit trois conventions, à respecter dans un fichier retouché :

  - chaque sous-collection de la collection « trees » est un arbre, et porte son nom ;
  - le pied de l'arbre est l'origine de son objet « trunk » : c'est ce point que la carte pose au sol ;
  - chaque face porte une des matières de MATERIALS : c'est le nom de la matière qui choisit la
    couleur sur la carte, celle qui est réglée dans Blender ne sert qu'à l'aperçu.

Les modèles sont en mètres, à leur taille réelle, le haut vers +Z.

Options, après « -- » : --export (ne pas reconstruire les modèles), --preview image.png (rendre un
aperçu des deux arbres).
"""

import argparse
import math
import random
import struct
import sys
import zlib
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parent.parent
BLEND = ROOT / "models" / "trees.blend"
OUT = ROOT / "static" / "scene" / "trees.bin"
QUANTUM = 0.001  # pas des coordonnées exportées, en mètres

# Les matières, dans l'ordre de leurs numéros dans le fichier exporté. static/map.js donne sa couleur
# à chacune d'après son nom ; les couleurs ci-dessous (rouge, vert, bleu) ne servent qu'à l'aperçu.
MATERIALS = {
    "trunk": (0.30, 0.22, 0.14),  # tronc
    "leaf": (0.22, 0.45, 0.33),  # feuillage
    "leaf2": (0.36, 0.58, 0.40),  # le haut du feuillage, plus clair
}
SLOT = {name: index for index, name in enumerate(MATERIALS)}

# Dimensions, en mètres. Chaque boule du feuillu : son centre, son rayon et sa matière. Chaque étage
# du résineux : la hauteur de sa base, celle de sa pointe, son rayon et sa matière.
BROADLEAF = {
    "trunk": {"height": 3.2, "foot": 0.30, "top": 0.18},
    "blobs": [
        ((0.0, 0.0, 5.3), 2.7, "leaf"),
        ((1.5, 0.5, 4.5), 1.8, "leaf"),
        ((-1.3, -0.9, 4.8), 1.7, "leaf"),
        ((0.2, 0.2, 7.0), 1.6, "leaf2"),
    ],
}
CONIFER = {
    "trunk": {"height": 2.0, "foot": 0.24, "top": 0.16},
    "tiers": [(1.4, 4.9, 2.3, "leaf"), (3.6, 7.0, 1.8, "leaf"), (5.8, 9.4, 1.2, "leaf2")],
}
SPACING = 9.0  # écart entre les deux arbres dans le fichier, en mètres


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


def paint(bm, before, slot):
    """Donne la matière `slot` aux faces créées depuis l'état `before`."""
    for face in bm.faces:
        if face not in before:
            face.material_index = SLOT[slot]


def build_trunk(bm, height, foot, top):
    """Le tronc : un cône à six pans, sans fond."""
    bmesh.ops.create_cone(
        bm,
        cap_ends=False,
        segments=6,
        radius1=foot,
        radius2=top,
        depth=height,
        matrix=Matrix.Translation((0.0, 0.0, height / 2)),
    )
    paint(bm, set(), "trunk")


def build_blobs(bm, blobs):
    """Le feuillage du feuillu : des boules à vingt facettes, un peu aplaties et bosselées."""
    dice = random.Random(7)  # toujours les mêmes bosses
    for centre, radius, slot in blobs:
        before = set(bm.faces)
        made = bmesh.ops.create_icosphere(
            bm,
            subdivisions=1,
            radius=radius,
            matrix=Matrix.Translation(centre) @ Matrix.Diagonal((1.0, 1.0, 0.82, 1.0)),
        )
        for vertex in made["verts"]:
            offset = vertex.co - Vector(centre)
            vertex.co = Vector(centre) + offset * (1.0 + dice.uniform(-0.10, 0.10))
        paint(bm, before, slot)


def build_tiers(bm, tiers):
    """Le feuillage du résineux : des cônes à huit pans, empilés."""
    for base, tip, radius, slot in tiers:
        before = set(bm.faces)
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            segments=8,
            radius1=radius,
            radius2=0.0,
            depth=tip - base,
            matrix=Matrix.Translation((0.0, 0.0, (base + tip) / 2)),
        )
        paint(bm, before, slot)


def build_trees():
    """Remplace le contenu du fichier par les arbres : collection « trees », une sous-collection par arbre."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    trees = collection("trees")

    broadleaf = collection("broadleaf", trees)
    foot = (-SPACING / 2, 0.0, 0.0)
    add_object("trunk", lambda bm: build_trunk(bm, **BROADLEAF["trunk"]), broadleaf, foot)
    add_object("crown", lambda bm: build_blobs(bm, BROADLEAF["blobs"]), broadleaf, foot)

    conifer = collection("conifer", trees)
    foot = (SPACING / 2, 0.0, 0.0)
    add_object("trunk", lambda bm: build_trunk(bm, **CONIFER["trunk"]), conifer, foot)
    add_object("crown", lambda bm: build_tiers(bm, CONIFER["tiers"]), conifer, foot)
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
    offset = Vector((math.cos(math.radians(60)), -math.sin(math.radians(60)), 0.62)).normalized() * 52
    camera.location = Vector((0.0, 0.0, 4.4)) + offset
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
    """Écrit les maillages de la collection « trees » : des triangles, une matière par sommet.

    Format, en petit-boutiste : « MDL1 », le pas des coordonnées en mètres (flottant de 32 bits), le
    nombre de matières et le nombre de modèles (un octet chacun) ; puis le nom de chaque matière (un
    octet de longueur, puis le nom) ; puis, pour chaque modèle, son nom (de même) et son nombre de
    sommets (entier de 32 bits) ; enfin les sommets de tous les modèles à la suite, dix octets
    chacun : la position autour du pied de l'arbre (trois entiers de 16 bits), la normale (trois
    octets signés, 127 pour 1) et le numéro de la matière. Les sommets vont par trois : un triangle.
    Le tout est compressé (deflate brut), comme static/scene/lorient.bin. static/map.js lit ce format.
    """
    root = bpy.data.collections.get("trees")
    if root is None or not root.children:
        sys.exit("Le fichier n'a pas de collection « trees » garnie : rien à exporter.")
    depsgraph = bpy.context.evaluated_depsgraph_get()

    def quantize(value):
        steps = round(value / QUANTUM)
        if not -32768 <= steps <= 32767:
            sys.exit("Un modèle dépasse l'étendue du format : augmenter QUANTUM.")
        return steps

    names, models, vertices = [], [], bytearray()
    for model in sorted(root.children, key=lambda child: child.name):
        items = sorted((item for item in model.all_objects if item.type == "MESH"), key=lambda item: item.name)
        trunk = next((item for item in items if item.name.startswith("trunk")), None)
        if trunk is None:
            sys.exit(f"{model.name} : pas d'objet « trunk » pour situer le pied de l'arbre.")
        foot = trunk.matrix_world.translation.copy()
        count, top = 0, 0.0
        for item in items:
            evaluated = item.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            mesh.calc_loop_triangles()
            world = evaluated.matrix_world
            turn = world.to_3x3().inverted_safe().transposed()
            for triangle in mesh.loop_triangles:
                slots = mesh.materials
                name = slots[triangle.material_index].name if triangle.material_index < len(slots) else None
                if name not in MATERIALS:
                    sys.exit(f"{model.name} : la matière « {name} » n'est pas une des matières des arbres.")
                if name not in names:
                    names.append(name)
                for corner, vertex in enumerate(triangle.vertices):
                    position = world @ mesh.vertices[vertex].co - foot
                    normal = (turn @ Vector(triangle.split_normals[corner])).normalized()
                    top = max(top, position.z)
                    vertices += struct.pack(
                        "<3h3bB",
                        *(quantize(value) for value in position),
                        *(round(value * 127) for value in normal),
                        names.index(name),
                    )
                count += 3
            evaluated.to_mesh_clear()
        models.append((model.name, count))
        print(f"{model.name} : {count // 3} triangles, {top:.1f} m de haut.")

    packed = bytearray(b"MDL1")
    packed += struct.pack("<fBB", QUANTUM, len(names), len(models))
    for name in names:
        packed += struct.pack("<B", len(name)) + name.encode("ascii")
    for name, count in models:
        packed += struct.pack("<B", len(name)) + name.encode("ascii") + struct.pack("<I", count)
    packed += vertices
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    compressed = deflate.compress(bytes(packed)) + deflate.flush()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(compressed)
    print(f"{path.relative_to(ROOT).as_posix()} : {len(compressed) / 1024:.1f} Ko ({len(packed) / 1024:.1f} Ko décompressé).")


def render_preview(path):
    """Rend une image des deux arbres côte à côte."""
    scene = bpy.context.scene
    scene.render.filepath = str(path)
    scene.render.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)
    print(f"Aperçu : {path}")


def main():
    arguments = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="build_trees.py", description="Modélise et exporte les arbres de la carte 3D.")
    parser.add_argument("--export", action="store_true", help="exporter le fichier ouvert sans reconstruire les modèles")
    parser.add_argument("--preview", type=Path, help="rendre un aperçu des arbres dans cette image")
    args = parser.parse_args(arguments)

    if not args.export:
        build_trees()
        BLEND.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(BLEND), compress=True)
        print(f"{BLEND.relative_to(ROOT).as_posix()} : modèles enregistrés.")
    export(OUT)
    if args.preview:
        render_preview(args.preview.resolve())


if __name__ == "__main__":
    main()
