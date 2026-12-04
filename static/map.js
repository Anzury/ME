"use strict";

/* Carte 3D de l'en-tête : une solution de tournées dans Lorient en relief, avec MapLibre GL JS.

   C'est une amélioration progressive. La page affiche d'abord un dessin SVG de la solution ; la
   bibliothèque et les données ne sont chargées que si la carte peut s'afficher, et le dessin reste
   en place sans WebGL ou en mode économie de données.

   Les données viennent de tools/build_scene.py : static/scene/lorient.json (l'instance) et
   static/scene/lorient.bin (la géométrie). Le camion, les arbres et le dépôt viennent de
   tools/build_truck.py, tools/build_trees.py et tools/build_depot.py, qui les modélisent dans
   Blender : static/scene/truck.bin, trees.bin et depot.bin. Les couleurs sont lues dans la feuille de
   style (variables --map-* et --route-*), qui reste le seul endroit où elles sont écrites.

   L'animation tourne en boucle : la solution complète vue de loin, puis les camions quittent le
   dépôt l'un après l'autre. Chaque camion part chargé de sa tournée, roule à la limite de vitesse de
   chaque rue (en accéléré, voir PACE) et s'arrête chez chaque client : il y décharge des caisses,
   d'autant plus nombreuses que la demande est grande, qui s'empilent chez le client. La caméra descend
   à hauteur de rue pour suivre un camion un moment, remonte montrer la vue d'ensemble quelques
   secondes, puis redescend vers un autre, tant qu'il reste des livraisons à voir. Chaque tour
   s'ouvre sur un camion différent. De loin, les camions sont des pions agrandis ; de près, ils
   roulent entre les bâtiments.

   La carte occupe toute la largeur de la page, derrière la présentation. Elle ne se manipule
   qu'une fois celle-ci effacée par le défilement (classe .is-focus posée par static/site.js). La
   ville n'est connue que sur un disque : la caméra ne peut jamais en montrer le bord (voir constrain). */
(function () {
  const host = document.querySelector("[data-scene]");
  if (!host || !canRender()) return;

  const hero = host.closest(".hero");
  const frame = host.querySelector(".scene-frame");
  const labels = JSON.parse(host.querySelector(".scene-labels").textContent);
  const assets = labels.assets; // adresses des fichiers à charger, écrites par build.py
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  const ROUTE_COLORS = 12; // nombre de variables --route-* de la feuille de style
  // Les camions roulent à la limite de vitesse de chaque rue, et l'animation passe leur trajet en
  // accéléré : une seconde à l'écran vaut PACE secondes de conduite. Suivi de près, un camion est
  // dessiné TRUCK_SCALE fois plus grand que nature : à ce rythme, il avance à peine plus vite, compté
  // en longueurs de camion, qu'un vrai. À 1, l'animation est en temps réel.
  const PACE = 3;
  const ACCEL = 1.5; // accélération et freinage d'un camion, en m/s² (avant l'accéléré)
  // Une livraison, à l'écran : le camion reste DWELL secondes chez un client pour y laisser une
  // caisse, et UNLOAD secondes de plus par caisse suivante. La première quitte le camion LEAD
  // secondes après l'arrêt, et chacune met HOP secondes à voler jusqu'au tas du client.
  const DWELL = 1.5;
  const UNLOAD = 0.09;
  const LEAD = 0.3;
  const HOP = 0.8;
  const PILE_GAP = 0.06; // écart entre deux caisses d'un tas, en mètres
  const GAP = 1.5; // écart entre deux départs du dépôt à l'écran, en secondes
  // La ligne de conduite d'un camion (voir driveLine) : elle se calcule par pas de STEP mètres, en
  // visant la voie AHEAD mètres plus loin, sans tourner plus court que le rayon TURNING, en mètres.
  const STEP = 0.5;
  const AHEAD = 9;
  const TURNING = 4.5;
  const CORNER = 2; // accélération qu'un camion accepte de côté, en m/s² : elle fixe sa vitesse en virage
  const POP = 0.4; // durée de l'apparition d'un camion au dépôt, et de sa disparition, en secondes
  // De loin, un camion est un pion : il mesure TRUCK_PIXELS pixels de long et se dessine par-dessus la
  // ville. De près, il roule dans la rue : TRUCK_SCALE fois sa taille réelle, caché par les bâtiments
  // qui sont devant lui. Il passe de l'un à l'autre entre les deux niveaux de zoom de TRUCK_ZOOMS.
  const TRUCK_ZOOMS = [12.5, 17];
  const TRUCK_PIXELS = 26;
  const TRUCK_SCALE = 2;
  const GHOST = 0.3; // opacité de la silhouette d'un camion vu de près, là où un bâtiment le cache
  // Les caisses posées chez un client sont agrandies comme les camions, et un peu plus de loin, pour
  // que les tas se voient sur la vue d'ensemble : une caisse y mesure PILE_PIXELS pixels de long.
  const PILE_PIXELS = 7;
  // Les façades des bâtiments (voir createFacades) : la hauteur d'un étage et la largeur d'une
  // travée, en mètres, et la longueur de mur que couvre un pixel quand les fenêtres commencent à
  // s'effacer. Plus loin encore, le mur redevient uni.
  const STOREY = 3;
  const BAY = 2.8;
  const FACADE_GRAIN = 0.3;
  const FACADE_CELL = 500; // côté des cases qui regroupent les murs et les arbres, en mètres : seules les cases en vue sont dessinées
  // Les arbres (voir createTrees). TREE_KINDS : le modèle des feuillus, puis celui des résineux.
  // TREE_GRAIN : ils poussent quand la caméra s'approche, entre ces deux longueurs de terrain par
  // pixel, en mètres ; de plus loin, ils ne sont pas dessinés.
  const TREE_KINDS = ["broadleaf", "conifer"];
  const TREE_GRAIN = [1.8, 0.9];
  const LANE = 0.35; // décalage d'un camion vers la droite de sa route, en largeurs de camion
  const LIGHT = [-0.353, -0.504, 0.788]; // direction de la lumière (est, nord, haut) : celle de la carte
  const HOLD = 6000; // durée pendant laquelle la solution complète reste affichée, en ms
  const FADE = 900; // durée du fondu avant que les camions repartent, en ms
  const DIVE = 5000; // durée d'une descente ou d'une remontée de la caméra, en ms
  const ORBIT = 1.8; // rotation de la caméra, en degrés par seconde
  const FOLLOW = 2; // la caméra lisse le trajet du camion qu'elle suit sur cette durée, avant et après l'instant présent, en secondes
  const STAY = 30000; // durée pendant laquelle la caméra reste près d'un même camion, en ms
  const LINGER = 8000; // temps que la caméra accepte d'attendre la fin d'une livraison avant de quitter un camion, en ms
  const GLANCE = 4000; // durée de la vue d'ensemble entre deux camions suivis, en ms
  const IDLE = 7000; // délai avant que la caméra reprenne son programme quand le visiteur l'a déplacée, en ms
  const BEARING = -24; // orientation de départ
  const WIDE_PITCH = [25, 60]; // inclinaison de la vue d'ensemble : dans un cadre en hauteur, dans un cadre très large
  const CLOSE_PITCH = 50; // inclinaison de la vue rapprochée : assez basse pour voir le fond des rues
  const MAX_PITCH = 64; // inclinaison maximale : au-delà, la vue porte trop loin pour le disque de ville
  const EDGE = 2500; // distance minimale du point visé au bord du disque de ville, en mètres
  const CLOSE_SPAN = 265; // largeur de terrain visible au centre de la vue rapprochée, en mètres…
  const CLOSE_SCALE = 3.8; // … sans descendre sous cette échelle, en pixels par mètre : sur un écran étroit, le camion reste lisible
  const FOV = 36.87; // angle de champ vertical de MapLibre, en degrés
  const FOCUS = 0.8; // part du fondu de la présentation à partir de laquelle la carte se manipule (site.js)

  function canRender() {
    if (!("DecompressionStream" in window)) return false;
    if (navigator.connection && navigator.connection.saveData) return false;
    try {
      const canvas = document.createElement("canvas");
      return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
    } catch {
      return false;
    }
  }

  /* ── Chargement ────────────────────────────────────────────────────────── */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Chargement impossible : ${src}`));
      document.head.appendChild(script);
    });
  }

  function loadStyle(href) {
    return new Promise((resolve, reject) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      link.onload = resolve;
      link.onerror = () => reject(new Error(`Chargement impossible : ${href}`));
      // Avant la feuille du site, pour que celle-ci garde le dernier mot sur l'habillage des boutons.
      document.head.insertBefore(link, document.head.querySelector('link[rel="stylesheet"]'));
    });
  }

  async function fetchScene() {
    const inflated = async (url, name) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${name} : ${response.status}`);
      const stream = response.body.pipeThrough(new DecompressionStream("deflate-raw"));
      return new Response(stream).arrayBuffer();
    };
    const [scene, packed, truck, trees, depot] = await Promise.all([
      fetch(assets.scene).then((response) => {
        if (!response.ok) throw new Error(`lorient.json : ${response.status}`);
        return response.json();
      }),
      inflated(assets.geometry, "lorient.bin"),
      inflated(assets.truck, "truck.bin"),
      inflated(assets.trees, "trees.bin"),
      inflated(assets.depot, "depot.bin"),
    ]);
    return {
      scene,
      layers: unpack(new Uint8Array(packed), scene),
      truck: unpackTruck(truck),
      trees: unpackModels(trees),
      depot: unpackModels(depot),
    };
  }

  /* Lit le format écrit par pack() dans tools/build_scene.py : des entiers de longueur variable,
     chaque point étant codé par son écart au précédent sur une grille en mètres. */
  function unpack(bytes, scene) {
    if (String.fromCharCode(...bytes.subarray(0, 4)) !== "LSC1") throw new Error("lorient.bin : format inconnu");
    const [lon0, lat0] = scene.origin;
    const [perLon, perLat] = scene.scale;
    let position = 4;
    const uint = () => {
      let value = 0;
      let factor = 1;
      let byte;
      do {
        byte = bytes[position++];
        value += (byte & 127) * factor;
        factor *= 128;
      } while (byte & 128);
      return value;
    };
    const sint = () => {
      const value = uint();
      return value % 2 ? -(value + 1) / 2 : value / 2;
    };
    const layers = {};
    for (const name of scene.layers) {
      const features = new Array(uint());
      let x = 0;
      let y = 0;
      for (let index = 0; index < features.length; index += 1) {
        const attr = uint();
        const parts = new Array(uint());
        for (let part = 0; part < parts.length; part += 1) {
          const points = new Array(uint());
          for (let k = 0; k < points.length; k += 1) {
            x += sint();
            y += sint();
            points[k] = [lon0 + x / perLon, lat0 + y / perLat];
          }
          parts[part] = points;
        }
        features[index] = { attr, parts };
      }
      layers[name] = features;
    }
    return layers;
  }

  const STRIDE = 11; // nombres par sommet du camion : position, normale, matière, origine et numéro de sa caisse

  /* Lit le format écrit par export() dans tools/build_truck.py : des triangles dont chaque sommet
     porte sa position et sa normale, le numéro de sa matière et celui de sa caisse (0 hors des
     caisses). Le tableau renvoyé est celui que lit la carte graphique : STRIDE nombres par sommet,
     en mètres, l'avant du camion vers +X et le haut vers +Z.

     Une caisse déchargée se dessine seule : `crate` en donne les sommets (position et normale,
     comptées depuis l'origine de la caisse) et les dimensions, d'après la première caisse du camion.
     `anchors` donne l'origine de chaque caisse sur le camion, `tones` le numéro de sa matière. */
  function unpackTruck(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    if (String.fromCharCode(...bytes.subarray(0, 4)) !== "TRK1") throw new Error("truck.bin : format inconnu");
    const count = view.getUint32(4, true);
    const quantum = view.getFloat32(8, true);
    const materials = new Array(bytes[12]);
    const anchors = new Array(bytes[13]);
    const tones = new Array(bytes[13]).fill(0);
    let position = 14;
    for (let index = 0; index < materials.length; index += 1) {
      const end = position + 1 + bytes[position];
      materials[index] = String.fromCharCode(...bytes.subarray(position + 1, end));
      position = end;
    }
    const point = () => {
      const values = [0, 2, 4].map((shift) => view.getInt16(position + shift, true) * quantum);
      position += 6;
      return values;
    };
    for (let index = 0; index < anchors.length; index += 1) anchors[index] = point();
    const vertices = new Float32Array(count * STRIDE);
    const low = [Infinity, Infinity]; // l'emprise du camion au sol
    const high = [-Infinity, -Infinity];
    for (let index = 0; index < count; index += 1) {
      const at = index * STRIDE;
      const corner = point();
      const normal = [0, 1, 2].map((axis) => view.getInt8(position + axis) / 127);
      const crate = bytes[position + 4];
      vertices.set([...corner, ...normal, bytes[position + 3]], at);
      if (crate) {
        vertices.set([...anchors[crate - 1], crate], at + 7);
        tones[crate - 1] = bytes[position + 3];
      }
      position += 6;
      for (const axis of [0, 1]) {
        low[axis] = Math.min(low[axis], corner[axis]);
        high[axis] = Math.max(high[axis], corner[axis]);
      }
    }
    const lone = [];
    const size = [0, 0, 0];
    for (let at = 0; at < vertices.length; at += STRIDE) {
      if (vertices[at + 10] !== 1) continue;
      for (const axis of [0, 1, 2]) {
        const value = vertices[at + axis] - anchors[0][axis];
        lone.push(value);
        // L'origine d'une caisse est le centre de sa base.
        size[axis] = Math.max(size[axis], axis < 2 ? 2 * Math.abs(value) : value);
      }
      lone.push(vertices[at + 3], vertices[at + 4], vertices[at + 5]);
    }
    return {
      vertices,
      count,
      materials,
      crates: anchors.length,
      anchors,
      tones,
      crate: { vertices: new Float32Array(lone), count: lone.length / 6, size },
      length: high[0] - low[0],
      width: high[1] - low[1],
      centre: [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2],
    };
  }

  /* Lit le format écrit par export() dans tools/build_trees.py et tools/build_depot.py : un ou
     plusieurs modèles faits de triangles, dont chaque sommet porte sa position, sa normale et le
     numéro de sa matière. Chaque modèle reçoit le tableau que lit la carte graphique : sept nombres
     par sommet, en mètres. */
  function unpackModels(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    if (String.fromCharCode(...bytes.subarray(0, 4)) !== "MDL1") throw new Error("modèle : format inconnu");
    const quantum = view.getFloat32(4, true);
    let position = 10;
    const text = () => {
      const end = position + 1 + bytes[position];
      const value = String.fromCharCode(...bytes.subarray(position + 1, end));
      position = end;
      return value;
    };
    const materials = Array.from({ length: bytes[8] }, text);
    const models = Array.from({ length: bytes[9] }, () => {
      const name = text();
      position += 4;
      return { name, count: view.getUint32(position - 4, true) };
    });
    for (const model of models) {
      model.vertices = new Float32Array(model.count * 7);
      for (let index = 0; index < model.count; index += 1, position += 10) {
        for (let axis = 0; axis < 3; axis += 1) {
          model.vertices[index * 7 + axis] = view.getInt16(position + 2 * axis, true) * quantum;
          model.vertices[index * 7 + 3 + axis] = view.getInt8(position + 6 + axis) / 127;
        }
        model.vertices[index * 7 + 6] = bytes[position + 9];
      }
    }
    return { materials, models };
  }

  /* ── Géométrie ─────────────────────────────────────────────────────────── */

  const collection = (features) => ({ type: "FeatureCollection", features });
  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const mix = (a, b, t) => a + (b - a) * t;

  function polygons(features, properties = () => ({})) {
    return collection(
      features.map((feature) => ({
        type: "Feature",
        properties: properties(feature),
        geometry: { type: "Polygon", coordinates: feature.parts.map((ring) => [...ring, ring[0]]) },
      })),
    );
  }

  function lines(features, properties = () => ({})) {
    return collection(
      features.map((feature) => ({
        type: "Feature",
        properties: properties(feature),
        geometry: { type: "LineString", coordinates: feature.parts[0] },
      })),
    );
  }

  /* Le point situé à `east` et `north` mètres d'un autre. */
  function offset(scene, [lon, lat], east, north) {
    return [lon + east / scene.unit / scene.scale[0], lat + north / scene.unit / scene.scale[1]];
  }

  /* Le contour du terrain du dépôt : un rectangle autour de son centre, la rue devant lui. */
  function lotRing(scene) {
    const { at, heading, lot } = scene.site;
    const [cos, sin] = [Math.cos(radians(heading)), Math.sin(radians(heading))];
    return [[1, 1], [1, -1], [-1, -1], [-1, 1], [1, 1]].map(([front, left]) => {
      const [x, y] = [(front * lot[0]) / 2, (left * lot[1]) / 2];
      return offset(scene, at, x * cos - y * sin, x * sin + y * cos);
    });
  }

  /* Une tournée : sa ligne complète, la distance cumulée, en mètres, à chacun de ses points, et ses
     arrêts. La ligne compte un arc par trajet : chacun, sauf le dernier, finit chez un client. */
  function buildRoute(scene, feature) {
    const [perLon, perLat] = scene.scale;
    const order = scene.routes[feature.attr].order; // les clients, dans l'ordre de visite
    const coordinates = [];
    const along = [];
    const stops = [];
    let distance = 0;
    for (const [number, arc] of feature.parts.entries()) {
      for (let index = 0; index < arc.length; index += 1) {
        const point = arc[index];
        const last = coordinates[coordinates.length - 1];
        if (last) {
          const step = Math.hypot((point[0] - last[0]) * perLon, (point[1] - last[1]) * perLat) * scene.unit;
          if (index === 0 && step === 0) continue; // point de jonction répété entre deux arcs
          distance += step;
        }
        coordinates.push(point);
        along.push(distance);
      }
      // `vertex` : le rang, dans la ligne, du point où le camion livre ce client.
      if (number < order.length) stops.push({ node: order[number], at: distance, vertex: coordinates.length - 1 });
    }
    const limits = scene.routes[feature.attr].limits; // (distance en mètres, limite en km/h à partir de là)
    return { index: feature.attr, coordinates, along, length: distance, stops, limits };
  }

  /* La ligne de conduite d'une tournée : le chemin que suit le milieu du camion, par pas de STEP
     mètres. Le tracé de la tournée passe au milieu des rues et tourne à angle vif ; un camion, lui,
     roule à droite, arrondit ses virages et fait demi-tour en décrivant une boucle.

     La ligne se calcule en faisant rouler un véhicule simple : à chaque pas, il avance droit devant
     lui et tourne vers le point de sa voie situé AHEAD mètres plus loin, sans jamais braquer plus
     court que TURNING. Il s'arrête chez chaque client, tourné comme il est arrivé : s'il doit
     repartir par où il est venu, la même règle lui fait faire demi-tour.

     `lane` est le décalage de la voie à droite du tracé, en mètres. Le résultat donne, pour chaque
     point : sa position en mètres autour du centre de la scène (`x`, `y`), le cap, la courbure
     (`bend`), la distance parcourue (`along`), la distance correspondante sur le tracé de la tournée
     (`ref`) et si le camion y reste le temps d'une livraison (`dwell`). */
  function driveLine(scene, route, lane) {
    const scale = [scene.scale[0] * scene.unit, scene.scale[1] * scene.unit]; // mètres par degré
    const points = route.coordinates.map((point) => [0, 1].map((axis) => (point[axis] - scene.centre[axis]) * scale[axis]));
    const line = { x: [], y: [], heading: [], bend: [], along: [], ref: [], dwell: [] };
    let [x, y, heading, driven] = [0, 0, 0, 0];
    const mark = (bend, ref) => {
      line.x.push(x);
      line.y.push(y);
      line.heading.push(heading);
      line.bend.push(bend);
      line.along.push(driven);
      line.ref.push(ref);
      line.dwell.push(0);
    };
    let first = 0;
    [...route.stops.map((stop) => stop.vertex), points.length - 1].forEach((last, leg) => {
      // Le trajet jusqu'à l'arrêt suivant : ses points, la direction et la longueur de chaque segment.
      const path = points.slice(first, last + 1);
      const count = path.length - 1;
      const cum = [0];
      const dirs = [];
      for (let index = 0; index < count; index += 1) {
        const [dx, dy] = [path[index + 1][0] - path[index][0], path[index + 1][1] - path[index][1]];
        const length = Math.hypot(dx, dy);
        dirs.push([dx / length, dy / length]);
        cum.push(cum[index] + length);
      }
      const total = cum[count];
      let segment = 0; // le segment du trajet le plus proche du véhicule
      let done = 0; // la distance déjà couverte sur le trajet
      /* Le point de la voie à `distance` mètres du début du trajet. */
      const aim = (distance) => {
        let index = segment;
        while (index < count - 1 && cum[index + 1] < distance) index += 1;
        const [ux, uy] = dirs[index];
        const t = Math.min(distance, total) - cum[index];
        return [path[index][0] + ux * t + lane * uy, path[index][1] + uy * t - lane * ux];
      };
      if (leg === 0) {
        [x, y] = count ? aim(0) : points[0];
        heading = count ? Math.atan2(dirs[0][1], dirs[0][0]) : 0;
        mark(0, 0);
      }
      const [endX, endY] = count ? aim(total) : [x, y];
      for (let guard = count ? Math.ceil((2 * total + 200) / STEP) : 0; guard > 0; guard -= 1) {
        // Où en est le véhicule sur son trajet : le point le plus proche de lui, sans jamais reculer.
        let nearest = Infinity;
        for (let index = segment; index < count && cum[index] <= done + 2 * AHEAD; index += 1) {
          const [ux, uy] = dirs[index];
          const low = Math.max(0, done - cum[index]);
          const high = cum[index + 1] - cum[index];
          const t = Math.min(high, Math.max(low, (x - path[index][0]) * ux + (y - path[index][1]) * uy));
          const gap = Math.hypot(x - path[index][0] - ux * t, y - path[index][1] - uy * t);
          if (gap < nearest - 1e-9) [nearest, segment, done] = [gap, index, cum[index] + t];
        }
        // Arrivé : le véhicule vise la fin du trajet et vient de la dépasser.
        const [ux, uy] = dirs[count - 1];
        if (done + AHEAD >= total && (x - endX) * ux + (y - endY) * uy >= 0) break;
        const [aimX, aimY] = aim(done + AHEAD);
        const gap = Math.hypot(aimX - x, aimY - y);
        let turn = Math.atan2(aimY - y, aimX - x) - heading;
        turn = Math.atan2(Math.sin(turn), Math.cos(turn));
        // Vers un point derrière lui, le véhicule braque à fond ; sinon, juste assez pour l'atteindre.
        let bend = 0;
        if (Math.abs(turn) > Math.PI / 2) bend = Math.sign(turn) / TURNING;
        else if (gap > 1) bend = Math.max(-1 / TURNING, Math.min(1 / TURNING, (2 * Math.sin(turn)) / gap));
        heading += bend * STEP;
        x += STEP * Math.cos(heading);
        y += STEP * Math.sin(heading);
        driven += STEP;
        mark(Math.abs(bend), route.along[first] + done);
      }
      line.ref[line.ref.length - 1] = route.along[last];
      if (leg < route.stops.length) {
        // La livraison : deux points au même endroit, entre lesquels le camion attend.
        route.stops[leg].sample = line.x.length - 1;
        line.dwell[line.dwell.length - 1] = 1;
        mark(0, route.along[last]);
      }
      first = last;
    });
    return line;
  }

  /* Un tirage entre 0 et 1, toujours le même pour un même nombre. */
  const chance = (seed) => {
    const value = Math.sin(seed * 12.9898) * 43758.5453;
    return value - Math.floor(value);
  };

  /* Les places des caisses d'un tas de `count` caisses, dans l'ordre où elles arrivent : des couches
     carrées, d'autant plus larges que le tas est gros, la dernière centrée sur les autres. Chaque
     place est donnée en mètres depuis le pied du tas, pour des caisses de dimensions `size`. */
  function pileSlots(count, size) {
    const side = Math.ceil(Math.cbrt(count) - 1e-9);
    const slots = [];
    for (let first = 0; first < count; first += side * side) {
      const layer = Math.min(side * side, count - first); // caisses de cette couche
      const across = Math.ceil(Math.sqrt(layer) - 1e-9);
      const rows = Math.ceil(layer / across);
      for (let index = 0; index < layer; index += 1) {
        const row = Math.floor(index / across);
        const inRow = Math.min(across, layer - row * across);
        slots.push([
          ((index % across) - (inRow - 1) / 2) * (size[0] + PILE_GAP),
          (row - (rows - 1) / 2) * (size[1] + PILE_GAP),
          (first / (side * side)) * size[2],
        ]);
      }
    }
    return slots;
  }

  /* Le programme d'un camion le long de sa ligne de conduite, en secondes d'animation depuis son
     départ. Il roule à la limite de vitesse de chaque rue, moins vite dans les virages serrés, en
     accélérant et en freinant à l'avance, et s'immobilise le temps de chaque livraison. Le programme
     donne l'heure de passage et la vitesse en chaque point de la ligne ; entre deux points,
     l'accélération est constante.

     Le chargement est compté en caisses : `model.crates` pour un camion plein. Elles sont réparties
     entre les clients de la tournée (`stop.crates`), et `route.parcels` les décrit une à une. */
  function planRoute(scene, route, model) {
    const line = driveLine(scene, route, LANE * model.width * TRUCK_SCALE);
    const count = line.x.length;
    // Le chargement du camion, à proportion de la demande de la tournée, est réparti entre ses
    // clients. Chacun reçoit au moins une caisse ; les autres vont une à une au client le plus en
    // retard sur sa part, qui est proportionnelle à sa demande.
    const demands = route.stops.map((stop) => scene.nodes[stop.node][2]);
    const demand = demands.reduce((sum, value) => sum + value, 0) || 1;
    const load = Math.max(demands.length, Math.min(model.crates, Math.round((model.crates * demand) / scene.capacity)));
    const shares = demands.map(() => 1);
    const late = (index) => (demands[index] * load) / demand - shares[index];
    for (let left = load - shares.length; left > 0; left -= 1) {
      let next = 0;
      for (let index = 1; index < shares.length; index += 1) if (late(index) > late(next)) next = index;
      shares[next] += 1;
    }
    route.stops.forEach((stop, index) => {
      stop.crates = shares[index];
      stop.dwell = DWELL + (shares[index] - 1) * UNLOAD; // durée de la livraison
    });
    const waits = new Map(route.stops.map((stop) => [stop.sample, stop.dwell]));
    const acceleration = ACCEL * PACE * PACE; // en mètres par seconde d'animation, par seconde d'animation
    // La vitesse permise en chaque point : la limite de la rue et celle du virage, dont la courbure
    // est moyennée sur quelques mètres.
    const cap = new Float64Array(count);
    const reach = Math.round(4 / STEP);
    let section = 0;
    for (let index = 0; index < count; index += 1) {
      while (section + 1 < route.limits.length && route.limits[section + 1][0] <= line.ref[index]) section += 1;
      let bend = 0;
      for (let near = index - reach; near <= index + reach; near += 1) bend += line.bend[near] || 0;
      const corner = Math.sqrt(CORNER / Math.max(bend / (2 * reach + 1), 1e-4));
      cap[index] = Math.min(route.limits[section][1] / 3.6, corner) * PACE;
    }
    // La vitesse en chaque point : nulle au départ, à l'arrivée et aux deux bouts d'une livraison,
    // et ailleurs ce que permettent l'accélération depuis le point précédent, puis le freinage
    // avant le suivant.
    const speed = new Float64Array(count);
    const gain = (from, index) => Math.sqrt(speed[from] ** 2 + 2 * acceleration * Math.abs(line.along[index] - line.along[from]));
    for (let index = 1; index < count - 1; index += 1) {
      speed[index] = line.dwell[index] || line.dwell[index - 1] ? 0 : Math.min(cap[index], gain(index - 1, index));
    }
    for (let index = count - 2; index > 0; index -= 1) speed[index] = Math.min(speed[index], gain(index + 1, index));
    const time = new Float64Array(count);
    for (let index = 0; index < count - 1; index += 1) {
      const length = line.along[index + 1] - line.along[index];
      const pace = speed[index] + speed[index + 1];
      let duration = pace ? (2 * length) / pace : 2 * Math.sqrt(length / acceleration);
      if (line.dwell[index]) duration = waits.get(index);
      time[index + 1] = time[index] + duration;
    }
    // Chaque caisse : sa tournée, son client, sa matière, l'heure où elle quitte le camion, d'où elle part (le
    // camion à l'arrêt, son cap, et l'origine de la caisse sur le camion) et où elle se pose (le
    // pied du tas, sa place dans le tas et son orientation). Le camion se vide par ses caisses de
    // plus grand numéro. Le tas est tourné comme le camion à l'arrêt, chaque caisse un peu de travers.
    const perDegree = [scene.scale[0] * scene.unit, scene.scale[1] * scene.unit]; // mètres par degré
    const parcels = [];
    let aboard = load;
    for (const stop of route.stops) {
      stop.time = time[stop.sample]; // l'heure d'arrivée chez le client
      const node = scene.nodes[stop.node];
      const pile = node[6] || [node[0], node[1], 0]; // une scène plus ancienne ne dit pas où va le tas
      const heading = line.heading[stop.sample];
      const [cos, sin] = [Math.cos(heading), Math.sin(heading)];
      pileSlots(stop.crates, model.crate.size).forEach(([x, y, z], rank) => {
        const number = Math.min(aboard - rank, model.crates); // numéro de la caisse sur le camion
        const seed = stop.node * 64 + rank;
        const [dx, dy] = [x + 0.08 * (chance(seed) - 0.5), y + 0.08 * (chance(seed + 0.5) - 0.5)];
        parcels.push({
          route: route.index,
          node: stop.node,
          tone: model.tones[number - 1] || 0,
          launch: stop.time + LEAD + rank * UNLOAD,
          from: [line.x[stop.sample], line.y[stop.sample]],
          heading,
          anchor: model.anchors[number - 1] || [0, 0, 0],
          spot: [(pile[0] - scene.centre[0]) * perDegree[0], (pile[1] - scene.centre[1]) * perDegree[1], pile[2]],
          slot: [dx * cos - dy * sin, dx * sin + dy * cos, z],
          turn: heading + 0.3 * (chance(seed + 0.25) - 0.5),
        });
      });
      aboard -= stop.crates;
    }
    Object.assign(route, { line, speed, time, duration: time[count - 1], load, parcels });
  }

  /* Où en est un camion `time` secondes après son départ : sa position, son cap, la distance
     correspondante sur le tracé de sa tournée, son chargement, en caisses, et s'il est à l'arrêt
     chez un client. */
  function advance(scene, route, time) {
    const { line, speed } = route;
    const last = line.x.length - 1;
    // Le point de la ligne que le camion a passé en dernier, et la part du chemin faite vers le suivant.
    let low = 0;
    let part = 0;
    if (time >= route.duration) low = last;
    else if (time > 0) {
      let high = last - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (route.time[middle] <= time) low = middle;
        else high = middle - 1;
      }
      const length = line.along[low + 1] - line.along[low];
      if (length > 0) {
        const t = time - route.time[low];
        const change = (speed[low + 1] ** 2 - speed[low] ** 2) / (2 * length);
        part = Math.min(1, (speed[low] * t + (change * t * t) / 2) / length);
      }
    }
    const high = Math.min(low + 1, last);
    const at = (values) => values[low] + (values[high] - values[low]) * part;
    return {
      at: [
        scene.centre[0] + at(line.x) / (scene.scale[0] * scene.unit),
        scene.centre[1] + at(line.y) / (scene.scale[1] * scene.unit),
      ],
      heading: at(line.heading),
      distance: at(line.ref),
      load: route.parcels.reduce((load, parcel) => load - (parcel.launch <= time ? 1 : 0), route.load),
      waiting: Boolean(line.dwell[low]) && time > 0 && time < route.duration,
    };
  }

  /* Le tracé d'une tournée en brins, pour son halo : il est coupé partout où la tournée rebrousse
     chemin, et ses segments de moins d'un mètre sont fondus dans les suivants. Un trait large et
     translucide se déforme en étoile autour d'un demi-tour ; deux brins qui s'y rejoignent, non. */
  function strands(scene, route) {
    const scale = [scene.scale[0] * scene.unit, scene.scale[1] * scene.unit]; // mètres par degré
    const lines = [[route.coordinates[0]]];
    let heading = null;
    for (const point of route.coordinates) {
      const line = lines[lines.length - 1];
      const from = line[line.length - 1];
      const step = [(point[0] - from[0]) * scale[0], (point[1] - from[1]) * scale[1]];
      const length = Math.hypot(step[0], step[1]);
      if (length < 1) continue;
      const next = [step[0] / length, step[1] / length];
      // Plus de 120° d'écart avec le segment précédent : un nouveau brin part d'ici.
      if (heading && heading[0] * next[0] + heading[1] * next[1] < -0.5) lines.push([from, point]);
      else line.push(point);
      heading = next;
    }
    return lines.filter((line) => line.length > 1);
  }

  /* Le point que vise la caméra quand elle suit un camion, `time` secondes après son départ : la
     moyenne de ses positions de FOLLOW secondes avant à FOLLOW secondes après, l'instant présent
     comptant le plus. La caméra glisse ainsi le long de la tournée sans s'arrêter ni repartir à
     chaque livraison, et le camion reste près du centre de l'image. Avant le départ comme après le
     retour, ce point est le dépôt. */
  function focus(scene, route, time) {
    // Positions lues de chaque côté de l'instant présent : assez pour que la caméra ne tressaute pas.
    const samples = 48;
    const sum = [0, 0];
    let total = 0;
    for (let index = -samples; index <= samples; index += 1) {
      const shift = index / (samples + 1);
      const weight = 1 + Math.cos(Math.PI * shift);
      const point = advance(scene, route, time + shift * FOLLOW).at;
      sum[0] += weight * point[0];
      sum[1] += weight * point[1];
      total += weight;
    }
    return [sum[0] / total, sum[1] / total];
  }

  /* ── Couleurs ──────────────────────────────────────────────────────────── */

  const probe = document.createElement("span");
  probe.hidden = true;
  host.appendChild(probe);

  /* La valeur d'une variable de couleur, résolue pour le thème en cours : « rgb(r, g, b) ». */
  function color(name) {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  }

  /* Les composantes d'une couleur « rgb(r, g, b) », de 0 à 1. */
  const channels = (value) => value.match(/[\d.]+/g).slice(0, 3).map((channel) => channel / 255);

  function alpha(rgb, opacity) {
    return `rgba(${rgb.match(/[\d.]+/g).slice(0, 3).join(", ")}, ${opacity})`;
  }

  function palette() {
    const routes = [];
    for (let index = 0; index < ROUTE_COLORS; index += 1) routes.push(color(`--route-${index}`));
    const land = color("--map-land");
    const [red, green, blue] = land.match(/[\d.]+/g).map(Number);
    return {
      routes,
      land,
      water: color("--map-water"),
      green: color("--map-green"),
      road: color("--map-road"),
      rail: color("--map-rail"),
      low: color("--map-building-low"),
      high: color("--map-building-high"),
      depot: color("--map-depot"),
      wall: color("--map-depot-wall"),
      roof: color("--map-depot-roof"),
      yard: color("--map-depot-yard"),
      crate: color("--map-depot-crate"),
      vehicle: color("--map-vehicle"),
      chassis: color("--map-vehicle-dark"),
      glass: color("--map-vehicle-glass"),
      headlight: color("--map-vehicle-light"),
      pane: color("--map-window"),
      lamp: color("--map-window-lit"),
      trunk: color("--map-trunk"),
      leaf: color("--map-tree"),
      leaf2: color("--map-tree-light"),
      // Thème sombre : le sol de la carte y est plus foncé que le gris moyen.
      dark: 0.2126 * red + 0.7152 * green + 0.0722 * blue < 128,
    };
  }

  /* Le mélange de deux couleurs données par leurs composantes : `t` vaut 0 pour la première. */
  const blend = (a, b, t) => a.map((channel, index) => mix(channel, b[index], t));

  /* Les couleurs des matières du camion d'une tournée, dans l'ordre du fichier : rouge, vert, bleu
     entre 0 et 1, puis la part de la couleur qui ne dépend pas de l'éclairage (les feux brillent). */
  function truckColors(colors, tone, materials) {
    const route = channels(tone);
    const trim = channels(colors.vehicle);
    const chassis = channels(colors.chassis);
    const by = {
      body: [...route, 0], // cabine
      cargo: [...route, 0], // caisses, une sur deux éclaircie
      cargo2: [...blend(route, [1, 1, 1], colors.dark ? 0.45 : 0.3), 0],
      trim: [...trim, 0], // plateau et ridelles
      dark: [...chassis, 0], // châssis et pneus
      glass: [...channels(colors.glass), 0],
      hub: [...blend(trim, chassis, 0.25), 0], // jantes
      light: [...channels(colors.headlight), 1], // phares
      tail: [...channels(colors.depot), 1], // feux arrière
    };
    return new Float32Array(materials.flatMap((name) => by[name] || by.trim));
  }

  /* Les couleurs des matières du dépôt, données comme celles d'un camion. Les étoiles, l'intérieur
     de la halle et le marquage au sol ne dépendent pas de l'éclairage ; la nuit, les vitres et les
     lampes sont allumées. */
  function depotColors(colors, materials) {
    const trim = channels(colors.vehicle);
    const chassis = channels(colors.chassis);
    const crate = channels(colors.crate);
    const by = {
      wall: [...channels(colors.wall), 0], // bardage et murs
      roof: [...channels(colors.roof), 0],
      accent: [...channels(colors.depot), 0], // bandeaux, auvents, chariot
      star: [...channels(colors.depot), 1],
      dark: [...chassis, 0], // soubassements, cadres, mâts, pneus
      door: [...blend(trim, chassis, colors.dark ? 0.6 : 0.3), 0], // rideaux des quais
      inside: [...blend(chassis, [0, 0, 0], 0.4), 1],
      window: colors.dark ? [...channels(colors.lamp), 1] : [...channels(colors.glass), 0],
      light: colors.dark ? [...channels(colors.headlight), 1] : [...trim, 0],
      mark: [...blend(channels(colors.yard), trim, colors.dark ? 0.4 : 1), 1],
      metal: [...blend(trim, chassis, colors.dark ? 0.55 : 0.2), 0], // remorque, climatiseurs, muret
      crate: [...crate, 0],
      crate2: [...blend(crate, [1, 1, 1], 0.3), 0],
    };
    return new Float32Array(materials.flatMap((name) => by[name] || by.wall));
  }

  const byRoute = (colors) => [
    "match",
    ["%", ["get", "r"], ROUTE_COLORS],
    ...colors.flatMap((value, index) => [index, value]).slice(0, -2),
    colors[colors.length - 1],
  ];

  const byHeight = (colors) => ["interpolate", ["linear"], ["get", "h"], 3, colors.low, 40, colors.high];

  /* L'étoile du dépôt, pour la vue d'ensemble où son modèle est trop petit pour se voir. */
  function starImage(fill, outline) {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d");
    context.beginPath();
    for (let index = 0; index < 10; index += 1) {
      const radius = index % 2 ? 11.5 : 27;
      const angle = -Math.PI / 2 + (index * Math.PI) / 5;
      context.lineTo(size / 2 + radius * Math.cos(angle), size / 2 + radius * Math.sin(angle));
    }
    context.closePath();
    context.lineJoin = "round";
    context.lineWidth = 4;
    context.strokeStyle = outline;
    context.stroke();
    context.fillStyle = fill;
    context.fill();
    return context.getImageData(0, 0, size, size);
  }

  /* ── Caméra ────────────────────────────────────────────────────────────── */

  const radians = (degrees) => (degrees * Math.PI) / 180;
  const HALF = Math.tan(radians(FOV / 2)); // demi-hauteur du cadre, rapportée à la distance de la caméra

  /* Pixels par mètre au point visé pour un niveau de zoom, et l'inverse. */
  const scaleAt = (scene, zoom) => 2 ** zoom / (78271.517 * Math.cos(radians(scene.centre[1])));
  const zoomFor = (scene, pixelsPerMetre) =>
    Math.log2(78271.517 * Math.cos(radians(scene.centre[1])) * pixelsPerMetre);

  /* La zone du sol que montre un cadre de `width` x `height` pixels, pour une caméra inclinée de
     `pitch` degrés et placée à la distance 1 du point qu'elle vise : c'est un trapèze, large au
     loin. La fonction en renvoie un coin lointain et un coin proche (x vers la droite, y vers
     l'avant, depuis le point visé) ; les deux autres coins sont leurs symétriques. Tout est
     proportionnel à la distance de la caméra. */
  function footprint(width, height, pitch) {
    const sin = Math.sin(radians(pitch));
    const cos = Math.cos(radians(pitch));
    const edge = (side) => {
      // side = 1 : le bord haut du cadre, le plus lointain ; side = -1 : le bord bas.
      const t = cos / (cos - side * HALF * sin);
      return { x: (t * HALF * width) / height, y: t * (sin + side * HALF * cos) - sin };
    };
    return { far: edge(1), near: edge(-1) };
  }

  /* Ramène une caméra dans les limites de la ville : les quatre coins de la zone qu'elle montre
     doivent rester dans le disque de rayon scene.radius, et le point visé à plus de EDGE mètres de
     son bord. Si la vue déborde, le zoom est resserré autour du point visé, sauf quand le visiteur
     ne fait que déplacer la vue (`panning`) : c'est alors le point visé qui est retenu, comme au
     bord d'une carte. Renvoie le point visé et le zoom corrigés, ou null quand la caméra convient. */
  function constrain(scene, width, height, camera, panning) {
    const shape = footprint(width, height, camera.pitch);
    const depth = height / 2 / HALF; // distance de la caméra au point visé, en pixels
    const sin = Math.sin(radians(camera.bearing));
    const cos = Math.cos(radians(camera.bearing));
    // Les coins, à l'est et au nord du point visé, pour une caméra à la distance 1.
    const corners = [shape.far, shape.near].flatMap(({ x, y }) =>
      [x, -x].map((side) => [side * cos + y * sin, y * cos - side * sin]),
    );
    const [perLon, perLat] = [scene.scale[0] * scene.unit, scene.scale[1] * scene.unit]; // mètres par degré
    let east = (camera.center[0] - scene.centre[0]) * perLon;
    let north = (camera.center[1] - scene.centre[1]) * perLat;
    let distance = depth / scaleAt(scene, camera.zoom); // distance de la caméra, en mètres
    let changed = false;

    const core = scene.radius - EDGE;
    const out = Math.hypot(east, north);
    if (out > core) {
      [east, north, changed] = [(east * core) / out, (north * core) / out, true];
    }
    if (panning) {
      // Le coin qui déborde le plus est ramené sur le bord du disque, et ainsi de suite.
      for (let pass = 0; pass < 12; pass += 1) {
        let reach = scene.radius;
        let worst = null;
        for (const corner of corners) {
          const far = Math.hypot(east + corner[0] * distance, north + corner[1] * distance);
          if (far > reach) [reach, worst] = [far, corner];
        }
        if (!worst) break;
        const k = (scene.radius * 0.9995) / reach;
        east = (east + worst[0] * distance) * k - worst[0] * distance;
        north = (north + worst[1] * distance) * k - worst[1] * distance;
        changed = true;
      }
    }
    // La plus grande distance à laquelle chaque coin reste dans le disque : sur la droite qui part
    // du point visé vers ce coin, c'est une équation du second degré.
    const inside = scene.radius ** 2 - east ** 2 - north ** 2;
    const furthest = Math.min(
      ...corners.map(([x, y]) => {
        const along = east * x + north * y;
        const length = x * x + y * y;
        return (Math.sqrt(along * along + length * inside) - along) / length;
      }),
    );
    if (distance > furthest) [distance, changed] = [furthest, true];
    if (!changed) return null;
    return {
      center: [scene.centre[0] + east / perLon, scene.centre[1] + north / perLat],
      zoom: zoomFor(scene, depth / distance),
    };
  }

  /* Les deux vues entre lesquelles la caméra alterne, pour un cadre de `width` x `height` pixels.

     Vue d'ensemble : la plus grande échelle à laquelle le cercle de la solution tient dans le cadre.
     Vue en perspective, la moitié proche du cercle paraît plus grande que sa moitié lointaine : la
     caméra vise donc un point situé `back` mètres en deçà de son centre, ce qui le recentre dans le
     cadre. Si cette vue déborde du disque de ville (c'est le cas d'un cadre étroit), elle est
     resserrée juste assez pour y tenir, et la solution n'est alors vue qu'en partie.

     `clear` est la hauteur, en bas du cadre, que l'encart de l'instance recouvre sur un écran
     étroit : les deux vues se centrent dans la partie du cadre qui reste dégagée. */
  function views(scene, width, height, clear) {
    const middle = clear / 2; // centre de la partie dégagée, en pixels au-dessus du centre du cadre
    // Incliné de `pitch`, le cercle de la solution paraît 1 / cos(pitch) fois plus large que haut.
    // L'inclinaison choisie lui donne à peu près la forme de la partie dégagée : c'est elle qui
    // demande le moins de recul, donc le moins de ville autour de la solution.
    const matching = (Math.acos(Math.min(1, (height - clear) / width)) * 180) / Math.PI - 4;
    const pitch = Math.min(WIDE_PITCH[1], Math.max(WIDE_PITCH[0], matching));
    const tilt = radians(pitch);
    const depth = height / 2 / HALF; // distance de la caméra au point visé, en pixels
    const reach = scene.reach + 60; // la solution et une petite marge, en mètres
    const shape = footprint(width, height, pitch);

    /* Le cercle de la solution à l'écran, la caméra visant `back` mètres en deçà de son centre. */
    const extent = (scale, back) => {
      let right = 0;
      let top = -Infinity;
      let bottom = Infinity;
      for (let step = 0; step < 72; step += 1) {
        const angle = (step * Math.PI) / 36;
        const forward = scale * (reach * Math.sin(angle) + back);
        const z = depth + forward * Math.sin(tilt);
        if (z < depth * 0.1) return null; // le bord du cercle passerait derrière la caméra
        right = Math.max(right, (depth * scale * reach * Math.cos(angle)) / z);
        const y = (depth * forward * Math.cos(tilt)) / z;
        top = Math.max(top, y);
        bottom = Math.min(bottom, y);
      }
      return { right, top, bottom };
    };
    /* Le décalage qui centre le cercle dans la hauteur dégagée, à partir d'une première estimation.
       Il reste entre zéro et le rayon du cercle : la caméra vise toujours un point de la solution. */
    const centred = (scale, back) => {
      for (let pass = 0; pass < 6; pass += 1) {
        const box = extent(scale, back);
        if (!box) break;
        const error = (box.top + box.bottom) / 2 - middle;
        back = Math.min(reach, Math.max(0, back - error / (scale * Math.cos(tilt))));
      }
      return back;
    };
    const fitsFrame = (scale, back) => {
      const box = extent(scale, back);
      return Boolean(box) && 2 * box.right <= width * 0.95 && box.top - box.bottom <= (height - clear) * 0.93;
    };
    const fitsCity = (scale, back) => {
      const distance = depth / scale;
      return [shape.far, shape.near].every(
        ({ x, y }) => Math.hypot(x * distance, y * distance - back) <= scene.radius * 0.998,
      );
    };
    /* Dichotomie : l'échelle à laquelle `test` devient vrai, entre `bad` (faux) et `good` (vrai). */
    const search = (bad, good, back, test) => {
      for (let round = 0; round < 24; round += 1) {
        const scale = (bad + good) / 2;
        const candidate = centred(scale, back);
        if (test(scale, candidate)) [good, back] = [scale, candidate];
        else bad = scale;
      }
      return [good, back];
    };

    let [scale, back] = search(1, 1e-5, 0, fitsFrame);
    if (!fitsCity(scale, back)) [scale, back] = search(scale, scale * 8, back, fitsCity);
    // Vue rapprochée : le camion suivi (ou le dépôt, tant qu'il y est) au centre de la partie
    // dégagée, donc `middle` pixels au-dessus du centre du cadre. La caméra vise pour cela un point
    // situé un peu en deçà.
    const close = Math.max(width / CLOSE_SPAN, CLOSE_SCALE);
    const near = radians(CLOSE_PITCH);
    return {
      wide: { zoom: zoomFor(scene, scale), pitch, back },
      close: {
        zoom: zoomFor(scene, close),
        pitch: CLOSE_PITCH,
        back: (middle * depth) / (close * (depth * Math.cos(near) - middle * Math.sin(near))),
      },
    };
  }

  /* Le cadre de la carte : ses dimensions et la hauteur que l'encart de l'instance y recouvre en bas.
     Sur un écran large, l'encart n'occupe qu'un coin et rien n'est compté. */
  function layout() {
    const panel = host.querySelector(".scene-panel");
    const covered = panel && panel.offsetWidth > 0.7 * frame.clientWidth;
    return [frame.clientWidth, frame.clientHeight, covered ? host.querySelector(".scene-foot").offsetHeight : 0];
  }

  /* ── Camions ───────────────────────────────────────────────────────────── */

  /* Le camion est dessiné par un calque de la carte écrit pour WebGL. Chaque sommet reçoit la couleur
     de sa matière, éclairée du même côté que les bâtiments. Les sommets d'une caisse se replient sur
     son origine quand le chargement `uLoad`, compté en caisses, passe sous son numéro : la caisse
     disparaît du camion, à l'instant où elle est dessinée en vol (voir BOX_VERTEX). */
  const TRUCK_VERTEX = `
    attribute vec3 aPosition;
    attribute vec3 aNormal;
    attribute float aMaterial;
    attribute vec4 aCrate; // origine de la caisse du sommet, puis son numéro (0 hors des caisses)
    uniform mat4 uMatrix;
    uniform vec2 uHeading; // cosinus et sinus du cap, compté depuis l'est
    uniform float uLoad;
    uniform vec3 uLight;
    uniform vec4 uColors[MATERIALS];
    varying vec3 vColor;
    void main() {
      vec3 position = aPosition;
      if (aCrate.w > 0.5) {
        float kept = clamp(uLoad - aCrate.w + 1.0, 0.0, 1.0);
        float girth = smoothstep(0.0, 0.2, kept);
        position = aCrate.xyz + (position - aCrate.xyz) * vec3(girth, girth, kept);
      }
      gl_Position = uMatrix * vec4(position, 1.0);
      vec3 normal = vec3(
        aNormal.x * uHeading.x - aNormal.y * uHeading.y,
        aNormal.x * uHeading.y + aNormal.y * uHeading.x,
        aNormal.z);
      vec4 color = uColors[int(aMaterial + 0.5)];
      float lit = 0.6 + 0.4 * max(dot(normal, uLight), 0.0) + 0.06 * normal.z;
      vColor = color.rgb * mix(lit, 1.0, color.a);
    }`;
  const TRUCK_FRAGMENT = `
    precision mediump float;
    uniform float uAlpha;
    varying vec3 vColor;
    void main() {
      gl_FragColor = vec4(vColor * uAlpha, uAlpha);
    }`;
  /* Une caisse déchargée, en vol ou posée chez un client : la même caisse dessinée autant de fois
     qu'il y en a, chacune à sa place, avec son orientation et la couleur de sa tournée. */
  const BOX_VERTEX = `
    attribute vec3 aPosition;
    attribute vec3 aNormal;
    attribute vec4 aBox; // où est la caisse, en mètres autour du centre de la scène, puis son agrandissement
    attribute vec2 aTurn; // cosinus et sinus de son orientation, comptée depuis l'est
    attribute vec3 aTone; // sa couleur
    uniform mat4 uMatrix;
    uniform vec3 uLight;
    varying vec3 vColor;
    vec3 turned(vec3 value) {
      return vec3(value.x * aTurn.x - value.y * aTurn.y, value.x * aTurn.y + value.y * aTurn.x, value.z);
    }
    void main() {
      gl_Position = uMatrix * vec4(aBox.xyz + turned(aPosition) * aBox.w, 1.0);
      vec3 normal = turned(aNormal);
      float lit = 0.6 + 0.4 * max(dot(normal, uLight), 0.0) + 0.06 * normal.z;
      vColor = aTone * lit;
    }`;
  /* L'ombre au sol : une tache sombre qui s'estompe vers ses bords, sous le camion. */
  const SHADOW_VERTEX = `
    attribute vec2 aCorner;
    uniform mat4 uMatrix;
    uniform vec4 uBox; // centre puis demi-côtés de la tache, en mètres du modèle
    varying vec2 vCorner;
    void main() {
      vCorner = aCorner;
      gl_Position = uMatrix * vec4(uBox.xy + aCorner * uBox.zw, 0.0, 1.0);
    }`;
  const SHADOW_FRAGMENT = `
    precision mediump float;
    uniform float uOpacity;
    varying vec2 vCorner;
    void main() {
      gl_FragColor = vec4(0.0, 0.0, 0.0, uOpacity * (1.0 - smoothstep(0.35, 1.0, length(vCorner))));
    }`;

  function compile(gl, vertex, fragment) {
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    return program;
  }

  /* De combien les camions sont agrandis. De loin, assez pour rester lisibles : ils mesurent
     TRUCK_PIXELS pixels de long. De près, TRUCK_SCALE fois : ils tiennent alors dans leur rue et
     grossissent avec la ville. Entre les deux niveaux de zoom de TRUCK_ZOOMS, leur longueur à l'écran
     passe de l'une à l'autre. Il en va de même d'un objet de longueur `length` qui mesure `far` pixels
     de loin : une caisse posée chez un client. */
  function truckSize(scene, zoom, length, far = TRUCK_PIXELS) {
    const [low, high] = TRUCK_ZOOMS;
    const level = Math.min(zoom, high);
    const t = Math.min(1, Math.max(0, (level - low) / (high - low)));
    const pixels = mix(far, TRUCK_SCALE * length * scaleAt(scene, high), t);
    return pixels / (scaleAt(scene, level) * length);
  }

  /* L'opacité d'un camion là où un bâtiment le cache : entière de loin, où il est un pion posé sur
     la ville, et celle d'une silhouette de près, où il roule derrière les bâtiments. */
  function truckGhost(zoom) {
    return mix(1, GHOST, smooth((zoom - TRUCK_ZOOMS[1]) / 1.5 + 1));
  }

  /* La matrice qui pose sur la carte un modèle en mètres (avant vers +X, gauche vers +Y, haut vers
     +Z) : au point `at`, l'avant tourné vers `cos`, `sin` (est, nord), agrandi `size` fois.
     `projection` est la matrice de MapLibre, qui mène des coordonnées de Mercator à l'écran ; dans ces
     coordonnées, y grandit vers le sud. */
  function place(projection, at, cos, sin, size) {
    const anchor = window.maplibregl.MercatorCoordinate.fromLngLat(at);
    const k = anchor.meterInMercatorCoordinateUnits() * size;
    const columns = [
      [k * cos, -k * sin, 0, 0],
      [-k * sin, -k * cos, 0, 0],
      [0, 0, k, 0],
      [anchor.x, anchor.y, 0, 1],
    ];
    const matrix = new Float32Array(16);
    for (let column = 0; column < 4; column += 1) {
      for (let row = 0; row < 4; row += 1) {
        let sum = 0;
        for (let index = 0; index < 4; index += 1) sum += projection[index * 4 + row] * columns[column][index];
        matrix[column * 4 + row] = sum;
      }
    }
    return matrix;
  }

  /* Le calque des camions et des caisses qu'ils déchargent. L'animation y dépose, à chaque image,
     les camions à dessiner (`fleet`) : pour chacun sa tournée, le point de sa route où il se trouve,
     son cap, son chargement en caisses et sa taille (de 0 à 1, pour son apparition). Elle règle
     aussi l'avancement `e` de chaque caisse de `parcels` (voir planRoute) : négatif tant qu'elle
     est sur son camion, de 0 à 1 pendant son vol, 1 ou plus une fois posée chez le client ; et
     `settled`, la taille des caisses posées (de 0 à 1, pour leur fondu).

     De loin, camions et caisses sont dessinés par-dessus la ville, comme des pions. De près, les
     bâtiments qui sont devant eux les cachent : il n'en reste alors qu'une silhouette, pour ne pas
     les perdre de vue. */
  function createTrucks(scene, model, parcels) {
    let map;
    let truck;
    let shadow;
    let box = null; // le programme des caisses, quand la carte graphique sait répéter un dessin
    // Les caisses sont placées en mètres autour du centre de la scène.
    const origin = mercator(scene.centre);
    const metre = window.maplibregl.MercatorCoordinate.fromLngLat(scene.centre).meterInMercatorCoordinateUnits();
    const perDegree = [scene.scale[0] * scene.unit, scene.scale[1] * scene.unit]; // mètres par degré
    const BOX = 9; // nombres par caisse : position, agrandissement, orientation, couleur
    const boxes = new Float32Array(parcels.length * BOX);
    /* Un point donné en mètres autour du centre de la scène (est, nord), dans le repère des caisses. */
    const settle = (x, y) => {
      const [mx, my] = mercator([scene.centre[0] + x / perDegree[0], scene.centre[1] + y / perDegree[1]]);
      return [(mx - origin[0]) / metre, (origin[1] - my) / metre];
    };
    // Le tas de chaque client, pour savoir lequel est sous le pointeur : son pied, sa première
    // caisse, et la boîte qui le contient avant agrandissement (demi-côté et hauteur, en mètres).
    const piles = new Map();
    const [long, wide, tall] = model.crate.size;
    for (const parcel of parcels) {
      const { node, spot, slot } = parcel;
      if (!piles.has(node)) piles.set(node, { node, first: parcel, foot: settle(spot[0], spot[1]), half: 0, height: 0 });
      const pile = piles.get(node);
      pile.half = Math.max(pile.half, Math.max(Math.abs(slot[0]), Math.abs(slot[1])) + Math.hypot(long, wide) / 2);
      pile.height = Math.max(pile.height, slot[2] + tall);
    }
    let seen = null; // le dernier dessin : la matrice du repère des caisses et l'agrandissement des tas

    /* Écrit dans `boxes` les caisses à dessiner et renvoie leur nombre. Les camions sont agrandis
       `size` fois, les tas `pile` fois. Une caisse en vol va de sa place sur le camion à l'arrêt
       jusqu'à sa place dans le tas : tout droit vue du ciel, et en cloche vue de côté, en montant
       d'abord vite pour passer le bord du toit. Agrandis, le camion et le tas s'étalent chacun
       autour de son pied. */
    function fill(size, pile) {
      const lane = LANE * model.width * (size - TRUCK_SCALE);
      let count = 0;
      for (const parcel of parcels) {
        if (!(parcel.e >= 0)) continue; // encore sur son camion
        const e = Math.min(1, parcel.e);
        const cos = Math.cos(parcel.heading);
        const sin = Math.sin(parcel.heading);
        const { anchor, from, spot, slot } = parcel;
        const startX = from[0] + lane * sin + size * (anchor[0] * cos - anchor[1] * sin);
        const startY = from[1] - lane * cos + size * (anchor[0] * sin + anchor[1] * cos);
        const endX = spot[0] + pile * slot[0];
        const endY = spot[1] + pile * slot[1];
        const arc = 4 * e * (1 - e) * Math.max(1.2 * size, 0.3 * Math.hypot(endX - startX, endY - startY));
        const x = mix(startX, endX, e);
        const y = mix(startY, endY, e);
        const z = mix(size * anchor[2], spot[2] + pile * slot[2], 1 - (1 - e) * (1 - e)) + arc;
        // Elle tourne en vol, par le plus court, du cap du camion à son orientation dans le tas.
        const swing = parcel.turn - parcel.heading;
        const turn = parcel.heading + Math.atan2(Math.sin(swing), Math.cos(swing)) * e;
        const tones = layer.palettes[parcel.route];
        const at = count * BOX;
        [boxes[at], boxes[at + 1]] = settle(x, y);
        boxes[at + 2] = z;
        boxes[at + 3] = mix(size, pile, e) * layer.settled;
        boxes[at + 4] = Math.cos(turn);
        boxes[at + 5] = Math.sin(turn);
        boxes[at + 6] = tones[4 * parcel.tone];
        boxes[at + 7] = tones[4 * parcel.tone + 1];
        boxes[at + 8] = tones[4 * parcel.tone + 2];
        count += 1;
      }
      return count;
    }

    const layer = {
      id: "trucks",
      type: "custom",
      renderingMode: "3d",
      fleet: [],
      settled: 1,
      materials: model.materials,
      palettes: [], // couleurs des matières, par tournée (voir truckColors)
      shade: 0.25, // opacité de l'ombre au sol
      onAdd(owner, gl) {
        map = owner;
        const locate = (program, attributes, uniforms) => ({
          program,
          ...Object.fromEntries(attributes.map((name) => [name, gl.getAttribLocation(program, name)])),
          ...Object.fromEntries(uniforms.map((name) => [name, gl.getUniformLocation(program, name)])),
        });
        truck = locate(
          compile(gl, TRUCK_VERTEX.replace("MATERIALS", model.materials.length), TRUCK_FRAGMENT),
          ["aPosition", "aNormal", "aMaterial", "aCrate"],
          ["uMatrix", "uHeading", "uLoad", "uLight", "uColors", "uAlpha"],
        );
        truck.buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, truck.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, model.vertices, gl.STATIC_DRAW);
        shadow = locate(compile(gl, SHADOW_VERTEX, SHADOW_FRAGMENT), ["aCorner"], ["uMatrix", "uBox", "uOpacity"]);
        shadow.buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, shadow.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        // Les caisses déchargées : une même caisse, dessinée autant de fois qu'il y en a. Si la carte
        // graphique ne sait pas répéter un dessin, les camions se vident sans elles.
        const extension = gl.drawArraysInstanced ? null : gl.getExtension("ANGLE_instanced_arrays");
        if (parcels.length && model.crate.count && (gl.drawArraysInstanced || extension)) {
          box = locate(
            compile(gl, BOX_VERTEX, TRUCK_FRAGMENT),
            ["aPosition", "aNormal", "aBox", "aTurn", "aTone"],
            ["uMatrix", "uLight", "uAlpha"],
          );
          box.extension = extension;
          box.mesh = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, box.mesh);
          gl.bufferData(gl.ARRAY_BUFFER, model.crate.vertices, gl.STATIC_DRAW);
          box.buffer = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, box.buffer);
          gl.bufferData(gl.ARRAY_BUFFER, boxes.byteLength, gl.DYNAMIC_DRAW);
        }
      },
      /* Le client dont le tas de caisses est sous le point `point` du cadre de la carte, en pixels ;
         -1 s'il n'y en a pas. De deux tas, c'est le plus proche de la caméra. */
      pick(point) {
        if (!seen) return -1;
        const { clientWidth: width, clientHeight: height } = map.getContainer();
        const m = seen.local;
        let [found, nearest] = [-1, Infinity];
        for (const pile of piles.values()) {
          if (!(pile.first.e >= 1)) continue; // rien n'y est encore posé
          const reach = seen.pile * pile.half;
          const box = [Infinity, Infinity, -Infinity, -Infinity]; // le tas à l'écran : gauche, haut, droite, bas
          let depth = Infinity;
          for (let corner = 0; corner < 8; corner += 1) {
            const x = pile.foot[0] + (corner & 1 ? reach : -reach);
            const y = pile.foot[1] + (corner & 2 ? reach : -reach);
            const z = pile.first.spot[2] + (corner & 4 ? seen.pile * pile.height : 0);
            const w = m[3] * x + m[7] * y + m[11] * z + m[15];
            if (w <= 0) continue; // derrière la caméra
            const sx = (0.5 + (0.5 * (m[0] * x + m[4] * y + m[8] * z + m[12])) / w) * width;
            const sy = (0.5 - (0.5 * (m[1] * x + m[5] * y + m[9] * z + m[13])) / w) * height;
            box[0] = Math.min(box[0], sx);
            box[1] = Math.min(box[1], sy);
            box[2] = Math.max(box[2], sx);
            box[3] = Math.max(box[3], sy);
            depth = Math.min(depth, w);
          }
          const inside = point.x >= box[0] - 3 && point.x <= box[2] + 3 && point.y >= box[1] - 3 && point.y <= box[3] + 3;
          if (inside && depth < nearest) [found, nearest] = [pile.node, depth];
        }
        return found;
      },
      render(gl, args) {
        const size = truckSize(scene, map.getZoom(), model.length);
        const grown = truckSize(scene, map.getZoom(), model.crate.size[0], PILE_PIXELS);
        const count = box ? fill(size, grown) : 0;
        seen = null;
        if (!layer.fleet.length && !count) return;
        const projection = args.defaultProjectionData.mainMatrix;
        // La ligne de conduite passe déjà à droite de la rue, pour un camion vu de près. Agrandi,
        // le camion s'en écarte d'autant plus : deux pions qui se croisent restent côte à côte.
        const lane = LANE * model.width * (size - TRUCK_SCALE);
        const matrices = layer.fleet.map(({ at, cos, sin, grow }) =>
          place(projection, offset(scene, at, lane * sin, -lane * cos), cos, sin, size * grow),
        );
        const pointers = (program, layout) => {
          gl.useProgram(program.program);
          gl.bindBuffer(gl.ARRAY_BUFFER, program.buffer);
          const stride = 4 * layout.reduce((sum, [, count]) => sum + count, 0);
          let start = 0;
          for (const [name, count] of layout) {
            gl.enableVertexAttribArray(program[name]);
            gl.vertexAttribPointer(program[name], count, gl.FLOAT, false, stride, start);
            start += 4 * count;
          }
          return () => layout.forEach(([name]) => gl.disableVertexAttribArray(program[name]));
        };
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        // Les ombres d'abord, posées au sol : les bâtiments qui sont devant elles les cachent.
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);
        if (matrices.length) {
          const release = pointers(shadow, [["aCorner", 2]]);
          gl.uniform4f(shadow.uBox, model.centre[0], model.centre[1], 0.66 * model.length, 0.95 * model.width);
          gl.uniform1f(shadow.uOpacity, layer.shade);
          for (const matrix of matrices) {
            gl.uniformMatrix4fv(shadow.uMatrix, false, matrix);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          }
          release();
        }

        const drawFleet = (opacity) => {
          if (!matrices.length) return;
          const release = pointers(truck, [
            ["aPosition", 3],
            ["aNormal", 3],
            ["aMaterial", 1],
            ["aCrate", 4],
          ]);
          gl.uniform3fv(truck.uLight, LIGHT);
          gl.uniform1f(truck.uAlpha, opacity);
          layer.fleet.forEach(({ index, cos, sin, load }, number) => {
            gl.uniformMatrix4fv(truck.uMatrix, false, matrices[number]);
            gl.uniform2f(truck.uHeading, cos, sin);
            gl.uniform1f(truck.uLoad, load);
            gl.uniform4fv(truck.uColors, layer.palettes[index]);
            gl.drawArrays(gl.TRIANGLES, 0, model.count);
          });
          release();
        };
        const local = count ? localFrame(projection, origin[0], origin[1], metre) : null;
        if (count) {
          seen = { local, pile: grown * layer.settled };
          gl.bindBuffer(gl.ARRAY_BUFFER, box.buffer);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, boxes.subarray(0, count * BOX));
        }
        const drawBoxes = (opacity) => {
          if (!count) return;
          const each = ["aBox", "aTurn", "aTone"]; // ce qui change d'une caisse à l'autre
          const repeat = (name, every) =>
            box.extension
              ? box.extension.vertexAttribDivisorANGLE(box[name], every)
              : gl.vertexAttribDivisor(box[name], every);
          gl.useProgram(box.program);
          gl.uniformMatrix4fv(box.uMatrix, false, local);
          gl.uniform3fv(box.uLight, LIGHT);
          gl.uniform1f(box.uAlpha, opacity);
          for (const name of ["aPosition", "aNormal", ...each]) gl.enableVertexAttribArray(box[name]);
          gl.bindBuffer(gl.ARRAY_BUFFER, box.mesh);
          gl.vertexAttribPointer(box.aPosition, 3, gl.FLOAT, false, 24, 0);
          gl.vertexAttribPointer(box.aNormal, 3, gl.FLOAT, false, 24, 12);
          gl.bindBuffer(gl.ARRAY_BUFFER, box.buffer);
          gl.vertexAttribPointer(box.aBox, 4, gl.FLOAT, false, 4 * BOX, 0);
          gl.vertexAttribPointer(box.aTurn, 2, gl.FLOAT, false, 4 * BOX, 16);
          gl.vertexAttribPointer(box.aTone, 3, gl.FLOAT, false, 4 * BOX, 24);
          for (const name of each) repeat(name, 1);
          if (box.extension) box.extension.drawArraysInstancedANGLE(gl.TRIANGLES, 0, model.crate.count, count);
          else gl.drawArraysInstanced(gl.TRIANGLES, 0, model.crate.count, count);
          for (const name of each) repeat(name, 0);
          for (const name of ["aPosition", "aNormal", ...each]) gl.disableVertexAttribArray(box[name]);
        };
        const drawAll = (opacity) => {
          drawFleet(opacity);
          drawBoxes(opacity);
        };

        // Puis les camions et les caisses, en deux temps. D'abord ce que la ville laisse voir d'eux ;
        // le pochoir retient les pixels dessinés.
        gl.depthMask(true);
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        gl.clearStencil(0);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        drawAll(1);
        // Ensuite ce que les bâtiments cachent, en transparence et ailleurs que sur ces pixels. La
        // profondeur repart de zéro : camions et caisses ne se cachent plus qu'entre eux. Elle est
        // écrite seule d'abord, pour que chaque pixel ne reçoive qu'une fois la face la plus proche.
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.stencilFunc(gl.NOTEQUAL, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        gl.colorMask(false, false, false, false);
        drawAll(1);
        gl.colorMask(true, true, true, true);
        gl.depthMask(false);
        drawAll(truckGhost(map.getZoom()));
        gl.depthMask(true);
        gl.disable(gl.STENCIL_TEST);
      },
    };
    return layer;
  }

  /* ── Façades ───────────────────────────────────────────────────────────── */

  /* Vus de près, les bâtiments de la carte sont des blocs unis. Ce calque dessine par-dessus chacun
     de leurs murs une façade : des étages, des travées et une fenêtre dans chacune, dont une partie
     est éclairée dans le thème sombre. Les dimensions sont comptées en mètres le long du mur, et
     tout s'efface avec la distance : de loin, la ville garde ses blocs.

     Chaque mur est un rectangle, dessiné un peu en avant de celui de la carte. Ses deux bouts sont
     donnés une fois pour ses quatre coins. */
  const FACADE_VERTEX = `
    attribute vec2 aCorner; // le long du mur, puis vers le haut, de 0 à 1
    attribute vec4 aWall; // les deux bouts du mur, en 1/32 de mètre autour du centre de sa case
    attribute vec2 aBuilding; // hauteur du bâtiment en demi-mètres, puis un nombre tiré au sort pour lui
    uniform mat4 uMatrix;
    uniform float uPixel; // taille d'un pixel à la distance 1 de la caméra, en mètres
    varying vec2 vAt; // position sur le mur, en mètres : le long, puis en hauteur
    varying float vGrain; // longueur de mur que couvre un pixel, en mètres
    // Ce qui vaut pour tout le mur : la largeur et la hauteur d'une de ses cases (une travée sur un
    // étage), le nombre du bâtiment, et 1 si le mur est assez grand pour porter des fenêtres.
    FLAT varying vec4 vCell;
    void main() {
      vec2 start = aWall.xy / 32.0;
      vec2 along = aWall.zw / 32.0 - start;
      float span = max(length(along), 0.001);
      float height = aBuilding.x * 0.5;
      vec3 at = vec3(start + along * aCorner.x, aCorner.y * height);
      float grain = uPixel * (uMatrix * vec4(at, 1.0)).w;
      // Le mur est dessiné un peu en avant de celui de la carte, et d'autant plus qu'il est loin :
      // vue de loin, la carte place ses propres murs moins précisément.
      at.xy += vec2(along.y, -along.x) / span * (0.15 + 0.4 * min(grain, 4.0));
      gl_Position = uMatrix * vec4(at, 1.0);
      vAt = vec2(aCorner.x * span, at.z);
      vGrain = grain;
      vec2 count = max(vec2(1.0), floor(vec2(span, height) / vec2(BAY, STOREY) + vec2(0.0, 0.5)));
      vCell = vec4(vec2(span, height) / count, aBuilding.y, step(1.6, span) * step(2.4, height));
    }`;
  const FACADE_FRAGMENT = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
    uniform vec4 uPane; // couleur d'une fenêtre éteinte, et son opacité
    uniform vec4 uLamp; // couleur d'une fenêtre éclairée, et la part des fenêtres qui le sont
    uniform float uShade; // de combien les murs sont assombris, pour se détacher des toits
    varying vec2 vAt;
    varying float vGrain;
    FLAT varying vec4 vCell;
    float chance(vec2 seed) {
      return fract(sin(dot(seed, vec2(12.9898, 78.233))) * 43758.5453);
    }
    /* 1 entre low et high, 0 ailleurs, avec un bord large de soft. */
    float band(float low, float high, float soft, float value) {
      return smoothstep(low - soft, low + soft, value) * (1.0 - smoothstep(high - soft, high + soft, value));
    }
    void main() {
      // La case du mur où tombe ce pixel, et sa place dans la case.
      vec2 at = vAt / vCell.xy;
      vec2 cell = floor(at);
      vec2 inside = at - cell;
      // La part d'une case que couvre ce pixel, dans chaque sens : elle fixe la netteté des bords.
      vec2 soft = FOOTPRINT / vCell.xy;
      float blur = max(soft.x, soft.y);
      float window = band(0.22, 0.78, soft.x, inside.x) * band(0.30, 0.80, soft.y, inside.y);
      // Une fenêtre éteinte ou éclairée, selon un tirage propre à sa case.
      vec4 dark = vec4(uPane.rgb * uPane.a, uPane.a);
      vec4 bright = vec4(uLamp.rgb * 0.95, 0.95);
      vec4 pane = mix(dark, bright, step(chance(cell + floor(vCell.z + 0.5)), uLamp.a));
      // Trop petites pour se distinguer, les fenêtres se fondent en une teinte moyenne au lieu de
      // scintiller : d'abord leur contour, puis leur couleur.
      window = mix(window, 0.28, smoothstep(0.2, 0.5, blur));
      pane = mix(pane, mix(dark, bright, uLamp.a), smoothstep(0.35, 0.9, blur));
      // Tout s'efface avec la distance. Les murs sont un peu assombris, davantage au ras du sol.
      float near = 1.0 - smoothstep(2.5 * GRAIN, 6.0 * GRAIN, vGrain);
      float cover = window * vCell.w * near;
      float shade = (uShade + 0.1 * (1.0 - smoothstep(0.5, 0.8, vAt.y))) * near;
      gl_FragColor = vec4(pane.rgb * cover, pane.a * cover + (1.0 - pane.a * cover) * shade);
    }`;

  /* Les coordonnées de Mercator d'un point (longitude, latitude), comme les compte MapLibre. */
  const mercator = ([lon, lat]) => [
    (lon + 180) / 360,
    (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360,
  ];

  /* Le centre de la vue, en coordonnées de Mercator, et la distance du coin de l'image le plus
     lointain : au-delà, rien n'est en vue. */
  function viewReach(map) {
    const centre = window.maplibregl.MercatorCoordinate.fromLngLat(map.getCenter());
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const reach = Math.max(
      ...[0, width].flatMap((x) =>
        [0, height].map((y) => {
          const corner = window.maplibregl.MercatorCoordinate.fromLngLat(map.unproject([x, y]));
          return Math.hypot(corner.x - centre.x, corner.y - centre.y);
        }),
      ),
    );
    return { centre, reach };
  }

  /* La matrice qui pose sur la carte un repère en mètres (est, nord, haut) : son origine est au
     point de coordonnées de Mercator `x`, `y`, où un mètre vaut `k`. */
  function localFrame(projection, x, y, k) {
    const matrix = new Float32Array(16);
    for (let row = 0; row < 4; row += 1) {
      matrix[row] = projection[row] * k;
      matrix[4 + row] = -projection[4 + row] * k;
      matrix[8 + row] = projection[8 + row] * k;
      matrix[12 + row] = projection[row] * x + projection[4 + row] * y + projection[12 + row];
    }
    return matrix;
  }

  /* Le calque des façades. Les murs des bâtiments sont rangés par cases de FACADE_CELL mètres de
     côté ; chacune a son propre repère, pour rester précise, et n'est dessinée que si elle est en
     vue. `pane`, `lamp` et `shade` sont les couleurs du thème (voir applyTheme). */
  function createFacades(scene, buildings) {
    const maplibregl = window.maplibregl;
    const metre = maplibregl.MercatorCoordinate.fromLngLat(scene.centre).meterInMercatorCoordinateUnits();
    const side = FACADE_CELL * metre;
    // Les murs de chaque case : six nombres par mur (ses deux bouts, la hauteur, le nombre du bâtiment).
    const cells = new Map();
    buildings.forEach((feature, number) => {
      const luck = (Math.imul(number + 1, 2654435761) >>> 0) % 1024;
      feature.parts.forEach((ring, part) => {
        const points = ring.map(mercator);
        const column = Math.floor(points[0][0] / side);
        const row = Math.floor(points[0][1] / side);
        const key = `${column} ${row}`;
        if (!cells.has(key)) cells.set(key, { x: (column + 0.5) * side, y: (row + 0.5) * side, walls: [] });
        const cell = cells.get(key);
        const local = points.map(([x, y]) => [Math.round(((x - cell.x) / metre) * 32), Math.round(((cell.y - y) / metre) * 32)]);
        // Le contour d'un bâtiment est parcouru dans le sens inverse des aiguilles d'une montre, celui
        // d'une cour dans l'autre : l'extérieur du mur est alors toujours à droite.
        let area = 0;
        local.forEach(([x, y], index) => {
          const [nextX, nextY] = local[(index + 1) % local.length];
          area += x * nextY - nextX * y;
        });
        if (area > 0 !== (part === 0)) local.reverse();
        local.forEach(([x, y], index) => {
          const [nextX, nextY] = local[(index + 1) % local.length];
          cell.walls.push(x, y, nextX, nextY, feature.attr, luck);
        });
      });
    });
    let total = 0;
    for (const cell of cells.values()) {
      cell.start = total;
      cell.count = cell.walls.length / 6;
      total += cell.count;
    }
    const walls = new Int16Array(total * 6);
    for (const cell of cells.values()) {
      walls.set(cell.walls, cell.start * 6);
      delete cell.walls;
    }

    let map;
    let program = null;
    let draw;
    const layer = {
      id: "facades",
      type: "custom",
      renderingMode: "3d",
      walls: total,
      pane: [0, 0, 0, 0.5],
      lamp: [1, 1, 1, 0],
      shade: 0.1,
      onAdd(owner, gl) {
        map = owner;
        // Un même rectangle est dessiné pour chaque mur : il faut pouvoir répéter un dessin.
        const extension = gl.drawArraysInstanced ? null : gl.getExtension("ANGLE_instanced_arrays");
        if (!gl.drawArraysInstanced && !extension) throw new Error("dessin répété indisponible");
        const repeat = (index, every) =>
          extension ? extension.vertexAttribDivisorANGLE(index, every) : gl.vertexAttribDivisor(index, every);
        // Les deux programmes s'écrivent pour WebGL 1 ; quelques définitions les adaptent à WebGL 2,
        // qui sait garder une valeur identique sur tout un mur (FLAT). FOOTPRINT est la longueur de
        // mur que couvre un pixel dans chaque sens : mesurée si la carte graphique le permet, sinon
        // estimée d'après la distance.
        const modern = Boolean(gl.drawArraysInstanced);
        const measured = modern || Boolean(gl.getExtension("OES_standard_derivatives"));
        const footprint = `#define FOOTPRINT ${measured ? "fwidth(vAt)" : "vec2(vGrain)"}\n`;
        const heads = modern
          ? [
              "#version 300 es\n#define attribute in\n#define varying out\n#define FLAT flat\n",
              `#version 300 es\n#define varying in\n#define FLAT flat\n${footprint}out highp vec4 fragColor;\n#define gl_FragColor fragColor\n`,
            ]
          : ["#define FLAT\n", `${measured ? "#extension GL_OES_standard_derivatives : enable\n" : ""}#define FLAT\n${footprint}`];
        const sized = (source) =>
          source.replace(/BAY|STOREY|GRAIN/g, (name) => ({ BAY, STOREY, GRAIN: FACADE_GRAIN })[name].toFixed(3));
        const compiled = compile(gl, heads[0] + sized(FACADE_VERTEX), heads[1] + sized(FACADE_FRAGMENT));
        const at = Object.fromEntries(
          ["aCorner", "aWall", "aBuilding"].map((name) => [name, gl.getAttribLocation(compiled, name)]),
        );
        const uniforms = Object.fromEntries(
          ["uMatrix", "uPixel", "uPane", "uLamp", "uShade"].map((name) => [name, gl.getUniformLocation(compiled, name)]),
        );
        const corners = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, corners);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, walls, gl.STATIC_DRAW);
        draw = (projection, visible, pixel) => {
          gl.useProgram(compiled);
          gl.uniform1f(uniforms.uPixel, pixel);
          gl.uniform4fv(uniforms.uPane, layer.pane);
          gl.uniform4fv(uniforms.uLamp, layer.lamp);
          gl.uniform1f(uniforms.uShade, layer.shade);
          gl.bindBuffer(gl.ARRAY_BUFFER, corners);
          gl.enableVertexAttribArray(at.aCorner);
          gl.vertexAttribPointer(at.aCorner, 2, gl.FLOAT, false, 0, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          for (const name of ["aWall", "aBuilding"]) {
            gl.enableVertexAttribArray(at[name]);
            repeat(at[name], 1);
          }
          for (const cell of visible) {
            gl.uniformMatrix4fv(uniforms.uMatrix, false, localFrame(projection, cell.x, cell.y, metre));
            gl.vertexAttribPointer(at.aWall, 4, gl.SHORT, false, 12, cell.start * 12);
            gl.vertexAttribPointer(at.aBuilding, 2, gl.SHORT, false, 12, cell.start * 12 + 8);
            if (extension) extension.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, cell.count);
            else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cell.count);
          }
          for (const name of ["aWall", "aBuilding"]) {
            repeat(at[name], 0);
            gl.disableVertexAttribArray(at[name]);
          }
          gl.disableVertexAttribArray(at.aCorner);
        };
        program = compiled;
      },
      render(gl, args) {
        // De trop loin, aucun mur ne montre de détail : rien à dessiner.
        const pixel = 1 / scaleAt(scene, map.getZoom()); // mètres par pixel au centre de la vue
        if (!program || pixel > 12 * FACADE_GRAIN) return;
        const projection = args.defaultProjectionData.mainMatrix;
        const { centre, reach } = viewReach(map);
        const visible = [...cells.values()].filter(
          (cell) => Math.hypot(cell.x - centre.x, cell.y - centre.y) < reach + side,
        );
        // Un pixel couvre d'autant plus de mur que celui-ci est loin : la distance du centre de la
        // vue sert d'étalon.
        const depth = projection[3] * centre.x + projection[7] * centre.y + projection[15];
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);
        draw(projection, visible, pixel / depth);
        gl.depthMask(true);
      },
    };
    return layer;
  }

  /* ── Arbres ────────────────────────────────────────────────────────────── */

  /* Les arbres sont deux modèles, un feuillu et un résineux, dessinés autant de fois qu'il y a
     d'arbres. Chacun tire de la position de son pied une orientation, une taille et une nuance qui
     lui sont propres. `uGrow` les fait pousser quand la caméra s'approche. */
  const TREE_VERTEX = `
    attribute vec3 aPosition;
    attribute vec3 aNormal;
    attribute float aMaterial;
    attribute vec2 aFoot; // le pied de l'arbre, en 1/32 de mètre autour du centre de sa case
    uniform mat4 uMatrix;
    uniform vec3 uLight;
    uniform float uGrow; // taille des arbres, de 0 à 1
    uniform vec4 uColors[MATERIALS];
    varying vec3 vColor;
    float chance(vec2 seed) {
      return fract(sin(dot(seed, vec2(12.9898, 78.233))) * 43758.5453);
    }
    vec3 turned(vec3 value, vec2 spin) {
      return vec3(value.x * spin.x - value.y * spin.y, value.x * spin.y + value.y * spin.x, value.z);
    }
    void main() {
      float turn = 6.2832 * chance(aFoot);
      vec2 spin = vec2(cos(turn), sin(turn));
      vec3 position = turned(aPosition, spin) * (0.75 + 0.5 * chance(aFoot + 7.0)) * uGrow;
      gl_Position = uMatrix * vec4(aFoot / 32.0 + position.xy, position.z, 1.0);
      vec3 normal = turned(aNormal, spin);
      float lit = 0.62 + 0.38 * max(dot(normal, uLight), 0.0) + 0.06 * normal.z;
      vColor = uColors[int(aMaterial + 0.5)].rgb * lit * (0.9 + 0.2 * chance(aFoot + 3.0));
    }`;
  const TREE_FRAGMENT = `
    precision mediump float;
    varying vec3 vColor;
    void main() {
      gl_FragColor = vec4(vColor, 1.0);
    }`;

  /* Le calque des arbres. `kit` vient de unpackModels ; `features` est la couche des arbres de la
     scène : un objet par modèle, fait des pieds de ses arbres. Comme les murs des façades, les arbres
     sont rangés par cases, dont seules celles qui sont en vue sont dessinées. `colors` reçoit les
     couleurs des matières (voir applyTheme). */
  function createTrees(scene, kit, features) {
    const metre = window.maplibregl.MercatorCoordinate.fromLngLat(scene.centre).meterInMercatorCoordinateUnits();
    const side = FACADE_CELL * metre;
    const kinds = [];
    for (const feature of features) {
      const model = kit.models.find((item) => item.name === TREE_KINDS[feature.attr]);
      const cells = new Map();
      for (const point of feature.parts[0] || []) {
        const [x, y] = mercator(point);
        const column = Math.floor(x / side);
        const row = Math.floor(y / side);
        const key = `${column} ${row}`;
        if (!cells.has(key)) cells.set(key, { x: (column + 0.5) * side, y: (row + 0.5) * side, feet: [] });
        const cell = cells.get(key);
        cell.feet.push(Math.round(((x - cell.x) / metre) * 32), Math.round(((cell.y - y) / metre) * 32));
      }
      let total = 0;
      for (const cell of cells.values()) {
        cell.start = total;
        cell.count = cell.feet.length / 2;
        total += cell.count;
      }
      const feet = new Int16Array(total * 2);
      for (const cell of cells.values()) {
        feet.set(cell.feet, cell.start * 2);
        delete cell.feet;
      }
      if (model && total) kinds.push({ model, cells: [...cells.values()], feet, total });
    }

    let map;
    let draw = null;
    const layer = {
      id: "trees",
      type: "custom",
      renderingMode: "3d",
      count: kinds.reduce((sum, kind) => sum + kind.total, 0),
      materials: kit.materials,
      colors: new Float32Array(4 * kit.materials.length),
      onAdd(owner, gl) {
        map = owner;
        // Un même arbre est dessiné pour chaque pied : il faut pouvoir répéter un dessin.
        const extension = gl.drawArraysInstanced ? null : gl.getExtension("ANGLE_instanced_arrays");
        if (!gl.drawArraysInstanced && !extension) throw new Error("dessin répété indisponible");
        const repeat = (index, every) =>
          extension ? extension.vertexAttribDivisorANGLE(index, every) : gl.vertexAttribDivisor(index, every);
        const program = compile(gl, TREE_VERTEX.replace("MATERIALS", kit.materials.length), TREE_FRAGMENT);
        const names = ["aPosition", "aNormal", "aMaterial", "aFoot"];
        const at = Object.fromEntries(names.map((name) => [name, gl.getAttribLocation(program, name)]));
        const uniforms = Object.fromEntries(
          ["uMatrix", "uLight", "uGrow", "uColors"].map((name) => [name, gl.getUniformLocation(program, name)]),
        );
        for (const kind of kinds) {
          kind.mesh = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, kind.mesh);
          gl.bufferData(gl.ARRAY_BUFFER, kind.model.vertices, gl.STATIC_DRAW);
          kind.buffer = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, kind.buffer);
          gl.bufferData(gl.ARRAY_BUFFER, kind.feet, gl.STATIC_DRAW);
        }
        draw = (projection, grow) => {
          const { centre, reach } = viewReach(map);
          gl.useProgram(program);
          gl.uniform3fv(uniforms.uLight, LIGHT);
          gl.uniform1f(uniforms.uGrow, grow);
          gl.uniform4fv(uniforms.uColors, layer.colors);
          for (const name of names) gl.enableVertexAttribArray(at[name]);
          repeat(at.aFoot, 1);
          for (const kind of kinds) {
            gl.bindBuffer(gl.ARRAY_BUFFER, kind.mesh);
            gl.vertexAttribPointer(at.aPosition, 3, gl.FLOAT, false, 28, 0);
            gl.vertexAttribPointer(at.aNormal, 3, gl.FLOAT, false, 28, 12);
            gl.vertexAttribPointer(at.aMaterial, 1, gl.FLOAT, false, 28, 24);
            gl.bindBuffer(gl.ARRAY_BUFFER, kind.buffer);
            for (const cell of kind.cells) {
              if (Math.hypot(cell.x - centre.x, cell.y - centre.y) > reach + side) continue;
              gl.uniformMatrix4fv(uniforms.uMatrix, false, localFrame(projection, cell.x, cell.y, metre));
              gl.vertexAttribPointer(at.aFoot, 2, gl.SHORT, false, 4, cell.start * 4);
              if (extension) extension.drawArraysInstancedANGLE(gl.TRIANGLES, 0, kind.model.count, cell.count);
              else gl.drawArraysInstanced(gl.TRIANGLES, 0, kind.model.count, cell.count);
            }
          }
          repeat(at.aFoot, 0);
          for (const name of names) gl.disableVertexAttribArray(at[name]);
        };
      },
      render(gl, args) {
        // De loin, pas d'arbres ; ils poussent quand la caméra s'approche.
        const pixel = 1 / scaleAt(scene, map.getZoom()); // mètres par pixel au centre de la vue
        const grow = 1 - smooth((pixel - TREE_GRAIN[1]) / (TREE_GRAIN[0] - TREE_GRAIN[1]));
        if (!draw || grow <= 0) return;
        gl.disable(gl.BLEND);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        draw(args.defaultProjectionData.mainMatrix, grow);
      },
    };
    return layer;
  }

  /* ── Dépôt ─────────────────────────────────────────────────────────────── */

  /* Le dépôt est un modèle : chaque sommet reçoit la couleur de sa matière, éclairée comme celles
     des camions, et un peu assombrie au ras du sol. */
  const DEPOT_VERTEX = `
    attribute vec3 aPosition;
    attribute vec3 aNormal;
    attribute float aMaterial;
    uniform mat4 uMatrix;
    uniform vec2 uHeading; // cosinus et sinus de l'orientation du modèle, comptée depuis l'est
    uniform vec3 uLight;
    uniform vec4 uColors[MATERIALS];
    varying vec3 vColor;
    void main() {
      gl_Position = uMatrix * vec4(aPosition, 1.0);
      vec3 normal = vec3(
        aNormal.x * uHeading.x - aNormal.y * uHeading.y,
        aNormal.x * uHeading.y + aNormal.y * uHeading.x,
        aNormal.z);
      vec4 color = uColors[int(aMaterial + 0.5)];
      float lit = 0.6 + 0.4 * max(dot(normal, uLight), 0.0) + 0.06 * normal.z;
      lit *= 0.86 + 0.14 * smoothstep(0.0, 2.0, aPosition.z);
      vColor = color.rgb * mix(lit, 1.0, color.a);
    }`;

  /* Le calque du dépôt : son modèle (voir tools/build_depot.py), posé au milieu du terrain que la
     scène lui réserve, tourné vers la rue et agrandi comme les camions vus de près, pour qu'ils
     tiennent devant ses quais. `colors` reçoit les couleurs des matières (voir applyTheme). */
  function createDepot(scene, kit) {
    const model = kit.models[0];
    const cos = Math.cos(radians(scene.site.heading));
    const sin = Math.sin(radians(scene.site.heading));
    let draw = null;
    const layer = {
      id: "depot",
      type: "custom",
      renderingMode: "3d",
      materials: kit.materials,
      colors: new Float32Array(4 * kit.materials.length),
      onAdd(map, gl) {
        const program = compile(gl, DEPOT_VERTEX.replace("MATERIALS", kit.materials.length), TREE_FRAGMENT);
        const names = ["aPosition", "aNormal", "aMaterial"];
        const at = Object.fromEntries(names.map((name) => [name, gl.getAttribLocation(program, name)]));
        const uniforms = Object.fromEntries(
          ["uMatrix", "uHeading", "uLight", "uColors"].map((name) => [name, gl.getUniformLocation(program, name)]),
        );
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, model.vertices, gl.STATIC_DRAW);
        draw = (projection) => {
          gl.useProgram(program);
          gl.uniformMatrix4fv(uniforms.uMatrix, false, place(projection, scene.site.at, cos, sin, TRUCK_SCALE));
          gl.uniform2f(uniforms.uHeading, cos, sin);
          gl.uniform3fv(uniforms.uLight, LIGHT);
          gl.uniform4fv(uniforms.uColors, layer.colors);
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          for (const name of names) gl.enableVertexAttribArray(at[name]);
          gl.vertexAttribPointer(at.aPosition, 3, gl.FLOAT, false, 28, 0);
          gl.vertexAttribPointer(at.aNormal, 3, gl.FLOAT, false, 28, 12);
          gl.vertexAttribPointer(at.aMaterial, 1, gl.FLOAT, false, 28, 24);
          gl.drawArrays(gl.TRIANGLES, 0, model.count);
          for (const name of names) gl.disableVertexAttribArray(at[name]);
        };
      },
      render(gl, args) {
        if (!draw) return;
        gl.disable(gl.BLEND);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        draw(args.defaultProjectionData.mainMatrix);
      },
    };
    return layer;
  }

  /* ── Carte ─────────────────────────────────────────────────────────────── */

  function createMap(container, scene, layers, routes) {
    const maplibregl = window.maplibregl;
    const colors = palette();

    const sources = {
      water: polygons(layers.water),
      green: polygons(layers.green),
      pier_areas: polygons(layers.pier_areas),
      pier_lines: lines(layers.pier_lines),
      rails: lines(layers.rails),
      roads: lines(layers.roads, (feature) => ({ c: feature.attr })),
      buildings: polygons(layers.buildings, (feature) => ({ h: feature.attr / 2 })),
      customers: collection(
        scene.nodes.map((node, index) => ({
          type: "Feature",
          properties: { r: node[3], n: index },
          geometry: { type: "Point", coordinates: [node[0], node[1]] },
        })),
      ),
      // Le terrain du dépôt : la cour où se pose son modèle. Une scène plus ancienne n'en a pas.
      depot: collection(
        scene.site ? [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [lotRing(scene)] } }] : [],
      ),
      depot_point: collection([
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: scene.depot } },
      ]),
    };

    // Passé le zoom 17, une largeur double à chaque niveau : elle reste la même sur le terrain.
    const widths = (from, to) => ["interpolate", ["exponential", 2], ["zoom"], 12, from, 17, to, 20, 8 * to];
    const style = {
      version: 8,
      sources: Object.fromEntries(
        Object.entries(sources).map(([name, data]) => [name, { type: "geojson", data, maxzoom: 15 }]),
      ),
      layers: [
        { id: "land", type: "background", paint: { "background-color": colors.land } },
        { id: "water", type: "fill", source: "water", paint: { "fill-color": colors.water } },
        { id: "green", type: "fill", source: "green", paint: { "fill-color": colors.green } },
        { id: "pier-areas", type: "fill", source: "pier_areas", paint: { "fill-color": colors.land } },
        {
          id: "pier-lines",
          type: "line",
          source: "pier_lines",
          paint: { "line-color": colors.land, "line-width": widths(0.3, 6) },
        },
        {
          id: "rails",
          type: "line",
          source: "rails",
          paint: { "line-color": colors.rail, "line-width": widths(0.3, 3), "line-dasharray": [5, 3] },
        },
        {
          id: "roads",
          type: "line",
          source: "roads",
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": colors.road,
            // Classe 0 : grands axes, 1 : rues, 2 : dessertes.
            "line-width": [
              "interpolate",
              ["exponential", 2],
              ["zoom"],
              12,
              ["match", ["get", "c"], 0, 1.1, 1, 0.5, 0.25],
              17,
              ["match", ["get", "c"], 0, 22, 1, 13, 7],
              20,
              ["match", ["get", "c"], 0, 176, 1, 104, 56],
            ],
          },
        },
        { id: "depot-yard", type: "fill", source: "depot", paint: { "fill-color": colors.yard } },
      ],
    };
    // Chaque tournée a sa source et ses calques : son dégradé avance avec son véhicule.
    for (const route of routes) {
      const id = `route-${route.index}`;
      style.sources[id] = {
        type: "geojson",
        lineMetrics: true,
        maxzoom: 15,
        data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: route.coordinates } },
      };
      // Le halo de la tournée a son propre tracé, coupé là où elle rebrousse chemin (voir strands).
      style.sources[`${id}-halo`] = {
        type: "geojson",
        maxzoom: 15,
        data: { type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: strands(scene, route) } },
      };
      const layout = { "line-cap": "round", "line-join": "round" };
      style.layers.push(
        {
          id: `${id}-glow`,
          type: "line",
          source: `${id}-halo`,
          layout,
          paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 12, 6, 16, 20, 19, 28], "line-blur": 7 },
        },
        {
          id,
          type: "line",
          source: id,
          layout,
          paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2.2, 16, 6.5, 19, 14] },
        },
      );
    }
    style.layers.push(
      {
        id: "customers",
        type: "circle",
        source: "customers",
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 2.4, 16, 8],
          "circle-pitch-alignment": "map",
          "circle-color": byRoute(colors.routes),
          "circle-stroke-color": colors.land,
          "circle-stroke-width": 1,
        },
      },
      {
        id: "buildings",
        type: "fill-extrusion",
        source: "buildings",
        paint: {
          "fill-extrusion-height": ["get", "h"],
          "fill-extrusion-color": byHeight(colors),
          "fill-extrusion-opacity": 0.88,
        },
      },
      // L'étoile du dépôt le désigne de loin ; de près, son modèle prend le relais (voir createDepot).
      {
        id: "depot-star",
        type: "symbol",
        source: "depot_point",
        layout: {
          "icon-image": "depot-star",
          "icon-size": 0.85,
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
        },
        paint: { "icon-opacity": ["interpolate", ["linear"], ["zoom"], 14.6, 1, 15.4, 0] },
      },
    );

    const view = views(scene, ...layout()).wide;
    const map = new maplibregl.Map({
      container,
      style,
      center: scene.centre,
      zoom: view.zoom,
      pitch: view.pitch,
      bearing: BEARING,
      minZoom: view.zoom - 0.01, // on ne recule pas au-delà de la vue d'ensemble
      maxZoom: 20,
      maxPitch: MAX_PITCH,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      renderWorldCopies: false,
      attributionControl: false,
      dragPan: false,
      dragRotate: false,
      boxZoom: false,
      fadeDuration: 0,
      // Le rappel affiché quand un seul doigt glisse sur la carte (voir les commandes tactiles, dans start).
      locale: { "CooperativeGesturesHandler.MobileHelpText": labels.fingers },
    });
    map.on("styleimagemissing", (event) => {
      if (event.id === "depot-star" && !map.hasImage("depot-star")) {
        map.addImage("depot-star", starImage(colors.depot, colors.land), { pixelRatio: 2 });
      }
    });
    // Tout mouvement de caméra, qu'il vienne du visiteur ou de l'animation, passe par cette limite.
    map.transformCameraUpdate = (next) => {
      const same = (a, b) => Math.abs(a - b) < 1e-6;
      const panning =
        same(next.zoom, map.getZoom()) && same(next.pitch, map.getPitch()) && same(next.bearing, map.getBearing());
      const camera = {
        center: [next.center.lng, next.center.lat],
        zoom: next.zoom,
        pitch: next.pitch,
        bearing: next.bearing,
      };
      const fixed = constrain(scene, container.clientWidth, container.clientHeight, camera, panning);
      return fixed ? { center: new maplibregl.LngLat(fixed.center[0], fixed.center[1]), zoom: fixed.zoom } : {};
    };
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
    map.getCanvas().setAttribute("aria-label", labels.map);
    return map;
  }

  function applyTheme(map, routes, trucks, facades, trees, depot) {
    const colors = palette();
    if (depot) depot.colors = depotColors(colors, depot.materials);
    // Les matières des arbres portent le nom de leur couleur dans la palette : trunk, leaf, leaf2.
    if (trees) trees.colors = new Float32Array(trees.materials.flatMap((name) => [...channels(colors[name]), 1]));
    if (facades) {
      // Thème sombre : des fenêtres noires, dont une partie est éclairée. Thème clair : du verre.
      facades.pane = [...channels(colors.pane), colors.dark ? 0.6 : 0.5];
      facades.lamp = [...channels(colors.lamp), colors.dark ? 0.3 : 0];
      facades.shade = colors.dark ? 0.16 : 0.05;
    }
    if (trucks) {
      for (const route of routes) {
        const tone = colors.routes[route.index % ROUTE_COLORS];
        trucks.palettes[route.index] = truckColors(colors, tone, trucks.materials);
      }
      trucks.shade = colors.dark ? 0.42 : 0.3;
    }
    const routeColor = byRoute(colors.routes);
    map.setPaintProperty("land", "background-color", colors.land);
    map.setPaintProperty("water", "fill-color", colors.water);
    map.setPaintProperty("green", "fill-color", colors.green);
    map.setPaintProperty("pier-areas", "fill-color", colors.land);
    map.setPaintProperty("pier-lines", "line-color", colors.land);
    map.setPaintProperty("rails", "line-color", colors.rail);
    map.setPaintProperty("roads", "line-color", colors.road);
    map.setPaintProperty("buildings", "fill-extrusion-color", byHeight(colors));
    map.setPaintProperty("customers", "circle-color", routeColor);
    map.setPaintProperty("customers", "circle-stroke-color", colors.land);
    map.setPaintProperty("depot-yard", "fill-color", colors.yard);
    map.setLight({
      anchor: "map",
      position: [1.3, 215, 38],
      color: "#ffffff",
      intensity: colors.dark ? 0.24 : 0.3,
    });
    const star = starImage(colors.depot, colors.land);
    if (map.hasImage("depot-star")) map.updateImage("depot-star", star);
    else map.addImage("depot-star", star, { pixelRatio: 2 });
    for (const route of routes) {
      map.setPaintProperty(`route-${route.index}-glow`, "line-color", colors.routes[route.index % ROUTE_COLORS]);
      map.setPaintProperty(`route-${route.index}-glow`, "line-opacity", colors.dark ? 0.32 : 0.14);
    }
    return colors;
  }

  /* ── Animation ─────────────────────────────────────────────────────────── */

  /* Le dégradé d'une tournée : la partie parcourue en couleur pleine, le reste estompé. */
  function gradient(colorValue, land, progress, strength) {
    // Des couleurs opaques, fondues dans celle du sol : une ligne translucide s'assombrit ou
    // s'éclaire partout où elle se recouvre elle-même, dans un virage serré ou un demi-tour.
    const [from, to] = [channels(land), channels(colorValue)];
    const tint = (share) => `rgb(${from.map((channel, index) => Math.round(255 * mix(channel, to[index], share))).join(", ")})`;
    const done = tint(0.3 + 0.66 * strength);
    const todo = tint(0.3);
    if (progress <= 0) return ["interpolate", ["linear"], ["line-progress"], 0, todo, 1, todo];
    if (progress >= 1) return ["interpolate", ["linear"], ["line-progress"], 0, done, 1, done];
    const stops = [0, done, progress, done];
    const edge = Math.min(progress + 0.004, 1);
    if (edge > progress) stops.push(edge, todo);
    if (edge < 1) stops.push(1, todo);
    return ["interpolate", ["linear"], ["line-progress"], ...stops];
  }

  function start(map, scene, routes, model, buildings, greenery, yard) {
    const canvas = map.getCanvas();
    const container = map.getContainer();
    routes.forEach((route) => planRoute(scene, route, model));
    // Sans le calque des camions (programme refusé par la carte graphique), l'animation se joue sans
    // eux, ni les caisses qu'ils livrent.
    let trucks = createTrucks(scene, model, routes.flatMap((route) => route.parcels));
    try {
      map.addLayer(trucks);
    } catch (error) {
      console.warn("Camions indisponibles.", error);
      trucks = null;
    }
    // Les façades se dessinent juste après les bâtiments, avant l'étoile du dépôt. Sans elles, les
    // bâtiments restent des blocs unis.
    let facades = createFacades(scene, buildings);
    try {
      map.addLayer(facades, "depot-star");
    } catch (error) {
      console.warn("Façades indisponibles.", error);
      facades = null;
    }
    // Les arbres, eux aussi avant l'étoile du dépôt. Une scène plus ancienne n'en a pas.
    let trees = greenery.points ? createTrees(scene, greenery, greenery.points) : null;
    try {
      if (trees) map.addLayer(trees, "depot-star");
    } catch (error) {
      console.warn("Arbres indisponibles.", error);
      trees = null;
    }
    // Le dépôt, sur son terrain. Sans lui (scène plus ancienne, programme refusé par la carte
    // graphique), son étoile reste affichée de près comme de loin.
    let depot = scene.site && yard.models.length ? createDepot(scene, yard) : null;
    try {
      if (depot) map.addLayer(depot, "depot-star");
    } catch (error) {
      console.warn("Dépôt indisponible.", error);
      depot = null;
    }
    if (!depot) map.setPaintProperty("depot-star", "icon-opacity", 1);
    // La caméra ouvre chaque tour d'animation sur un camion différent : d'abord celui qui atteint son
    // premier client le plus tôt, pour qu'une livraison se voie sans attendre.
    const tours = [...routes].sort((a, b) => a.stops[0].time - b.stops[0].time);

    /* Prépare le tour d'animation numéro `lap` : l'heure de départ de chaque camion, les camions que
       la caméra suit l'un après l'autre (`follows` : pour chacun, l'instant du cycle où elle descend
       vers lui et celui où elle le quitte, en ms) et la durée du cycle.

       Les camions quittent le dépôt l'un après l'autre, celui que la caméra suit d'abord en tête.
       Elle reste STAY ms près d'un camion, ou moins s'il livre son dernier client entre-temps,
       remonte montrer la vue d'ensemble pendant GLANCE ms, puis redescend vers un autre camion, et
       ainsi de suite tant qu'il reste des livraisons à voir. */
    function stage(lap) {
      const first = tours[lap % tours.length];
      [first, ...routes.filter((route) => route !== first)].forEach((route, rank) => {
        route.departure = rank * GAP;
      });
      const at = (route, time) => HOLD + (route.departure + time) * 1000; // instant du cycle, en ms
      const emptied = (route) => {
        const last = route.stops[route.stops.length - 1];
        return at(route, last.time + last.dwell);
      };
      const visits = new Map(routes.map((route) => [route, 0])); // combien de fois chaque camion a été suivi
      const follows = [];
      let from = HOLD - DIVE * 0.3;
      for (;;) {
        // La caméra est près du camion entre ces deux instants.
        const [down, up] = [from + DIVE, from + DIVE + STAY];
        /* Les livraisons qu'il reste à voir à un camion une fois la caméra descendue, avant `before`. */
        const left = (route, before = Infinity) =>
          route.stops.filter((stop) => at(route, stop.time) > down && at(route, stop.time) < before).length;
        // Le camion suivant : un autre que celui que la caméra quitte, tant qu'il en reste. De
        // préférence un camion qui livre pendant qu'elle est là ; puis le moins souvent suivi ; puis
        // celui qui livre alors le plus de clients.
        const previous = follows.length ? follows[follows.length - 1].route : null;
        let pool = routes.filter((route) => route !== previous && left(route));
        if (!pool.length) pool = routes.filter((route) => left(route));
        if (!pool.length && follows.length) break;
        const score = (route) => 1e6 * Math.min(left(route, up), 1) - 1e3 * visits.get(route) + left(route, up);
        const next = follows.length ? pool.reduce((best, route) => (score(route) > score(best) ? route : best)) : first;
        // Elle ne quitte pas un camion pendant une livraison, ni juste avant : elle la regarde finir.
        const ends = next.stops.map((stop) => at(next, stop.time + stop.dwell));
        const due = ends.find((end) => end > up - 1000 && end < up + LINGER);
        const until = Math.min(due ? due + 1000 : up, Math.max(down, emptied(next)));
        follows.push({ route: next, from, until });
        visits.set(next, visits.get(next) + 1);
        from = until + DIVE + GLANCE;
      }
      // Le cycle s'achève quand tous les camions sont rentrés et que la caméra est remontée.
      const home = Math.max(...routes.map((route) => at(route, route.duration)));
      return { follows, cycle: Math.max(home + DIVE / 2, follows[follows.length - 1].until + DIVE) };
    }

    let plan = stage(0);
    let colors = applyTheme(map, routes, trucks, facades, trees, depot);
    let view = views(scene, ...layout());
    let drag = null;
    let aside = { left: 0, top: 0 }; // place que la présentation occupe devant la carte, en pixels
    const state = {
      playing: !reducedMotion.matches,
      auto: true, // la caméra suit son programme (faux dès que le visiteur la déplace)
      visible: true,
      clock: 0, // position dans le cycle, en ms
      lap: 0, // nombre de cycles déjà joués : il désigne le camion sur lequel la caméra ouvre le tour
      bearing: BEARING,
      last: 0,
      request: 0,
      resumeAt: 0,
      blend: null, // retour progressif de la caméra vers son programme
      drawn: null,
      vehicles: 0,
      fingers: 0, // nombre de doigts posés sur la carte
    };

    /* Le camion que la caméra suit, ou le dernier vers lequel elle est descendue. */
    const followed = () =>
      plan.follows.reduce((current, follow) => (follow.from <= state.clock ? follow : current)).route;

    /* Où en est la caméra entre la vue d'ensemble (0) et la vue rapprochée (1) : elle descend vers
       chaque camion qu'elle suit, et remonte quand elle le quitte. */
    const closeness = () =>
      plan.follows.reduce(
        (sum, { from, until }) => sum + smooth((state.clock - from) / DIVE) - smooth((state.clock - until) / DIVE),
        0,
      );

    /* La place que prend la présentation devant la carte : à gauche sur un écran large, en haut
       sinon. Mesurée dans la section, elle ne dépend pas du défilement. */
    function measureAside() {
      const text = hero && hero.querySelector(".hero-text");
      if (!text) return { left: 0, top: 0 };
      const box = text.getBoundingClientRect();
      const base = hero.getBoundingClientRect();
      const right = box.right - base.left;
      if (right < 0.6 * container.clientWidth) return { left: right, top: 0 };
      return { left: 0, top: Math.min(box.bottom - base.top, 0.55 * container.clientHeight) };
    }

    /* Tant que la présentation est affichée, la vue rapprochée se joue dans la partie du cadre
       qu'elle laisse libre : le dépôt y est décalé, puis revient au centre quand elle s'efface. */
    function padding(k) {
      const fade = hero ? Number(hero.style.getPropertyValue("--fade")) || 0 : 1;
      const share = k * (1 - smooth(fade / FOCUS));
      return { left: aside.left * share, top: aside.top * share, right: 0, bottom: 0 };
    }

    function camera() {
      const k = closeness();
      const heading = radians(state.bearing);
      const back = view.wide.back;
      const wide = offset(scene, scene.centre, -back * Math.sin(heading), -back * Math.cos(heading));
      const near = view.close.back;
      const route = followed();
      const target = focus(scene, route, (state.clock - HOLD) / 1000 - route.departure);
      const close = offset(scene, target, -near * Math.sin(heading), -near * Math.cos(heading));
      return {
        center: [mix(wide[0], close[0], k), mix(wide[1], close[1], k)],
        zoom: mix(view.wide.zoom, view.close.zoom, k),
        pitch: mix(view.wide.pitch, view.close.pitch, k),
        bearing: state.bearing,
        padding: padding(k),
      };
    }

    function moveCamera(now) {
      const target = camera();
      if (state.blend) {
        const t = smooth((now - state.blend.start) / 1400);
        const from = state.blend.from;
        target.center = [mix(from.center[0], target.center[0], t), mix(from.center[1], target.center[1], t)];
        target.zoom = mix(from.zoom, target.zoom, t);
        target.pitch = mix(from.pitch, target.pitch, t);
        target.padding.left = mix(from.padding.left, target.padding.left, t);
        target.padding.top = mix(from.padding.top, target.padding.top, t);
        if (t >= 1) state.blend = null;
      }
      map.jumpTo(target);
    }

    function draw() {
      const travelling = state.clock > HOLD;
      const elapsed = (state.clock - HOLD) / 1000;
      const fading = Math.min(1, Math.max(0, (HOLD - state.clock) / FADE));
      const fleet = [];
      for (const route of routes) {
        const time = elapsed - route.departure; // secondes depuis le départ du camion
        const now = travelling ? advance(scene, route, time) : { distance: route.length };
        const progress = now.distance / route.length;
        const key = travelling ? progress.toFixed(4) : `f${fading.toFixed(2)}`;
        if (route.key !== key || state.drawn !== colors) {
          route.key = key;
          const value = colors.routes[route.index % ROUTE_COLORS];
          const paint = travelling
            ? gradient(value, colors.land, progress, 1)
            : gradient(value, colors.land, 1, fading);
          map.setPaintProperty(`route-${route.index}`, "line-gradient", paint);
        }
        // Tant que la solution est affichée, toutes les caisses sont chez leur client. Ensuite,
        // chacune quitte son camion à son heure et vole jusqu'au tas.
        for (const parcel of route.parcels) parcel.e = travelling ? (time - parcel.launch) / HOP : 1;
        if (trucks && travelling && time > 0 && time < route.duration) {
          fleet.push({
            index: route.index,
            at: now.at,
            cos: Math.cos(now.heading),
            sin: Math.sin(now.heading),
            load: now.load,
            grow: smooth(time / POP) * smooth((route.duration - time) / POP),
          });
        }
      }
      state.drawn = colors;
      if (trucks) {
        // Les caisses posées s'effacent avec la solution, avant que les camions repartent.
        const settled = travelling ? 1 : smooth(fading);
        if (fleet.length || state.vehicles || settled !== trucks.settled) map.triggerRepaint();
        trucks.fleet = fleet;
        trucks.settled = settled;
      }
      state.vehicles = fleet.length;
    }

    /* Rend la main au programme de la caméra, en partant de là où le visiteur l'a laissée. */
    function resumeCamera(now) {
      state.auto = true;
      state.bearing = map.getBearing();
      state.blend = {
        start: now,
        from: {
          center: map.getCenter().toArray(),
          zoom: map.getZoom(),
          pitch: map.getPitch(),
          padding: map.getPadding(),
        },
      };
    }

    function takeOver() {
      state.auto = false;
      state.blend = null;
      state.resumeAt = performance.now() + IDLE;
    }

    function tick(now) {
      state.request = 0;
      const delta = Math.min(now - (state.last || now), 100);
      state.last = now;
      if (state.playing) {
        state.clock += delta;
        if (state.clock >= plan.cycle) {
          // Tour suivant : la caméra l'ouvrira sur un autre camion.
          state.clock -= plan.cycle;
          state.lap += 1;
          plan = stage(state.lap);
        }
        if (!state.auto && now > state.resumeAt && !drag && state.fingers < 2 && !map.isMoving()) resumeCamera(now);
        if (state.auto) {
          state.bearing += (ORBIT * delta) / 1000;
          moveCamera(now);
        }
        draw();
      }
      schedule();
    }

    function schedule() {
      if (!state.request && state.playing && state.visible && !document.hidden) {
        state.request = requestAnimationFrame(tick);
      }
    }

    // Bouton de lecture : toute animation qui démarre seule doit pouvoir être arrêtée.
    const button = document.createElement("button");
    button.type = "button";
    button.className = "scene-play";
    button.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
      '<path class="icon-pause" d="M4 2.5h3v11H4zM9 2.5h3v11H9z"/><path class="icon-play" d="M4.5 2.5 13 8l-8.5 5.5z"/></svg>';
    const setPlaying = (playing) => {
      state.playing = playing;
      state.last = 0;
      if (playing && !state.auto) resumeCamera(performance.now());
      host.classList.toggle("is-paused", !playing);
      button.setAttribute("aria-label", playing ? labels.pause : labels.play);
      button.title = playing ? labels.pause : labels.play;
      schedule();
    };
    button.addEventListener("click", () => setPlaying(!state.playing));
    host.querySelector(".scene-controls").prepend(button);
    setPlaying(state.playing);

    // La caméra s'efface dès que le visiteur agit sur la carte : geste à deux doigts, clavier, boutons de zoom.
    // (Les déplacements que ce script commande lui-même n'ont pas d'événement d'origine.)
    map.on("movestart", (event) => {
      if (event.originalEvent) takeOver();
    });
    map.on("move", (event) => {
      if (event.originalEvent) state.resumeAt = performance.now() + IDLE;
    });
    // La molette fait défiler la page ; avec Ctrl ou ⌘ (ou en pinçant sur un pavé tactile), elle zoome.
    container.addEventListener(
      "wheel",
      (event) => {
        if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
      },
      { capture: true },
    );

    // À la souris, comme sur une carte : glisser fait coulisser la ville (dans les limites que
    // fixe constrain), glisser avec le bouton droit la fait tourner et basculer.
    canvas.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse" || (event.button !== 0 && event.button !== 2)) return;
      takeOver();
      drag = { x: event.clientX, y: event.clientY, pan: event.button === 0 };
      canvas.setPointerCapture(event.pointerId);
      host.classList.add("is-dragging");
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!drag) return;
      if (drag.pan) {
        // Le point du sol saisi reste sous le curseur.
        const box = canvas.getBoundingClientRect();
        const from = map.unproject([drag.x - box.left, drag.y - box.top]);
        const to = map.unproject([event.clientX - box.left, event.clientY - box.top]);
        const centre = map.getCenter();
        map.jumpTo({ center: [centre.lng + from.lng - to.lng, centre.lat + from.lat - to.lat] });
      } else {
        map.jumpTo({
          bearing: map.getBearing() + (event.clientX - drag.x) * 0.35,
          pitch: Math.max(10, Math.min(map.getMaxPitch(), map.getPitch() - (event.clientY - drag.y) * 0.3)),
        });
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      state.resumeAt = performance.now() + IDLE;
    });
    // Le bouton droit sert à faire tourner la vue : pas de menu contextuel sur la carte.
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    const release = () => {
      drag = null;
      host.classList.remove("is-dragging");
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);

    // Au doigt, la carte suit la règle des cartes insérées dans une page : un doigt fait défiler la
    // page, deux doigts déplacent la carte, la rapprochent et la font tourner, trois l'inclinent.
    // MapLibre s'en charge (« cooperativeGestures »), à partir du premier doigt posé sur la carte :
    // tant qu'elle n'est manipulée qu'à la souris, rien ne change pour elle.
    canvas.addEventListener(
      "touchstart",
      () => {
        map.cooperativeGestures.enable();
        map.dragPan.enable();
      },
      { once: true, passive: true },
    );
    // Le programme de la caméra replace la carte à chaque image, ce qui interrompt tout geste en
    // cours avant qu'il ait pris. La caméra s'efface donc dès que deux doigts sont posés, et ne
    // reprend pas son programme tant qu'ils le restent.
    const touching = (event) => {
      state.fingers = event.touches.length;
      if (state.fingers > 1) takeOver();
    };
    for (const type of ["touchstart", "touchend", "touchcancel"]) {
      canvas.addEventListener(type, touching, { passive: true });
    }
    // Un seul doigt glisse sur la carte : la page défile, et un rappel dit qu'il en faut deux pour
    // déplacer la carte. MapLibre l'affiche de lui-même quand la carte est au repos ; pendant
    // l'animation, la caméra interrompt aussi ce geste-là, et c'est ici qu'il est demandé.
    canvas.addEventListener(
      "touchmove",
      (event) => {
        if (event.touches.length === 1) map.cooperativeGestures.notifyGestureBlocked("touch_pan", event);
      },
      { passive: true },
    );

    // Infobulle d'un client ou du dépôt.
    const tip = document.createElement("div");
    tip.className = "scene-tip";
    tip.hidden = true;
    frame.appendChild(tip);
    /* Le titre et le détail de l'infobulle du client de rang `index`, ou du dépôt (-1). */
    const describe = (index) => {
      if (index < 0) return [labels.depot, ""];
      const node = scene.nodes[index];
      const category = labels.categories[node[4]] || "";
      const detail = [node[5] && category, `${labels.demand} ${node[2]}`, `${labels.route} ${node[3] + 1}`];
      return [node[5] || category || labels.customer, detail.filter(Boolean).join(" · ")];
    };
    const showTip = (event) => {
      const [feature] = drag
        ? []
        : map.queryRenderedFeatures(event.point, { layers: ["depot-yard", "depot-star", "customers"] });
      // Un client se désigne par son point au sol ou par son tas de caisses.
      let target = null; // le rang du client, ou -1 pour le dépôt
      if (feature) target = feature.layer.id.startsWith("depot") ? -1 : feature.properties.n;
      else if (!drag && trucks) {
        const pile = trucks.pick(event.point);
        if (pile >= 0) target = pile;
      }
      canvas.style.cursor = target === null ? "" : "pointer";
      tip.hidden = target === null;
      if (target === null) return;
      // Tant que le visiteur lit une infobulle, la caméra ne reprend pas son programme.
      if (!state.auto) state.resumeAt = performance.now() + IDLE;
      const [title, detail] = describe(target);
      tip.replaceChildren(Object.assign(document.createElement("strong"), { textContent: title }));
      if (detail) tip.append(Object.assign(document.createElement("span"), { textContent: detail }));
      const left = Math.min(container.clientWidth - tip.offsetWidth - 8, event.point.x + 14);
      tip.style.left = `${Math.max(8, left)}px`;
      tip.style.top = `${Math.max(8, event.point.y - tip.offsetHeight - 10)}px`;
    };
    map.on("mousemove", showTip);
    map.on("click", showTip);
    map.on("mouseout", () => {
      tip.hidden = true;
    });

    // Changement de thème : par le bouton de l'en-tête (attribut data-theme) ou par le système.
    const retheme = () => {
      colors = applyTheme(map, routes, trucks, facades, trees, depot);
      draw();
    };
    new MutationObserver(retheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", retheme);

    // L'animation ne tourne que lorsque la carte est à l'écran.
    new IntersectionObserver(([entry]) => {
      state.visible = entry.isIntersecting;
      state.last = 0;
      schedule();
    }).observe(host);
    document.addEventListener("visibilitychange", () => {
      state.last = 0;
      schedule();
    });
    const resize = () => {
      if (!container.clientWidth || !container.clientHeight) return; // cadre masqué
      map.resize();
      view = views(scene, ...layout());
      map.setMinZoom(view.wide.zoom - 0.01);
      aside = measureAside();
      // Une vue réglée par le visiteur peut déborder du disque de ville dans le nouveau cadre.
      if (state.auto) moveCamera(performance.now());
      else map.jumpTo({ center: map.getCenter() });
    };
    const sizes = new ResizeObserver(resize);
    sizes.observe(container);
    sizes.observe(host.querySelector(".scene-foot"));
    if (hero) sizes.observe(hero.querySelector(".hero-text"));
    aside = measureAside();

    // Quand la présentation revient devant la carte, celle-ci ne se manipule plus.
    if (hero) {
      new MutationObserver(() => {
        if (hero.classList.contains("is-focus")) return;
        release();
        tip.hidden = true;
      }).observe(hero, { attributes: true, attributeFilter: ["class"] });
    }

    moveCamera(performance.now());
    draw();
  }

  async function init() {
    const [{ scene, layers, truck, trees, depot }] = await Promise.all([
      fetchScene(),
      loadScript(assets.script),
      loadStyle(assets.style),
    ]);
    const routes = layers.routes.map((feature) => buildRoute(scene, feature));
    const container = document.createElement("div");
    container.className = "scene-map";
    frame.appendChild(container);
    // Sans dimensions (feuille de style absente ou périmée), MapLibre ne peut pas calculer sa vue.
    if (!container.clientWidth || !container.clientHeight) {
      container.remove();
      throw new Error("le cadre de la carte n'a pas de dimensions");
    }
    const map = createMap(container, scene, layers, routes);
    // À l'événement « load », la carte a déjà été dessinée une fois en entier : elle peut apparaître.
    map.once("load", () => {
      start(map, scene, routes, truck, layers.buildings, { ...trees, points: layers.trees }, depot);
      host.classList.add("is-live");
    });
  }

  const begin = () =>
    init().catch((error) => console.warn("Carte 3D indisponible, le dessin reste affiché.", error));
  // Après le premier affichage de la page, pour ne pas le retarder.
  if (document.readyState === "complete") begin();
  else window.addEventListener("load", begin, { once: true });
})();
