#!/usr/bin/env python3
"""Construit le site : content.toml + data/publications.json + static/scene/ -> dist/.

    python3 build.py              construit avec les publications déjà enregistrées
    python3 build.py --refresh    réinterroge HAL avant de construire

Aucune dépendance : Python 3.11 ou plus récent suffit.
"""

import argparse
import hashlib
import html
import json
import math
import re
import shutil
import sys
import tomllib
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path
from string import Template

ROOT = Path(__file__).parent
DIST = ROOT / "dist"
PUBLICATIONS = ROOT / "data" / "publications.json"
SCENE = ROOT / "static" / "scene" / "lorient.json"  # la scène de l'en-tête, écrite par tools/build_scene.py
LANGS = ("en", "fr")  # la première langue est servie à la racine du site, les autres dans /<langue>/
ROUTE_COLORS = 12  # nombre de couleurs de tournées définies dans static/style.css (--route-0, --route-1…)
TOOLS_URL = "https://github.com/ANR-MAMUT/MAMUT-routing-tools"
# Teinte de l'étiquette de chaque type de publication (classes .tag-* de static/style.css).
TYPE_TINTS = {"ART": "accent", "COMM_PROC": "cyan", "COMM": "green", "SOFTWARE": "green", "THESE": "accent"}

HAL_API = "https://api.archives-ouvertes.fr/search/"
HAL_FIELDS = (
    "halId_s,docType_s,title_s,authFullName_s,producedDate_s,journalTitle_s,conferenceTitle_s,"
    "bookTitle_s,proceedings_s,fileMain_s,doiId_s,softCodeRepository_s,comment_s,abstract_s,label_bibtex"
)

# Textes de l'interface. Le contenu rédigé est dans content.toml.
UI = {
    "en": {
        "locale": "en_GB",
        "skip": "Skip to content",
        "nav": "Sections",
        "research": "Research",
        "publications": "Publications",
        "projects": "Projects",
        "background": "Background",
        "contact": "Contact",
        "other_title": "Version française",
        "theme": "Switch between light and dark theme",
        "related": "Related",
        "abstract": "Abstract",
        "copy": "Copy",
        "copied": "Copied",
        "code": "Code",
        "email": "Email",
        "cv": "CV (PDF)",
        "pubs_intro": 'This list is generated from <a href="{hal}">my HAL record</a>.',
        "updated": "Page generated on {date}.",
        "credits": "Design after {mamut}.",
        "stat_research": "Research threads",
        "stat_publications": "Publications",
        "stat_projects": "Projects",
        "scene_kicker": "A routing problem, in Lorient",
        "scene_alt": "Map of Lorient and its surroundings seen from above: {k} vehicle routes leave a central depot and serve {n} customers along the streets.",
        "scene_caption": "{n} customers served by {k} vehicles from one depot, the star. The instance was generated from OpenStreetMap and solved with {tools}. Each truck unloads its crates onto its customers' roofs: the bigger the demand, the bigger the pile.",
        "scene_meta": "CVRP · travel-time metric · n = {n} · {k} routes · {km} km · {time} of driving",
        "scene_data": "Map data: © OpenStreetMap contributors, IGN BD TOPO®.",
        "scene_map": "3D map of Lorient with the vehicle routes. Drag or use the arrow keys to move, right-drag to rotate and tilt.",
        "scene_hint": "Drag to move · Right-drag to rotate · Ctrl + scroll to zoom",
        "scene_hint_touch": "Two fingers to move, zoom and rotate · Three to tilt",
        "scene_fingers": "Use two fingers to move the map",
        "cue_explore": "Scroll to explore the map",
        "cue_next": "Next: {section}",
        "scene_play": "Play the animation",
        "scene_pause": "Pause the animation",
        "scene_depot": "Depot",
        "scene_customer": "Customer",
        "scene_demand": "demand",
        "scene_route": "route",
        "duration": "{h} h {m:02d}",
        "categories": {
            "restaurant": "restaurant",
            "cafe": "café",
            "bar": "bar",
            "pub": "pub",
            "fast_food": "fast food",
            "school": "school",
            "university": "university",
        },
        "months": ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
        "types": {
            "ART": "Journal article",
            "COMM_PROC": "Conference paper",
            "COMM": "Conference talk",
            "POSTER": "Poster",
            "COUV": "Book chapter",
            "REPORT": "Technical report",
            "SOFTWARE": "Software",
            "THESE": "PhD thesis",
            "UNDEFINED": "Preprint",
            "OTHER": "Other",
        },
    },
    "fr": {
        "locale": "fr_FR",
        "skip": "Aller au contenu",
        "nav": "Rubriques",
        "research": "Recherche",
        "publications": "Publications",
        "projects": "Projets",
        "background": "Parcours",
        "contact": "Contact",
        "other_title": "English version",
        "theme": "Basculer entre thème clair et thème sombre",
        "related": "Voir",
        "abstract": "Résumé",
        "copy": "Copier",
        "copied": "Copié",
        "code": "Code",
        "email": "Courriel",
        "cv": "CV (PDF)",
        "pubs_intro": 'Cette liste est générée à partir de <a href="{hal}">ma page HAL</a>.',
        "updated": "Page générée le {date}.",
        "credits": "Habillage d'après {mamut}.",
        "stat_research": "Axes de recherche",
        "stat_publications": "Publications",
        "stat_projects": "Projets",
        "scene_kicker": "Un problème de tournées, à Lorient",
        "scene_alt": "Plan de Lorient et de ses environs vu de dessus : {k} tournées de véhicules partent d'un dépôt central et desservent {n} clients en suivant les rues.",
        "scene_caption": "{n} clients desservis par {k} véhicules depuis un dépôt, l'étoile. L'instance a été générée à partir d'OpenStreetMap et résolue avec {tools}. Chaque camion décharge ses caisses sur le toit de ses clients : plus la demande est grande, plus le tas est gros.",
        "scene_meta": "CVRP · métrique de temps de trajet · n = {n} · {k} tournées · {km} km · {time} de conduite",
        "scene_data": "Données cartographiques : © les contributeurs d'OpenStreetMap, IGN BD TOPO®.",
        "scene_map": "Carte 3D de Lorient avec les tournées de véhicules. Glisser ou flèches du clavier pour se déplacer, clic droit pour faire tourner et incliner.",
        "scene_hint": "Glisser pour déplacer · Clic droit pour tourner · Ctrl + molette pour zoomer",
        "scene_hint_touch": "Deux doigts pour déplacer, zoomer et tourner · Trois pour incliner",
        "scene_fingers": "Utilisez deux doigts pour déplacer la carte",
        "cue_explore": "Faites défiler pour explorer la carte",
        "cue_next": "Suite : {section}",
        "scene_play": "Lancer l'animation",
        "scene_pause": "Mettre l'animation en pause",
        "scene_depot": "Dépôt",
        "scene_customer": "Client",
        "scene_demand": "demande",
        "scene_route": "tournée",
        "duration": "{h} h {m:02d}",
        "categories": {
            "restaurant": "restaurant",
            "cafe": "café",
            "bar": "bar",
            "pub": "pub",
            "fast_food": "restauration rapide",
            "school": "école",
            "university": "université",
        },
        "months": ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."],
        "types": {
            "ART": "Article de revue",
            "COMM_PROC": "Article de conférence",
            "COMM": "Communication",
            "POSTER": "Poster",
            "COUV": "Chapitre d'ouvrage",
            "REPORT": "Rapport technique",
            "SOFTWARE": "Logiciel",
            "THESE": "Thèse",
            "UNDEFINED": "Prépublication",
            "OTHER": "Autre",
        },
    },
}


# ── Publications (HAL) ───────────────────────────────────────────────────────


def fetch_hal(idhal):
    """Interroge HAL et renvoie les publications de l'auteur, réduites aux champs dont le site se sert."""
    query = urllib.parse.urlencode(
        {"q": f"authIdHal_s:{idhal}", "rows": 500, "wt": "json", "fl": HAL_FIELDS}
    )
    with urllib.request.urlopen(f"{HAL_API}?{query}", timeout=30) as response:
        docs = json.load(response)["response"]["docs"]
    return [normalize(doc) for doc in docs]


def normalize(doc):
    bibtex = doc.get("label_bibtex", "").strip()
    # HAL ne donne que le code du pays ; l'entrée BibTeX contient « Ville, Pays » en toutes lettres.
    address = re.search(r"^\s*ADDRESS = \{(.+)\},?$", bibtex, re.MULTILINE)
    return {
        "id": doc["halId_s"],
        "type": doc["docType_s"],
        "proceedings": str(doc.get("proceedings_s", "")) == "1",
        "title": doc["title_s"][0],
        "authors": doc.get("authFullName_s", []),
        "date": doc.get("producedDate_s", ""),
        "venue": doc.get("journalTitle_s") or doc.get("conferenceTitle_s") or doc.get("bookTitle_s") or "",
        "place": address.group(1) if address else "",
        "url": f"https://hal.science/{doc['halId_s']}",
        "pdf": doc.get("fileMain_s", ""),
        "doi": doc.get("doiId_s", ""),
        "code": (doc.get("softCodeRepository_s") or [""])[0],
        "note": doc.get("comment_s", ""),
        "abstract": (doc.get("abstract_s") or [""])[0],
        "bibtex": bibtex,
    }


def refresh_publications(idhal):
    """Réécrit data/publications.json depuis HAL. En cas d'échec, le fichier existant est conservé."""
    try:
        pubs = fetch_hal(idhal)
    except (OSError, ValueError, KeyError) as error:
        print(f"HAL injoignable ({error!r}) : les publications enregistrées sont conservées.", file=sys.stderr)
        return
    if not pubs:
        print("HAL ne renvoie aucune publication : les publications enregistrées sont conservées.", file=sys.stderr)
        return
    pubs.sort(key=lambda pub: (pub["date"], pub["id"]), reverse=True)
    PUBLICATIONS.parent.mkdir(exist_ok=True)
    PUBLICATIONS.write_text(json.dumps(pubs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{len(pubs)} publications récupérées depuis HAL.")


# ── Rendu HTML ───────────────────────────────────────────────────────────────


def esc(text):
    return html.escape(str(text), quote=True)


def asset(root, path):
    """L'adresse d'un fichier de static/, suivie d'une empreinte de son contenu.

    L'empreinte change avec le fichier. Une page récente ne peut donc pas être affichée avec la feuille
    de style ou le script d'une version précédente, restés dans le cache du navigateur.
    """
    digest = hashlib.sha256((ROOT / "static" / path).read_bytes()).hexdigest()[:10]
    return f"{root}static/{path}?v={digest}"


def loc(value, lang):
    """Un texte est soit commun aux langues (une chaîne), soit donné langue par langue (une table)."""
    return value[lang] if isinstance(value, dict) else value


def chip(url, label):
    return f'<a class="chip" href="{esc(url)}">{esc(label)}</a>'


def format_date(iso, lang):
    """« 2026-06-08 » -> « Jun 2026 » ; une année seule reste telle quelle."""
    parts = iso.split("-")
    if len(parts) < 2:
        return iso
    return f"{UI[lang]['months'][int(parts[1]) - 1]} {parts[0]}"


def type_key(pub):
    return "COMM_PROC" if pub["type"] == "COMM" and pub["proceedings"] else pub["type"]


def type_label(pub, lang):
    types = UI[lang]["types"]
    return types.get(type_key(pub), types["OTHER"])


def short_label(pub, lang, extras):
    """Nom court d'une publication pour les renvois : « MIC 2026 », sinon « Rapport technique 2026 »."""
    short = extras.get(pub["id"], {}).get("short")
    if short:
        return short
    year = pub["date"][:4]
    acronym = re.search(r"\b[A-Z]{3,}\b", pub["venue"])
    return f"{acronym.group()} {year}" if acronym else f"{type_label(pub, lang)} {year}"


def render_pub(pub, lang, me, extras):
    t = UI[lang]
    pid = esc(pub["id"])
    authors = ", ".join(f"<strong>{esc(a)}</strong>" if a == me else esc(a) for a in pub["authors"])
    venue = ", ".join(
        part for part in (f"<em>{esc(pub['venue'])}</em>" if pub["venue"] else "", esc(pub["place"])) if part
    )

    links = []
    if pub["pdf"]:
        links.append(chip(pub["pdf"], "PDF"))
    links.append(chip(pub["url"], "HAL"))
    if pub["doi"]:
        links.append(chip(f"https://doi.org/{pub['doi']}", "DOI"))
    if pub["code"]:
        links.append(chip(pub["code"], t["code"]))
    for link in extras.get(pub["id"], {}).get("links", []):
        links.append(chip(link["url"], loc(link["label"], lang)))

    # Résumé et BibTeX : visibles d'emblée sans JavaScript, repliés derrière un bouton sinon.
    panels = []
    if pub["abstract"]:
        links.append(toggle(f"abs-{pid}", t["abstract"]))
        panels.append(f'<div class="panel" id="abs-{pid}"><p>{esc(pub["abstract"])}</p></div>')
    if pub["bibtex"]:
        links.append(toggle(f"bib-{pid}", "BibTeX"))
        panels.append(
            f'<div class="panel" id="bib-{pid}"><pre><code>{esc(pub["bibtex"])}</code></pre>'
            f'<button class="chip copy" type="button" data-done="{esc(t["copied"])}">{esc(t["copy"])}</button></div>'
        )

    return f"""
      <li class="pub" id="{pid}">
        <p class="pub-meta"><span class="tag tag-{TYPE_TINTS.get(type_key(pub), "amber")}">{esc(type_label(pub, lang))}</span> {esc(format_date(pub["date"], lang))}</p>
        <h4><a href="{esc(pub["url"])}">{esc(pub["title"])}</a></h4>
        <p class="pub-authors">{authors}</p>
        {f'<p class="pub-venue">{venue}</p>' if venue else ""}
        {f'<p class="pub-note">{esc(pub["note"])}</p>' if pub["note"] else ""}
        <div class="chips">{"".join(links)}</div>
        {"".join(panels)}
      </li>"""


def toggle(panel_id, label):
    return f'<button class="chip toggle" type="button" aria-expanded="false" aria-controls="{panel_id}">{esc(label)}</button>'


def render_pubs(pubs, lang, me, extras):
    """Liste des publications, les plus récentes d'abord, regroupées par année."""
    out, year = [], None
    for pub in pubs:
        if pub["date"][:4] != year:
            out.append("</ul>" if year else "")
            year = pub["date"][:4]
            out.append(f'<h3 class="year">{esc(year)}</h3>\n<ul class="pubs">')
        out.append(render_pub(pub, lang, me, extras))
    out.append("</ul>" if year else "")
    return "\n".join(out)


def render_research(items, lang, pubs, extras):
    by_id = {pub["id"]: pub for pub in pubs}
    out = []
    for item in items:
        for pid in item.get("pubs", []):
            if pid not in by_id:
                print(f"content.toml : la publication {pid} n'existe pas dans HAL, renvoi ignoré.", file=sys.stderr)
        related = "".join(
            chip(f"#{pid}", short_label(by_id[pid], lang, extras)) for pid in item.get("pubs", []) if pid in by_id
        )
        out.append(
            f"""
      <article class="thread">
        <h3>{item[lang]["title"]}</h3>
        <p>{item[lang]["text"]}</p>
        {f'<p class="chips"><span class="chips-label">{esc(UI[lang]["related"])}</span>{related}</p>' if related else ""}
      </article>"""
        )
    return "\n".join(out)


def render_projects(items, lang):
    out = []
    for item in items:
        links = "".join(chip(link["url"], loc(link["label"], lang)) for link in item.get("links", []))
        tech = "".join(f'<span class="tag">{esc(name)}</span>' for name in item.get("tech", []))
        out.append(
            f"""
      <article class="project">
        <p class="tag tag-accent">{esc(item[lang]["kind"])}</p>
        <h3>{esc(item["name"])}</h3>
        <p>{item[lang]["text"]}</p>
        <p class="chips">{tech}{links}</p>
      </article>"""
        )
    return "\n".join(out)


def render_background(items, lang):
    out = []
    for item in items:
        entry = item[lang]
        out.append(
            f"""
      <li>
        <p class="period">{esc(entry["period"])}</p>
        <div>
          <h3>{esc(entry["title"])}</h3>
          <p class="place">{esc(entry["place"])}</p>
          {f'<p>{entry["text"]}</p>' if entry.get("text") else ""}
        </div>
      </li>"""
        )
    return "\n".join(out)


def hal_profile(site):
    return f"https://hal.science/search/index/q/*/authIdHal_s/{site['idhal']}"


def render_profile_links(site, lang, root):
    t = UI[lang]
    # Le premier lien est mis en avant par la feuille de style : c'est celui du contact.
    links = [
        (t["email"], site.get("email") and f"mailto:{site['email']}"),
        ("HAL", hal_profile(site)),
        ("ORCID", f"https://orcid.org/{site['orcid']}"),
        ("GitHub", f"https://github.com/{site['github']}"),
        ("Google Scholar", site.get("scholar")),
        ("LinkedIn", site.get("linkedin")),
        (t["cv"], site.get("cv") and root + site["cv"]),
    ]
    return "".join(f'<li><a href="{esc(url)}" rel="me">{esc(label)}</a></li>' for label, url in links if url)


def star(cx, cy, outer, inner):
    """Le tracé SVG d'une étoile à cinq branches, pointe en haut : la marque du dépôt."""
    points = []
    for index in range(10):
        radius = inner if index % 2 else outer
        angle = -math.pi / 2 + index * math.pi / 5
        points.append(f"{cx + radius * math.cos(angle):.1f} {cy + radius * math.sin(angle):.1f}")
    return "M" + "L".join(points) + "Z"


def render_scene(lang, root):
    """Le fond de l'en-tête : une solution de tournées à Lorient, sur toute la largeur de la page.

    Le dessin SVG produit ici est la version de repli, vue de dessus. static/map.js le remplace par
    la carte 3D quand le navigateur le permet. L'encart qui décrit l'instance et l'invitation à faire
    défiler la page sont posés par-dessus ; static/site.js les fait apparaître quand la présentation
    s'efface. Sans le fichier de la scène, l'en-tête est construit sans carte.
    """
    if not SCENE.exists():
        print("static/scene/lorient.json est absent : l'en-tête est construit sans la carte.", file=sys.stderr)
        return ""
    t = UI[lang]
    scene = json.loads(SCENE.read_text(encoding="utf-8"))
    poster = scene["poster"]
    size = poster["size"]
    routes = "".join(
        f'<path class="r{index % ROUTE_COLORS}" style="--i:{index}" pathLength="1" d="{d}"/>'
        for index, d in enumerate(poster["routes"])
    )
    customers = "".join(
        f'<circle class="r{route % ROUTE_COLORS}" cx="{x:g}" cy="{y:g}" r="2.6"/>' for x, y, route in poster["customers"]
    )
    numbers = {
        "n": scene["customers"],
        "k": len(scene["routes"]),
        "km": round(sum(route["length"] for route in scene["routes"]) / 1000),
        "time": t["duration"].format(h=round(scene["cost"] / 60) // 60, m=round(scene["cost"] / 60) % 60),
    }
    labels = {
        "map": t["scene_map"],
        "fingers": t["scene_fingers"],
        "play": t["scene_play"],
        "pause": t["scene_pause"],
        "depot": t["scene_depot"],
        "customer": t["scene_customer"],
        "demand": t["scene_demand"],
        "route": t["scene_route"],
        "categories": t["categories"],
        # Les fichiers que static/map.js charge quand la carte peut s'afficher.
        "assets": {
            "scene": asset(root, "scene/lorient.json"),
            "geometry": asset(root, "scene/lorient.bin"),
            "truck": asset(root, "scene/truck.bin"),  # le camion, écrit par tools/build_truck.py
            "trees": asset(root, "scene/trees.bin"),  # les arbres, écrits par tools/build_trees.py
            "depot": asset(root, "scene/depot.bin"),  # le dépôt, écrit par tools/build_depot.py
            "script": asset(root, "vendor/maplibre-gl/maplibre-gl.js"),
            "style": asset(root, "vendor/maplibre-gl/maplibre-gl.css"),
        },
    }
    labels_json = json.dumps(labels, ensure_ascii=False).replace("</", "<\\/")
    tools = f'<a href="{TOOLS_URL}">MAMUT-routing-tools</a>'
    chevrons = '<svg class="cue-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m3 3.5 5 4.5 5-4.5M3 8.5l5 4.5 5-4.5"/></svg>'
    return f"""
    <div class="hero-stage scene" data-scene>
      <div class="scene-frame">
        <svg class="scene-poster" viewBox="0 0 {size} {size}" preserveAspectRatio="xMidYMid slice" role="img" aria-label="{esc(t["scene_alt"].format(**numbers))}">
          <rect class="poster-land" width="{size}" height="{size}"/>
          <path class="poster-water" fill-rule="evenodd" d="{poster["water"]}"/>
          <g class="poster-routes">{routes}</g>
          <g class="poster-customers">{customers}</g>
          <path class="poster-depot" d="{star(*poster["depot"], 11, 4.6)}"/>
        </svg>
        <script class="scene-labels" type="application/json">{labels_json}</script>
      </div>
      <div class="hero-veil"></div>
      <div class="scene-foot">
        <div class="scene-panel">
          <p class="scene-kicker">{esc(t["scene_kicker"])}</p>
          <p class="scene-title">{esc(scene["name"])} <span>· {esc(scene["city"])}</span></p>
          <p class="scene-meta">{esc(t["scene_meta"].format(**numbers))} <span class="tag tag-accent">{esc(scene["solver"])}</span></p>
          <p class="scene-caption">{t["scene_caption"].format(tools=tools, **numbers)}</p>
          <div class="scene-controls">
            <p class="scene-hint hint-mouse">{esc(t["scene_hint"])}</p>
            <p class="scene-hint hint-touch">{esc(t["scene_hint_touch"])}</p>
          </div>
        </div>
        <a class="scroll-cue" href="#research">
          <span class="cue-label cue-explore">{esc(t["cue_explore"])}</span>
          <span class="cue-label cue-next">{esc(t["cue_next"].format(section=t["research"]))}</span>
          {chevrons}
        </a>
        <p class="scene-data">{esc(t["scene_data"])}</p>
      </div>
    </div>"""


def render_stats(lang, content, pubs):
    """Les trois chiffres de l'en-tête : le nombre d'éléments de chaque rubrique, avec un lien vers elle."""
    t = UI[lang]
    stats = [
        ("research", len(content.get("research", []))),
        ("publications", len(pubs)),
        ("projects", len(content.get("projects", []))),
    ]
    return "".join(
        f'<li><a href="#{key}"><strong>{count}</strong><span>{esc(t[f"stat_{key}"])}</span></a></li>'
        for key, count in stats
        if count
    )


def render_page(lang, content, pubs, template):
    t = UI[lang]
    site, intro = content["site"], content["intro"][lang]
    extras = content.get("pubs", {})
    root = "" if lang == LANGS[0] else "../"
    other = next(code for code in LANGS if code != lang)

    def url_of(code):
        return site["url"] + ("" if code == LANGS[0] else f"{code}/")

    alternates = "\n".join(
        f'<link rel="alternate" hreflang="{code}" href="{esc(url_of(code))}">' for code in LANGS
    ) + f'\n<link rel="alternate" hreflang="x-default" href="{esc(url_of(LANGS[0]))}">'

    jsonld = {
        "@context": "https://schema.org",
        "@type": "Person",
        "name": site["name"],
        "url": url_of(LANGS[0]),
        "jobTitle": intro["role"],
        "affiliation": {"@type": "Organization", "name": site["affiliation"]},
        "sameAs": [
            f"https://orcid.org/{site['orcid']}",
            hal_profile(site),
            f"https://github.com/{site['github']}",
            *(site[key] for key in ("scholar", "linkedin") if site.get(key)),
        ],
    }

    first, _, last = site["name"].rpartition(" ")
    email = site.get("email")
    profile_links = render_profile_links(site, lang, root)
    scene = render_scene(lang, root)
    values = {f"t_{key}": esc(value) for key, value in t.items() if isinstance(value, str)}
    values |= {
        "lang": lang,
        "root": root,
        "favicon": esc(asset(root, "favicon.svg")),
        "css": esc(asset(root, "style.css")),
        "site_js": esc(asset(root, "site.js")),
        "map_js": esc(asset(root, "map.js")),
        "name": esc(site["name"]),
        "name_html": f'{esc(first)} <span class="grad">{esc(last)}</span>' if first else esc(last),
        "title": esc(f"{site['name']} · {intro['role']}"),
        "description": esc(intro["description"]),
        "canonical": esc(url_of(lang)),
        "alternates": alternates,
        "jsonld": json.dumps(jsonld, ensure_ascii=False).replace("</", "<\\/"),
        "other_lang": other,
        "other_href": "../" if other == LANGS[0] else f"{other}/",
        "role": esc(intro["role"]),
        "where": intro["where"],
        "lead": intro["lead"],
        "profile_links": profile_links,
        "stats": render_stats(lang, content, pubs),
        "scene": scene,
        "hero_class": " has-scene" if scene else "",
        "research_intro": loc(content["research_intro"], lang),
        "research": render_research(content.get("research", []), lang, pubs, extras),
        "pubs_intro": t["pubs_intro"].format(hal=esc(hal_profile(site))),
        "pubs": render_pubs(pubs, lang, site["name"], extras),
        "projects_list": render_projects(content.get("projects", []), lang),
        "background_list": render_background(content.get("background", []), lang),
        "contact_text": intro["contact"],
        "contact_email": f'<p><a href="mailto:{esc(email)}">{esc(email)}</a></p>' if email else "",
        "updated": esc(t["updated"].format(date=date.today().isoformat())),
        # La source des données de la carte est répétée en pied de page, toujours visible.
        "map_data": esc(t["scene_data"]) if scene else "",
        "credits": t["credits"].format(mamut='<a href="https://mamut-routing.univ-ubs.fr/">MAMUT-routing</a>'),
    }
    return template.substitute(values)


def main():
    parser = argparse.ArgumentParser(description="Construit le site statique dans dist/.")
    parser.add_argument("--refresh", action="store_true", help="réinterroge HAL avant de construire")
    args = parser.parse_args()

    content = tomllib.loads((ROOT / "content.toml").read_text(encoding="utf-8"))
    if args.refresh:
        refresh_publications(content["site"]["idhal"])
    pubs = json.loads(PUBLICATIONS.read_text(encoding="utf-8"))
    template = Template((ROOT / "templates" / "page.html").read_text(encoding="utf-8"))

    shutil.rmtree(DIST, ignore_errors=True)
    shutil.copytree(ROOT / "static", DIST / "static")
    for lang in LANGS:
        folder = DIST if lang == LANGS[0] else DIST / lang
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "index.html").write_text(render_page(lang, content, pubs, template), encoding="utf-8")
    print(f"Site construit dans {DIST.relative_to(ROOT)}/ ({len(pubs)} publications, langues : {', '.join(LANGS)}).")


if __name__ == "__main__":
    main()
