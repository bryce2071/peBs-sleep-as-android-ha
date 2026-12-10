# peBs Sleep as Android

Eine Dashboard-Karte für Home Assistant. Sie wertet alles aus, was die App **Sleep as Android** an Home Assistant
liefert: die letzte Nacht im Detail und die letzten Nächte als Diagramme.

- **Letzte Nacht**: Schlafqualität (0–100), Schlafdauer gegen dein Ziel, Zeit im Bett und Schlafeffizienz, wie lange
  das Einschlafen gedauert hat, Tiefschlaf, REM und Leichtschlaf, wie oft du aufgewacht bist, Schnarchen samt
  Anti-Schnarch-Auslösungen, Schlafzyklen, Geräusche (Reden, Husten, Lachen, Baby), Apnoe-Warnungen, Wecker mit
  Schlummern und smartem Aufwecken, Schlaflied, Hinweise der App und Fehlstarts der automatischen Erkennung.
- **Schlafverlauf der Nacht** auf einer Zeitachse: Phasen, Einschlafen, smartes Aufwecken, Wecker, Schlummern und
  Aus, Schnarchen und andere Geräusche.
- **Letzte Nächte** (Standard 10): Schnittwerte, Schlafdefizit der letzten 7 Tage, wie regelmäßig du ins Bett gehst,
  Balken mit Tiefschlaf, übrigem Schlaf und Wachzeit samt Qualität, Schnarchminuten, Schlafenszeiten und eine
  Tabelle. Ein Tipp auf einen Balken oder eine Zeile wählt die Nacht.
- Läuft das Tracking, zeigt die Karte die Nacht **live**, dazu den nächsten Wecker.
- Eine kurze Einschätzung in Sätzen mit **Kopieren, Teilen, Als Aufgabe und Claude fragen** wie in allen peBs-Karten.
- Erklärungen, wie die Karte rechnet, stehen zugeklappt in der Karte selbst.

> **Keine Medizinprodukt-Software.** Die Schlafqualität ist eine eigene Schätzung der Karte. Die Karte ersetzt
> keine ärztliche Abklärung, etwa bei häufigen Apnoe-Warnungen oder starkem Schnarchen.

*English: A Home Assistant dashboard card for the Sleep as Android app. It combines the events of the built-in
Sleep as Android integration (tracking, sleep phases, alarm, smart wake-up, sound recognition, sleep health,
lullaby) with the sleep records the app writes to a calendar (duration, deep sleep, cycles, noise, snoring) and
shows last night in detail plus the last nights as charts, including an estimated sleep quality score. German
user interface. Not a medical device.*

## Voraussetzungen

1. **Integration „Sleep as Android“** in Home Assistant (Einstellungen → Geräte & Dienste → Integration
   hinzufügen). Die Adresse, die sie anzeigt, kommt in der App unter **Einstellungen → Dienste → Automatisierung →
   Webhooks** in das Feld URL. Damit kommen Tracking, Phasen, Wecker, Geräusche usw. sofort in Home Assistant an.
2. **Empfohlen: Kalender.** Sleep as Android kann jede gespeicherte Nacht als Termin „Schlaf“ in einen Kalender
   schreiben, mit Schlafdauer, Tiefschlaf, Zyklen, Geräuschen und Schnarchen. Ist dieser Kalender in Home Assistant
   eingebunden (z. B. über die Google-Kalender-Integration), nimmt die Karte diese Werte – die App rechnet sie am
   Morgen aus der ganzen Nacht und sie sind genauer als die Live-Meldungen. Ohne Kalender rechnet die Karte mit den
   Live-Meldungen.
3. Home Assistant hebt die Ereignisse so lange auf wie den übrigen Verlauf (Recorder, Standard 10 Tage). Ältere
   Nächte zeigt die Karte nur mit den Kalenderwerten.

## Installation

1. **Einstellungen → Marketplace → Über Link hinzufügen** und
   `https://github.com/bryce2071/peBs-sleep-as-android-ha` eintragen (Typ *Dashboard*), dann
   **peBs Sleep as Android** herunterladen. Die Ressource trägt der Marketplace selbst ein.
2. Browser bzw. App einmal neu laden. Danach steht die Karte als **peBs Sleep as Android** in der Kartenauswahl.

## Beispiel

```yaml
type: custom:sleep-as-android-karte
```

Mehr braucht es nicht: Die Karte findet die Entitäten der Integration und einen Kalender mit „sleep“ oder „schlaf“
im Namen selbst. Mit allen Optionen:

```yaml
type: custom:sleep-as-android-karte
titel: Schlaf
kalender: calendar.sleep_as_android
geraet: 0123456789abcdef0123456789abcdef
naechte: 14
ziel_stunden: 8
```

## Optionen

| Option | Standard | Bedeutung |
|---|---|---|
| `titel` | `Schlaf` | Überschrift der Karte |
| `kalender` | automatisch | Kalender, in den Sleep as Android die Nächte schreibt |
| `geraet` | automatisch | Gerät der Integration „Sleep as Android“ (bei mehreren Handys); sonst das mit den neuesten Ereignissen |
| `naechte` | `10` | Nächte im Verlauf, 3 bis 60 |
| `ziel_stunden` | `7.5` | Ziel-Schlafdauer in Stunden – für Schlafqualität und Schlafdefizit |

Alles lässt sich auch im Karteneditor einstellen.

## Was woher kommt

| Wert | Quelle |
|---|---|
| Schlafdauer, Tiefschlaf, Zyklen, Geräusche, Schnarchen, Kommentar, Tags, Ort | Kalendereintrag der App, sonst aus den Live-Phasen bzw. Schnarch-Meldungen |
| Zeit im Bett, Einschlafen, Schlafeffizienz | Tracking-Start und -Stopp; Einschlafen bis zum Schlafbeginn laut App |
| Phasen im Verlauf, REM, Aufgewacht | Live-Meldungen der Schlafphasen (ohne sie die Blockgrafik der App) |
| Schnarchzeit | jede Schnarch-Meldung zählt 30 Sekunden – so rechnet auch die App |
| Anti-Schnarchen, Apnoe-Warnungen | Ereignis „Schlafgesundheit“ |
| Wecker, Schlummern, smartes Aufwecken | Ereignisse „Wecker“ und „Smartes Aufwecken“ |
| Nächster Wecker | Sensoren „Nächster Wecker“ und „Wecker-Label“ |

Eine Nacht zählt zum Datum des Morgens. Tracking-Abschnitte, die die App nicht gespeichert hat oder die kürzer als
30 Minuten sind, zählen nicht als Nacht, sondern als Fehlstart. Geräusche und Schlafgesundheit (Hunderte Meldungen je
Nacht) lädt die Karte zuerst nur für die letzten 3 Tage, ältere Nächte beim Antippen.

## Schlafqualität

Eigene Schätzung von 0 bis 100 Punkten – die App selbst liefert keinen solchen Wert:

| Teil | Punkte | Volle Punkte |
|---|---|---|
| Schlafdauer | 40 | ab deinem Ziel (`ziel_stunden`) |
| Tiefschlaf | 25 | ab 30 % |
| Durchschlafen | 20 | Schlafeffizienz (Schlafdauer ÷ Zeit im Bett) ab 95 %, keine Punkte unter 70 % |
| Schnarchen | 15 | ohne Schnarchen, keine Punkte ab der Hälfte der Schlafzeit |

Fehlt ein Wert, zählen die übrigen anteilig. Ab 80 Punkten „gut“, ab 60 „mittel“, darunter „schlecht“. Vergibst du in
der App Sterne, zeigt die Karte sie zusätzlich.

## Markieren und kopieren

Texte und Zahlen lassen sich markieren – am Handy lange antippen, am Rechner mit der Maus ziehen oder doppelt klicken
– und dann wie gewohnt kopieren. Home Assistant sperrt das im Dashboard sonst. Solange etwas markiert ist,
aktualisiert sich die Karte nicht, damit die Markierung bleibt; danach holt sie es nach. Ein Tipp auf einen Teil des
Schlafverlaufs oder auf eine Kachel mit Hinweis zeigt die Werte als Zettel; er bleibt stehen, bis du daneben tippst,
und kopiert mit „Kopieren“ alles.

## Hinweise

- Alles wird in der Karte berechnet. Die Werte verlassen Home Assistant nur, wenn du teilst oder Claude fragst.
- Die Karte lädt die Daten beim Öffnen und danach alle 30 Minuten nach; neue Ereignisse kommen live dazu. Nach dem
  Ende des Trackings schaut sie zweimal nach dem Kalendereintrag der App. Der Knopf oben rechts lädt alles neu.
- Tage und Uhrzeiten richten sich nach der Zeitzone von Home Assistant.

## Lizenz

MIT

## Haftungsausschluss

Privates Hobbyprojekt – kostenlos und ohne Gewähr. Die Nutzung erfolgt auf eigene Gefahr; prüfe Ergebnisse und
Einstellungen selbst, bevor du dich darauf verlässt.

*Private hobby project, provided free of charge and without any warranty – use at your own risk.*
