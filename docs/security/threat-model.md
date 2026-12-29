# Bedrohungsmodell / Threat Model – DJ-Wunschportal

Stand: 29.12.2026 · Öffentliche, datensparsame Version  
Geltungsbereich: Repository SingleTuber/dj-wunschportal. Dieses Dokument beschreibt Sicherheitsziele und Prüfanforderungen, keine bestätigten Schwachstellen, internen Betriebsdetails oder Freigabeentscheidungen.

## System und Datenfluss

Das Portal verwaltet Musikwünsche einer Veranstaltung. Ein Gast übermittelt Titel und Interpret und sieht nur den Status eigener Wünsche. Legitimierte DJ-Benutzer verwalten die Veranstaltungs- und Wunschliste. Der Anwendungskern verarbeitet die Anfragen und hält die für den Betrieb benötigten Daten persistent. Die öffentliche Oberfläche und der Verwaltungsbereich bilden verschiedene Vertrauenszonen. Lokale Entwicklung und ein freigegebener Betrieb sind getrennte Kontexte.

```mermaid
flowchart LR
  G["Gast"] --> GW["Gastoberfläche / Gateway"]
  D["Autorisierte DJ-Verwaltung"] --> AD["Admin-Oberfläche"]
  GW --> CO["Core / fachliche Regeln"]
  AD --> CO
  CO --> DB[("Persistenz")]
  CI["Build / Tests / Review"] -.-> CO
```

## Schützenswerte Werte

- DJ-Identität, Sitzungen und Berechtigungen.
- Gastbezogene Identität und Statusinformationen, Veranstaltungszustand und Musikwünsche.
- Datenbankintegrität, Verfügbarkeit der Annahme- und Verwaltungsvorgänge.
- Zugangsdaten, Konfiguration, Quell- und Build-Artefakte, Sicherheits- und Prüfnachweise.

## Vertrauensgrenzen

| Grenze | Sicherheitsinvariante |
|---|---|
| Unvertrauenswürdiger Gast ↔ Anwendung | Sämtliche Eingaben müssen an der zuständigen serverseitigen Grenze validiert und mengenmäßig begrenzt werden. |
| Gast ↔ DJ-Verwaltung | Nur legitimierte DJ-Akteure dürfen administrative Funktionen nutzen. Eine Benutzeroberfläche allein ist keine Autorisierungsgrenze. |
| Browser-Sitzung ↔ Datenzugriff | Ein Gast darf nur seine eigenen, der jeweiligen Veranstaltung zugeordneten Daten einsehen. |
| Webkomponenten ↔ Core | Jede sensible Operation muss unabhängig vom Frontend auf die erforderlichen Rechte, Eingaben und Veranstaltungszuordnung geprüft werden. |
| Core ↔ Persistenz | Änderungen erfolgen konsistent; konkurrierende und wiederholte Vorgänge dürfen keine unbeabsichtigten Doppelungen erzeugen. |
| Konfiguration ↔ Anwendungen | Dienste erhalten nur die benötigten Rechte und Konfigurationsdaten; Geheimnisse gehören nicht in Quellcode, Logs oder Testartefakte. |
| Repository/CI ↔ Bereitstellung | Review, Tests, Abhängigkeiten und Build-Identität müssen dem tatsächlich vorgesehenen Quellstand entsprechen. |

## Realistische Akteure

Nicht authentifizierte Besucher, legitime Gäste mit eigenen Browsern, übernommene Sitzungen, kompromittierte Komponenten, Lieferkettenrisiken sowie Ausfälle und Bedienfehler. Schutzbedarf besteht insbesondere bei vertraulichen Daten, Verwaltungsaktionen, Ereignisgrenzen, Integrität und Verfügbarkeit.

## Bedrohungsszenarien und Review-Kriterien

Die folgenden Punkte sind Prüfhypothesen, keine bestätigten Befunde.

| STRIDE | Risiko | Review-Ziel |
|---|---|---|
| S/E | Unbefugter Verwaltungszugriff | Serverseitige Authentifizierung und Autorisierung jeder privilegierten Aktion nachweisen. |
| I | Fremde Gast- oder Veranstaltungsdaten werden offengelegt | Zuordnung und Sitzungs-/Eventgrenzen korrekt prüfen, keine fremden Informationen in Antworten. |
| T | Manipulation, fehlerhafte Texte oder widersprüchliche Zustandsänderung | Typ-, Längen- und Werteprüfung, sichere Ausgabe/Queries, konsistente Transaktionen. |
| D | Übermäßige Anzahl an Anfragen oder Verbindungen | Angemessene Größen-, Mengen- und Zeitgrenzen; Verwaltung und Wiederanlauf berücksichtigen. |
| R/T | Wiederholung, veraltete Ansicht oder unklarer Mutationserfolg | Konflikte und unbestätigte Änderungen klar anzeigen; keine Doppelzählung. |
| I/R | Unnötige Daten in Fehlern, Logs oder Backups | Datenminimierung, keine Zugangsdaten oder Gastgeheimnisse in protokollierten Inhalten. |
| T/E | Manipulierte oder unzureichend geprüfte Software | Genaue Bindung an Commit und Build, unabhängig überprüfte Abhängigkeiten und freigegebene Änderung. |

## Anforderungen an Code- und Security-Reviews

- Betroffene Vertrauensgrenzen anhand des tatsächlich geprüften Codes identifizieren. Neue Routen, UI-Änderungen und Änderungen am Core anhand ihrer serverseitigen Auswirkungen beurteilen.
- Autorisierungs-, Datenisolation-, Zustands-, Validierungs-, Verfügbarkeits- und Fehlerpfade durch geeignete isolierte Positiv-/Negativtests absichern.
- Eindeutigkeit der Veranstaltung, Zuordnung der eigenen Wünsche und datensparsame Verarbeitung als harte Invarianten behandeln.
- Relevante Sicherheitsannahmen und konkrete Nachweise mit dem geprüften Commit verknüpfen. Hypothesen und bestätigte Befunde trennen.
- Keine realen Gastdaten, produktiven Zugangsdaten oder vertraulichen Betriebsinformationen in Testartefakte, öffentliche Reviews oder Issues aufnehmen. Schwachstellendetails vertraulich melden.
- Eine Code- oder Security-Review-Empfehlung ersetzt keine separate Betriebsfreigabe. Kein Deployment, keine kostenpflichtigen Maßnahmen und keine Aufhebung etablierter Prüfgrenzen aus diesem Dokument ableiten.

## Pflege

Das Bedrohungsmodell bei wesentlichen Änderungen an Rollen, Datenflüssen, Persistenz, Status-/Eventlogik, Abhängigkeiten oder Bereitstellungsarchitektur aktualisieren. Private betriebliche Bedrohungsmodelle und Restrisikobewertungen bleiben von dieser öffentlichen Übersicht getrennt.
