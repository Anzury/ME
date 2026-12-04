# Site personnel

Une page par langue (anglais à la racine, français dans `/fr/`) qui présente le parcours, les axes de recherche, les publications et les projets. Le site est entièrement statique et se construit avec Python seul, sans rien installer.

La mise en page vient de l'habillage « Nocturne » du site [MAMUT-routing](https://mamut-routing.univ-ubs.fr/). La police, Urbanist, et la palette sont propres à ce site : un fond crème ou noir olive, et des accents en quatre familles (olive, ocre et jaune, vert et menthe, rouille et orange). L'en-tête occupe tout l'écran : la présentation est posée sur une carte 3D de Lorient où se joue une solution de tournées, et s'efface quand la page défile pour laisser la carte au premier plan.

## Modifier le contenu

| Pour changer… | Modifier… |
|---|---|
| les textes, les projets, le parcours, les liens de profil | `content.toml` |
| les publications | rien : elles viennent de HAL (voir plus bas) |
| les libellés de l'interface (« Abstract », noms des rubriques…) | le dictionnaire `UI` en tête de `build.py` |
| la structure de la page | `templates/page.html` |
| l'apparence, y compris les couleurs de la carte | `static/style.css` |
| le comportement de la carte 3D (caméra, animation des camions, limites de la vue) | `static/map.js` |
| l'effacement de la présentation au défilement | `static/site.js` (et `.hero` dans `static/style.css`) |
| l'instance affichée dans l'en-tête | `tools/build_scene.py` (voir plus bas) |
| le camion des tournées | `tools/build_truck.py`, avec Blender (voir plus bas) |
| les arbres de la carte | `tools/build_trees.py` pour leur forme, avec Blender, et `tools/build_scene.py` pour leur emplacement (voir plus bas) |
| le dépôt | `tools/build_depot.py` pour sa forme, avec Blender, et `tools/build_scene.py` pour son terrain (voir plus bas) |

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

L'animation tourne en boucle. La solution complète s'affiche d'abord, vue de loin. Puis les camions quittent le dépôt l'un après l'autre, chacun chargé de la demande de sa tournée. Un camion s'arrête chez chaque client et y décharge des caisses, d'autant plus nombreuses que la demande est grande : elles volent une à une du plateau jusqu'au toit du bâtiment du client, où elles s'empilent. Il rentre au dépôt à vide.

Les caisses sont celles du camion. Un camion plein en porte 54 ; chaque tournée part avec un nombre de caisses proportionnel à sa demande, réparties entre ses clients à proportion de la leur, et au moins une par client. Le tas d'un client dit donc sa demande : une caisse seule pour les plus petites, une trentaine pour les plus grosses. Un client qui n'est dans aucun bâtiment reçoit ses caisses au sol. Pointer un tas, ou le point d'un client, affiche son nom, sa demande et sa tournée.

Les camions roulent à la limite de vitesse de chaque rue : celle que MAMUT-routing-tools donne à chaque classe de route pour calculer les temps de trajet de l'instance, de 10 km/h dans une rue piétonne à 90 km/h sur un grand axe. Ils accélèrent et freinent comme un camion. Ils ne suivent pas le tracé de la tournée au mètre près : ils roulent à droite de la rue, arrondissent leurs virages en ralentissant, et font demi-tour en décrivant une boucle quand ils repartent par où ils sont venus. Le tout est passé en accéléré, trois fois plus vite que la réalité : un tour d'animation dure environ neuf minutes.

Pendant ce temps, la caméra passe d'un camion à l'autre. Elle descend à hauteur de rue, suit un camion une trentaine de secondes, remonte montrer toute l'instance quelques secondes, puis redescend vers un autre camion, tant qu'il reste des livraisons à voir. Elle choisit de préférence un camion qui livre un client pendant sa visite, puis celui qu'elle a le moins suivi, et ne quitte pas un camion au milieu d'une livraison. Chaque tour s'ouvre sur un camion différent, en commençant par celui qui atteint son premier client le plus tôt.

Vus de près, les bâtiments ne sont plus des blocs unis : `static/map.js` dessine sur chacun de leurs murs une façade, avec des étages, des travées et une fenêtre dans chacune. Dans le thème sombre, une partie des fenêtres est éclairée. Ces façades sont les mêmes partout (elles ne reprennent pas les vrais bâtiments) et s'effacent avec la distance : de loin, la ville garde ses blocs. Leurs dimensions (`STOREY`, `BAY`) et la distance à laquelle elles s'effacent (`FACADE_GRAIN`) sont en tête de `static/map.js`, les couleurs des fenêtres dans `static/style.css` (`--map-window`, `--map-window-lit`).

Vue de près, la ville a aussi ses arbres : ceux des rues, des parcs et des bois (voir « Les arbres »). Comme les façades, ils ne se voient pas de loin : ils poussent quand la caméra descend.

Le dépôt est un entrepôt, au bord de la rue d'où partent les camions (voir « Le dépôt ») : une halle à trois quais, un bureau, une cour. De loin, une étoile le désigne sur la carte ; elle s'efface quand la caméra descend, et se retrouve sur son toit et en haut de son mât.

De loin, les camions sont des pions : agrandis, posés par-dessus la ville. De près, ils roulent dans les rues : deux fois plus grands que nature, et cachés par les bâtiments qui sont devant eux (il n'en reste alors qu'une silhouette, pour ne pas les perdre de vue). Les tas de caisses suivent la même règle, et sont agrandis un peu plus que les camions sur la vue d'ensemble, pour s'y voir.

La carte reste à l'écran pendant que la page défile : la présentation monte et s'efface, puis l'encart de l'instance et les commandes de la carte apparaissent, et la carte devient manipulable (glisser pour déplacer, clic droit pour tourner et incliner, Ctrl + molette pour zoomer). Au doigt, un seul doigt fait défiler la page, comme partout ailleurs ; il en faut deux pour déplacer la carte, la rapprocher ou la faire tourner, et trois pour l'incliner. Un rappel s'affiche en haut de la carte quand un seul doigt glisse sur elle. Une invitation en bas de l'écran indique d'abord de faire défiler vers la carte, puis vers la rubrique suivante.

La ville n'est reprise que sur un disque de 7,5 km de rayon autour de la solution (`DATA_RADIUS` dans le script, détaillée jusqu'à `DETAIL_RADIUS` et simplifiée au-delà). `static/map.js` empêche la caméra d'en montrer le bord : le zoom arrière s'arrête à la vue d'ensemble, et la vue se resserre d'elle-même quand on l'incline. Sur un écran étroit, la vue d'ensemble ne montre donc qu'une partie de la solution.

La scène tient en cinq fichiers versionnés, que la construction du site se contente de lire :

- `static/scene/lorient.json` : l'instance, le terrain du dépôt, les clients (avec l'endroit où s'empilent leurs caisses), les tournées (avec l'ordre de visite des clients et les limites de vitesse le long du trajet) et le dessin de repli ;
- `static/scene/lorient.bin` : la géométrie (bâtiments, eau, rues, emplacement des arbres, tracé des tournées), compressée ;
- `static/scene/truck.bin` : le camion (voir « Le camion »), compressé ;
- `static/scene/trees.bin` : les deux modèles d'arbres (voir « Les arbres »), compressés ;
- `static/scene/depot.bin` : le dépôt (voir « Le dépôt »), compressé.

Pour les régénérer, par exemple avec une autre instance, il faut [uv](https://docs.astral.sh/uv/) et un dépôt MAMUT-routing dont l'environnement est installé (`uv sync`) :

```bash
uv run tools/build_scene.py --mamut-root ~/chemin/vers/MAMUT-routing
```

Le script appelle le générateur d'instance de MAMUT-routing-tools puis `mamut-tools solve`, trace les tournées le long des rues avec le moteur de graphe routier des outils et y lit la limite de vitesse de chaque rue, puis télécharge la ville : les bâtiments et leurs hauteurs dans la BD TOPO de l'IGN, le trait de côte, l'eau, les espaces verts, les arbres, les rues et les voies ferrées dans OpenStreetMap. Il réserve au dépôt un terrain au bord de la rue (voir « Le dépôt »), puis cherche où poser les caisses de chaque client : sur le toit du bâtiment où il se trouve, ou du plus proche à moins de `PILE_REACH` mètres, à `PILE_MARGIN` mètres au moins du bord du toit ; à défaut, au sol. Les paramètres de l'instance (ville, nombre de clients, graines, temps de calcul) sont en tête du script, dans `INSTANCE`. L'option `only_intersections` y est désactivée : chaque client se rattache au point de rue le plus proche de lui, et non au carrefour le plus proche, si bien que les camions s'arrêtent devant lui. Le script tourne aussi sous Windows. Les téléchargements et la solution sont gardés dans `.cache/scene/` : `--resolve` relance le solveur, changer l'emprise `SCENE` déclenche un nouveau téléchargement, et supprimer le dossier force à tout reprendre. Rien n'est écrit dans le dépôt MAMUT-routing.

### Le camion

Le camion est modélisé dans [Blender](https://www.blender.org/) par un script, `tools/build_truck.py` : un porteur à plateau chargé de 54 caisses, à sa taille réelle. Le script se lance avec Blender, sans interface (testé avec Blender 5.3) :

```bash
blender --background --python tools/build_truck.py
```

Si `blender` n'est pas dans le `PATH`, donner le chemin complet de l'exécutable (sous Windows, `C:\Program Files\Blender Foundation\Blender 5.3\blender.exe`). Le script écrit deux fichiers versionnés :

- `models/truck.blend` : le modèle, à ouvrir dans Blender pour le regarder ou le retoucher ;
- `static/scene/truck.bin` : le maillage que la carte dessine, environ 3 300 triangles pour 26 Ko.

Les dimensions et les matières sont en tête du script, ainsi que le nombre de caisses (`CRATES`) : il en faut au moins autant que la tournée la plus longue a de clients. Ajouter `-- --preview apercu.png` rend une image du camion, et `--load 0.4` n'y garde que 40 % du chargement.

Un modèle retouché à la main se réexporte sans être reconstruit :

```bash
blender --background models/truck.blend --python tools/build_truck.py -- --export
```

L'export suit trois conventions, rappelées en tête du script : seule la collection `truck` est exportée ; les objets dont le nom commence par `crate` sont les caisses, déchargées dans l'ordre inverse de leurs noms, et la carte dessine les caisses déchargées d'après la première ; le nom de la matière de chaque face (`body`, `cargo`, `trim`, `dark`…) choisit sa couleur sur la carte. La cabine et les caisses prennent la couleur de la tournée ; les autres couleurs sont les variables `--map-vehicle*` de `static/style.css`.

Sur la carte, `static/map.js` dessine les camions avec un calque WebGL. Ses réglages sont en tête du fichier :

- `TRUCK_PIXELS` : la longueur à l'écran d'un camion vu de loin, où il est agrandi pour rester lisible ;
- `TRUCK_SCALE` : sa taille vu de près, en multiple de sa taille réelle. À 2, il tient entre les bâtiments de la plupart des rues ;
- `GHOST` : l'opacité de la silhouette qui reste visible quand un bâtiment cache le camion ;
- `PACE` : l'accéléré. À 3, une seconde à l'écran vaut trois secondes de conduite : un camion suivi de près avance alors à peine plus vite, compté en longueurs de camion, qu'un vrai. À 1, l'animation est en temps réel (la plus longue tournée dure alors près d'une demi-heure) ;
- `ACCEL` : l'accélération et le freinage d'un camion ;
- `TURNING`, `AHEAD` et `CORNER` : la ligne que suit un camion dans ses virages. `TURNING` est son rayon de braquage (plus grand, les virages et les demi-tours sont plus amples, mais mordent davantage sur les bâtiments), `AHEAD` la distance à laquelle il vise sa voie devant lui, `CORNER` l'accélération qu'il accepte de côté, qui fixe sa vitesse en virage ;
- `DWELL`, `UNLOAD` et `HOP` : la durée de la livraison d'une caisse, le temps qu'ajoute chaque caisse suivante, et la durée du vol d'une caisse jusqu'au tas, à l'écran ;
- `PILE_PIXELS` : la longueur à l'écran d'une caisse posée chez un client, vue de loin ;
- `GAP` : l'écart entre deux départs du dépôt, à l'écran ;
- `STAY`, `GLANCE` et `LINGER` : le temps que la caméra passe près d'un camion, celui qu'elle passe sur la vue d'ensemble avant le suivant, et celui qu'elle accepte d'attendre pour voir finir une livraison ;
- `CLOSE_SPAN`, `CLOSE_PITCH` et `FOLLOW` : la largeur de terrain que montre la caméra quand elle suit un camion, son inclinaison, et la durée sur laquelle elle lisse le trajet du camion.

### Les arbres

La carte plante environ 29 000 arbres dans la partie de la ville vue de près. Ils ont deux origines, réunies par `tools/build_scene.py` :

- les arbres relevés dans OpenStreetMap, un par un ou par alignements : environ 4 000, surtout le long des rues et sur les places. Ils sont à leur vraie place ;
- les arbres semés par le script dans les bois, les parcs, les jardins et les cimetières, dont OpenStreetMap ne donne que le contour : environ 25 000. Leur place est tirée au hasard, toujours de la même façon d'une exécution à l'autre, à l'écart de l'eau, des bâtiments, des rues et des voies ferrées.

Les réglages sont en tête du script : `TREE_WOOD_STEP`, `TREE_PARK_STEP` et `TREE_ROW_STEP` fixent l'écart entre deux arbres d'un bois, d'un parc et d'un alignement, `CONIFERS` la part de résineux d'un bois selon le feuillage qu'OpenStreetMap lui donne, et `ROAD_CLEARANCE` la distance qu'un arbre semé garde avec chaque classe de rue.

Il n'y a que deux modèles, un feuillu et un résineux, à grandes facettes comme les bâtiments. Ils sont modélisés dans Blender par `tools/build_trees.py`, qui s'emploie comme le script du camion :

```bash
blender --background --python tools/build_trees.py
```

Le script écrit `models/trees.blend` et `static/scene/trees.bin` (environ 150 triangles pour 2 Ko). `-- --preview apercu.png` rend une image des deux arbres, et `-- --export` réexporte des modèles retouchés à la main. Les conventions de l'export sont rappelées en tête du script : chaque sous-collection de la collection `trees` est un modèle, le pied de l'arbre est l'origine de son objet `trunk`, et le nom de la matière de chaque face (`trunk`, `leaf`, `leaf2`) choisit sa couleur.

Sur la carte, `static/map.js` dessine chaque modèle autant de fois qu'il y a d'arbres, en donnant à chacun une taille, une orientation et une nuance tirées de sa position : deux modèles suffisent à ce qu'un bois ne paraisse pas fait d'un seul arbre. `TREE_GRAIN`, en tête du fichier, règle la distance à laquelle les arbres poussent ; leurs couleurs sont les variables `--map-tree`, `--map-tree-light` et `--map-trunk` de `static/style.css`.

### Le dépôt

Le dépôt est modélisé dans Blender par `tools/build_depot.py`, qui s'emploie comme le script du camion :

```bash
blender --background --python tools/build_depot.py
```

Le script écrit `models/depot.blend` et `static/scene/depot.bin` (environ 2 800 triangles pour 21 Ko). C'est un entrepôt : une halle à trois quais sous un auvent, dont un ouvert, un bureau accolé, et une cour avec une remorque à quai, un chariot élévateur, des caisses en attente et deux lampadaires. L'étoile du dépôt y figure deux fois, à plat sur le toit de la halle et dressée sur un mât. `-- --preview apercu.png` rend une image du modèle, et `-- --export` réexporte un modèle retouché à la main : seule la collection `depot` est exportée, et le nom de la matière de chaque face choisit sa couleur sur la carte.

Le modèle est à sa taille réelle, la rue vers +X. La carte l'agrandit autant que les camions vus de près (`TRUCK_SCALE`, deux fois), pour qu'ils tiennent devant ses quais, et le pose sur un terrain que `tools/build_scene.py` choisit : au bord d'une des rues que prennent les tournées en quittant le dépôt, d'un côté ou de l'autre, là où il y a le moins de bâtiments à retirer, sans couper d'autre rue et à l'écart des clients. Les bâtiments et les arbres du terrain sont retirés de la scène ; un bâtiment qui dépasse est coupé au bord. Le terrain de l'instance actuelle a coûté neuf bâtiments. Ses dimensions sont en tête du script (`DEPOT_LOT`, avec `DEPOT_SETBACK` pour sa distance à la rue) : agrandi, le modèle doit y tenir, et les deux se règlent ensemble.

Les couleurs du dépôt sont les variables `--map-depot*` de `static/style.css` : `--map-depot` pour ses bandeaux et ses étoiles, puis ses murs, son toit, sa cour et ses caisses. Dans le thème sombre, ses vitres et ses lampes sont allumées. Pointer la cour, ou l'étoile vue de loin, affiche « Dépôt ».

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
- Police [Urbanist](https://fonts.google.com/specimen/Urbanist), licence SIL Open Font 1.1 : `static/fonts/`, avec le texte de la licence. Le fichier est celui que sert Google Fonts : un sous-ensemble (caractères latins, graisses 400 à 700, sans italique) de la police variable.
- Habillage « Nocturne » (mise en page) : repris du site MAMUT-routing. La police et la palette de couleurs, elles, sont propres à ce site ; toutes ses couleurs sont définies en tête de `static/style.css`.

Les bibliothèques et la police sont servies par le site lui-même : ouvrir une page ne déclenche aucune requête vers un tiers.
