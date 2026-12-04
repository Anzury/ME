"use strict";

/* Carte 3D de l'en-tête : une solution de tournées sur une maquette de Lorient, avec MapLibre GL JS.

   C'est une amélioration progressive. La page affiche d'abord un dessin SVG de la solution ; la
   bibliothèque et les données ne sont chargées que si la carte peut s'afficher, et le dessin reste
   en place sans WebGL ou en mode économie de données.

   Les données viennent de tools/build_scene.py : static/scene/lorient.json (l'instance) et
   static/scene/lorient.bin (la géométrie). Les couleurs sont lues dans la feuille de style
   (variables --map-* et --route-*), qui reste le seul endroit où elles sont écrites.

   L'animation tourne en boucle : la solution complète vue de loin, puis les véhicules quittent le
   dépôt pendant que la caméra descend tourner au-dessus des rues, et remonte à leur retour. */
(function () {
  const host = document.querySelector("[data-scene]");
  if (!host || !canRender()) return;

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
  const BEARING = -24; // orientation de départ, celle du dessin de repli
  const WIDE_PITCH = 50; // inclinaison de la vue d'ensemble
  const CLOSE_PITCH = 60; // inclinaison de la vue rapprochée
  const CLOSE_SPAN = 880; // largeur de terrain visible au centre de la vue rapprochée, en mètres
  const FOV = 36.87; // angle de champ vertical de MapLibre, en degrés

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
      edge: color("--map-edge"),
      // Thème sombre : le sol de la maquette y est plus foncé que le gris moyen.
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

  const zoomFor = (scene, pixelsPerMetre) =>
    Math.log2(78271.517 * Math.cos((scene.centre[1] * Math.PI) / 180) * pixelsPerMetre);

  /* Les deux vues entre lesquelles la caméra alterne, pour un cadre de `width` x `height` pixels.

     Vue d'ensemble : la plus grande échelle à laquelle le socle entier tient dans le cadre. Vu en
     perspective, sa moitié proche paraît plus grande que sa moitié lointaine : la caméra vise donc
     un point situé `back` mètres en deçà du centre du socle, ce qui recentre le socle dans le cadre. */
  function views(scene, width, height) {
    const tilt = (WIDE_PITCH * Math.PI) / 180;
    const depth = height / 2 / Math.tan((FOV * Math.PI) / 360); // distance de la caméra au point visé, en pixels
    const extent = (scale, back) => {
      let right = 0;
      let top = -Infinity;
      let bottom = Infinity;
      for (let step = 0; step < 72; step += 1) {
        const angle = (step * Math.PI) / 36;
        const forward = scale * (scene.radius * Math.sin(angle) + back);
        const z = depth + forward * Math.sin(tilt);
        if (z < depth * 0.1) return null; // le bord du socle passerait derrière la caméra
        right = Math.max(right, (depth * scale * scene.radius * Math.cos(angle)) / z);
        const y = (depth * forward * Math.cos(tilt)) / z;
        top = Math.max(top, y);
        bottom = Math.min(bottom, y);
      }
      return { right, top, bottom };
    };
    let low = 0;
    let high = 1;
    let back = 0;
    for (let round = 0; round < 24; round += 1) {
      const scale = (low + high) / 2;
      let candidate = back;
      let fits = false;
      for (let pass = 0; pass < 5; pass += 1) {
        const box = extent(scale, candidate);
        if (!box) {
          fits = false;
          break;
        }
        fits = 2 * box.right <= width * 0.95 && box.top - box.bottom <= height * 0.92;
        candidate -= (box.top + box.bottom) / 2 / (scale * Math.cos(tilt));
      }
      if (fits) {
        low = scale;
        back = candidate;
      } else {
        high = scale;
      }
    }
    return {
      wide: { zoom: zoomFor(scene, low), pitch: WIDE_PITCH, back },
      close: { zoom: zoomFor(scene, width / CLOSE_SPAN), pitch: CLOSE_PITCH },
    };
  }

  /* ── Carte ─────────────────────────────────────────────────────────────── */

  function createMap(container, scene, layers, routes) {
    const maplibregl = window.maplibregl;
    const colors = palette();
    const maxDemand = Math.max(...scene.nodes.map((node) => node[2]));
    // La hauteur d'une aiguille, en mètres, croît avec la demande du client.
    const spike = (demand) => 20 + 110 * Math.sqrt(demand / maxDemand);

    const sources = {
      land: polygons(layers.land),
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
        { id: "land", type: "fill", source: "land", paint: { "fill-color": colors.land } },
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
        { id: "edge", type: "line", source: "land", paint: { "line-color": colors.edge, "line-width": 1.5 } },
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

    const view = views(scene, container.clientWidth, container.clientHeight).wide;
    const map = new maplibregl.Map({
      container,
      style,
      center: scene.centre,
      zoom: view.zoom,
      pitch: view.pitch,
      bearing: BEARING,
      minZoom: 11,
      maxZoom: 17.5,
      maxPitch: 68,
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
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
    map.getCanvas().setAttribute("aria-label", labels.map);
    return map;
  }

  function applyTheme(map, routes) {
    const colors = palette();
    const routeColor = byRoute(colors.routes);
    map.setPaintProperty("land", "fill-color", colors.land);
    map.setPaintProperty("water", "fill-color", colors.water);
    map.setPaintProperty("green", "fill-color", colors.green);
    map.setPaintProperty("pier-areas", "fill-color", colors.land);
    map.setPaintProperty("pier-lines", "line-color", colors.land);
    map.setPaintProperty("rails", "line-color", colors.rail);
    map.setPaintProperty("roads", "line-color", colors.road);
    map.setPaintProperty("edge", "line-color", colors.edge);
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
    let view = views(scene, container.clientWidth, container.clientHeight);
    let drag = null;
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

    function camera() {
      const k = closeness();
      const heading = (state.bearing * Math.PI) / 180;
      const back = view.wide.back;
      const wide = offset(scene, scene.centre, -back * Math.sin(heading), -back * Math.cos(heading));
      return {
        center: [mix(wide[0], scene.depot[0], k), mix(wide[1], scene.depot[1], k)],
        zoom: mix(view.wide.zoom, view.close.zoom, k),
        pitch: mix(view.wide.pitch, view.close.pitch, k),
        bearing: state.bearing,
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
        from: { center: map.getCenter().toArray(), zoom: map.getZoom(), pitch: map.getPitch() },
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
    frame.appendChild(button);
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

    /* Ramène un point sur le socle : la vue ne peut pas quitter la maquette. */
    const onBase = ([lon, lat]) => {
      const east = (lon - scene.centre[0]) * scene.scale[0] * scene.unit;
      const north = (lat - scene.centre[1]) * scene.scale[1] * scene.unit;
      const k = Math.min(1, scene.radius / Math.hypot(east, north));
      return [scene.centre[0] + (lon - scene.centre[0]) * k, scene.centre[1] + (lat - scene.centre[1]) * k];
    };

    // À la souris, comme dans une visionneuse 3D : glisser fait tourner et basculer la maquette,
    // glisser avec le bouton droit la fait coulisser.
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
        map.jumpTo({ center: onBase([centre.lng + from.lng - to.lng, centre.lat + from.lat - to.lat]) });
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
    new ResizeObserver(() => {
      if (!container.clientWidth || !container.clientHeight) return; // cadre masqué
      map.resize();
      view = views(scene, container.clientWidth, container.clientHeight);
      if (state.auto) moveCamera(performance.now());
    }).observe(container);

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
