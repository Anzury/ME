# Site personnel

Une page par langue (anglais à la racine, français dans `/fr/`) qui présente le parcours, les axes de recherche, les publications et les projets. Le site est entièrement statique et se construit avec Python seul, sans rien installer.

## Modifier le contenu

| Pour changer… | Modifier… |
|---|---|
| les textes, les projets, le parcours, les liens de profil | `content.toml` |
| les publications | rien : elles viennent de HAL (voir plus bas) |
| les libellés de l'interface (« Abstract », noms des rubriques…) | le dictionnaire `UI` en tête de `build.py` |
| la structure de la page | `templates/page.html` |
| l'apparence | `static/style.css` |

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

## Mise en ligne

Le workflow `.github/workflows/deploy.yml` construit le site avec `--refresh` et le publie sur GitHub Pages :

- à chaque push sur `main` ;
- chaque lundi matin, pour reprendre les nouvelles publications de HAL ;
- à la demande, depuis l'onglet Actions.

Il faut l'autoriser une fois : dans le dépôt, *Settings* > *Pages* > *Source* : « GitHub Actions ». Avec un compte GitHub gratuit, Pages demande un dépôt public.

L'adresse publique du site est indiquée dans `url`, section `[site]` de `content.toml` ; elle sert aux liens canoniques et se change à cet endroit si le site passe sur un nom de domaine.

GitHub suspend les exécutions planifiées d'un dépôt resté 60 jours sans activité ; un push ou un lancement manuel les relance.
