# audio-relay-rt — Audio temps réel entre 2 téléphones (v1)

Relais WebSocket persistant : **Téléphone A** (Contrôleur) envoie un texte, le serveur appelle le moteur de clonage vocal en streaming, **Téléphone B** (Sortie audio) joue le son. Vidéo et lip-sync : hors périmètre v1.

## Architecture

| Brique | Hébergement | Fichiers |
|---|---|---|
| Frontend mobile-first | Cloudflare Pages (dossier `web/`) | `web/index.html` (Contrôleur), `web/output.html` (Récepteur) |
| Relais Node.js + ws | Fly.io (port interne 8080) | `server.js`, `Dockerfile`, `fly.toml` |
| Moteur vocal IA | côté serveur uniquement | `streamVoice()` dans `server.js` |

## Protocole WebSocket (JSON)

Client → Serveur : `join {roomId, role: controller|output, token}`, `speak {text, voiceId, requestId}`, `stop`, `ping`.
Serveur → Client : `joined`, `peer_status`, `stream_start`, `audio_chunk {mime, data(base64)}`, `stream_end`, `stop`, `error`, `pong`.

## Déploiement Fly.io

```bash
fly launch --no-deploy --copy-config --name audio-relay-rt
fly secrets set VOICE_API_KEY=... DEFAULT_VOICE_ID=... SESSION_TOKEN=... ALLOWED_ORIGINS=https://audio-relay-rt.pages.dev
fly deploy
curl https://audio-relay-rt.fly.dev/health   # -> 200 {"status":"ok",...}
```

Sans `VOICE_API_KEY`, le serveur renvoie un bip WAV de test (chaîne validée de bout en bout).

## Déploiement Cloudflare Pages

Publier le dossier `web/` (aucun build) :

```bash
npx wrangler pages deploy web --project-name audio-relay-rt
```

Puis renseigner `ALLOWED_ORIGINS` sur Fly avec le domaine `*.pages.dev` obtenu.

## Recette

1. Téléphone B : ouvrir `/output.html`, **Activer le son**, room `demo`, jeton, Connecter.
2. Téléphone A : ouvrir `/`, même room + jeton, `wss://audio-relay-rt.fly.dev`, voiceId clonée, Connecter.
3. Saisir un texte → **Diffuser** : le son sort sur B en quelques secondes.
4. **Couper** → arrêt immédiat de la lecture.

## Variables d'environnement

Voir `.env.example` : `PORT`, `VOICE_API_KEY`, `DEFAULT_VOICE_ID`, `SESSION_TOKEN`, `ALLOWED_ORIGINS`, `VOICE_MODEL_ID`, `VOICE_API_URL`.

## v2

Le contrat `roomId` + `requestId` est conservé : le flux image/lip-sync pourra être ajouté sans réécrire le relais.
