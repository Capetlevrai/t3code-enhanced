# Deux comptes ChatGPT (Codex) dans T3 Code sous Windows : panne SQLite et réparation

Intervention du 24 décembre 2026. T3 Code (Beta) avec shadow home, Codex CLI 0.177.3, Windows 11.
Les chemins sont donnés avec `<vous>` ; aucun jeton, e-mail ni identifiant de compte ne figure ici.

## En bref

- **Symptômes** : l'instance `codex_compte2` ne se créait plus, et le compte principal renvoyait `database disk image is malformed` sur l'historique des fils.
- **Cause** : les deux comptes ouvraient les mêmes bases SQLite par deux chemins différents (fichier réel et lien symbolique), donc avec deux journaux `-wal`/`-shm` distincts.
- **Solution** : une seule ligne `sqlite_home` dans le `config.toml` partagé. Tous les comptes ouvrent les bases par le même chemin réel, `C:\Users\<vous>\.codex-sqlite`.
- **Données** : bases d'origine laissées en place et sauvegardées ; historique reconstruit depuis les sessions.

## Configuration

| Instance T3 | `homePath` | `shadowHomePath` |
| --- | --- | --- |
| `codex` | défaut (`~\.codex`) | aucun |
| `codex_compte2` | `C:\Users\<vous>\.codex` | `C:\Users\<vous>\.codex_compte2` |

`auth.json`, `auth.lock` et `models_cache.json` sont propres à chaque compte. T3 Code crée un lien symbolique vers `~\.codex` pour presque tout le reste, **bases SQLite comprises**.

## Diagnostic

### 1. Le conflit de lien (ancien diagnostic : confirmé, mais incomplet)

```text
Driver 'codex' failed to create instance: Cannot create Codex shadow home entry
'queue_1.sqlite-shm' because '...\.codex_compte2\queue_1.sqlite-shm' already exists
and is not a symlink.
```

Dans les traces conservées, l'erreur apparaît du 23/12 à 19:47 au 24/12 à 11:43, sur `queue_1` ou `thread_history_1`. Quatre fichiers réels se trouvaient dans `.codex_compte2` : les `-shm` et `-wal` de ces deux bases.

T3 Code ne lie que ce qui existe dans `~\.codex` au moment où il prépare le shadow home. Or SQLite supprime `-wal` et `-shm` quand la dernière connexion se ferme. Si le compte 2 démarre à ce moment-là :

1. `x.sqlite` est un lien, mais `x.sqlite-wal` n'existe pas encore ;
2. SQLite crée `-wal` et `-shm` **à côté du lien**, dans `.codex_compte2` ;
3. au lancement suivant, T3 Code trouve un fichier réel là où il veut un lien, et refuse de créer l'instance.

Supprimer ces fichiers débloque T3 Code, mais la panne revient. Un dossier de fichiers mis de côté le 22/12 montre que cela avait déjà été fait.

### 2. La corruption (cause de fond)

Pendant que le compte 2 écrit dans son `-wal` local, le compte 1 écrit dans celui de `~\.codex`, pour la même base. C'est un cas de corruption décrit par SQLite ([How To Corrupt An SQLite Database File](https://www.sqlite.org/howtocorrupt.html), fichiers ouverts par plusieurs liens).

| Base | `PRAGMA integrity_check` avant |
| --- | --- |
| `state_5`, `goals_1`, `memories_1`, `queue_1`, `logs_2` | `ok` |
| `thread_history_1` | corrompue (arbres et index incohérents) |
| `turn_metadata_1` | corrompue |

Le lien entre double journal et corruption est une déduction : l'état des fichiers et les dates concordent, mais la corruption n'a pas été reproduite volontairement.

## Solution appliquée

1. **Sauvegarde** des bases (copie brute avec journaux, et copie cohérente par l'API de sauvegarde SQLite), de `config.toml` et de `settings.json`, avec empreintes SHA-256.
2. **Reconstruction de `thread_history_1`** sur un clone, sans toucher aux originaux :
   - `thread/resume` régénère l'historique depuis les fichiers de `sessions` et `archived_sessions`, qui font foi. Une base vide ne se remplit **pas** à la simple lecture : la remettre à zéro aurait masqué l'historique ;
   - 156 fils régénérés ainsi ;
   - 34 fils non régénérables (fichier de session absent pour la plupart) repris ligne à ligne de l'ancienne base ;
   - résultat : 190 fils, 223 tours, 10 002 éléments, intégrité `ok`.
3. **Création de `~\.codex-sqlite`** avec les cinq bases saines et l'historique reconstruit. `turn_metadata_1`, trop abîmée, n'a pas été reprise : Codex en a recréé une saine.
4. **Ajout dans `~\.codex\config.toml`**, à la racine, avant la première section `[...]` :

   ```toml
   sqlite_home = "C:/Users/<vous>/.codex-sqlite"
   ```

   `.codex_compte2\config.toml` est un lien vers ce fichier : la ligne vaut pour les deux comptes.
5. **Déplacement** des quatre fichiers `-wal`/`-shm` locaux vers la sauvegarde.
6. **Relance de la seule instance en échec** en réenregistrant une préférence T3 Code à sa valeur existante. Aucun redémarrage ; `settings.json` est resté identique à l'octet près.

### Pourquoi c'est durable

Codex n'ouvre plus aucune base dans `.codex_compte2` : il ne peut plus y créer de `-wal`/`-shm`. Plusieurs processus sur un même chemin local, c'est l'usage normal de SQLite en mode WAL.

Le dossier est volontairement **hors** de `~\.codex`, pour que T3 Code n'y crée pas de liens. `~\.codex\sqlite` est à éviter : l'application de bureau Codex y gère son propre état.

## Tests

| Test | Résultat |
| --- | --- |
| `sqlite_home` dans un home jetable | toutes les bases au bon endroit, aucune dans le home |
| Deux homes en parallèle sur un clone | aucune erreur de verrou ni de corruption |
| Sonde `app-server`, comptes 1 et 2 en parallèle | deux comptes distincts, quotas, 9 modèles, liste et lecture des fils : OK |
| Un tour réel simultané par compte | `COMPTE1-OK` et `COMPTE2-OK` |
| Fil du compte 1 repris par le compte 2 | contexte retrouvé |
| Intégrité des 7 bases après ces tours | `ok` partout |
| Fichiers réels dans `.codex_compte2` ensuite | aucun fichier SQLite |
| T3 Code après relance de l'instance | `codex_compte2` utilisable, plus d'erreur de lien |
| Session Codex active pendant l'intervention | processus non interrompu |

### Contrôle rapide

```powershell
# Ne doit rien afficher : aucun fichier SQLite réel dans le home du compte 2
Get-ChildItem "$env:USERPROFILE\.codex_compte2" -Force -File -Filter "*.sqlite*" |
  Where-Object { -not $_.LinkType }

# Doit afficher la ligne sqlite_home
Select-String -Path "$env:USERPROFILE\.codex\config.toml" -Pattern '^sqlite_home'

# Doit afficher "ok" pour chaque base (Python requis)
python -c "import sqlite3,glob,os;[print(os.path.basename(f),sqlite3.connect('file:'+f.replace(os.sep,'/')+'?mode=ro',uri=True).execute('pragma integrity_check').fetchone()[0]) for f in glob.glob(os.path.expanduser('~/.codex-sqlite/*.sqlite'))]"
```

## Restauration

Sauvegarde locale, jamais publiée : `C:\Users\<vous>\codex-sauvegardes\20261224-comptes-chatgpt`.

| Dossier ou fichier | Contenu |
| --- | --- |
| `brut-codex\` | bases, journaux et `config.toml` d'origine |
| `brut-compte2\`, `retires-compte2\` | copie, puis originaux déplacés, des quatre fichiers locaux |
| `coherent\` | copies obtenues par l'API de sauvegarde (la corruption des deux bases y est conservée) |
| `settings.json`, `SHA256SUMS` | réglages T3 Code et empreintes |

Pour revenir en arrière :

1. Désactiver `Codex compte 2` dans T3 Code. Sans `sqlite_home`, garder les deux comptes actifs recrée la panne.
2. Quitter T3 Code et toute application Codex.
3. Retirer la ligne `sqlite_home` de `~\.codex\config.toml`. Ne recopier le `config.toml` sauvegardé que s'il n'a pas changé depuis.
4. Pour garder l'historique récent, écarter les `*_N.sqlite*` de `~\.codex`, puis y copier ceux de `~\.codex-sqlite`. Sinon, Codex reprend les anciennes bases, dont deux sont corrompues.
5. Relancer T3 Code.

Si seule une base de `~\.codex-sqlite` s'abîme, ne pas la supprimer : quitter Codex, la mettre de côté avec ses `-wal` et `-shm`, puis reconstruire.

## Limites connues

- Un processus Codex lancé **avant** la modification garde les anciennes bases jusqu'à sa fermeture. Ses messages restent dans `sessions`, et l'historique se complète à la reprise du fil ; un renommage ou un archivage fait dans cet intervalle peut ne pas suivre.
- Pour les 34 fils repris de l'ancienne base, l'exhaustivité n'est pas garantie.
- Le tour réel de chaque compte a été fait avec Codex CLI. Dans T3 Code, l'instance 2 a été vérifiée jusqu'à la disponibilité des modèles, sans envoi de message.
- Le redémarrage complet de T3 Code et l'application de bureau Codex n'ont pas été testés, pour ne pas couper la session active.
- Les anciennes bases restent dans `~\.codex` et T3 Code continue de créer des liens vers elles. C'est sans effet, car elles ne sont plus ouvertes.
- Une variable `CODEX_SQLITE_HOME` ou un `-c sqlite_home=...` différent pour un seul compte séparerait de nouveau les données.
- Si `config.toml` devient un fichier réel dans `.codex_compte2`, T3 Code signalera de nouveau un conflit de lien.
