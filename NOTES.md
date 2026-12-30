# NOTES — audio-relay-rt
But : relais audio temps réel entre 2 téléphones (Cloudflare Pages + Fly.io + TTS cloné).
Fait : repo GitHub créé (hounmetinjeremy-cmyk/audio-relay-rt).
Reste : écrire server.js, web/index.html, web/output.html, fly.toml, Dockerfile, README ; tester local ; push.
Chemins : /work/audio-relay-rt

## État
- [x] Repo créé + code poussé (main) : server.js, web/index.html, web/output.html, fly.toml, Dockerfile, README
- [x] Test local OK : /health 200, join controller+output, speak -> audio_chunk -> stream_end, bad_token refusé
- [ ] Fly.io : déployer (fly deploy) + secrets
- [ ] Cloudflare Pages : connecter le dépôt (non connecté côté MCP)
