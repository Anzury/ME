"use strict";

/* Carte 3D de l'en-tête : une solution de tournées dans Lorient en relief, avec MapLibre GL JS.

   C'est une amélioration progressive. La page affiche d'abord un dessin SVG de la solution ; la
   bibliothèque et les données ne sont chargées que si la carte peut s'afficher, et le dessin reste
   en place sans WebGL ou en mode économie de données.

   Les données viennent de tools/build_scene.py : static/scene/lorient.json (l'instance) et
   static/scene/lorient.bin (la géométrie). Les couleurs sont lues dans la feuille de style
   (variables --map-* et --route-*), qui reste le seul endroit où elles sont écrites.

   L'animation tourne en boucle : la solution complète vue de loin, puis les véhicules quittent le
   dépôt pendant que la caméra descend tourner au-dessus des rues, et remonte à leur retour.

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
  const SPEED = 520; // vitesse des véhicules dans l'animation, en mètres par seconde
  const HOLD = 6000; // durée pendant laquelle la solution complète reste affichée, en ms
  const FADE = 900; // durée du fondu avant que les véhicules repartent, en ms
  const DIVE = 5000; // durée d'une descente ou d'une remontée de la caméra, en ms
  const ORBIT = 1.8; // rotation de la caméra, en degrés par seconde
  const IDLE = 7000; // délai avant que la caméra reprenne son programme quand le visiteur l'a déplacée, en ms
  const BEARING = -24; // orientation de départ
  const WIDE_PITCH = [25, 60]; // inclinaison de la vue d'ensemble : dans un cadre en hauteur, dans un cadre très large
  const CLOSE_PITCH = 60; // inclinaison de la vue rapprochée
  const MAX_PITCH = 64; // inclinaison maximale : au-delà, la vue porte trop loin pour le disque de ville
  const EDGE = 2500; // distance minimale du point visé au bord du disque de ville, en mètres
  const CLOSE_SPAN = 880; // largeur de terrain visible au centre de la vue rapprochée, en mètres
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
    const [scene, packed] = await Promise.all([
      fetch(assets.scene).then((response) => {
        if (!response.ok) throw new Error(`lorient.json : ${response.status}`);
        return response.json();
      }),
      fetch(assets.geometry).then((response) => {
        if (!response.ok) throw new Error(`lorient.bin : ${response.status}`);
        const stream = response.body.pipeThrough(new DecompressionStream("deflate-raw"));
        return new Response(stream).arrayBuffer();
      }),
    ]);
    return { scene, layers: unpack(new Uint8Array(packed), scene) };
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

  /* Un polygone régulier autour d'un point, de rayon donné en mètres (une étoile si `inner` est fourni). */
  function ring(scene, centre, radius, sides, inner) {
    const points = [];
    const count = inner ? sides * 2 : sides;
    for (let index = 0; index < count; index += 1) {
      const r = inner && index % 2 ? inner : radius;
      const angle = Math.PI / 2 + (index * 2 * Math.PI) / count;
      points.push(offset(scene, centre, r * Math.cos(angle), r * Math.sin(angle)));
    }
    points.push(points[0]);
    return [points];
  }

  /* Une tournée : sa ligne complète et la distance cumulée, en mètres, à chacun de ses points. */
  function buildRoute(scene, feature) {
    const [perLon, perLat] = scene.scale;
    const coordinates = [];
    const along = [];
    let distance = 0;
    for (const arc of feature.parts) {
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
    }
    return { index: feature.attr, coordinates, along, length: distance };
  }

  function pointAt(route, distance) {
    const { coordinates, along } = route;
    if (distance <= 0) return coordinates[0];
    if (distance >= route.length) return coordinates[coordinates.length - 1];
    let low = 0;
    let high = along.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (along[middle] <= distance) low = middle;
      else high = middle;
    }
    const t = (distance - along[low]) / (along[high] - along[low] || 1);
    const a = coordinates[low];
    const b = coordinates[high];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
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

  function alpha(rgb, opacity) {
    const channels = rgb.match(/[\d.]+/g).slice(0, 3).join(", ");
    return `rgba(${channels}, ${opacity})`;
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
      vehicle: color("--map-vehicle"),
      // Thème sombre : le sol de la carte y est plus foncé que le gris moyen.
      dark: 0.2126 * red + 0.7152 * green + 0.0722 * blue < 128,
    };
  }

  const byRoute = (colors) => [
    "match",
    ["%", ["get", "r"], ROUTE_COLORS],
    ...colors.flatMap((value, index) => [index, value]).slice(0, -2),
    colors[colors.length - 1],
  ];

  const byHeight = (colors) => ["interpolate", ["linear"], ["get", "h"], 3, colors.low, 40, colors.high];

  /* L'étoile du dépôt, pour la vue d'ensemble où son volume est trop petit pour se voir. */
  function starImage(fill, outline) {
    const size = 48;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d");
    context.beginPath();
    for (let index = 0; index < 10; index += 1) {
      const radius = index % 2 ? 8.5 : 20;
      const angle = -Math.PI / 2 + (index * Math.PI) / 5;
      context.lineTo(size / 2 + radius * Math.cos(angle), size / 2 + radius * Math.sin(angle));
    }
    context.closePath();
    context.lineJoin = "round";
    context.lineWidth = 3;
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
    // Vue rapprochée : le dépôt au centre de la partie dégagée, donc `middle` pixels au-dessus du
    // centre du cadre. La caméra vise pour cela un point situé un peu en deçà du dépôt.
    const close = width / CLOSE_SPAN;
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

  /* ── Carte ─────────────────────────────────────────────────────────────── */

  function createMap(container, scene, layers, routes) {
    const maplibregl = window.maplibregl;
    const colors = palette();
    const maxDemand = Math.max(...scene.nodes.map((node) => node[2]));
    // La hauteur d'une aiguille, en mètres, croît avec la demande du client.
    const spike = (demand) => 20 + 110 * Math.sqrt(demand / maxDemand);

    const sources = {
      water: polygons(layers.water),
      green: polygons(layers.green),
      pier_areas: polygons(layers.pier_areas),
      pier_lines: lines(layers.pier_lines),
      rails: lines(layers.rails),
      roads: lines(layers.roads, (feature) => ({ c: feature.attr })),
      buildings: polygons(layers.buildings, (feature) => ({ h: feature.attr / 2 })),
      spikes: collection(
        scene.nodes.map((node, index) => ({
          type: "Feature",
          properties: { r: node[3], h: spike(node[2]), n: index },
          geometry: { type: "Polygon", coordinates: ring(scene, node, 5.5, 6) },
        })),
      ),
      customers: collection(
        scene.nodes.map((node, index) => ({
          type: "Feature",
          properties: { r: node[3], n: index },
          geometry: { type: "Point", coordinates: [node[0], node[1]] },
        })),
      ),
      depot: collection([
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Polygon", coordinates: ring(scene, scene.depot, 24, 5, 10) },
        },
      ]),
      depot_point: collection([
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: scene.depot } },
      ]),
      vehicles: collection([]),
    };

    const widths = (from, to) => ["interpolate", ["exponential", 2], ["zoom"], 12, from, 17, to];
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
            ],
          },
        },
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
      const layout = { "line-cap": "round", "line-join": "round" };
      style.layers.push(
        {
          id: `${id}-glow`,
          type: "line",
          source: id,
          layout,
          paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 12, 6, 16, 20], "line-blur": 7 },
        },
        {
          id,
          type: "line",
          source: id,
          layout,
          paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2.2, 16, 6.5] },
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
      {
        id: "spikes",
        type: "fill-extrusion",
        source: "spikes",
        paint: {
          "fill-extrusion-height": ["get", "h"],
          "fill-extrusion-color": byRoute(colors.routes),
          "fill-extrusion-vertical-gradient": false,
        },
      },
      {
        id: "depot",
        type: "fill-extrusion",
        source: "depot",
        paint: { "fill-extrusion-height": 42, "fill-extrusion-color": colors.depot },
      },
      {
        id: "depot-star",
        type: "symbol",
        source: "depot_point",
        layout: {
          "icon-image": "depot-star",
          "icon-size": 0.5,
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
        },
        paint: { "icon-opacity": ["interpolate", ["linear"], ["zoom"], 13.4, 1, 14.2, 0] },
      },
      {
        id: "vehicles",
        type: "circle",
        source: "vehicles",
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 3, 16, 7],
          "circle-color": colors.vehicle,
          "circle-stroke-color": byRoute(colors.routes),
          "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 12, 1.6, 16, 3],
        },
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
      maxZoom: 17.5,
      maxPitch: MAX_PITCH,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      renderWorldCopies: false,
      attributionControl: false,
      dragPan: false,
      dragRotate: false,
      boxZoom: false,
      fadeDuration: 0,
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

  function applyTheme(map, routes) {
    const colors = palette();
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
    map.setPaintProperty("spikes", "fill-extrusion-color", routeColor);
    map.setPaintProperty("depot", "fill-extrusion-color", colors.depot);
    map.setPaintProperty("vehicles", "circle-color", colors.vehicle);
    map.setPaintProperty("vehicles", "circle-stroke-color", routeColor);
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
  function gradient(colorValue, progress, strength) {
    const done = alpha(colorValue, 0.3 + 0.66 * strength);
    const todo = alpha(colorValue, 0.3);
    if (progress <= 0) return ["interpolate", ["linear"], ["line-progress"], 0, todo, 1, todo];
    if (progress >= 1) return ["interpolate", ["linear"], ["line-progress"], 0, done, 1, done];
    const stops = [0, done, progress, done];
    const edge = Math.min(progress + 0.004, 1);
    if (edge > progress) stops.push(edge, todo);
    if (edge < 1) stops.push(1, todo);
    return ["interpolate", ["linear"], ["line-progress"], ...stops];
  }

  function start(map, scene, routes) {
    const canvas = map.getCanvas();
    const container = map.getContainer();
    let colors = applyTheme(map, routes);
    let view = views(scene, ...layout());
    let drag = null;
    let aside = { left: 0, top: 0 }; // place que la présentation occupe devant la carte, en pixels
    const drawing = (Math.max(...routes.map((route) => route.length)) / SPEED) * 1000;
    const cycle = HOLD + drawing + DIVE / 2; // solution complète, trajet des véhicules, fin de la remontée
    const state = {
      playing: !reducedMotion.matches,
      auto: true, // la caméra suit son programme (faux dès que le visiteur la déplace)
      visible: true,
      clock: 0, // position dans le cycle, en ms
      bearing: BEARING,
      last: 0,
      request: 0,
      resumeAt: 0,
      blend: null, // retour progressif de la caméra vers son programme
      drawn: null,
      vehicles: 0,
    };

    /* Où en est la caméra entre la vue d'ensemble (0) et la vue rapprochée (1). */
    const closeness = () => {
      const down = smooth((state.clock - (HOLD - DIVE * 0.3)) / DIVE);
      const up = smooth((state.clock - (cycle - DIVE)) / DIVE);
      return down - up;
    };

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
      const close = offset(scene, scene.depot, -near * Math.sin(heading), -near * Math.cos(heading));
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
      const vehicles = [];
      for (const route of routes) {
        const distance = travelling ? Math.min(route.length, elapsed * SPEED) : route.length;
        const progress = distance / route.length;
        const key = travelling ? progress.toFixed(4) : `f${fading.toFixed(2)}`;
        if (route.key !== key || state.drawn !== colors) {
          route.key = key;
          const value = colors.routes[route.index % ROUTE_COLORS];
          const paint = travelling ? gradient(value, progress, 1) : gradient(value, 1, fading);
          map.setPaintProperty(`route-${route.index}`, "line-gradient", paint);
        }
        if (travelling && progress < 1) {
          vehicles.push({
            type: "Feature",
            properties: { r: route.index },
            geometry: { type: "Point", coordinates: pointAt(route, distance) },
          });
        }
      }
      state.drawn = colors;
      if (vehicles.length || state.vehicles) map.getSource("vehicles").setData(collection(vehicles));
      state.vehicles = vehicles.length;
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
        state.clock = (state.clock + delta) % cycle;
        if (!state.auto && now > state.resumeAt && !drag && !map.isMoving()) resumeCamera(now);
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

    // La caméra s'efface dès que le visiteur agit sur la carte : pincement, clavier, boutons de zoom.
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

    // À la souris, comme dans une visionneuse 3D : glisser fait tourner et basculer la ville,
    // glisser avec le bouton droit la fait coulisser (dans les limites que fixe constrain).
    canvas.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse" || (event.button !== 0 && event.button !== 2)) return;
      takeOver();
      drag = { x: event.clientX, y: event.clientY, pan: event.button === 2 };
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
    // Le bouton droit sert à déplacer la vue : pas de menu contextuel sur la carte.
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    const release = () => {
      drag = null;
      host.classList.remove("is-dragging");
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);

    // Infobulle d'un client ou du dépôt.
    const tip = document.createElement("div");
    tip.className = "scene-tip";
    tip.hidden = true;
    frame.appendChild(tip);
    const describe = (feature) => {
      if (feature.layer.id.startsWith("depot")) return [labels.depot, ""];
      const node = scene.nodes[feature.properties.n];
      const category = labels.categories[node[4]] || "";
      const detail = [node[5] && category, `${labels.demand} ${node[2]}`, `${labels.route} ${node[3] + 1}`];
      return [node[5] || category || labels.customer, detail.filter(Boolean).join(" · ")];
    };
    const showTip = (event) => {
      const [feature] = drag
        ? []
        : map.queryRenderedFeatures(event.point, { layers: ["depot", "depot-star", "spikes", "customers"] });
      canvas.style.cursor = feature ? "pointer" : "";
      tip.hidden = !feature;
      if (!feature) return;
      // Tant que le visiteur lit une infobulle, la caméra ne reprend pas son programme.
      if (!state.auto) state.resumeAt = performance.now() + IDLE;
      const [title, detail] = describe(feature);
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
      colors = applyTheme(map, routes);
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
    const [{ scene, layers }] = await Promise.all([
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
      start(map, scene, routes);
      host.classList.add("is-live");
    });
  }

  const begin = () =>
    init().catch((error) => console.warn("Carte 3D indisponible, le dessin reste affiché.", error));
  // Après le premier affichage de la page, pour ne pas le retarder.
  if (document.readyState === "complete") begin();
  else window.addEventListener("load", begin, { once: true });
})();
