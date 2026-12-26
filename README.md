# DJ-Wunschportal

Alle Gäste öffnen denselben Link `/wunsch` und senden Titel und Interpret. Der DJ entscheidet selbst, was er spielt. Gäste sehen nur ihre eigenen Wünsche mit dem Status „Eingegangen“, „Vorgemerkt“, „Gespielt“ oder „Abgelehnt“.

**Lokale Vorschau.** Gastseite und DJ-Liste lauschen auf `127.0.0.1`. Die DJ-Ansicht hat noch keine produktive Anmeldung. Für einen öffentlichen Betrieb stehen unter anderem Zugriffstrennung, HTTPS, Schutz vor Überlastung und die Abnahme auf dem Zielserver aus.

## Unter Windows testen

Im Repository mit Node.js `24.24.0`, npm `11.21.3` und dem lokalen TypeScript-Compiler `7.0.2` arbeiten. In einer eigenen PowerShell für den Test starten.

```powershell
npm.cmd ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Installation fehlgeschlagen' }
npm.cmd test
if ($LASTEXITCODE -ne 0) { throw 'Tests fehlgeschlagen' }
$env:MWP_DB_PATH = ':memory:'
npm.cmd run start:local
```

Der Testlauf kompiliert nach `dist/` und führt die vorhandenen und zusätzlichen Testdateien mit dem Node.js-Test-Runner aus. Sie prüfen Core-Status, HTTP-Dienste, Prozesskommunikation, Datenbankregeln, Portalabläufe und Live-Skripte. Nach Quelländerungen vor dem Neustart erneut `npm.cmd test` oder für einen reinen Build `npm.cmd run build` ausführen.

Der lokale Start verbindet Core, Gateway und DJ-Verwaltung. Der Core nutzt unter Windows eine Named Pipe und unter Linux einen Unix-Socket in einem eigenen temporären Verzeichnis. Das Startskript übergibt die interne Adresse über `MWP_CORE_ENDPOINT`. Den Start mit Strg+C beenden.

## Einen Abend durchspielen

1. Die im Terminal angezeigte DJ-Adresse öffnen, standardmäßig [DJ-Liste](http://127.0.0.1:3101/). Einen Namen eingeben und die Veranstaltung starten.
2. Auf demselben Rechner die [Gastseite](http://127.0.0.1:3100/wunsch) aufrufen. Titel und Interpret senden. Für einen unabhängigen Gast ein anderes Browserprofil verwenden.
3. In der DJ-Liste vormerken, als gespielt markieren oder ablehnen. Die persönliche Anzeige aktualisiert sich über Server-Sent Events. Bei einer Warnung kann die Anzeige veraltet sein. Verbindung und Liste prüfen.
4. Über „Wunschlimits“ Maximum und Mindestabstand einstellen. Standardmäßig sind drei offene Wünsche je Browserprofil und 60 Sekunden Abstand vorgesehen. Vormerkungen zählen mit. „Pausieren“ unterbricht neue Einreichungen. „Wieder öffnen“ lässt sie erneut zu.
5. Die Veranstaltung erst zum tatsächlichen Ende bewusst beenden. Die Bestätigung löscht die Wünsche, Status, Pause und Limits der aktiven Veranstaltung. Der gemeinsame Link bleibt bestehen.

Die Vorschau unter [QR-Code für Gäste](http://127.0.0.1:3101/qr) zeigt den gemeinsamen Link. Die lokale Adresse funktioniert nur auf dem Entwicklungsrechner. `MWP_PUBLIC_GUEST_ORIGIN` ändert die Zieladresse im QR-Code. HTTPS und Erreichbarkeit müssen separat eingerichtet werden. Für andere lokale Ports vor dem Start `MWP_GATEWAY_PORT` und `MWP_ADMIN_PORT` setzen.

## Testdaten und Neustart

Mit `:memory:` endet der Testbestand beim Prozessende. Für einen Neustarttest in einer separaten PowerShell vor dem Start eine eigene, bisher unbenutzte Datei auswählen.

```powershell
$env:MWP_DB_PATH = Join-Path $env:TEMP ("mwp-" + [guid]::NewGuid().ToString("N") + ".sqlite")
Write-Output $env:MWP_DB_PATH
npm.cmd run start:local
```

Einen Testabend starten, einen Wunsch senden, pausieren und die Prozesse mit Strg+C stoppen. Im selben Fenster nur `npm.cmd run start:local` wiederholen. Prüfen, ob Veranstaltung, Wunsch und Pause erhalten sind. Dann die Testveranstaltung in der DJ-Ansicht beenden. Die Testdatei bleibt am ausgegebenen Pfad. Ohne `MWP_DB_PATH` verwendet der Core `.dj-wunschportal/portal.sqlite` im persönlichen Benutzerverzeichnis.

## Frühere Datenbanken

Für die erste Installation eine leere Datenbank verwenden. Testdaten bleiben lokal. Bei einem alten Bestand ohne Tabelle `active_event` übernimmt der Core eine einzelne alte Veranstaltung automatisch. Bei mehreren alten Namen stoppt er ohne eindeutige Auswahl und rollt die Initialisierung zurück. Die Namen vorab lokal prüfen. Nur bei bewusster Übernahme vor dem ersten erfolgreichen Start `$env:MWP_EVENT_ID` auf den exakten alten Namen setzen. Anschließend die Variable im Testfenster wieder entfernen.

Andere Altbestände bleiben separat erhalten. Sie erscheinen nicht im aktiven Abend und sein Ende löscht sie nicht. Eine vorhandene Tabelle `active_event` markiert die bereits erfolgte Umstellung. Bei einer Warnung über nicht zugeordnete Daten den Bestand separat prüfen. Ein erneuter Start mit anderer Auswahl reaktiviert keine alten Veranstaltungen.

## DEPLOY-01.02: technische Grundlage (nicht zur Bereitstellung freigegeben)

Der lokale Modus bleibt Standard und ist auf Loopback begrenzt. Produktion benötigt explizit
`MWP_MODE=production`: Linux/amd64, drei feste nicht-root Identitäten, zwei getrennte
interne Dual-Stack-Netze und Core mit `network_mode: none`. Gast- und DJ-IPC-Verzeichnisse
werden getrennt eingebunden; ausschließlich der Core besitzt Datenbank- und Lockpfad.
Proxy-Proof, Host, direkter Peer und Origin werden geprüft. Die öffentliche Gastseite und
DJ-Weboberfläche antworten selbst bei korrektem Proof **absichtlich mit 503**, bis Anmeldung,
Cookies und Überlastschutz in DEPLOY-01.03 umgesetzt und geprüft sind. Die beiden
Web-Readiness-Checks bleiben entsprechend negativ. Health-Endpunkte sind intern.

Die Compose-Datei enthält keine Standard-Subnetze, echten Hostpfade oder Secrets. Vor
einem später ausdrücklich freigegebenen Start auf einem geeigneten Host das Manifest mit
separater, privater Konfiguration rendern und prüfen (keine Konfiguration ins Log kopieren):

```bash
npm run build
set -o pipefail
docker compose --env-file /pfad/zur/privaten-konfiguration -p mwp config --format json |
  node scripts/check-compose.mjs --host
```

Der Preflight prüft Konfiguration sowie vorhandene Mountquellen (Typ, Besitz, Modus,
kanonischer Pfad, root-verwaltete Eltern). Er ersetzt weder die IPAM-/Firewall-Konfliktprüfung
auf dem Zielhost noch die tatsächliche Containerinspektion und gibt keine Startfreigabe.
Die konkrete Host-Provisionierung, Caddy-/DNS-/TLS-Einrichtung und Boot-/Firewall-Prüfung
bleiben separat. Kein Produktivbetrieb aus diesem Zwischenstand.

`scripts/smoke-compose.sh` ist ein nativer Integrationstest für einen
ausdrücklich freigegebenen, wegwerfbaren, Docker-fähigen Linux-CI-Runner mit leerem
Docker-Daemon, Build und lokalem Docker-Kontext. Er verweigert ohne explizites CI-Opt-in
und root, verwendet nur synthetische Netze/Pfade und entfernt ausschließlich sein
eigenes Compose-Projekt und Testverzeichnis. Niemals auf dem Produktivserver ausführen.
Die vollständige Abnahme des jeweils aktuellen Commits bleibt CI- und reviewpflichtig.

CI trennt die Laufzeitprüfung (`native-compose`) und die Sicherheitsbewertung
(`image-security`). Der physische Scan findet weiterhin auf dem Compose-Runner
statt: Alle drei bereits gebauten, identitätsgebundenen lokalen Images werden
geprüft, ohne Upload oder Neubau auf einem anderen Runner. Der nachgelagerte
Sicherheitsjob wertet ausschließlich den expliziten PASS für denselben Commit aus;
fehlende, fehlgeschlagene oder abweichende Ergebnisse blockieren ihn. Beide Jobs
und die Regressionstests müssen erfolgreich sein; kein Job allein ist eine
Produktivfreigabe. Die Prozesserkennung prüft den direkten Node-Kindprozess von
PID 1 mit exakter Argumentliste und Dienst-UID, nicht den Docker-Init-Wrapper.

### Build- und Runtime-Toolchain (DEPLOY-01.02B)

Der Build verwendet die fest gepinnte offizielle Node.js-24.24.0-LTS-/npm-11.21.3-Toolchain.
Die Runtime basiert separat auf einem gepinnten Debian-13-slim-Manifest und übernimmt ausschließlich das Node-Binary, die kompilierten Dienste und die notwendige Admin-Abhängigkeit. npm, npx, Yarn und Corepack gehören nicht in die Dienstimages. Die Debian-Paketinventare bleiben für den Image-Scan erhalten. Die CI prüft die tatsächliche Container-Toolchain und die eingebetteten Abhängigkeitsversionen. Die Image-Sicherheitsprüfung bleibt strikt; eine funktionierende Compose-Integration ist keine Freigabe der Produktion.

### Vorbereiteter DJ-Zugang (DEPLOY-01.03B, weiterhin gesperrt)

Im Produktionsmodus lädt Admin vor dem Listener-Start ausschließlich die gemountete
Credential-Datei `/run/mwp-secrets/credentials`. Fehlende oder ungültige Daten führen
zum Startabbruch; der Webhandler bleibt selbst bei gültiger Datei absichtlich bei
HTTP 503. Lokale Loopback-Entwicklung bleibt ohne diese Datei möglich.

Das hostseitige Offline-Werkzeug `scripts/provision-admin.mjs` ist **nicht** Teil eines
Containerimages. Erst nach gesonderter Freigabe auf einem geprüften Linux-Host aus
einem vertrauenswürdigen, root-verwalteten, fertig kompilierten Quellstand ausführen.
Es erfordert root und ein interaktives Terminal; keine Passwortübergabe über Argumente,
Umgebungsvariablen oder Pipes. Es akzeptiert folgende Aktionen:

- `create <absoluter-dateipfad> <konto-id> <loginname>`: neue Datei, kein Überschreiben.
- `add <absoluter-dateipfad> <konto-id> <loginname>`: zusätzliches DJ-Konto.
- `rotate <absoluter-dateipfad> <konto-id>`: Passwort eines aktiven Kontos ändern.
- `disable <absoluter-dateipfad> <konto-id>`: Konto sperren; mindestens ein aktives Konto bleibt.

Private Elternkette ohne Symlinks oder Gruppen-/Fremdschreibrechte; direktes
Dateiverzeichnis root:0700. Ausgabe root:10003, Modus 0440, kompakte JSON-V1-Datei
mit Salt und scrypt-Hash (kein Klartext). Passwörter mindestens 15 Zeichen,
höchstens 256 UTF-8-Bytes und verdeckt zweimal eingeben. Eine exklusive Lockdatei
verhindert parallele Werkzeugaufrufe; nach ungewöhnlichem Abbruch nicht blind
löschen oder wiederholen, zuerst Datei und eventuell noch laufende Prozesse prüfen.
Die atomare Änderung eines bind-gemounteten Dateiinodes kann im laufenden Container
unsichtbar bleiben. Die Wirkung setzt deshalb eine explizit freigegebene kontrollierte
Neuerstellung von Admin (Recreate, nicht lediglich Restart) voraus; alle alten
In-Memory-Sitzungen verfallen. Keine automatische Provisionierung, kein Recreate,
kein Login auf dem Zielserver aus diesem Entwicklungsstand.

### DEPLOY-01.03C: Gastidentität (lokaler Implementierungsstand)

Die produktive Gaststrecke verwendet ausschließlich den hostgebundenen Cookie
`__Host-mwp_guest` mit `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/` und
einer browserseitigen Lebensdauer von 24 Stunden ab Ausstellung. Der lokale
Vorschaumodus verwendet weiterhin den getrennten Cookie `mwp_guest`.
Bei einer neuen Veranstaltung wird eine neue zufällige Gastkennung ausgestellt;
eine gültige bestehende Produktionskennung wird bei normalen GET/POST-Antworten
nicht erneut gesetzt. Mehrdeutige oder ungültige Cookies werden abgewiesen.
Im produktiven Gast-IPC sind Hash und zugehörige Event-ID gemeinsam erforderlich,
soweit eine persönliche Identität übermittelt wird. Alte Streams erhalten nach
Eventwechsel keine persönlichen Daten des neuen Events; der öffentliche Stream
enthält keine Gastidentität. Andere Tabs synchronisieren sich ohne Kennung und
verbergen alte persönliche Daten bis zum neuen Snapshot.

Die Gastkennung ist eine Browserkennung, kein Benutzerkonto. Löschen oder Kopieren
von Cookies kann Browserlimits beeinflussen. Die 24 Stunden sind keine serverseitige
Sitzungsablaufgarantie; der ergänzende Überlastschutz bleibt F11 vorbehalten.
Der isolierte native Gasttest in `scripts/smoke-compose.sh` verwendet ausschließlich
synthetische Daten. Der feste HTTP-503-Release-Gate bleibt unverändert aktiv.

### DEPLOY-01.03D: Überlastschutz (lokaler Implementierungsstand)

Die produktiven Routings erhalten vor Formverarbeitung/IPC getrennte, flüchtige
Budgets. Der Gateway zählt alle freigegebenen HTTP-Anfragen (100/s, Burst 250),
je normalisierter Quelle (100/s, Burst 220), und POSTs separat (global 20/s,
Burst 220; je Quelle 15/s, Burst 210). Pro bestehender Gastkennung zusätzlich
maximal 5 POST-Versuche je 10 Sekunden. Gast-SSE: 400 global, 300 je Quelle,
3 je Gastkennung; kurze Requests: 64 gleichzeitig. DJ: 16 kurze Requests,
8 Streams global/2 je gültiger Session; eigener Request-/POST- und Login-Schutz.
Core erzwingt unabhängige Gast-/Admin-Scope-Caps und eigene Rate-/Healthbudgets.
Die angemeldete DJ-Ansicht bündelt schnelle SSE-Änderungen in je einem
laufenden Listenabruf mit 500 ms Mindestpause nach Erfolg und beachtet
Retry-After bei HTTP 429; kein verlorenes abschließendes Aktualisierungssignal.
IPv4-/IPv6-Quellen werden kanonisiert und nur flüchtig per HMAC gespeichert
(IPv6 zunächst als Einzeladresse, kein /64-Bucketing). Je Limiter-Map maximal
4096 Keys, Inaktivität TTL 10 Minuten, Bereinigung spätestens beim nächsten
periodischen Zugriff (60 s); erschöpfte Maps bleiben fail-closed.

Produktive Web-Socketcaps über beide IP-Listener gemeinsam: Gateway 560, Admin 64;
Core-IPC getrennt: Gast 512, Admin 48; Web-Health 12 separat. In-flight-Slots
bleiben bis Arbeits- und Antwortende belegt, auch bei vorzeitigem Clientabbruch.
Header-/Request-Eingang bleibt zeitbegrenzt; Keepalive 5 s, Inaktivität 30 s,
SSE-Heartbeat 15 s, SSE-Ausgabepuffer höchstens 64 KiB nach Anwendungsprüfung
und maximal 10 s ohne Drain bei Backpressure. Langsame Streams werden gezielt
beendet. IPC-Antworten (kurze Requests) Gateway 128 KiB, Admin 2 MiB; lokal
weiterhin 8 MiB. Bei großen Beständen kann die Übersicht deshalb kontrolliert
503 liefern; keine Begrenzung oder Löschung fachlicher Eventdaten durch diese
Transportlimits. 429 mit Retry-After, kein automatisches Wiederholen eines POST.

Die synthetische In-Process-Prüfung mit SQLite testet 200 Gastprofile an einer
gemeinsamen IP, gestaffelte GET-/SSE-/POST-Wellen, 190 angenommene und 10
Duplikat-Wünsche, DJ-Aktion, 300 Streams, Ablehnung und Erholung. Dieselbe
Prüfung läuft dateibasiert und mit SQLite im Speicher. Die synthetische
p95-Grenze von unter 1.000 ms gilt für beide Varianten unter Linux und für
die Speichervariante unter Windows; die Windows-Dateivariante prüft weiterhin
alle fachlichen Assertions und protokolliert die hostabhängige Plattenlatenz.
Die native dateibasierte Compose-/IPC-Prüfung behält ihre zwingende
p95-Grenze von unter 1.000 ms. Ein lokaler TCP-Test prüft einen nicht lesenden
Client. Native Compose-Smoke prüft zusätzlich
mit realem IPC und separatem testinternem Gateway-Listener 400 Core-Guest-Streams
und authentifizierte DJ-Aktionen unter Last. Diese native Prüfung ist Bestandteil
der CI und muss für den jeweiligen Stand erfolgreich sein; keine Kapazitätsgarantie
für den Zielhost oder sechs
Stunden. Kein Schutzversprechen gegen volumetrische DDoS, gemeinsam genutzte
CPU/SQLite oder unbegrenzt große angesammelte Eventbestände. Der feste
Produktions-503-Gate und das harte Scanner-Gate bleiben unverändert.
