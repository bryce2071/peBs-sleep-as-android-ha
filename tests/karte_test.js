/*
 * Tests für peBs Sleep as Android – ohne Browser: node tests/karte_test.js
 * Alle Daten sind erfunden (keine echten Schlafdaten).
 */
const assert = require("assert");
const S = require("../sleep-as-android-karte.js");

const TZ = "Europe/Berlin";
let ok = 0;
function test(name, f) {
  try {
    f();
    ok += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}\n${e.stack}`);
    process.exitCode = 1;
  }
}
const ms = (iso) => Date.parse(iso);
const nah = (a, b, d = 0.6) => assert.ok(Math.abs(a - b) <= d, `${a} ≠ ${b}`);

// ---------- Beispieldaten ----------

const EIDS = {
  tracking: "event.saa_tracking", phase: "event.saa_phase", wecker: "event.saa_wecker", smart: "event.saa_smart",
  geraeusch: "event.saa_geraeusch", gesundheit: "event.saa_gesundheit", schlaflied: "event.saa_lied", hinweis: "event.saa_hinweis",
};
const EID_ROLLE = Object.fromEntries(Object.entries(EIDS).map(([r, e]) => [e, r]));
const verlauf = {};
function ev(rolle, iso, typ) {
  const t = ms(iso);
  const eid = EIDS[rolle];
  (verlauf[eid] || (verlauf[eid] = [])).push({ s: new Date(t).toISOString(), a: { event_type: typ, event_types: [] }, lu: t / 1000 });
}

// Nacht A (4./5.3.2025): Fehlstart, Tracking 22:40, laut App Schlaf 23:05–06:35, Wecker mit Schlummern
ev("tracking", "2025-03-04T21:30:00+01:00", "started");
ev("tracking", "2025-03-04T21:40:00+01:00", "stopped");
ev("tracking", "2025-03-04T22:40:00+01:00", "started");
ev("hinweis", "2025-03-04T22:15:00+01:00", "time_to_bed_alarm_alert");
ev("schlaflied", "2025-03-04T22:41:00+01:00", "start");
ev("schlaflied", "2025-03-04T23:01:00+01:00", "stop");
for (const [z, typ] of [["22:52", "light_sleep"], ["23:20", "deep_sleep"], ["00:10", "light_sleep"], ["00:40", "rem"], ["01:00", "deep_sleep"],
  ["02:00", "awake"], ["02:04", "not_awake"], ["02:05:30", "awake"], ["02:10", "light_sleep"], ["03:00", "deep_sleep"], ["04:00", "awake"],
  ["04:06", "light_sleep"], ["05:00", "rem"], ["05:40", "light_sleep"], ["06:00", "rem"], ["06:30", "awake"]]) {
  const tag = z < "12" ? "2025-03-05" : "2025-03-04";
  ev("phase", `${tag}T${z.length === 5 ? `${z}:00` : z}+01:00`, typ);
}
for (let i = 0; i < 90; i += 1) ev("geraeusch", new Date(ms("2025-03-05T01:00:00+01:00") + i * 30e3).toISOString(), "snore");
for (let i = 0; i < 10; i += 1) ev("gesundheit", new Date(ms("2025-03-05T01:00:20+01:00") + i * 60e3).toISOString(), "antisnoring");
ev("gesundheit", "2025-03-05T03:30:00+01:00", "apnea_alarm");
ev("geraeusch", "2025-03-05T00:20:00+01:00", "talk");
ev("geraeusch", "2025-03-05T00:21:00+01:00", "talk");
ev("geraeusch", "2025-03-05T04:02:00+01:00", "cough");
ev("smart", "2025-03-05T05:35:00+01:00", "before_smart_period");
ev("smart", "2025-03-05T06:20:00+01:00", "smart_period");
ev("wecker", "2025-03-05T06:20:00+01:00", "rescheduled");
ev("wecker", "2025-03-05T06:20:05+01:00", "alert_start");
ev("wecker", "2025-03-05T06:25:00+01:00", "snooze_clicked");
ev("wecker", "2025-03-05T06:34:00+01:00", "alert_start");
ev("wecker", "2025-03-05T06:35:10+01:00", "alert_dismiss");
ev("tracking", "2025-03-05T06:35:20+01:00", "stopped");
// Neustart von Home Assistant: derselbe Zustand noch einmal
verlauf[EIDS.tracking].push({ ...verlauf[EIDS.tracking][verlauf[EIDS.tracking].length - 1], lu: ms("2025-03-05T09:00:00+01:00") / 1000 });

// Nacht B (5./6.3.): nur Tracking und Live-Phasen, kein Kalendereintrag
ev("tracking", "2025-03-05T23:30:00+01:00", "started");
ev("phase", "2025-03-05T23:45:00+01:00", "light_sleep");
ev("phase", "2025-03-06T00:30:00+01:00", "deep_sleep");
ev("phase", "2025-03-06T02:00:00+01:00", "rem");
ev("phase", "2025-03-06T03:00:00+01:00", "light_sleep");
ev("tracking", "2025-03-06T06:10:00+01:00", "stopped");

// Nacht C (6./7.3.): läuft noch
ev("tracking", "2025-03-06T23:00:00+01:00", "started");
ev("phase", "2025-03-06T23:20:00+01:00", "deep_sleep");
ev("geraeusch", "2025-03-07T00:30:00+01:00", "snore");

const KALENDER = [
  { start: { dateTime: "2025-03-04T23:05:00+01:00" }, end: { dateTime: "2025-03-05T06:35:00+01:00" }, summary: "Schlaf", uid: "a",
    description: "Ort:\t<b>Home</b>\nSchlafdauer:\t<b>7:05</b>\nTiefschlaf:\t<b>28%</b>\nZyklen:\t<b>4</b>\nGeräusche:\t<b>3%</b>\nSchnarchen:\t<b>0:45</b>\nKommentieren::\t<b>Test-Nacht #home #auto</b>\n\n▂▂▁▁▂▅▂▁▁▂▇▂▂▅▂▂▁▂▅▂▂▂▂▂" },
  // ältere Nacht, für die es keine Ereignisse mehr gibt
  { start: { dateTime: "2025-02-26T00:10:00+01:00" }, end: { dateTime: "2025-02-26T06:40:00+01:00" }, summary: "Schlaf", uid: "b",
    description: "Schlafdauer:\t<b>6:05</b>\nTiefschlaf:\t<b>20%</b>\nZyklen:\t<b>3</b>\nGeräusche:\t<b>1%</b>\n\n▂▁▁▂▇▇▂▁▂▅▂▂▇▂" },
];

function speicher(jetzt) {
  const d = S.saaSpeicher(`test|${jetzt}`);
  const ereignisse = S.saaEreignisseAusVerlauf(verlauf, EID_ROLLE);
  for (const r of Object.keys(ereignisse)) ereignisse[r] = ereignisse[r].filter((e) => e.t <= jetzt);
  d.ereignisse = ereignisse;
  d.kalender = KALENDER.map(S.saaKalenderLesen).filter((k) => k.ende <= jetzt);
  d.kleinVon = ms("2025-03-01T00:00:00+01:00");
  d.grossFenster = [[ms("2025-03-01T00:00:00+01:00"), jetzt]];
  d.bis = jetzt;
  d.geladen = jetzt;
  return d;
}
const CFG = { naechte: 10, ziel_stunden: 7.5 };

console.log("peBs Sleep as Android – Tests");

test("Kalendereintrag (deutsch) lesen", () => {
  const k = S.saaKalenderLesen(KALENDER[0]);
  assert.strictEqual(k.dauer, 425);
  assert.strictEqual(k.tief, 28);
  assert.strictEqual(k.zyklen, 4);
  assert.strictEqual(k.geraeusche, 3);
  assert.strictEqual(k.schnarchen, 45);
  assert.strictEqual(k.ort, "Home");
  assert.deepStrictEqual(k.tags, ["#home", "#auto"]);
  assert.strictEqual(k.notiz, "Test-Nacht");
  assert.strictEqual(k.graph.length, 24);
});

test("Kalendereintrag (englisch, mit Bewertung) lesen", () => {
  const k = S.saaKalenderLesen({ start: { dateTime: "2025-01-01T23:00:00Z" }, end: { dateTime: "2025-01-02T06:00:00Z" },
    description: "Sleep duration: 6:30<br>Deep sleep: 25%<br>Cycles: 4<br>Noise: 1%<br>Snoring: 0:10<br>Rating: ★★★★<br>Mood: good" });
  assert.strictEqual(k.dauer, 390);
  assert.strictEqual(k.tief, 25);
  assert.strictEqual(k.schnarchen, 10);
  assert.strictEqual(k.bewertung, 4);
  assert.deepStrictEqual(k.weitere, [{ name: "Mood", wert: "good" }]);
});

test("Ohne Zeile Schnarchen, aber mit Geräuschen: 0 Minuten Schnarchen", () => {
  assert.strictEqual(S.saaKalenderLesen(KALENDER[1]).schnarchen, 0);
});

test("Ungültige Kalendereinträge werden übergangen", () => {
  assert.strictEqual(S.saaKalenderLesen({ start: { dateTime: "x" }, end: { dateTime: "y" } }), null);
  assert.strictEqual(S.saaKalenderLesen(null), null);
});

test("Verlauf: Neustart-Doppel zählen nicht", () => {
  const e = S.saaEreignisseAusVerlauf(verlauf, EID_ROLLE);
  const stopps = e.tracking.filter((x) => x.typ === "stopped" && x.t === ms("2025-03-05T06:35:20+01:00"));
  assert.strictEqual(stopps.length, 1);
});

test("Tracking-Abschnitte", () => {
  const e = S.saaEreignisseAusVerlauf(verlauf, EID_ROLLE);
  const s = S.saaSitzungen(e.tracking);
  assert.strictEqual(s.length, 4);
  assert.strictEqual(s[0].ende - s[0].start, 10 * 6e4);
  assert.strictEqual(s[3].live, true);
});

test("Wachphasen: kurze Unterbrechungen zusammengefasst, Aufwachen am Morgen zählt nicht", () => {
  const e = S.saaEreignisseAusVerlauf(verlauf, EID_ROLLE);
  const seg = S.saaSegmente(e.phase, ms("2025-03-04T22:40:00+01:00"), ms("2025-03-05T06:35:20+01:00"));
  const w = S.saaWachPhasen(seg, ms("2025-03-05T06:35:20+01:00"));
  assert.strictEqual(w.length, 2);
  assert.strictEqual(w[0].von, ms("2025-03-05T02:00:00+01:00"));
  assert.strictEqual(w[0].bis, ms("2025-03-05T02:10:00+01:00"));
});

const JETZT = ms("2025-03-06T18:00:00+01:00");
const A = S.saaAnalyse(speicher(JETZT), TZ, JETZT, CFG);
const nA = A.proKey.get("2025-03-05");
const nB = A.proKey.get("2025-03-06");
const nD = A.proKey.get("2025-02-26");

test("Nächte gefunden und dem Morgen zugeordnet", () => {
  assert.ok(nA && nB && nD);
  assert.strictEqual(A.keys.length, 10);
  assert.strictEqual(A.keys[A.keys.length - 1], "2025-03-06");
  assert.ok(!A.live);
});

test("Nacht mit Kalender: Werte der App, Zeit im Bett aus dem Tracking", () => {
  assert.strictEqual(nA.quelle, "kalender");
  assert.strictEqual(nA.dauer, 425);
  assert.strictEqual(nA.tief, 28);
  assert.strictEqual(nA.bettStart, ms("2025-03-04T22:40:00+01:00"));
  assert.strictEqual(nA.bettEnde, ms("2025-03-05T06:35:20+01:00"));
  assert.strictEqual(Math.round(nA.einschlafen), 25);
  nah(nA.effizienz, 425 / ((nA.bettEnde - nA.bettStart) / 6e4) * 100, 0.01);
  assert.strictEqual(nA.fehlstarts, 1);
});

test("Nacht mit Kalender: Aufwachen, Schnarchen, Geräusche, Gesundheit", () => {
  assert.strictEqual(nA.aufwachen, 2);
  assert.strictEqual(nA.aufwachenQuelle, "live");
  assert.strictEqual(nA.schnarchen, 45);
  assert.strictEqual(nA.schnarchenLive, 45); // 90 Meldungen × 30 s
  assert.strictEqual(nA.schnarchEpisoden.length, 1);
  assert.strictEqual(nA.antiSchnarchen.length, 10);
  assert.strictEqual(nA.apnoe.length, 1);
  assert.strictEqual(nA.geraeuschZahl.talk, 2);
  assert.strictEqual(nA.geraeuschZahl.cough, 1);
});

test("Wecker, smartes Aufwecken, Schlaflied, Hinweis", () => {
  assert.strictEqual(nA.wecker.klingeln.length, 2);
  assert.strictEqual(nA.wecker.erst, ms("2025-03-05T06:20:05+01:00"));
  assert.strictEqual(nA.wecker.schlummern.length, 1);
  assert.strictEqual(nA.wecker.aus, ms("2025-03-05T06:35:10+01:00"));
  assert.strictEqual(nA.smart.ab, ms("2025-03-05T06:20:00+01:00"));
  assert.strictEqual(nA.schlaflied.stopp - nA.schlaflied.start, 20 * 6e4);
  assert.strictEqual(nA.hinweise.length, 1);
});

test("Schlafqualität", () => {
  const q = nA.qualitaet;
  const imBett = (nA.bettEnde - nA.bettStart) / 6e4;
  const erwartet = 40 * (425 / 450) + 25 * (28 / 30) + 20 * ((425 / imBett * 100 - 70) / 25) + 15 * (1 - (45 / 425 * 100) / 50);
  assert.strictEqual(q.punkte, Math.round(erwartet));
  assert.strictEqual(q.stufe, "gut");
  assert.ok(q.vollstaendig);
});

test("Nacht ohne Kalender: Dauer und Tiefschlaf aus den Live-Phasen", () => {
  assert.strictEqual(nB.quelle, "live");
  assert.strictEqual(nB.schlafStart, ms("2025-03-05T23:45:00+01:00"));
  assert.strictEqual(nB.dauer, 385); // 23:45 bis 06:10
  nah(nB.tief, 90 / 385 * 100, 0.01);
  assert.strictEqual(nB.aufwachen, 0);
});

test("Ältere Nacht nur aus dem Kalender: Aufwachen aus der Blockgrafik", () => {
  assert.strictEqual(nD.quelle, "kalender");
  assert.strictEqual(nD.aufwachenQuelle, "grafik");
  assert.strictEqual(nD.aufwachen, 2); // ▇▇ zählt einmal, dazu ein zweites ▇
  assert.strictEqual(nD.wecker, null);
});

test("Schnitt und Schlafdefizit", () => {
  const s = A.schnitt;
  assert.strictEqual(s.naechte, 3); // 26.2. liegt noch in den 10 Tagen
  nah(s.dauer, (425 + 385 + 365) / 3, 0.01);
  // Schlafdefizit nur aus den letzten 7 Tagen (28.2. bis 6.3.)
  assert.strictEqual(s.defizitNaechte, 2);
  assert.strictEqual(s.defizit, (450 - 425) + (450 - 385));
});

test("Laufende Nacht", () => {
  const jetzt = ms("2025-03-07T02:00:00+01:00");
  const a = S.saaAnalyse(speicher(jetzt), TZ, jetzt, CFG);
  assert.ok(a.live);
  assert.strictEqual(a.live.key, "2025-03-07");
  assert.strictEqual(a.live.bettEnde, jetzt);
  assert.strictEqual(a.live.dauer, 160);
  assert.ok(a.keys.includes("2025-03-07"));
});

test("Live-Ereignis aus dem Zustand: nur einmal", () => {
  const jetzt = ms("2025-03-07T02:00:00+01:00");
  const d = speicher(jetzt);
  const st = { state: "2025-03-07T01:00:00.000+00:00", attributes: { event_type: "snore" } };
  assert.strictEqual(S.saaLiveEreignis(d, "geraeusch", st), true);
  assert.strictEqual(S.saaLiveEreignis(d, "geraeusch", st), false);
  assert.strictEqual(S.saaLiveEreignis(d, "geraeusch", { state: "unknown", attributes: {} }), false);
});

test("Entitäten über die Integration finden, Kalender automatisch", () => {
  const hass = {
    states: { "event.a": { state: "2025-03-05T05:00:00Z", attributes: {} }, "event.b": { state: "2025-03-05T05:00:00Z", attributes: {} },
      "sensor.c": { state: "x", attributes: {} }, "calendar.mein_sleep": { state: "off", attributes: { friendly_name: "Sleep as Android" } },
      "calendar.familie": { state: "off", attributes: {} } },
    entities: { "event.a": { entity_id: "event.a", platform: "sleep_as_android", translation_key: "sleep_tracking", device_id: "g1" },
      "event.b": { entity_id: "event.b", platform: "sleep_as_android", translation_key: "alarm_clock", device_id: "g1" },
      "sensor.c": { entity_id: "sensor.c", platform: "sleep_as_android", translation_key: "next_alarm", device_id: "g1" } },
    devices: { g1: { name: "Pixel" } },
  };
  const e = S.saaEntitaeten(hass, {});
  assert.strictEqual(e.gewaehlt.rollen.tracking, "event.a");
  assert.strictEqual(e.gewaehlt.rollen.wecker, "event.b");
  assert.strictEqual(e.gewaehlt.rollen.naechster, "sensor.c");
  assert.strictEqual(e.geraete[0].name, "Pixel");
  assert.strictEqual(S.saaKalenderFinden(hass, {}), "calendar.mein_sleep");
  assert.strictEqual(S.saaKalenderFinden(hass, { kalender: "calendar.gibt_es_nicht" }), null);
});

test("Entitäten ohne Register über die Ereignistypen", () => {
  const hass = { states: { "event.x": { state: "2025-03-05T05:00:00Z", attributes: { event_types: ["paused", "resumed", "started", "stopped"] } },
    "event.y": { state: "unknown", attributes: { event_types: ["snore", "talk"] } } } };
  const e = S.saaEntitaeten(hass, {});
  assert.strictEqual(e.gewaehlt.rollen.tracking, "event.x");
  assert.strictEqual(e.gewaehlt.rollen.geraeusch, "event.y");
});

function html(jetzt, gewaehlt) {
  const hass = { states: { "calendar.saa": { state: "off", attributes: { friendly_name: "Sleep as Android" } } }, services: {}, config: { time_zone: TZ } };
  const ctx = { cfg: { titel: "Schlaf", ...CFG }, hass, d: speicher(jetzt), ents: { id: "g", rollen: EIDS }, kalender: "calendar.saa", tz: TZ,
    jetzt, gewaehlt, offen: new Set(), breite: 380 };
  return S.saaHtml({ _hass: hass }, ctx);
}

test("Karte als HTML: ohne kaputte Werte, alle Bereiche", () => {
  for (const [jetzt, gew] of [[JETZT, null], [JETZT, "2025-03-05"], [JETZT, "2025-02-26"], [ms("2025-03-07T02:00:00+01:00"), null]]) {
    const r = html(jetzt, gew);
    assert.ok(!/NaN|undefined|Infinity|\bnull\b/.test(r.html), r.html.match(/.{0,80}(NaN|undefined|Infinity|\bnull\b).{0,40}/));
    assert.ok(r.html.includes("Letzte 10 Nächte"));
    assert.ok(r.html.includes("So liest die Karte die Daten"));
  }
  const r = html(JETZT, "2025-03-05");
  assert.ok(r.html.includes("Nacht auf Mittwoch 5.3."));
  assert.ok(r.html.includes("Apnoe-Warnungen"));
  assert.ok(r.html.includes('data-nacht="2025-03-05"'));
  assert.ok(html(ms("2025-03-07T02:00:00+01:00"), null).html.includes("Tracking läuft seit 23:00"));
});

test("Diagramme passen sich der Breite an", () => {
  const svg = S.saaNaechteSvg(A, "2025-03-05", TZ, 380);
  assert.ok(svg.startsWith('<svg viewBox="0 0 380 '));
  assert.ok(S.saaHypnoSvg(nA, TZ, JETZT, 500).startsWith('<svg viewBox="0 0 500 '));
});

(async () => {
  try {
    const d = S.saaSpeicher("kalender-test");
    const hass = {
      states: { "calendar.x": { state: "off", attributes: {} } }, callWS: async () => ({}),
      callApi: async () => [KALENDER[0], { start: { dateTime: "2025-03-05T10:00:00+01:00" }, end: { dateTime: "2025-03-05T11:00:00+01:00" }, summary: "Zahnarzt", description: "Termin" }],
    };
    await S.saaVollLaden(d, hass, {}, "calendar.x", 10, JETZT);
    assert.strictEqual(d.kalender.length, 1, "fremde Termine im Kalender zählen nicht");
    hass.callApi = async () => {
      throw new Error("Kalender weg");
    };
    await S.saaNeuesLaden(d, hass, {}, "calendar.x", JETZT + 6e4);
    assert.strictEqual(d.kalender.length, 1, "bei einem Fehler bleibt der alte Stand");
    assert.ok(d.kalenderFehler.includes("Kalender weg"));
    ok += 1;
    console.log("  ✓ Kalender laden: fremde Termine weg, Fehler halten nicht auf");
  } catch (e) {
    console.error(`  ✗ Kalender laden\n${e.stack}`);
    process.exitCode = 1;
  }
  console.log(`${ok} Tests bestanden${process.exitCode ? " – es gibt Fehler" : ""}`);
})();
