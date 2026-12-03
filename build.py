#!/usr/bin/env python3
"""Construit le site : content.toml + data/publications.json -> dist/.

    python3 build.py              construit avec les publications déjà enregistrées
    python3 build.py --refresh    réinterroge HAL avant de construire

Aucune dépendance : Python 3.11 ou plus récent suffit.
"""

import argparse
import html
import json
import math
import random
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
LANGS = ("en", "fr")  # la première langue est servie à la racine du site, les autres dans /<langue>/
FIGURE_SEED = 378  # graine du dessin de l'en-tête : la changer donne une autre solution de tournées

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
        "figure": "{n} customers, {k} routes: a sweep around the depot, then 2\u2011opt.",
        "updated": "Page generated on {date}.",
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
        "figure": "{n} clients, {k} tournées : un balayage autour du dépôt, puis du 2\u2011opt.",
        "updated": "Page générée le {date}.",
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


def type_label(pub, lang):
    types = UI[lang]["types"]
    key = "COMM_PROC" if pub["type"] == "COMM" and pub["proceedings"] else pub["type"]
    return types.get(key, types["OTHER"])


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
        <p class="pub-meta"><span class="tag">{esc(type_label(pub, lang))}</span> · {esc(format_date(pub["date"], lang))}</p>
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
        tech = " · ".join(esc(name) for name in item.get("tech", []))
        out.append(
            f"""
      <article class="project">
        <p class="tag">{esc(item[lang]["kind"])}</p>
        <h3>{esc(item["name"])}</h3>
        <p>{item[lang]["text"]}</p>
        <p class="chips">{f'<span class="chips-label">{tech}</span>' if tech else ""}{links}</p>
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
    links = [
        ("HAL", hal_profile(site)),
        ("ORCID", f"https://orcid.org/{site['orcid']}"),
        ("GitHub", f"https://github.com/{site['github']}"),
        ("Google Scholar", site.get("scholar")),
        ("LinkedIn", site.get("linkedin")),
        (t["email"], site.get("email") and f"mailto:{site['email']}"),
        (t["cv"], site.get("cv") and root + site["cv"]),
    ]
    return "".join(f'<li><a href="{esc(url)}" rel="me">{esc(label)}</a></li>' for label, url in links if url)


def sweep_routes(seed, count=46, width=420, height=340):
    """Tire des clients au hasard et les répartit en tournées ; renvoie (dépôt, tournées).

    Les tournées sont formées par balayage angulaire autour du dépôt, puis chacune est améliorée
    par 2-opt. Chaque tournée est une liste de points qui commence par le dépôt.
    """
    rng = random.Random(seed)
    depot = (width * 0.5, height * 0.52)
    customers = []
    while len(customers) < count:
        point = (rng.uniform(16, width - 16), rng.uniform(16, height - 16))
        if math.dist(point, depot) > 44 and all(math.dist(point, other) > 27 for other in customers):
            customers.append(point)

    # Balayage : on trie par angle et on commence juste après le plus grand secteur vide.
    def angle(point):
        return math.atan2(point[1] - depot[1], point[0] - depot[0])

    customers.sort(key=angle)
    gaps = [(angle(b) - angle(a)) % math.tau for a, b in zip(customers, customers[1:] + customers[:1])]
    start = (gaps.index(max(gaps)) + 1) % len(customers)
    customers = customers[start:] + customers[:start]

    routes = []
    while customers:
        size = rng.randint(5, 8)
        routes.append(two_opt([depot] + customers[:size]))
        customers = customers[size:]
    return depot, routes


def routes_figure():
    """Dessine la solution de tournées de l'en-tête et renvoie (svg, nombre de clients, nombre de tournées)."""
    width, height = 420, 340
    depot, routes = sweep_routes(FIGURE_SEED, width=width, height=height)
    paths, dots = [], []
    for index, route in enumerate(routes):
        d = "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in route) + " Z"
        paths.append(f'<path class="route r{index % 3}" style="--i:{index}" pathLength="1" d="{d}"/>')
        dots.extend(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3.2"/>' for x, y in route[1:])
    x, y = depot
    svg = (
        f'<svg viewBox="0 0 {width} {height}" aria-hidden="true">'
        f'{"".join(paths)}<g class="customers">{"".join(dots)}</g>'
        f'<rect class="depot" x="{x - 6:.1f}" y="{y - 6:.1f}" width="12" height="12" transform="rotate(45 {x:.1f} {y:.1f})"/>'
        "</svg>"
    )
    return svg, len(dots), len(routes)


def two_opt(tour):
    """Améliore un circuit fermé par inversions de segments ; le premier sommet (le dépôt) reste en tête."""

    def length(t):
        return sum(math.dist(a, b) for a, b in zip(t, t[1:] + t[:1]))

    improved = True
    while improved:
        improved = False
        for i in range(1, len(tour) - 1):
            for j in range(i + 1, len(tour)):
                candidate = tour[:i] + tour[i : j + 1][::-1] + tour[j + 1 :]
                if length(candidate) < length(tour) - 1e-9:
                    tour, improved = candidate, True
    return tour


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

    figure, customers, routes = routes_figure()
    email = site.get("email")
    profile_links = render_profile_links(site, lang, root)
    values = {f"t_{key}": esc(value) for key, value in t.items() if isinstance(value, str)}
    values |= {
        "lang": lang,
        "root": root,
        "name": esc(site["name"]),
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
        "figure": figure,
        "figure_caption": esc(t["figure"].format(n=customers, k=routes)),
        "research_intro": loc(content["research_intro"], lang),
        "research": render_research(content.get("research", []), lang, pubs, extras),
        "pubs_intro": t["pubs_intro"].format(hal=esc(hal_profile(site))),
        "pubs": render_pubs(pubs, lang, site["name"], extras),
        "projects_list": render_projects(content.get("projects", []), lang),
        "background_list": render_background(content.get("background", []), lang),
        "contact_text": intro["contact"],
        "contact_email": f'<p><a href="mailto:{esc(email)}">{esc(email)}</a></p>' if email else "",
        "updated": esc(t["updated"].format(date=date.today().isoformat())),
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
