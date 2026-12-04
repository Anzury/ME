# Site personnel

Une page par langue (anglais à la racine, français dans `/fr/`) qui présente le parcours, les axes de recherche, les publications et les projets. Le site est entièrement statique et se construit avec Python seul, sans rien installer.

L'habillage reprend celui du site [MAMUT-routing](https://mamut-routing.univ-ubs.fr/) (palette et police « Nocturne », couleurs de tournées). L'en-tête occupe tout l'écran : la présentation est posée sur une carte 3D de Lorient où se joue une solution de tournées, et s'efface quand la page défile pour laisser la carte au premier plan.

## Modifier le contenu

| Pour changer… | Modifier… |
|---|---|
| les textes, les projets, le parcours, les liens de profil | `content.toml` |
| les publications | rien : elles viennent de HAL (voir plus bas) |
| les libellés de l'interface (« Abstract », noms des rubriques…) | le dictionnaire `UI` en tête de `build.py` |
| la structure de la page | `templates/page.html` |
| l'apparence, y compris les couleurs de la carte | `static/style.css` |
| le comportement de la carte 3D (caméra, animation, limites de la vue) | `static/map.js` |
| l'effacement de la présentation au défilement | `static/site.js` (et `.hero` dans `static/style.css`) |
| l'instance affichée dans l'en-tête | `tools/build_scene.py` (voir plus bas) |

Chaque texte de `content.toml` existe en deux versions, `en` et `fr`. Les champs facultatifs de `[site]` (courriel, Google Scholar, LinkedIn, CV) n'apparaissent sur le site que s'ils sont remplis. Pour proposer un CV, déposer le PDF dans `static/` et indiquer son chemin dans `cv`.

## Construire et prévisualiser

Il faut Python 3.11 ou plus récent.

```bash
python3 build.py                      # construit le site dans dist/
python3 -m http.server -d dist 8000   # le sert sur http://localhost:8000
```

## Publications

La liste est générée à partir de HAL, d'après l'idHAL indiqué dans `content.toml`. Déposer une publication sur HAL suffit donc à la faire apparaître sur le site.

```bash
python3 build.py --refresh   # réinterroge HAL, met à jour data/publications.json, puis construit
```

`data/publications.json` garde la dernière liste récupérée : le site se construit hors ligne, et si HAL ne répond pas la liste précédente est conservée.

Ce que HAL ne sait pas se déclare dans la section `[pubs]` de `content.toml` : un nom court pour les renvois depuis la rubrique Recherche, ou des liens supplémentaires (diapositives, vidéo).

## La scène de l'en-tête

Le fond de l'en-tête affiche une instance CVRP de 100 clients à Lorient, générée et résolue avec [MAMUT-routing-tools](https://github.com/ANR-MAMUT/MAMUT-routing-tools), dans la ville en relief rendue avec MapLibre GL JS. La page montre d'abord un dessin SVG de la solution ; la carte 3D le remplace quand le navigateur le permet, et le dessin reste en place sans JavaScript, sans WebGL ou en mode économie de données.

La carte reste à l'écran pendant que la page défile : la présentation monte et s'efface, puis l'encart de l'instance et les commandes de la carte apparaissent, et la carte devient manipulable (glisser pour déplacer, clic droit pour tourner et incliner, Ctrl + molette pour zoomer). Une invitation en bas de l'écran indique d'abord de faire défiler vers la carte, puis vers la rubrique suivante.

La ville n'est reprise que sur un disque de 7,5 km de rayon autour de la solution (`DATA_RADIUS` dans le script, détaillée jusqu'à `DETAIL_RADIUS` et simplifiée au-delà). `static/map.js` empêche la caméra d'en montrer le bord : le zoom arrière s'arrête à la vue d'ensemble, et la vue se resserre d'elle-même quand on l'incline. Sur un écran étroit, la vue d'ensemble ne montre donc qu'une partie de la solution.

La scène tient en deux fichiers versionnés, que la construction du site se contente de lire :

- `static/scene/lorient.json` : l'instance, les clients, les tournées et le dessin de repli ;
- `static/scene/lorient.bin` : la géométrie (bâtiments, eau, rues, tracé des tournées), compressée.

Pour les régénérer, par exemple avec une autre instance, il faut [uv](https://docs.astral.sh/uv/) et un dépôt MAMUT-routing dont l'environnement est installé (`uv sync`) :

```bash
uv run tools/build_scene.py --mamut-root ~/chemin/vers/MAMUT-routing
```

Le script appelle `mamut-tools generate single` puis `mamut-tools solve`, trace les tournées le long des rues avec le moteur de graphe routier des outils, puis télécharge la ville : les bâtiments et leurs hauteurs dans la BD TOPO de l'IGN, le trait de côte, l'eau, les espaces verts, les rues et les voies ferrées dans OpenStreetMap. Les paramètres de l'instance (ville, nombre de clients, graines, temps de calcul) sont en tête du script, dans `INSTANCE`. Les téléchargements et la solution sont gardés dans `.cache/scene/` : `--resolve` relance le solveur, changer l'emprise `SCENE` déclenche un nouveau téléchargement, et supprimer le dossier force à tout reprendre. Rien n'est écrit dans le dépôt MAMUT-routing.

## Mise en ligne

Le workflow `.github/workflows/deploy.yml` construit le site avec `--refresh` et le publie sur GitHub Pages :

- à chaque push sur `main` ;
- chaque lundi matin, pour reprendre les nouvelles publications de HAL ;
- à la demande, depuis l'onglet Actions.

Il faut l'autoriser une fois : dans le dépôt, *Settings* > *Pages* > *Source* : « GitHub Actions ». Avec un compte GitHub gratuit, Pages demande un dépôt public.

L'adresse publique du site est indiquée dans `url`, section `[site]` de `content.toml` ; elle sert aux liens canoniques et se change à cet endroit si le site passe sur un nom de domaine.

GitHub suspend les exécutions planifiées d'un dépôt resté 60 jours sans activité ; un push ou un lancement manuel les relance.

## Crédits et licences

- Données de la carte (`static/scene/`) : © les contributeurs d'[OpenStreetMap](https://www.openstreetmap.org/copyright), sous licence ODbL, et [BD TOPO®](https://geoservices.ign.fr/bdtopo) de l'IGN, sous Licence Ouverte 2.0. Les fichiers de `static/scene/` en sont dérivés et restent soumis à ces licences.
- [MapLibre GL JS](https://github.com/maplibre/maplibre-gl-js) 5.24.0, licence BSD à trois clauses : `static/vendor/maplibre-gl/`, avec le texte de la licence. La version est celle du site MAMUT-routing ; la série 5 fournit le script classique dont `static/map.js` a besoin.
- Police [Inter](https://rsms.me/inter/), licence SIL Open Font 1.1 : `static/fonts/`, avec le texte de la licence. Le fichier est un sous-ensemble (caractères latins, graisses 400 à 700) de la police variable.
- Palette et habillage « Nocturne » : repris du site MAMUT-routing.

Les bibliothèques et la police sont servies par le site lui-même : ouvrir une page ne déclenche aucune requête vers un tiers.
