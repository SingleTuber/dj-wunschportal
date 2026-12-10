# DJ-Wunschportal

Gäste scannen den QR-Code an ihrem Tisch und reichen einen Musikwunsch mit Titel und Interpret ein. Der DJ verwaltet die Wünsche und entscheidet, welchen Song er als Nächstes spielt.

Die Entwicklung startet lokal. Für den späteren Produktivbetrieb ist ein separater Linux-vServer vorgesehen.

## Lokal entwickeln und testen

Der geprüfte Windows-Stand verwendet Node.js `24.21.0`, npm `11.19.0` und den projektlokalen TypeScript-Compiler `7.0.2`.

Im Stammverzeichnis des Repositorys ausführen:

```powershell
npm.cmd ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
npm.cmd test
```

`npm ci` installiert die im Lockfile festgelegten Paketversionen. `npm test` baut den Application Core und prüft mit dem Node.js-Test-Runner, ob `getHealth()` den Dienstnamen `core` und den Status `ok` zurückgibt.

Für einen einzelnen Build genügt `npm.cmd run build`. Das erzeugte JavaScript liegt unter `dist/`.
