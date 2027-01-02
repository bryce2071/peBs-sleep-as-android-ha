/*
 * peBs Sleep as Android – Schlafkarte für Home Assistant
 *
 * Wertet alles aus, was Sleep as Android an Home Assistant liefert:
 *  - die Ereignisse der Integration „Sleep as Android“ (Webhook): Schlaf-Tracking, Schlafphasen, Wecker, smartes
 *    Aufwecken, Geräuscherkennung, Schlafgesundheit, Schlaflied, Hinweise sowie „Nächster Wecker“ und „Wecker-Label“.
 *    Sie kommen aus dem Verlauf (Recorder, Standard 10 Tage) und laufen live weiter, solange die Karte offen ist.
 *  - die Nächte, die die App in einen Kalender schreibt (Einstellungen → Dienste → Kalender, in Home Assistant z. B. über
 *    die Google-Kalender-Integration): Schlafdauer, Tiefschlaf, Zyklen, Geräusche, Schnarchen, Kommentar, Ort und die
 *    kleine Verlaufsgrafik – so weit zurück, wie der Kalender reicht.
 *
 *   type: custom:sleep-as-android-karte
 *   titel: Schlaf                          Überschrift
 *   kalender: calendar.sleep_as_android    Kalender mit den Nächten der App (leer = automatisch suchen)
 *   geraet: <Geräte-ID>                    Gerät der Integration (leer = das mit den neuesten Ereignissen)
 *   naechte: 10                            Nächte im Verlauf (3 bis 60)
 *   ziel_stunden: 7.5                      Ziel-Schlafdauer für Schlafqualität und Schlafdefizit
 *
 * Alles wird in der Karte berechnet; die Werte verlassen Home Assistant nur, wenn du sie teilst oder Claude fragst.
 */
const SAA_VERSION = "1.4.1";
const SAA_HERKUNFT = "peBs Sleep as Android";

const SAA_MIN = 6e4;
const SAA_STD = 36e5;
const SAA_TAG = 864e5;
const SAA_STANDARD = { titel: "Schlaf", naechte: 10, ziel_stunden: 7.5 };
const SAA_GROSS_TAGE = 3; // Geräusche und Schlafgesundheit (Hunderte Meldungen je Nacht) zuerst nur für die letzten Nächte
const SAA_FEHLSTART_MIN = 30; // kürzere Tracking-Abschnitte zählen nicht als Nacht
const SAA_SCHNARCH_SEK = 30; // eine Schnarch-Meldung steht für 30 Sekunden (so rechnet auch die App)

// Übersetzungsschlüssel der Integration → Rolle in der Karte
const SAA_ROLLEN = {
  sleep_tracking: "tracking", sleep_phase: "phase", alarm_clock: "wecker", smart_wakeup: "smart",
  sound_event: "geraeusch", sleep_health: "gesundheit", lullaby: "schlaflied", user_notification: "hinweis",
  jet_lag_prevention: "jetlag", next_alarm: "naechster", alarm_label: "label",
};
// Ersatz: Erkennung über die Ereignistypen, falls ein Übersetzungsschlüssel fehlt
const SAA_SIGNATUR = [["tracking", "stopped"], ["phase", "deep_sleep"], ["wecker", "alert_dismiss"], ["smart", "smart_period"],
  ["geraeusch", "snore"], ["gesundheit", "apnea_alarm"], ["schlaflied", "volume_down"], ["hinweis", "time_to_bed_alarm_alert"],
  ["jetlag", "jet_lag_start"]];
const SAA_EREIGNIS_ROLLEN = ["tracking", "phase", "wecker", "smart", "geraeusch", "gesundheit", "schlaflied", "hinweis", "jetlag"];
const SAA_GROSS = ["geraeusch", "gesundheit"];

const SAA_PHASE = { awake: "wach", not_awake: "leicht", light_sleep: "leicht", deep_sleep: "tief", rem: "rem" };
const SAA_PHASEN = {
  wach: { name: "Wach", farbe: "#ff9800", stufe: 3 },
  rem: { name: "REM", farbe: "#ab47bc", stufe: 2 },
  leicht: { name: "Leichtschlaf", farbe: "#64b5f6", stufe: 1 },
  tief: { name: "Tiefschlaf", farbe: "#3949ab", stufe: 0 },
};
const SAA_GERAEUSCHE = {
  snore: { name: "Schnarchen", farbe: "#e53935" }, talk: { name: "Reden", farbe: "#26a69a" },
  cough: { name: "Husten", farbe: "#8d6e63" }, laugh: { name: "Lachen", farbe: "#fbc02d" }, baby: { name: "Baby", farbe: "#ec407a" },
};
const SAA_WT = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const SAA_WT_LANG = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];

// ----- Hilfsfunktionen --------------------------------------------------------------------------------------------

function saaEsc(s) {
  return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function saaZahl(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = parseFloat(String(v === null || v === undefined ? "" : v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function saaFmt(v, n = 0) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  return v.toLocaleString("de-DE", { minimumFractionDigits: n, maximumFractionDigits: n });
}

function saaTz(hass) {
  const tz = hass && hass.config && hass.config.time_zone;
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat("de-DE", { timeZone: tz });
    return tz;
  } catch (e) {
    return undefined;
  }
}

const saaFormate = new Map();
function saaTeile(ms, tz) {
  const k = tz || "";
  let f = saaFormate.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" });
    saaFormate.set(k, f);
  }
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  const h = +p.hour === 24 ? 0 : +p.hour;
  return { j: +p.year, m: +p.month, t: +p.day, h, min: +p.minute,
    wt: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday), key: `${p.year}-${p.month}-${p.day}` };
}

function saaUhr(ms, tz) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "–";
  const p = saaTeile(ms, tz);
  return `${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")}`;
}

function saaKeyTeile(key) {
  const [j, m, t] = String(key).split("-").map(Number);
  return { j, m, t, wt: new Date(Date.UTC(j, m - 1, t)).getUTCDay() };
}

function saaKeyPlus(key, n) {
  const p = saaKeyTeile(key);
  return new Date(Date.UTC(p.j, p.m - 1, p.t + n)).toISOString().slice(0, 10);
}

function saaTagText(key, lang = false) {
  const p = saaKeyTeile(key);
  return `${(lang ? SAA_WT_LANG : SAA_WT)[p.wt]} ${p.t}.${p.m}.`;
}

// Nacht = Datum des Morgens: Schlafbeginn plus 9 Stunden (21 Uhr → nächster Tag, 3 Uhr → derselbe Tag)
function saaNachtKey(ms, tz) {
  return saaTeile(ms + 9 * SAA_STD, tz).key;
}

function saaDauer(min, kurz = false) {
  if (min === null || min === undefined || !Number.isFinite(min)) return "–";
  const m = Math.round(min);
  if (kurz && Math.abs(m) < 60) return `${m} min`;
  const vz = m < 0 ? "−" : "";
  const a = Math.abs(m);
  return `${vz}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")} h`;
}

function saaProzent(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "–" : `${saaFmt(v)} %`;
}

// Uhrzeit als Minuten ab 12 Uhr mittags (18 Uhr = 360, Mitternacht = 720, 6 Uhr = 1080) – für Schnitt und Streuung
function saaAbMittag(ms, tz) {
  const p = saaTeile(ms, tz);
  return ((p.h + 12) % 24) * 60 + p.min;
}

function saaUhrAbMittag(min) {
  if (min === null || min === undefined || !Number.isFinite(min)) return "–";
  const m = Math.round(min) % 1440;
  const h = (Math.floor(m / 60) + 12) % 24;
  return `${String(h).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function saaSchnitt(werte) {
  const w = werte.filter((x) => x !== null && x !== undefined && Number.isFinite(x));
  return w.length ? w.reduce((s, x) => s + x, 0) / w.length : null;
}

function saaStreuung(werte) {
  const w = werte.filter((x) => x !== null && x !== undefined && Number.isFinite(x));
  if (w.length < 2) return null;
  const m = w.reduce((s, x) => s + x, 0) / w.length;
  return Math.sqrt(w.reduce((s, x) => s + (x - m) * (x - m), 0) / w.length);
}

// ----- Entitäten finden -------------------------------------------------------------------------------------------

function saaRolleAusTypen(st) {
  const typen = st && st.attributes && st.attributes.event_types;
  if (!Array.isArray(typen)) return null;
  const s = SAA_SIGNATUR.find(([, t]) => typen.includes(t));
  return s ? s[0] : null;
}

function saaNeuestes(states, g) {
  let t = 0;
  for (const eid of Object.values(g.rollen)) {
    const st = states[eid];
    if (!st || !eid.startsWith("event.")) continue;
    const x = Date.parse(st.state);
    if (Number.isFinite(x) && x > t) t = x;
  }
  return t;
}

// Alle Geräte der Integration „Sleep as Android“ mit ihren Entitäten; gewählt wird das eingestellte Gerät oder das
// mit den neuesten Ereignissen.
function saaEntitaeten(hass, cfg) {
  const reg = (hass && hass.entities) || {};
  const states = (hass && hass.states) || {};
  const geraete = new Map();
  for (const e of Object.values(reg)) {
    if (!e || e.platform !== "sleep_as_android" || !states[e.entity_id]) continue;
    const id = e.device_id || "ohne";
    if (!geraete.has(id)) geraete.set(id, { id, rollen: {} });
    const rolle = SAA_ROLLEN[e.translation_key] || saaRolleAusTypen(states[e.entity_id]);
    if (rolle && !geraete.get(id).rollen[rolle]) geraete.get(id).rollen[rolle] = e.entity_id;
  }
  if (!geraete.size) {
    // ohne Entitätsregister (z. B. sehr alte Version): über die Ereignistypen der event-Entitäten
    const g = { id: "ohne", rollen: {} };
    for (const [eid, st] of Object.entries(states)) {
      if (!eid.startsWith("event.")) continue;
      const r = saaRolleAusTypen(st);
      if (r && !g.rollen[r]) g.rollen[r] = eid;
    }
    if (Object.keys(g.rollen).length) geraete.set("ohne", g);
  }
  const liste = [...geraete.values()].filter((g) => g.rollen.tracking || g.rollen.phase || g.rollen.wecker);
  let wahl = cfg && cfg.geraet ? liste.find((g) => g.id === cfg.geraet) || null : null;
  if (!wahl && liste.length) wahl = liste.map((g) => ({ g, t: saaNeuestes(states, g) })).sort((a, b) => b.t - a.t)[0].g;
  const name = (g) => {
    const d = hass && hass.devices && hass.devices[g.id];
    return (d && (d.name_by_user || d.name)) || "Sleep as Android";
  };
  return { gewaehlt: wahl, geraete: liste.map((g) => ({ id: g.id, name: name(g) })) };
}

function saaKalenderFinden(hass, cfg) {
  const states = (hass && hass.states) || {};
  if (cfg && cfg.kalender) return states[cfg.kalender] ? cfg.kalender : null;
  const ids = Object.keys(states).filter((e) => e.startsWith("calendar."));
  const name = (e) => String((states[e].attributes && states[e].attributes.friendly_name) || "");
  return ids.find((e) => /sleep/i.test(e) || /sleep/i.test(name(e)))
    || ids.find((e) => /schlaf/i.test(e) || /schlaf/i.test(name(e))) || null;
}

// ----- Kalendereinträge der App lesen -----------------------------------------------------------------------------

const SAA_KAL_FELDER = [
  [/^(schlafdauer|sleep duration|sleep length|duration|dauer)$/, "dauer", "zeit"],
  [/^(tiefschlaf|deep sleep|deep)$/, "tief", "zahl"],
  [/^(zyklen|cycles)$/, "zyklen", "zahl"],
  [/^(geräusche|geraeusche|noise|noise level)$/, "geraeusche", "zahl"],
  [/^(schnarchen|snoring)$/, "schnarchen", "zeit"],
  [/^(kommentieren|kommentar|kommentare|comment|comments)$/, "kommentar", "text"],
  [/^(ort|location|geo)$/, "ort", "text"],
  [/^(bewertung|rating)$/, "bewertung", "bewertung"],
];
const SAA_BLOECKE = /^[▁▂▃▄▅▆▇█░ ]+$/;

function saaZeitText(s) {
  const t = String(s);
  const m = t.match(/(\d+)\s*[:h]\s*(\d{1,2})/);
  if (m) return +m[1] * 60 + +m[2];
  const h = t.match(/^(\d+(?:[.,]\d+)?)\s*h$/i);
  if (h) return saaZahl(h[1]) * 60;
  return saaZahl(t); // „45 min“ → 45
}

// Ein Kalendereintrag der App → { start, ende, dauer (min), tief (%), zyklen, geraeusche (%), schnarchen (min), … }
function saaKalenderLesen(ev) {
  if (!ev) return null;
  const ms = (x) => (x ? Date.parse(x.dateTime || x.date || x) : NaN);
  const start = ms(ev.start);
  const ende = ms(ev.end);
  if (!Number.isFinite(start) || !Number.isFinite(ende) || ende <= start) return null;
  const r = { uid: ev.uid || String(start), start, ende, titel: ev.summary || "", weitere: [], graph: "" };
  const text = String(ev.description || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  for (const zeile of text.split(/\r?\n/)) {
    const z = zeile.trim();
    if (!z) continue;
    if (SAA_BLOECKE.test(z) && /[▁▂▃▄▅▆▇█]/.test(z)) {
      r.graph = z.replace(/ /g, "");
      continue;
    }
    const m = z.match(/^([^:\t]+?)\s*:+\s*(.*)$/);
    if (!m) continue;
    const name = m[1].trim();
    const wert = m[2].trim();
    if (!wert) continue;
    const feld = SAA_KAL_FELDER.find(([re]) => re.test(name.toLowerCase()));
    if (!feld) {
      r.weitere.push({ name, wert });
      continue;
    }
    const [, key, art] = feld;
    if (art === "zeit") r[key] = saaZeitText(wert);
    else if (art === "zahl") r[key] = saaZahl(wert);
    else if (art === "bewertung") r[key] = (wert.match(/★/g) || []).length || saaZahl(wert);
    else r[key] = wert;
  }
  if (r.kommentar) {
    r.tags = r.kommentar.match(/#[\wäöüßÄÖÜ-]+/g) || [];
    r.notiz = r.kommentar.replace(/#[\wäöüßÄÖÜ-]+/g, "").replace(/\s+/g, " ").trim();
  }
  // Ohne Zeile „Schnarchen“, aber mit Geräuschmessung: kein Schnarchen erkannt
  if (r.schnarchen === undefined && r.geraeusche !== undefined && r.geraeusche !== null) r.schnarchen = 0;
  return r;
}

// Blockgrafik der App → Stufen 0 (keine Daten) bis 4 (ganz oben)
function saaGraphStufen(graph) {
  const stufe = { "▁": 1, "▂": 2, "▃": 2, "▄": 3, "▅": 3, "▆": 3, "▇": 4, "█": 4 };
  return [...String(graph || "")].map((c) => stufe[c] || 0);
}

// ----- Ereignisse aus dem Verlauf ---------------------------------------------------------------------------------

function saaEindeutig(liste) {
  const ges = new Set();
  const out = [];
  for (const e of liste.slice().sort((a, b) => a.t - b.t)) {
    const k = `${e.t}|${e.typ}`;
    if (!ges.has(k)) {
      ges.add(k);
      out.push(e);
    }
  }
  return out;
}

// Antwort von history/history_during_period → { rolle: [{ t, typ }] }. Der Zustand einer event-Entität ist der
// Zeitpunkt des Ereignisses; Neustarts schreiben denselben Zustand noch einmal – die zählen nicht doppelt.
function saaEreignisseAusVerlauf(antwort, eidRolle) {
  const out = {};
  for (const [eid, zeilen] of Object.entries(antwort || {})) {
    const rolle = eidRolle[eid];
    if (!rolle) continue;
    const liste = out[rolle] || (out[rolle] = []);
    let typ = null;
    for (const z of zeilen || []) {
      const a = z.a || z.attributes;
      if (a && Object.prototype.hasOwnProperty.call(a, "event_type")) typ = a.event_type;
      const t = Date.parse(z.s !== undefined ? z.s : z.state);
      if (Number.isFinite(t) && typ) liste.push({ t, typ });
    }
  }
  for (const r of Object.keys(out)) out[r] = saaEindeutig(out[r]);
  return out;
}

function saaMischen(ziel, neu) {
  for (const [r, l] of Object.entries(neu || {})) ziel[r] = saaEindeutig([...(ziel[r] || []), ...l]);
  return ziel;
}

// ----- Daten laden (gemeinsamer Zwischenspeicher je Gerät und Kalender) -------------------------------------------

const SAA_SPEICHER = new Map();

function saaIso(ms) {
  return new Date(ms).toISOString();
}

function saaVerlauf(hass, eids, von, bis) {
  if (!eids.length || bis <= von) return Promise.resolve({});
  return hass.callWS({
    type: "history/history_during_period", start_time: saaIso(von), end_time: saaIso(bis), entity_ids: eids,
    include_start_time_state: false, significant_changes_only: false, minimal_response: false, no_attributes: false,
  });
}

function saaKalenderHolen(hass, kalender, von, bis) {
  if (!kalender || !hass.states[kalender]) return Promise.resolve([]);
  return hass.callApi("GET", `calendars/${kalender}?start=${encodeURIComponent(saaIso(von))}&end=${encodeURIComponent(saaIso(bis))}`)
    .then((liste) => (Array.isArray(liste) ? liste.map(saaKalenderLesen)
      .filter((k) => k && ((k.dauer !== undefined && k.dauer !== null) || k.graph)) : []));
}

function saaRollenListe(rollen, nur) {
  const eidRolle = {};
  const eids = [];
  for (const r of nur) {
    const eid = rollen[r];
    if (!eid) continue;
    eidRolle[eid] = r;
    eids.push(eid);
  }
  return { eids, eidRolle };
}

// Ist der Kalender nicht lesbar, geht es ohne ihn weiter (Hinweis in der Karte)
function saaKalenderSicher(d, hass, kalender, von, bis) {
  return saaKalenderHolen(hass, kalender, von, bis).then((k) => {
    d.kalenderFehler = null;
    return k;
  }).catch((e) => {
    d.kalenderFehler = `Kalender nicht lesbar: ${(e && (e.message || e.code)) || e}`;
    return null;
  });
}

function saaSpeicher(schluessel) {
  let d = SAA_SPEICHER.get(schluessel);
  if (!d) {
    d = { schluessel, ereignisse: {}, kalender: [], kleinVon: null, grossFenster: [], bis: 0, geladen: 0,
      kalenderGeladen: 0, laedt: null, fehler: null, kalenderFehler: null, stand: 0, karten: new Set() };
    SAA_SPEICHER.set(schluessel, d);
  }
  return d;
}

// Alles neu: kleine Ereignisse für alle Nächte, Geräusche und Schlafgesundheit für die letzten Nächte, Kalender
async function saaVollLaden(d, hass, rollen, kalender, naechte, jetzt = Date.now()) {
  const von = jetzt - (naechte + 1) * SAA_TAG;
  const grossVon = jetzt - SAA_GROSS_TAGE * SAA_TAG;
  const klein = saaRollenListe(rollen, SAA_EREIGNIS_ROLLEN.filter((r) => !SAA_GROSS.includes(r)));
  const gross = saaRollenListe(rollen, SAA_GROSS);
  const [a, b, k] = await Promise.all([
    saaVerlauf(hass, klein.eids, von, jetzt),
    saaVerlauf(hass, gross.eids, grossVon, jetzt),
    saaKalenderSicher(d, hass, kalender, von - SAA_TAG, jetzt + SAA_TAG),
  ]);
  const ev = saaEreignisseAusVerlauf(a, klein.eidRolle);
  saaMischen(ev, saaEreignisseAusVerlauf(b, gross.eidRolle));
  d.ereignisse = ev;
  if (k) d.kalender = k;
  d.kleinVon = von;
  d.grossFenster = [[grossVon, jetzt]];
  d.bis = jetzt;
  d.geladen = jetzt;
  d.kalenderGeladen = jetzt;
  d.stand += 1;
}

// Nur das Neue seit dem letzten Laden (und den Kalender)
async function saaNeuesLaden(d, hass, rollen, kalender, jetzt = Date.now()) {
  const ab = Math.max(d.bis - 10 * SAA_MIN, jetzt - 3 * SAA_TAG);
  const alle = saaRollenListe(rollen, SAA_EREIGNIS_ROLLEN);
  const [a, k] = await Promise.all([
    saaVerlauf(hass, alle.eids, ab, jetzt),
    saaKalenderSicher(d, hass, kalender, (d.kleinVon || jetzt - 11 * SAA_TAG) - SAA_TAG, jetzt + SAA_TAG),
  ]);
  saaMischen(d.ereignisse, saaEreignisseAusVerlauf(a, alle.eidRolle));
  if (k) d.kalender = k;
  const letztes = d.grossFenster[d.grossFenster.length - 1];
  if (letztes && letztes[1] >= ab) letztes[1] = jetzt;
  else d.grossFenster.push([ab, jetzt]);
  d.bis = jetzt;
  d.geladen = jetzt;
  d.kalenderGeladen = jetzt;
  d.stand += 1;
}

// Geräusche und Schlafgesundheit einer älteren Nacht nachladen
async function saaGrossNachladen(d, hass, rollen, von, bis) {
  const gross = saaRollenListe(rollen, SAA_GROSS);
  const a = await saaVerlauf(hass, gross.eids, von, bis);
  saaMischen(d.ereignisse, saaEreignisseAusVerlauf(a, gross.eidRolle));
  d.grossFenster.push([von, bis]);
  d.stand += 1;
}

function saaGrossDa(d, von, bis) {
  return d.grossFenster.some(([a, b]) => a <= von + SAA_MIN && b >= bis - SAA_MIN);
}

// Neues Ereignis direkt aus dem Zustand der event-Entität (live, ohne Abfrage)
function saaLiveEreignis(d, rolle, st) {
  const t = Date.parse(st && st.state);
  const typ = st && st.attributes && st.attributes.event_type;
  if (!Number.isFinite(t) || !typ) return false;
  const l = d.ereignisse[rolle] || (d.ereignisse[rolle] = []);
  if (l.some((e) => e.t === t && e.typ === typ)) return false;
  l.push({ t, typ });
  l.sort((a, b) => a.t - b.t);
  if (t > d.bis && d.bis && t - d.bis < 15 * SAA_MIN) {
    d.bis = t;
    const letztes = d.grossFenster[d.grossFenster.length - 1];
    if (letztes) letztes[1] = Math.max(letztes[1], t);
  }
  d.stand += 1;
  return true;
}

// ----- Auswertung -------------------------------------------------------------------------------------------------

// Tracking-Abschnitte: Start (oder Weiter) bis Stopp; ein offener Abschnitt läuft noch
function saaSitzungen(tracking) {
  const out = [];
  let offen = null;
  for (const e of tracking || []) {
    if (e.typ === "started" || e.typ === "resumed") {
      if (!offen) offen = { start: e.t, ende: null, pausen: 0, starts: 1, live: false };
      else if (e.typ === "started") offen.starts += 1;
    } else if (e.typ === "paused") {
      if (offen) offen.pausen += 1;
    } else if (e.typ === "stopped" && offen) {
      offen.ende = e.t;
      out.push(offen);
      offen = null;
    }
  }
  if (offen) {
    offen.live = true;
    out.push(offen);
  }
  return out;
}

// Schlafphasen als Abschnitte: jede Meldung gilt bis zur nächsten; bis zur ersten Meldung zählt „wach“
function saaSegmente(phasen, von, bis) {
  const seg = [];
  let art = "wach";
  let ab = von;
  for (const e of phasen || []) {
    if (e.t < von) continue;
    if (e.t > bis) break;
    const neu = SAA_PHASE[e.typ];
    if (!neu || neu === art) continue;
    if (e.t > ab) seg.push({ von: ab, bis: e.t, art });
    art = neu;
    ab = Math.max(ab, e.t);
  }
  if (bis > ab) seg.push({ von: ab, bis, art });
  return seg;
}

// Wachphasen nach dem ersten Einschlafen; liegt dazwischen weniger als 3 Minuten Schlaf, zählen sie als eine.
// Das Aufwachen am Ende der Nacht zählt nicht.
function saaWachPhasen(segmente, ende) {
  const erst = segmente.find((s) => s.art !== "wach");
  if (!erst) return [];
  const out = [];
  for (const s of segmente) {
    if (s.art !== "wach" || s.von <= erst.von || s.bis <= s.von || s.bis >= ende - SAA_MIN) continue;
    const l = out[out.length - 1];
    if (l && s.von - l.bis < 3 * SAA_MIN) l.bis = s.bis;
    else out.push({ von: s.von, bis: s.bis });
  }
  return out;
}

function saaIm(liste, von, bis) {
  return (liste || []).filter((e) => e.t >= von && e.t <= bis);
}

// Schnarch-Meldungen zu Abschnitten zusammenfassen (Lücke bis 90 s)
function saaEpisoden(liste, luecke = 90e3, dauer = SAA_SCHNARCH_SEK * 1e3) {
  const out = [];
  for (const e of liste) {
    const l = out[out.length - 1];
    if (l && e.t - l.bis <= luecke) {
      l.bis = e.t;
      l.n += 1;
    } else {
      out.push({ von: e.t, bis: e.t, n: 1 });
    }
  }
  for (const x of out) x.ende = x.bis + dauer;
  return out;
}

// Nächte aus Kalender und Tracking bilden. Gibt es für eine Nacht einen Kalendereintrag der App, gilt nur er (die App
// hat dann schon aussortiert); sonst zählen die Tracking-Abschnitte ab 30 Minuten.
function saaNaechte(d, tz, jetzt) {
  const ev = d.ereignisse || {};
  const sitz = saaSitzungen(ev.tracking);
  const kal = (d.kalender || []).slice().sort((a, b) => a.start - b.start);
  const proNacht = new Map();
  const dazu = (key, e) => {
    if (!proNacht.has(key)) proNacht.set(key, []);
    proNacht.get(key).push(e);
  };
  const benutzt = new Set();
  for (const k of kal) {
    const s = sitz.find((x) => x.start <= k.start + 2 * SAA_MIN && (x.ende === null ? jetzt : x.ende) >= k.start - SAA_MIN);
    if (s) benutzt.add(s);
    dazu(saaNachtKey(k.start, tz), { start: k.start, ende: k.ende, kal: k, sitzung: s || null });
  }
  const mitKalender = new Set(proNacht.keys());
  for (const s of sitz) {
    if (benutzt.has(s)) continue;
    const ende = s.ende === null ? jetzt : s.ende;
    const key = saaNachtKey(s.start, tz);
    if (mitKalender.has(key) && !s.live) continue;
    if (!s.live && ende - s.start < SAA_FEHLSTART_MIN * SAA_MIN) continue;
    if (kal.some((k) => k.start < ende && k.ende > s.start)) continue;
    dazu(key, { start: s.start, ende, kal: null, sitzung: s });
  }
  const naechte = [];
  for (const [key, eintraege] of proNacht) {
    eintraege.sort((a, b) => a.start - b.start);
    const kalEintraege = eintraege.filter((e) => e.kal);
    const liste = kalEintraege.length && !eintraege.some((e) => e.sitzung && e.sitzung.live && !e.kal) ? kalEintraege : eintraege;
    const n = {
      key, eintraege: liste,
      schlafStart: Math.min(...liste.map((e) => e.start)),
      schlafEnde: Math.max(...liste.map((e) => e.ende)),
      bettStart: Math.min(...liste.map((e) => (e.sitzung ? Math.min(e.sitzung.start, e.start) : e.start))),
      bettEnde: Math.max(...liste.map((e) => (e.sitzung && e.sitzung.ende !== null ? Math.max(e.sitzung.ende, e.ende) : e.ende))),
      live: liste.some((e) => e.sitzung && e.sitzung.live),
      kalender: liste.every((e) => e.kal),
      pausen: liste.reduce((s, e) => s + (e.sitzung ? e.sitzung.pausen : 0), 0),
    };
    if (n.live) n.bettEnde = jetzt;
    // kürzere Tracking-Abschnitte davor (bis 10 h) und verworfene Abschnitte dieser Nacht
    const vorher = sitz.filter((s) => !liste.some((e) => e.sitzung === s) && s.start < n.bettStart
      && s.start >= n.bettStart - 10 * SAA_STD && saaNachtKey(s.start, tz) === key);
    n.fehlstarts = vorher.length;
    n.fehlstartVon = vorher.length ? vorher[0].start : null;
    n.fehlstartBis = vorher.length ? Math.max(...vorher.map((s) => (s.ende === null ? jetzt : s.ende))) : null;
    naechte.push(n);
  }
  return naechte.sort((a, b) => a.schlafStart - b.schlafStart);
}

// Werte einer Nacht aus Kalender und Ereignissen
function saaNachtAuswerten(n, d, zielMin, jetzt) {
  const ev = d.ereignisse || {};
  const kalender = n.eintraege.filter((e) => e.kal).map((e) => e.kal);
  const mitPhasen = d.kleinVon !== null && d.kleinVon <= n.bettStart && (ev.phase || []).length > 0;
  n.imBett = (n.bettEnde - n.bettStart) / SAA_MIN;
  n.segmente = mitPhasen ? saaSegmente(ev.phase, n.bettStart, n.bettEnde) : [];
  // Phasen-Minuten innerhalb der Schlafzeit (laut App bzw. Tracking)
  const min = { wach: 0, leicht: 0, tief: 0, rem: 0 };
  for (const s of n.segmente) {
    const a = Math.max(s.von, n.schlafStart);
    const b = Math.min(s.bis, n.schlafEnde);
    if (b > a) min[s.art] += (b - a) / SAA_MIN;
  }
  const phasenSumme = min.wach + min.leicht + min.tief + min.rem;
  n.phasenMin = phasenSumme > 0 ? min : null;
  n.wachPhasen = saaWachPhasen(n.segmente, n.bettEnde);
  // Schlafdauer, Tiefschlaf & Co.: Kalender der App, sonst aus den Live-Phasen
  if (kalender.length && kalender.every((k) => k.dauer !== undefined && k.dauer !== null)) {
    n.quelle = "kalender";
    n.dauer = kalender.reduce((s, k) => s + k.dauer, 0);
    const gew = (feld) => {
      const mit = kalender.filter((k) => k[feld] !== undefined && k[feld] !== null);
      if (!mit.length) return null;
      const g = mit.reduce((s, k) => s + k.dauer, 0);
      return g > 0 ? mit.reduce((s, k) => s + k[feld] * k.dauer, 0) / g : mit[0][feld];
    };
    n.tief = gew("tief");
    n.geraeusche = gew("geraeusche");
    const summe = (feld) => (kalender.every((k) => k[feld] === undefined || k[feld] === null) ? null
      : kalender.reduce((s, k) => s + (k[feld] || 0), 0));
    n.zyklen = summe("zyklen");
    n.schnarchen = summe("schnarchen");
    const bew = kalender.map((k) => k.bewertung).filter((x) => x !== undefined && x !== null);
    n.bewertung = bew.length ? saaSchnitt(bew) : null;
    n.kommentar = kalender.map((k) => k.kommentar).filter(Boolean).join(" · ");
    n.tags = [...new Set(kalender.flatMap((k) => k.tags || []))];
    n.notiz = kalender.map((k) => k.notiz).filter(Boolean).join(" · ");
    n.ort = kalender.map((k) => k.ort).filter(Boolean)[0] || null;
    n.weitere = kalender.flatMap((k) => k.weitere || []);
    n.graph = kalender.map((k) => ({ von: k.start, bis: k.ende, stufen: saaGraphStufen(k.graph) })).filter((g) => g.stufen.length);
  } else if (n.phasenMin) {
    n.quelle = "live";
    const erst = n.segmente.find((s) => s.art !== "wach");
    if (erst) n.schlafStart = Math.max(n.schlafStart, erst.von);
    n.dauer = (n.phasenMin.leicht + n.phasenMin.tief + n.phasenMin.rem);
    n.tief = n.dauer > 0 ? n.phasenMin.tief / n.dauer * 100 : null;
    n.graph = [];
  } else {
    n.quelle = "tracking";
    n.dauer = null;
    n.graph = [];
  }
  if (n.quelle !== "kalender") {
    n.zyklen = null;
    n.geraeusche = null;
    n.bewertung = null;
    n.tags = [];
    n.weitere = [];
  }
  n.rem = n.phasenMin && n.dauer ? n.phasenMin.rem / (n.phasenMin.leicht + n.phasenMin.tief + n.phasenMin.rem || 1) * 100 : null;
  n.leicht = n.phasenMin && n.dauer ? n.phasenMin.leicht / (n.phasenMin.leicht + n.phasenMin.tief + n.phasenMin.rem || 1) * 100 : null;
  n.einschlafen = n.schlafStart > n.bettStart ? (n.schlafStart - n.bettStart) / SAA_MIN : 0;
  n.effizienz = n.dauer !== null && n.imBett > 0 ? Math.min(100, n.dauer / n.imBett * 100) : null;
  // Aufgewacht: Live-Phasen, sonst die Blockgrafik der App (oberste Stufe)
  if (n.segmente.length) {
    n.aufwachen = n.wachPhasen.length;
    n.aufwachenQuelle = "live";
  } else if (n.graph && n.graph.length) {
    n.aufwachen = n.graph.reduce((s, g) => s + g.stufen.reduce((a, x, i, arr) => a + (x === 4 && arr[i - 1] !== 4 ? 1 : 0), 0), 0);
    n.aufwachenQuelle = "grafik";
  } else {
    n.aufwachen = null;
    n.aufwachenQuelle = null;
  }
  // Geräusche und Schlafgesundheit (nur wo geladen)
  n.mitGeraeuschen = saaGrossDa(d, n.schlafStart, n.schlafEnde) && (n.schlafEnde <= d.bis + SAA_MIN || n.live);
  const gv = n.schlafStart;
  const gb = n.schlafEnde;
  if (n.mitGeraeuschen) {
    const ger = saaIm(ev.geraeusch, gv, gb);
    n.geraeuschZahl = {};
    for (const e of ger) n.geraeuschZahl[e.typ] = (n.geraeuschZahl[e.typ] || 0) + 1;
    n.schnarchEpisoden = saaEpisoden(ger.filter((e) => e.typ === "snore"));
    n.schnarchenLive = (n.geraeuschZahl.snore || 0) * SAA_SCHNARCH_SEK / 60;
    n.geraeuschListe = ger.filter((e) => e.typ !== "snore");
    const ges = saaIm(ev.gesundheit, gv, gb);
    n.antiSchnarchen = ges.filter((e) => e.typ === "antisnoring");
    n.apnoe = ges.filter((e) => e.typ === "apnea_alarm");
    if (n.schnarchen === null || n.schnarchen === undefined) n.schnarchen = n.schnarchenLive;
  } else {
    n.geraeuschZahl = null;
    n.schnarchEpisoden = [];
    n.schnarchenLive = null;
    n.geraeuschListe = [];
    n.antiSchnarchen = null;
    n.apnoe = null;
    if (n.schnarchen === undefined) n.schnarchen = null;
  }
  // Wecker, smartes Aufwecken, Schlaflied, Hinweise
  const mitKlein = d.kleinVon !== null && d.kleinVon <= n.bettStart;
  if (mitKlein) {
    const w = saaIm(ev.wecker, n.schlafStart - SAA_STD, n.bettEnde + 30 * SAA_MIN);
    const klingeln = w.filter((e) => e.typ === "alert_start");
    const aus = w.filter((e) => e.typ === "alert_dismiss");
    n.wecker = klingeln.length || aus.length ? {
      klingeln: klingeln.map((e) => e.t), erst: klingeln.length ? klingeln[0].t : null,
      schlummern: w.filter((e) => e.typ === "snooze_clicked").map((e) => e.t),
      aus: aus.length ? aus[aus.length - 1].t : null,
      uebersprungen: w.some((e) => e.typ === "skip_next"),
    } : null;
    const sm = saaIm(ev.smart, n.schlafStart, n.bettEnde + 5 * SAA_MIN);
    const vor = sm.filter((e) => e.typ === "before_smart_period");
    const ab = sm.filter((e) => e.typ === "smart_period");
    n.smart = vor.length || ab.length ? { vorher: vor.length ? vor[0].t : null, ab: ab.length ? ab[0].t : null } : null;
    const lied = saaIm(ev.schlaflied, n.bettStart - SAA_STD, n.bettEnde);
    const liedStart = lied.find((e) => e.typ === "start");
    const liedStopp = liedStart ? lied.find((e) => e.typ === "stop" && e.t >= liedStart.t) : null;
    n.schlaflied = liedStart ? { start: liedStart.t, stopp: liedStopp ? liedStopp.t : null, leiser: lied.some((e) => e.typ === "volume_down") } : null;
    const hin = saaIm(ev.hinweis, n.bettStart - 4 * SAA_STD, n.bettEnde);
    n.hinweise = hin;
    const jet = saaIm(ev.jetlag, n.bettStart - 12 * SAA_STD, n.bettEnde);
    n.jetlag = jet;
  } else {
    n.wecker = null;
    n.smart = null;
    n.schlaflied = null;
    n.hinweise = [];
    n.jetlag = [];
  }
  n.qualitaet = saaQualitaet(n, zielMin);
  return n;
}

// Schlafqualität 0–100 (eigene Schätzung der Karte): Dauer 40, Tiefschlaf 25, Durchschlafen 20, Schnarchen 15
function saaQualitaet(n, zielMin) {
  if (n.dauer === null || n.dauer === undefined) return null;
  const teile = [{ name: "Schlafdauer", max: 40, punkte: 40 * Math.min(1, n.dauer / zielMin),
    text: `${saaDauer(n.dauer)} von ${saaDauer(zielMin)} Ziel` }];
  if (n.tief !== null && n.tief !== undefined) {
    teile.push({ name: "Tiefschlaf", max: 25, punkte: 25 * Math.min(1, n.tief / 30), text: `${saaFmt(n.tief)} %, volle Punkte ab 30 %` });
  }
  if (n.effizienz !== null && n.effizienz !== undefined) {
    teile.push({ name: "Durchschlafen", max: 20, punkte: 20 * Math.max(0, Math.min(1, (n.effizienz - 70) / 25)),
      text: `${saaFmt(n.effizienz)} % der Zeit im Bett geschlafen, volle Punkte ab 95 %, keine unter 70 %` });
  }
  if (n.schnarchen !== null && n.schnarchen !== undefined && n.dauer > 0) {
    const a = Math.min(100, n.schnarchen / n.dauer * 100);
    teile.push({ name: "Schnarchen", max: 15, punkte: 15 * (1 - Math.min(1, a / 50)), text: `${saaFmt(a)} % der Schlafzeit, keine Punkte ab 50 %` });
  }
  const max = teile.reduce((s, t) => s + t.max, 0);
  const summe = teile.reduce((s, t) => s + t.punkte, 0);
  const punkte = Math.round(summe / max * 100);
  return { punkte, stufe: punkte >= 80 ? "gut" : punkte >= 60 ? "mittel" : "schlecht", teile, vollstaendig: max === 100 };
}

function saaStufeFarbe(stufe) {
  return stufe === "gut" ? "#43a047" : stufe === "mittel" ? "#fb8c00" : stufe === "schlecht" ? "#e53935" : "var(--secondary-text-color)";
}

// Alles für die Anzeige: Nächte der letzten Tage (auch leere), gewählte Nacht, Schnitt
function saaAnalyse(d, tz, jetzt, cfg) {
  const zielMin = (saaZahl(cfg.ziel_stunden) || SAA_STANDARD.ziel_stunden) * 60;
  const anzahl = Math.max(3, Math.min(60, Math.round(saaZahl(cfg.naechte) || SAA_STANDARD.naechte)));
  const alle = saaNaechte(d, tz, jetzt).map((n) => saaNachtAuswerten(n, d, zielMin, jetzt));
  const proKey = new Map(alle.map((n) => [n.key, n]));
  const live = alle.find((n) => n.live) || null;
  const heute = saaTeile(jetzt, tz).key;
  let letzter = live ? live.key : heute;
  for (const n of alle) if (n.key > letzter) letzter = n.key;
  const keys = [];
  for (let i = anzahl - 1; i >= 0; i -= 1) keys.push(saaKeyPlus(letzter, -i));
  const im = keys.map((k) => proKey.get(k)).filter(Boolean);
  const mitDauer = im.filter((n) => n.dauer !== null && !n.live);
  const sieben = new Set(keys.slice(-7));
  const schnitt = {
    naechte: mitDauer.length,
    dauer: saaSchnitt(mitDauer.map((n) => n.dauer)),
    tief: saaSchnitt(mitDauer.map((n) => n.tief)),
    schnarchen: saaSchnitt(mitDauer.map((n) => n.schnarchen)),
    effizienz: saaSchnitt(mitDauer.map((n) => n.effizienz)),
    qualitaet: saaSchnitt(mitDauer.map((n) => (n.qualitaet ? n.qualitaet.punkte : null))),
    aufwachen: saaSchnitt(mitDauer.map((n) => n.aufwachen)),
    einschlafen: saaSchnitt(mitDauer.map((n) => n.einschlafen)),
    bett: saaSchnitt(mitDauer.map((n) => saaAbMittag(n.bettStart, tz))),
    auf: saaSchnitt(mitDauer.map((n) => saaAbMittag(n.bettEnde, tz))),
    bettStreuung: saaStreuung(mitDauer.map((n) => saaAbMittag(n.bettStart, tz))),
    schlummern: saaSchnitt(mitDauer.filter((n) => n.wecker).map((n) => n.wecker.schlummern.length)),
    defizit: mitDauer.filter((n) => sieben.has(n.key)).reduce((s, n) => s + Math.max(0, zielMin - n.dauer), 0),
    defizitNaechte: mitDauer.filter((n) => sieben.has(n.key)).length,
  };
  return { alle, proKey, keys, live, zielMin, anzahl, schnitt, letzter };
}

// ------------------------------------------------------------------ Position halten (gleich in allen peBs-Karten)
// Was man antippt, bleibt beim Neuzeichnen der Karte genau an seiner Stelle auf dem Bildschirm – auch wenn sie kurz
// nachlädt (solange hält die Karte ihre Höhe). Verschwindet es (z. B. ein erledigter Eintrag), rückt das Nächste an
// seine Stelle. Zeichnet die Karte ohne Tippen neu (neue Daten), bleibt stehen, was oben im Bild ist. Rollt man selbst
// (Wischen, Mausrad, Tasten), tippt man außerhalb der Karte oder ändert sich die Größe des Bildes (Tastatur auf dem
// Handy), hält der Baustein nichts mehr fest; Elemente in einem Fenster über der Seite hält er nie. Von selbst rollt
// eine Karte nie mehr ganz nach oben: PebsPosition.zeigen(el) bringt Aufgeklapptes nur so weit ins Bild, dass sein
// Anfang zu sehen ist ({ ganz: true }: das ganze Element, wenn es passt); nur Sprünge aus einer anderen Karte dürfen
// mit { oben: true } an den oberen Rand. Erkannt werden Elemente am Merkmal (data-…, id, name, for, href; sonst Tag und
// Klassen) und ihrer Nummer darunter – so übersteht der Halt das Neuzeichnen (innerHTML).
// „Weitere zeigen“ (Attribut data-pebs-weiter am Knopf, bei Umschaltern nur im zugeklappten Zustand): gehalten wird,
// was über dem Knopf steht, nicht der Knopf oder das Nächste – neue Zeilen wachsen nach unten, die Ansicht bleibt stehen.
// Einbinden: PebsPosition.anbinden(this.shadowRoot) direkt nach attachShadow; mehrfaches Anbinden schadet nicht.
class PebsPosition {
  static anbinden(wurzel) {
    if (!wurzel || typeof MutationObserver === "undefined" || typeof wurzel.addEventListener !== "function") return null;
    let p = PebsPosition.gebunden.get(wurzel);
    if (!p) {
      try {
        p = new PebsPosition(wurzel);
      } catch (_e) {
        return null; // Tests ohne echtes DOM: ohne Halt
      }
      PebsPosition.gebunden.set(wurzel, p);
    }
    return p;
  }

  // Element ins Bild bringen, ohne zu springen: nur wenn sein Anfang nicht zu sehen ist, und nur so weit wie nötig.
  static zeigen(el, { oben = false, ganz = false, glatt = true } = {}) {
    if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return;
    for (const w of [el.shadowRoot, el.getRootNode?.()]) {
      const p = w && PebsPosition.gebunden.get(w);
      if (!p) continue;
      p.loslassen(); // die Karte will selbst dorthin – nichts mehr festhalten …
      p.frei = Date.now() + 1200; // … auch nicht beim gleich folgenden Neuzeichnen
    }
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return;
    const kopf = PebsPosition.kopf(el);
    const hoehe = window.innerHeight || document.documentElement.clientHeight || 0;
    let dy = 0;
    if (oben || r.top < kopf) dy = r.top - kopf - 8;
    else {
      // so viel vom Anfang soll zu sehen sein: ein Drittel des Bildes – mit ganz das ganze Element, wenn es passt
      const passt = ganz && r.height <= hoehe - kopf - 16;
      const anfang = passt ? r.height : Math.min(r.height, Math.max(80, (hoehe - kopf) * 0.33));
      if (r.top + anfang > hoehe) dy = Math.min(r.top + anfang - hoehe + 8, r.top - kopf - 8);
    }
    if (Math.abs(dy) >= 1) PebsPosition.rollen(el, dy, glatt);
  }

  // Unterkante der Kopfleiste von Home Assistant (Titel und Tabs) – darunter beginnt das Sichtbare
  static kopf(start) {
    let n = start;
    for (let i = 0; i < 40 && n; i += 1) {
      const host = n.getRootNode?.()?.host;
      if (!host) break;
      if (host.localName === "hui-root") {
        const r = host.shadowRoot?.querySelector(".header")?.getBoundingClientRect();
        if (r) return r.height > 0 ? Math.max(0, r.bottom) : 0;
        break;
      }
      n = host;
    }
    try {
      const h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height"));
      return Number.isFinite(h) && h > 0 ? h : 56;
    } catch (_e) {
      return 56;
    }
  }

  // Der Bereich, in dem die Karte rollt (in Home Assistant meist die ganze Seite)
  static rollbar(start) {
    for (let n = start; n;) {
      n = n.assignedSlot || n.parentElement || n.parentNode?.host || null;
      if (!n || n === document.body || n === document.documentElement) break;
      let oy = "";
      try {
        oy = getComputedStyle(n).overflowY;
      } catch (_e) {
        oy = "";
      }
      if (["auto", "scroll", "overlay"].includes(oy) && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Rollen; gibt den Bereich zurück und wie weit er sich (sofort) bewegt hat
  static rollen(start, dy, glatt = false) {
    const s = PebsPosition.rollbar(start);
    const vorher = s.scrollTop;
    let ruhig = false;
    try {
      ruhig = matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_e) {
      ruhig = false;
    }
    try {
      s.scrollBy({ top: dy, behavior: glatt && !ruhig ? "smooth" : "instant" });
    } catch (_e) {
      s.scrollTop += dy;
    }
    return { s, bewegt: s.scrollTop - vorher };
  }

  // Merkmal eines Elements, das das Neuzeichnen übersteht (leer: keins)
  static merkmal(el) {
    if (!el || el.nodeType !== 1 || !el.attributes) return "";
    const teile = [];
    for (const a of el.attributes) {
      const stark = (a.name.startsWith("data-") && !a.name.startsWith("data-pebs")) ||
        ["id", "name", "for", "href"].includes(a.name);
      if (stark && a.value.length <= 300) teile.push(`[${a.name}="${window.CSS.escape(a.value)}"]`);
    }
    if (teile.length) return el.localName + teile.join("");
    const klassen = [...(el.classList || [])].filter((k) => !/^(auf|zu|offen|aktiv|an|aus|busy|laeuft|neu|gewaehlt|markiert)$/.test(k));
    return klassen.length ? el.localName + klassen.map((k) => `.${window.CSS.escape(k)}`).join("") : "";
  }

  static global() {
    if (PebsPosition.angemeldet) return;
    PebsPosition.angemeldet = true;
    const nutzer = () => {
      const t = Date.now();
      for (const p of PebsPosition.alle) {
        if (!p.wurzel.host?.isConnected) PebsPosition.alle.delete(p); // kommt beim nächsten Tippen wieder dazu
        p.bewegt = t;
        p.loslassen();
      }
    };
    let startY = null;
    window.addEventListener("wheel", nutzer, { passive: true, capture: true });
    window.addEventListener("touchstart", (ev) => { startY = ev.touches?.[0]?.clientY ?? null; }, { passive: true, capture: true });
    window.addEventListener("touchmove", (ev) => {
      const y = ev.touches?.[0]?.clientY;
      if (startY === null || y === undefined || Math.abs(y - startY) > 10) nutzer(); // kleines Zittern beim Tippen zählt nicht
    }, { passive: true, capture: true });
    window.addEventListener("keydown", (ev) => {
      const t = ev.composedPath?.()[0];
      if (t && (t.isContentEditable || ["input", "textarea", "select"].includes(t.localName))) return;
      if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End", " "].includes(ev.key)) nutzer();
    }, true);
    // Ein Tipp außerhalb einer Karte (auch auf die Bildlaufleiste) beendet ihren Halt
    window.addEventListener("pointerdown", (ev) => {
      const pfad = ev.composedPath?.() || [];
      for (const p of PebsPosition.alle) if (!pfad.includes(p.wurzel)) p.loslassen();
    }, { passive: true, capture: true });
    // Tastatur auf dem Handy, Drehen, anderes Fenster: das Bild ändert sich – der Browser rollt dann selbst
    window.addEventListener("resize", nutzer, { passive: true });
    window.visualViewport?.addEventListener("resize", nutzer, { passive: true });
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.halt = null; // nach dem Tippen: { kette, seit, ende, max, hoehe }
    this.oben = null; // ohne Tippen: was oben im Bild ist
    this.bewegt = 0;
    this.gerollt = 0;
    this.min = null;
    this.box = null;
    this.uhr = null;
    this.bild = 0;
    this.frei = 0; // bis dahin hält der Baustein nichts fest (die Karte rollt selbst, zeigen)
    const merken = (ev) => this.tippen(ev);
    wurzel.addEventListener("pointerdown", merken, true);
    wurzel.addEventListener("click", merken, true);
    wurzel.addEventListener("change", merken, true);
    wurzel.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") merken(ev); }, true);
    PebsPosition.global();
    this.zeichnenAbfangen();
    this.beob = new MutationObserver(() => this.neu());
    this.beob.observe(wurzel, { childList: true, subtree: true });
  }

  // Zeichnet die Karte alles neu (wurzel.innerHTML = …), ist die neue ha-card einen Moment lang leer. Der Browser
  // rollte dann ganz nach oben. Deshalb vorher die Höhe festhalten; neu() gibt sie wieder frei.
  zeichnenAbfangen() {
    const art = typeof ShadowRoot === "undefined" ? null : Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "innerHTML")
      || Object.getOwnPropertyDescriptor(window.Element?.prototype || {}, "innerHTML");
    if (!art?.set || !(this.wurzel instanceof ShadowRoot)) return;
    const p = this;
    Object.defineProperty(this.wurzel, "innerHTML", {
      configurable: true,
      get() { return art.get.call(this); },
      set(html) {
        const host = this.host;
        if (!p.min && host?.isConnected && host.style) {
          const h = host.getBoundingClientRect().height;
          if (h && PebsPosition.rollbar(host).scrollTop >= 1) {
            p.min = { alt: host.style.minHeight };
            host.style.minHeight = `${Math.round(h)}px`;
          }
        }
        art.set.call(this, html);
      },
    });
  }

  // Die neue ha-card, solange sie ihren Inhalt noch nicht zeigt (Lit zeichnet erst im nächsten Schritt)
  unfertig() {
    const k = this.wurzel.querySelector("ha-card");
    return k?.shadowRoot && !k.shadowRoot.querySelector("slot") ? k : null;
  }

  tippen(ev) {
    const jetzt = Date.now();
    if (ev.type !== "pointerdown" && this.halt && jetzt - this.halt.seit < 800) return; // schon gemerkt
    const host = this.wurzel.host;
    if (!host?.isConnected) return;
    const pfad = ev.composedPath?.() || [];
    const ziel = pfad.find((n) => n?.nodeType === 1 && n.getRootNode?.() === this.wurzel);
    const kette = [];
    for (let el = ziel; el && kette.length < 8; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) kette.push(k);
    }
    // Eindeutige Merkmale (data-…, id) zuerst: Klassen allein treffen nach dem Aufklappen leicht die nächste Zeile
    kette.sort((a, b) => b.sel.includes("[") - a.sel.includes("["));
    const oben = this.obenFinden();
    if (oben) kette.push(oben); // zur Not: was oben im Bild ist
    const weiter = pfad.find((n) => n?.nodeType === 1 && n.hasAttribute?.("data-pebs-weiter"));
    const fest = weiter ? this.darueber(weiter) : null;
    if (fest) kette.splice(0, kette.length, fest);
    if (!kette.length) return;
    PebsPosition.alle.add(this);
    this.anschliessen();
    this.mindestEnde();
    this.halt = { kette, seit: jetzt, ende: jetzt + PebsPosition.FENSTER, max: jetzt + PebsPosition.MAX,
      hoehe: host.getBoundingClientRect().height || 0 };
    this.wecker();
  }

  // Was über einem Knopf „Weitere zeigen“ steht (am Knopf hochsteigen, bis davor etwas mit Merkmal kommt)
  darueber(knopf) {
    for (let n = knopf; n && n.getRootNode?.() === this.wurzel; n = n.parentElement) {
      const oben = n.getBoundingClientRect().top;
      for (let v = n.previousElementSibling; v; v = v.previousElementSibling) {
        const k = v.getBoundingClientRect().bottom <= oben + 1 ? this.eintrag(v) : null;
        if (k) return { ...k, danach: null, davor: null };
      }
    }
    return null;
  }

  eintrag(el) {
    const sel = PebsPosition.merkmal(el);
    if (!sel) return null;
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return null;
    return { sel, nr: this.nummer(el, sel), top: r.top, danach: this.nachbar(el, "nextElementSibling"),
      davor: this.nachbar(el, "previousElementSibling") };
  }

  nachbar(el, richtung) {
    let n = el[richtung];
    for (let i = 0; n && i < 6; i += 1, n = n[richtung]) {
      const sel = PebsPosition.merkmal(n);
      const r = n.getBoundingClientRect();
      if (sel && (r.height || r.width)) return { sel, nr: this.nummer(n, sel), top: r.top };
    }
    return null;
  }

  nummer(el, sel) {
    try {
      return Math.max(0, [...this.wurzel.querySelectorAll(sel)].indexOf(el));
    } catch (_e) {
      return 0;
    }
  }

  finden(sel, nr) {
    try {
      return this.wurzel.querySelectorAll(sel)[nr] || null;
    } catch (_e) {
      return null;
    }
  }

  // Nach dem Neuzeichnen (MutationObserver – noch vor dem nächsten Bild)
  neu(versuch = 0) {
    const jetzt = Date.now();
    if (this.halt && jetzt > this.halt.ende) this.loslassen(false);
    const host = this.wurzel.host;
    if (!host?.isConnected) {
      this.mindestEnde();
      return;
    }
    const karte = versuch < 5 ? this.unfertig() : null;
    if (karte) { // erst messen, wenn die ha-card fertig ist – noch vor dem nächsten Bild, notfalls im nächsten
      const weiter = () => this.neu(versuch + 1);
      if (versuch < 4) Promise.resolve(karte.updateComplete).then(weiter, weiter);
      else requestAnimationFrame(weiter);
      return;
    }
    PebsPosition.alle.add(this);
    this.anschliessen(); // ab jetzt merkt sich der Baustein beim Rollen, was oben im Bild ist
    if (jetzt < this.frei) {
      // die Karte rollt gerade selbst (zeigen) – nichts festhalten
    } else if (this.halt) {
      this.halt.ende = Math.min(this.halt.max, Math.max(this.halt.ende, jetzt + PebsPosition.NACHLAUF));
      this.mindestHalten(); // erst die Höhe halten, dann messen – sonst rollt der Browser schon nach oben
      if (this.halten(this.halt.kette, true)) this.mindestEnde();
      this.wecker();
    } else if (this.oben && jetzt - this.bewegt > 400 && jetzt - this.gerollt > 200) {
      this.halten([this.oben], false); // nicht, während die Seite noch rollt (Schwung nach dem Wischen)
    }
    if (!this.halt) this.mindestEnde();
    this.oben = this.obenFinden();
  }

  halten(kette, tipp) {
    for (const k of kette) {
      let el = this.finden(k.sel, k.nr);
      let soll = k.top;
      if (!el && k.danach) el = this.finden(k.danach.sel, k.danach.nr); // das Nächste rückt an die Stelle
      if (!el && k.davor) {
        el = this.finden(k.davor.sel, k.davor.nr);
        soll = k.davor.top;
      }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r.height && !r.width) continue;
      const dy = r.top - soll;
      if (Math.abs(dy) < 1) return true;
      const { s, bewegt } = PebsPosition.rollen(this.wurzel.host, dy, false);
      if (Math.abs(bewegt) >= 1 && Math.abs(el.getBoundingClientRect().top - r.top) < 0.5) {
        // bleibt beim Rollen stehen (z. B. in einem Fenster über der Seite): zurück, das Nächste versuchen
        try {
          s.scrollBy({ top: -bewegt, behavior: "instant" });
        } catch (_e) {
          s.scrollTop -= bewegt;
        }
        continue;
      }
      return true;
    }
    return !tipp;
  }

  // Was oben im Bild ist (nur wenn die Karte oben aus dem Bild ragt)
  obenFinden() {
    const host = this.wurzel.host;
    if (!host?.isConnected || typeof this.wurzel.elementFromPoint !== "function") return null;
    const kopf = PebsPosition.kopf(host);
    const h = host.getBoundingClientRect();
    if (h.top >= kopf || h.bottom <= kopf + 20) return null;
    const x = Math.min(Math.max(h.left + h.width / 2, 1), (window.innerWidth || 1) - 1);
    let el = this.wurzel.elementFromPoint(x, kopf + 12);
    for (; el && el.getRootNode?.() === this.wurzel; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) return k;
    }
    return null;
  }

  anschliessen() {
    const s = PebsPosition.rollbar(this.wurzel.host);
    if (s === this.box) return;
    const auf = s === document.scrollingElement || s === document.documentElement ? window : s;
    if (this.box) (this.box === document.scrollingElement || this.box === document.documentElement ? window : this.box)
      .removeEventListener("scroll", this.beimRollen);
    this.beimRollen = this.beimRollen || (() => {
      this.gerollt = Date.now();
      if (this.bild) return;
      this.bild = requestAnimationFrame(() => {
        this.bild = 0;
        if (!this.halt) this.oben = this.obenFinden();
      });
    });
    auf.addEventListener("scroll", this.beimRollen, { passive: true });
    this.box = s;
  }

  mindestHalten() {
    const host = this.wurzel.host;
    if (this.min || !host?.style || !this.halt?.hoehe) return;
    this.min = { alt: host.style.minHeight };
    host.style.minHeight = `${Math.round(this.halt.hoehe)}px`;
  }

  mindestEnde() {
    const host = this.wurzel.host;
    if (!this.min) return;
    if (host?.style) host.style.minHeight = this.min.alt;
    this.min = null;
  }

  wecker() {
    clearTimeout(this.uhr);
    const h = this.halt;
    if (!h) return;
    this.uhr = setTimeout(() => {
      if (this.halt === h && Date.now() >= h.ende) this.loslassen();
      else if (this.halt === h) this.wecker();
    }, Math.max(50, h.ende - Date.now() + 20));
  }

  loslassen(freigeben = true) {
    this.halt = null;
    clearTimeout(this.uhr);
    if (freigeben) this.mindestEnde();
  }
}
PebsPosition.gebunden = new WeakMap();
PebsPosition.alle = new Set();
PebsPosition.angemeldet = false;
PebsPosition.FENSTER = 2500; // so lange nach dem Tippen hält der Baustein fest …
PebsPosition.NACHLAUF = 1500; // … und nach jedem Neuzeichnen noch so lange (die Antwort des Diensts kommt später) …
PebsPosition.MAX = 10000; // … höchstens aber so lange

// ------------------------------------------------------------------ Markieren und kopieren (gleich in allen peBs-Karten)
// Home Assistant sperrt im Dashboard das Markieren (hui-root: user-select:none). Der Baustein macht Texte und Zahlen der
// Karte wieder markierbar (am Handy lange drücken, am Rechner ziehen oder doppelklicken); Knöpfe, Reiter und Schalter
// bleiben ausgenommen. Solange etwas markiert oder ein Zettel offen ist, hält halten() das Neuzeichnen an und holt es
// danach nach. Der Klick am Ende einer Markierung löst nichts aus. In Diagrammen öffnet ein Tipp auf einen Teil mit
// data-tip (HTML) oder SVG-<title> einen Zettel mit den Werten: Er bleibt stehen, bis woanders getippt wird, lässt sich
// markieren und kopiert mit „Kopieren“ alles. zeigen(html|{text}, ereignis, element[, behaelter]) öffnet ihn auch für eigene Tooltips.
// Optionen: nurIn = nur diese Teile markierbar, tips = eigene Tooltips der Karte (bei offenem Zettel ausgeblendet),
// aktionen = weitere Teile, die selbst etwas tun (dort kein Zettel), titel = auch der Hinweistext (title) von HTML-Teilen.
class PebsMarkieren {
  constructor(wurzel, optionen = {}) {
    this.wurzel = wurzel;
    this.opt = optionen;
    this.wartet = new Map(); // aufgeschobenes Neuzeichnen, je Aufruf nur das letzte
    this.zettelEl = null;
    this.tippsBlatt = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsMarkieren.stil(optionen));
      const neu = [blatt];
      if (optionen.tips) {
        this.tippsBlatt = new CSSStyleSheet();
        this.tippsBlatt.replaceSync(`${optionen.tips} { visibility:hidden !important; }`);
        this.tippsBlatt.disabled = true;
        neu.push(this.tippsBlatt);
      }
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), ...neu];
    } catch (e) {
      /* ältere Browser: ohne eigenen Stil */
    }
    if (!wurzel || typeof wurzel.addEventListener !== "function") return; // ohne echtes DOM (Tests)
    wurzel.addEventListener("pointerdown", (e) => this._runter(e), true);
    wurzel.addEventListener("click", (e) => this._klickVorher(e), true);
    wurzel.addEventListener("click", (e) => this._klickNachher(e));
    PebsMarkieren.global();
  }

  static stil(o) {
    return `${o.nurIn || ":host"} { -webkit-user-select:text; user-select:text; -webkit-touch-callout:default; }
    ${PebsMarkieren.NICHT_MARKIERBAR} { -webkit-user-select:none; user-select:none; }
    input, textarea, [contenteditable]:not([contenteditable="false"]) { -webkit-user-select:text; user-select:text; }
    .pebs-mk-zettel { position:absolute; z-index:30; box-sizing:border-box; min-width:130px; max-width:min(300px, calc(100% - 8px));
      padding:8px 10px 6px; border-radius:10px; border:1px solid var(--divider-color, #ddd); text-align:left; white-space:normal;
      background:var(--card-background-color, var(--ha-card-background, #fff)); color:var(--primary-text-color, #212121);
      box-shadow:0 4px 14px rgba(0,0,0,.22); font-size:.82rem; line-height:1.4; font-weight:normal; letter-spacing:normal;
      -webkit-user-select:text; user-select:text; pointer-events:auto; cursor:auto; }
    .pebs-mk-inhalt { overflow-wrap:anywhere; }
    .pebs-mk-inhalt.pebs-mk-text { white-space:pre-line; }
    .pebs-mk-leiste { display:flex; justify-content:flex-end; gap:6px; margin-top:6px; }
    .pebs-mk-zettel button { all:unset; display:inline-flex; align-items:center; box-sizing:border-box; padding:3px 10px; min-height:26px;
      border-radius:13px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.78rem; line-height:1.2;
      color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
    .pebs-mk-zettel button:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
    .pebs-mk-zettel button.pebs-mk-zu { color:var(--secondary-text-color, #727272); }`;
  }

  // Markierter Text in dieser Karte?
  markiert() {
    let s = null;
    try {
      s = this.wurzel.getSelection ? this.wurzel.getSelection() : document.getSelection();
    } catch (e) {
      s = null;
    }
    if (!s || s.isCollapsed || !s.rangeCount || !String(s).trim()) return false;
    const drin = (n) => !!n && (n === this.wurzel.host || this.wurzel.contains(n));
    if (drin(s.anchorNode) || drin(s.focusNode)) return true;
    try {
      const r = s.getComposedRanges ? s.getComposedRanges({ shadowRoots: [this.wurzel] })[0] : null;
      return !!r && (drin(r.startContainer) || drin(r.endContainer));
    } catch (e) {
      return false;
    }
  }

  belegt() {
    if (this.zettelEl && !this.zettelEl.isConnected) this.zettelZu(false);
    return !!this.zettelEl || this.markiert();
  }

  // Am Anfang des Neuzeichnens: if (this._mk.halten(() => this._render())) return; – später kommt jeder Aufruf einmal dran
  halten(weiter) {
    if (!this.belegt()) return false;
    const k = String(weiter);
    this.wartet.delete(k);
    this.wartet.set(k, weiter);
    PebsMarkieren.wartende.add(this);
    return true;
  }

  nachholen() {
    if (PebsMarkieren.unten || this.belegt()) return;
    PebsMarkieren.wartende.delete(this);
    const alle = [...this.wartet.values()];
    this.wartet.clear();
    alle.forEach((f) => {
      try {
        f();
      } catch (e) {
        console.error(e);
      }
    });
  }

  // Knopf antippen beendet die Markierung, damit er wirkt; in Text tippen erledigt der Browser selbst
  _runter(e) {
    if (e.button || !this.markiert()) return;
    let weg = !!this.opt.nurIn;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) {
        weg = true;
        break;
      }
      const st = getComputedStyle(el);
      const us = st.userSelect || st.webkitUserSelect;
      if (us && us !== "auto") {
        weg = us === "none";
        break;
      }
    }
    if (weg) {
      try {
        document.getSelection().removeAllRanges();
      } catch (e2) {
        /* nichts */
      }
    }
  }

  // Ende einer Markierung (ziehen, doppelt oder dreifach klicken): nicht auf- und zuklappen oder auswählen
  _klickVorher(e) {
    if (e.button || !this.markiert()) return;
    let zusammenfassung = false;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) return;
      if (el.localName === "summary") zusammenfassung = true;
    }
    e.stopImmediatePropagation();
    e.stopPropagation();
    if (zusammenfassung) e.preventDefault();
  }

  _klickNachher(e) {
    if (e.button || this.markiert()) return;
    let quelle = null;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.classList.contains("pebs-mk-zettel") || el.matches(PebsMarkieren.AKTION)) return;
      if (this.opt.aktionen && el.matches(this.opt.aktionen)) return;
      if (!quelle) quelle = PebsMarkieren.quelle(el, this.opt.titel);
    }
    if (!quelle) return;
    // erst nach den Klick-Handlern der Karte: zeichnet sie dabei neu, war es eine Aktion – dann kein Zettel
    const pfad = e.composedPath();
    const ort = { clientX: e.clientX, clientY: e.clientY, composedPath: () => pfad };
    setTimeout(() => {
      if (quelle.el.isConnected && !this.markiert()) {
        this.zeigen(quelle.html != null ? quelle.html : { text: quelle.text }, ort, quelle.el);
      }
    }, 0);
  }

  static quelle(el, mitTitel) {
    const tip = el.getAttribute("data-tip");
    if (tip && tip.trim()) return { el, html: tip };
    if (typeof SVGElement !== "undefined" && el instanceof SVGElement) {
      const t = [...el.children].find((k) => k.localName === "title");
      const text = t ? t.textContent.trim() : "";
      if (text) return { el, text };
    }
    const titel = mitTitel ? (el.getAttribute("title") || "").trim() : "";
    return titel ? { el, text: titel } : null;
  }

  // Zettel mit den Werten (html: Text mit HTML der Karte, sonst { text }); behaelter: wohin (auch die Wurzel selbst)
  zeigen(inhaltWert, ereignis, el, behaelter) {
    this.zettelZu(false);
    const pfad = ereignis && ereignis.composedPath ? ereignis.composedPath() : [];
    // Kind ohne eigenes Schatten-DOM (dort würde der Zettel nicht gezeigt), sonst die Wurzel selbst
    const ohne = (x) => x && x.nodeType === 1 && !x.shadowRoot && !/^(style|link|script|template)$/.test(x.localName);
    behaelter = behaelter
      || pfad.find((x) => x && x.localName === "ha-card" && this.wurzel.contains(x))
      || (el && el.closest && el.closest("ha-card"))
      || this.wurzel.querySelector("ha-card")
      || [...this.wurzel.children].find(ohne)
      || this.wurzel;
    const mass = behaelter.host || behaelter; // an der Wurzel selbst: an der Karte messen
    const z = document.createElement("div");
    z.className = "pebs-mk-zettel";
    z.setAttribute("role", "dialog");
    z.setAttribute("aria-label", "Werte");
    z.innerHTML = '<div class="pebs-mk-inhalt"></div><div class="pebs-mk-leiste">'
      + '<button type="button" class="pebs-mk-kopieren">Kopieren</button>'
      + '<button type="button" class="pebs-mk-zu" title="Schließen" aria-label="Schließen">✕</button></div>';
    const inhalt = z.firstElementChild;
    if (typeof inhaltWert === "string") inhalt.innerHTML = inhaltWert;
    else {
      inhalt.textContent = (inhaltWert && inhaltWert.text) || "";
      inhalt.classList.add("pebs-mk-text");
    }
    z.querySelector(".pebs-mk-kopieren").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const k = ev.currentTarget;
      const ok = await PebsMarkieren.kopieren(inhalt.innerText.trim());
      k.textContent = ok ? "✓ Kopiert" : "✗ Nicht kopiert";
      clearTimeout(k._uhr);
      k._uhr = setTimeout(() => { k.textContent = "Kopieren"; }, 1800);
    });
    z.querySelector(".pebs-mk-zu").addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.zettelZu();
    });
    if (getComputedStyle(mass).position === "static") mass.style.position = "relative";
    behaelter.appendChild(z);
    this.zettelEl = z;
    PebsMarkieren.offen.add(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = false;
    this._legen(z, mass, ereignis, el);
  }

  _legen(z, b, e, el) {
    const er = el && el.getBoundingClientRect ? el.getBoundingClientRect() : b.getBoundingClientRect();
    const x = e && e.clientX ? e.clientX : er.left + er.width / 2;
    const y = e && e.clientY ? e.clientY : er.top + er.height / 2;
    const br = b.getBoundingClientRect();
    const ox = br.left + b.clientLeft;
    const oy = br.top + b.clientTop;
    const zb = z.offsetWidth;
    const zh = z.offsetHeight;
    const bb = b.clientWidth;
    const bh = b.clientHeight;
    const links = Math.max(4, Math.min(x - ox - zb / 2, bb - zb - 4));
    let oben = y - oy + 16;
    if (oben + zh > bh - 4 && y - oy - zh - 16 >= 4) oben = y - oy - zh - 16;
    const st = getComputedStyle(b);
    const schneidet = st.overflowX !== "visible" || st.overflowY !== "visible";
    if (schneidet && (oben + zh > bh - 2 || oben < 2 || zb > bb - 8)) {
      // Karte zu klein und schneidet ab: über allem am Bildschirm festmachen
      z.style.position = "fixed";
      const fl = Math.max(4, Math.min(x - zb / 2, window.innerWidth - zb - 4));
      const fo = y + 16 + zh > window.innerHeight - 4 ? Math.max(4, y - zh - 16) : y + 16;
      z.style.left = `${fl}px`;
      z.style.top = `${fo}px`;
      const ist = z.getBoundingClientRect(); // ein Vorfahr mit transform verschiebt „fixed“ – ausgleichen
      z.style.left = `${2 * fl - ist.left}px`;
      z.style.top = `${2 * fo - ist.top}px`;
      return;
    }
    z.style.left = `${links}px`;
    z.style.top = `${oben}px`;
  }

  zettelZu(nachholen = true) {
    if (this.zettelEl) this.zettelEl.remove();
    this.zettelEl = null;
    PebsMarkieren.offen.delete(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = true;
    if (nachholen) PebsMarkieren.spaeter();
  }

  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  static spaeter(ms = 150) {
    clearTimeout(PebsMarkieren.uhr);
    PebsMarkieren.uhr = setTimeout(() => [...PebsMarkieren.wartende].forEach((m) => m.nachholen()), ms);
  }

  static global() {
    if (PebsMarkieren.bereit || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    PebsMarkieren.bereit = true;
    document.addEventListener("selectionchange", () => PebsMarkieren.spaeter());
    window.addEventListener("pointerdown", (e) => {
      PebsMarkieren.unten = true;
      const pfad = e.composedPath();
      [...PebsMarkieren.offen].forEach((m) => {
        if (!pfad.includes(m.zettelEl)) m.zettelZu();
      });
      // Tipp außerhalb einer wartenden Karte beendet deren Markierung – wo nichts markierbar ist, hebt der Browser
      // sie sonst nicht auf und die Karte bliebe angehalten
      if (!e.button) {
        [...PebsMarkieren.wartende].forEach((m) => {
          if (!pfad.includes(m.wurzel.host) && m.markiert()) {
            try {
              document.getSelection().removeAllRanges();
            } catch (e2) {
              /* nichts */
            }
          }
        });
      }
    }, true);
    const hoch = () => {
      PebsMarkieren.unten = false;
      PebsMarkieren.spaeter(300);
    };
    window.addEventListener("pointerup", hoch, true);
    window.addEventListener("pointercancel", hoch, true);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") [...PebsMarkieren.offen].forEach((m) => m.zettelZu());
    }, true);
  }
}
PebsMarkieren.wartende = new Set();
PebsMarkieren.offen = new Set();
PebsMarkieren.unten = false;
PebsMarkieren.LEER = { halten: () => false, zeigen() {}, zettelZu() {}, markiert: () => false };
PebsMarkieren.STEUERUNG = "button, a[href], input, select, textarea, label, option, [role=tab], [role=link], [role=menuitem], "
  + "[role=option], [role=checkbox], [role=switch], [role=slider], [contenteditable]:not([contenteditable=false]), ha-icon-button, "
  + "ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-select, ha-textfield, ha-slider, ha-formfield";
PebsMarkieren.AKTION = `${PebsMarkieren.STEUERUNG}, summary, [role=button], [data-aktion], [data-action], [data-a], [data-tab], [data-pick], [onclick]`;
PebsMarkieren.NICHT_MARKIERBAR = "button, label, select, option, [role=tab], [role=switch], [role=checkbox], [draggable=true], "
  + "ha-icon, ha-svg-icon, ha-state-icon, ha-icon-button, ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-slider, ha-select";
// ------------------------------------------------------------------ Ende „Markieren und kopieren“

// ------------------------------------------------------------------ ✕ zum Leeren (gleich in allen peBs-Karten)
// Jedes Eingabe- und Suchfeld (Text, Zahl, Suche, E-Mail, Telefon, Passwort, mehrzeilig) zeigt rechts ein ✕, sobald etwas
// drinsteht: in Suchfeldern immer, in den anderen Feldern, solange man darin schreibt (am Rechner auch beim Darüberfahren).
// Ein Tipp aufs ✕ leert das Feld und meldet das der Karte wie getippt: „input“ sofort, „change“ beim Verlassen des Felds –
// oder sofort, wenn das Feld nicht ausgewählt war. Ein Suchfeld, das nicht ausgewählt war, wird dabei nicht ausgewählt
// (am Handy geht keine Tastatur auf). Strg+Z direkt danach holt den Text zurück. Am Aufbau der Karte ändert sich nichts:
// Das ✕ ist ein Hintergrundbild im Feld, ein Tipp in seinen Bereich wird abgefangen. Ohne ✕ bleiben Datum und Uhrzeit,
// schreibgeschützte Felder und Felder mit data-pebs-x="aus" (z. B. mit eigenem Knopf zum Leeren).
// Einbinden: PebsLeeren.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsLeeren {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let l = PebsLeeren.gebunden.get(wurzel);
    if (!l) {
      l = new PebsLeeren(wurzel);
      PebsLeeren.gebunden.set(wurzel, l);
    }
    return l;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.treffer = null;
    this.ueber = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsLeeren.stil());
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), blatt];
    } catch (e) {
      return; // ältere Browser oder Tests ohne echtes DOM: ohne ✕
    }
    if (typeof wurzel.addEventListener !== "function") return;
    this.markieren(wurzel);
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver((liste) => {
        for (const m of liste) for (const n of m.addedNodes) if (n.nodeType === 1) this.markieren(n);
      }).observe(wurzel, { childList: true, subtree: true });
    }
    const an = (art, f) => wurzel.addEventListener(art, f, true);
    an("pointerdown", (e) => this.runter(e));
    an("mousedown", (e) => {
      // Ohne frisches pointerdown hier prüfen: Am Handy schluckt der Griff zum Vergrößern niedriger Textfelder (unten rechts,
      // für Finger größer) die Berührung, nur mousedown und click kommen an (seit 28.12.2026).
      const t = this.treffer;
      if (!t || t.el !== e.target || Date.now() - t.zeit > 2500) this.runter(e);
      if (this.treffer && this.treffer.el === e.target) e.preventDefault(); // Fokus und Einfügemarke bleiben, wo sie sind
    });
    an("click", (e) => this.klick(e));
    an("pointerover", (e) => {
      if (e.pointerType === "mouse") this.breite(e.target);
    });
    an("pointermove", (e) => this.zeiger(e));
    an("pointerout", (e) => {
      if (e.target === this.ueber) this.zeiger(null);
    });
    an("focusin", (e) => this.breite(e.target));
    an("focusout", (e) => this.verlassen(e.target));
    an("input", (e) => {
      if (e.isTrusted && e.target) delete e.target._pebsLeerAlt; // danach selbst getippt: Strg+Z wie gewohnt
      if (e.target && e.target.localName === "textarea") this.breite(e.target); // Rollbalken kann dazukommen
    });
    an("change", (e) => {
      if (e.target) delete e.target._pebsLeerOffen;
    });
    an("keydown", (e) => this.taste(e));
  }

  static feld(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.localName === "textarea") return true;
    return el.localName === "input" && PebsLeeren.TYPEN.includes(el.type);
  }

  static suche(el) {
    if (el.type === "search" || el.getAttribute("role") === "searchbox") return true;
    const d = el.dataset ? Object.values(el.dataset) : [];
    const text = [el.name, el.getAttribute("class"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), ...d].join(" ");
    return /such|search|filter/i.test(text);
  }

  // Felder kennzeichnen; ohne Platzhalter bekommen sie einen leeren, damit :placeholder-shown „leer“ anzeigt
  markieren(knoten) {
    const liste = PebsLeeren.feld(knoten) ? [knoten] : knoten.querySelectorAll ? knoten.querySelectorAll("input, textarea") : [];
    for (const el of liste) {
      if (!PebsLeeren.feld(el) || el.hasAttribute("data-pebs-x")) continue;
      const suche = PebsLeeren.suche(el);
      el.setAttribute("data-pebs-x", suche ? "suche" : "");
      if (!(el.getAttribute("placeholder") || "").trim()) el.setAttribute("placeholder", " ");
      if (suche && el.isConnected) this.breite(el);
    }
  }

  aktiv(el) {
    const a = el && el.getAttribute("data-pebs-x");
    return a !== null && a !== undefined && a !== "aus";
  }

  // Schmale Felder bekommen ein kleineres ✕; in mehrzeiligen Feldern rückt es links neben den Rollbalken
  breite(el) {
    if (!PebsLeeren.feld(el) || !this.aktiv(el)) return;
    if (el.localName === "textarea") {
      const st = getComputedStyle(el);
      const rb = el.offsetWidth - el.clientWidth - (parseFloat(st.borderLeftWidth) || 0) - (parseFloat(st.borderRightWidth) || 0);
      const neu = rb > 0 ? `${rb}px` : "";
      if (el.style.getPropertyValue("--pebs-x-rb") !== neu) {
        if (neu) el.style.setProperty("--pebs-x-rb", neu);
        else el.style.removeProperty("--pebs-x-rb");
      }
      return;
    }
    const w = el.offsetWidth;
    if (w) el.toggleAttribute("data-pebs-x-eng", w < 110);
  }

  leer(el) {
    try {
      return el.matches(":placeholder-shown");
    } catch (e) {
      return !el.value;
    }
  }

  // Ist das ✕ gerade zu sehen?
  sichtbar(el, e) {
    if (!this.aktiv(el) || el.readOnly || el.disabled || this.leer(el)) return false;
    if (el.getAttribute("data-pebs-x") === "suche" || this.wurzel.activeElement === el) return true;
    if (!e || e.pointerType !== "mouse") return false;
    try {
      return matchMedia("(any-hover: hover)").matches;
    } catch (x) {
      return true;
    }
  }

  // Liegt der Zeiger auf dem ✕? Rechts im Feld, bei mehrzeiligen Feldern oben rechts
  imX(el, e) {
    const r = el.getBoundingClientRect();
    if (!r.width) return false;
    const st = getComputedStyle(el);
    const rechts = el.localName === "textarea" // mehrzeilig: links vom Rollbalken
      ? r.left + (parseFloat(st.borderLeftWidth) || 0) + el.clientWidth
      : r.right - (parseFloat(st.borderRightWidth) || 0);
    const breite = el.hasAttribute("data-pebs-x-eng") ? 26 : 34;
    if (e.clientX < rechts - breite || e.clientX > rechts + 1) return false;
    if (el.localName === "textarea") return e.clientY <= r.top + (parseFloat(st.borderTopWidth) || 0) + 34;
    return true;
  }

  runter(e) {
    this.treffer = null;
    const el = e.target;
    if (e.button || !PebsLeeren.feld(el) || !this.sichtbar(el, e) || !this.imX(el, e)) return;
    this.treffer = { el, fokus: this.wurzel.activeElement === el, zeit: Date.now() };
  }

  klick(e) {
    const t = this.treffer;
    this.treffer = null;
    if (!t || t.el !== e.target || e.button || Date.now() - t.zeit > 2500 || !this.imX(t.el, e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.leeren(t.el, t.fokus);
  }

  leeren(el, fokus) {
    el._pebsLeerAlt = el.value;
    el.value = "";
    this.melden(el, fokus);
    if (fokus && !el.isConnected) this.wiederfinden(el); // die Karte hat das Feld neu gezeichnet: dort weiterschreiben
  }

  // input sofort; change beim Verlassen des Felds wie beim Tippen – oder sofort, wenn es nicht ausgewählt ist
  melden(el, fokus) {
    let ereignis;
    try {
      ereignis = new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" });
    } catch (x) {
      ereignis = new Event("input", { bubbles: true, composed: true });
    }
    el.dispatchEvent(ereignis);
    if (fokus && el.isConnected && this.wurzel.activeElement === el) el._pebsLeerOffen = true;
    else el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  verlassen(el) {
    if (!el || !el._pebsLeerOffen) return;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  wiederfinden(alt) {
    const merkmal = (el) => [el.localName, el.type, el.name, el.getAttribute("class"),
      ...[...el.attributes].filter((a) => a.name.startsWith("data-") && !a.name.startsWith("data-pebs-x")).map((a) => `${a.name}=${a.value}`)].join("|");
    const m = merkmal(alt);
    const gleich = [...this.wurzel.querySelectorAll("input, textarea")].filter((el) => merkmal(el) === m);
    if (gleich.length === 1) {
      try {
        gleich[0].focus({ preventScroll: true });
      } catch (x) {
        /* nichts */
      }
    }
  }

  // Strg+Z gleich nach dem Leeren holt den Text zurück
  taste(e) {
    const el = e.target;
    if (!el || el._pebsLeerAlt === undefined || el.value !== "") return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key).toLowerCase() !== "z") return;
    e.preventDefault();
    const alt = el._pebsLeerAlt;
    delete el._pebsLeerAlt;
    el.value = alt;
    const offen = el._pebsLeerOffen;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (!offen) el.dispatchEvent(new Event("change", { bubbles: true })); // war das Leeren schon gemeldet, auch das Zurückholen
  }

  // Maus über dem ✕: Hand als Zeiger, ✕ dunkler
  zeiger(e) {
    const el = e && e.pointerType === "mouse" && PebsLeeren.feld(e.target) && this.sichtbar(e.target, e) && this.imX(e.target, e)
      ? e.target : null;
    if (el === this.ueber) return;
    if (this.ueber) this.ueber.removeAttribute("data-pebs-x-ueber");
    this.ueber = el;
    if (el) el.setAttribute("data-pebs-x-ueber", "");
  }

  static stil() {
    const bild = (deckung) => `url("data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><circle cx='12' cy='12' r='10' fill='#7a7a7a' fill-opacity='${deckung}'/>`
      + "<path d='M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6' stroke='#fff' stroke-width='2.2' stroke-linecap='round'/></svg>")}")`;
    const v = '[data-pebs-x]:not([data-pebs-x="aus"]):not(:placeholder-shown):read-write';
    const zu = (z) => [`${v}:is(:focus, [data-pebs-x="suche"])${z}`];
    const ueber = (z) => [`${v}:hover${z}`];
    const regel = (sel, inhalt) => `${sel.join(", ")} { ${inhalt} }`;
    const an = `padding-right:30px !important; background-image:${bild(0.6)} !important; background-repeat:no-repeat !important;
      background-size:18px 18px !important; background-position:right 7px center !important; background-origin:padding-box !important;`;
    const eng = "padding-right:24px !important; background-size:15px 15px !important; background-position:right 5px center !important;";
    const oben = "background-position:right calc(7px + var(--pebs-x-rb, 0px)) top 7px !important;";
    const ohneDreher = "-webkit-appearance:none; appearance:none; margin:0;";
    return `
      ${regel(zu(""), an)}
      ${regel(zu("[data-pebs-x-eng]"), eng)}
      ${regel(zu("").map((s) => `textarea${s}`), oben)}
      ${regel(zu("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
      @media (any-hover: hover) {
        ${regel(ueber(""), an)}
        ${regel(ueber("[data-pebs-x-eng]"), eng)}
        ${regel(ueber("").map((s) => `textarea${s}`), oben)}
        ${regel(ueber("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
        ${v}[data-pebs-x-ueber] { cursor:pointer !important; background-image:${bild(0.9)} !important; }
      }
      textarea[data-pebs-x]:not([data-pebs-x="aus"]):read-write { padding-right:30px !important; }
      input[type="search"][data-pebs-x]:not([data-pebs-x="aus"])::-webkit-search-cancel-button { -webkit-appearance:none; appearance:none; display:none; }
    `;
  }
}
PebsLeeren.TYPEN = ["text", "search", "number", "email", "url", "tel", "password"];
PebsLeeren.gebunden = new WeakMap();
// ------------------------------------------------------------------ Ende „✕ zum Leeren“

// ------------------------------------------------------------------ Auf- und Zuklappen (gleich in allen peBs-Karten)
// Jeder aufklappbare Bereich (<details>) zeigt rechts in seiner Überschrift einen Doppelpfeil als Markierung: nach unten =
// lässt sich aufklappen, nach oben = ist offen. Die ganze Zeile der Überschrift reagiert auf Tipp und Klick, ein Tipp auf
// eine offene Überschrift klappt den Bereich wieder zu. Ist ein Bereich offen, steht an seinem Ende die Zeile „Zuklappen“
// mit Doppelpfeil nach oben – auch sie reagiert auf ganzer Breite. Danach rollt die Überschrift wieder ins Bild, falls sie
// nach oben hinausgeschoben war. Am Aufbau der Karte ändert sich nichts: Pfeil und Zeile unten sind reine Gestaltung
// (::after), der Tipp auf die Zeile unten wird an der Wurzel abgefangen; die Karte erfährt das Zuklappen wie gewohnt über
// „toggle“. Ausnehmen: <details data-pebs-klapp="aus"> (z. B. Menüs, die nur wie ein Aufklapp-Bereich gebaut sind).
// Bereiche mit eigenem Verfahren (die Karte merkt sich selbst, was offen ist, und zeichnet neu; ab 02.01.2027): In die Zeile
// oben kommt ${PebsKlappen.kopf(offen)} – Doppelpfeil rechts, mit kopf(offen, true) steht davor „aufklappen“ bzw.
// „zuklappen“, mit kopf(offen, false, true) sitzt der Pfeil oben (der aufgeklappte Inhalt steckt in derselben Zeile). Ans
// Ende des offenen Bereichs kommt ${PebsKlappen.fuss(`data-aktion="…"`)} mit genau den data-Angaben der Zeile oben: eine
// Zeile über die ganze Breite, die dasselbe auslöst; danach rollt die Zeile oben wieder ins Bild. Ein kleiner Knopf oder Link,
// der darunter etwas aufklappt, bekommt ${PebsKlappen.kopfKlein(offen)}: kleiner Doppelpfeil hinter dem Text.
// Einbinden: PebsKlappen.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsKlappen {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let k = PebsKlappen.gebunden.get(wurzel);
    if (!k) {
      k = new PebsKlappen(wurzel);
      PebsKlappen.gebunden.set(wurzel, k);
    }
    return k;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsKlappen.stil());
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), blatt];
    } catch (e) {
      return; // ältere Browser oder Tests ohne echtes DOM: ohne Pfeil und ohne Zeile unten
    }
    if (typeof wurzel.addEventListener !== "function") return;
    wurzel.addEventListener("click", (e) => this.klick(e));
    wurzel.addEventListener("click", (e) => this.fussKlick(e), true);
    wurzel.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || (e.key !== "Enter" && e.key !== " ") || !e.target?.classList?.contains("pebs-klapp-fuss")) return;
      e.preventDefault();
      e.target.click();
    });
  }

  // Angaben für die Zeile oben eines Bereichs mit eigenem Verfahren
  static kopf(auf, wort = false, innen = false) {
    return ` data-pebs-kopf="${auf ? "auf" : "zu"}"${wort ? " data-pebs-wort" : ""}${innen ? " data-pebs-innen" : ""}`;
  }

  // kleiner Doppelpfeil hinter einem Knopf oder Link, der darunter etwas aufklappt
  static kopfKlein(auf) {
    return ` data-pebs-auf="${auf ? "auf" : "zu"}"`;
  }

  // Zeile „Zuklappen“ unten; angaben = dieselben data-Angaben wie in der Zeile oben
  static fuss(angaben, text = "Zuklappen") {
    return `<div class="pebs-klapp-fuss" role="button" tabindex="0" ${angaben}>${text}</div>`;
  }

  // Tipp auf „Zuklappen“ unten: Die Karte klappt selbst zu (gleiche data-Angaben) – hier rollt nur die Zeile oben ins Bild
  fussKlick(e) {
    const f = e.target?.closest?.(".pebs-klapp-fuss");
    if (!f || typeof requestAnimationFrame !== "function") return;
    const daten = [...f.attributes].filter((a) => a.name.startsWith("data-") && !/^data-pebs-(kopf|auf|wort|innen|weiter)$/.test(a.name));
    if (!daten.length) return;
    const passt = (el) => daten.every((a) => el.getAttribute(a.name) === a.value);
    const wahl = daten.map((a) => `[${a.name}]`).join("");
    const zeigen = (rest) => {
      const kopf = [...this.wurzel.querySelectorAll(`[data-pebs-kopf]${wahl}, [data-pebs-auf]${wahl}`)].find(passt);
      if (kopf && (kopf.getAttribute("data-pebs-kopf") || kopf.getAttribute("data-pebs-auf")) === "zu") {
        if (typeof PebsPosition !== "undefined" && PebsPosition.zeigen) return PebsPosition.zeigen(kopf);
        const r = kopf.getBoundingClientRect();
        const hoehe = window.innerHeight || document.documentElement.clientHeight;
        if (r.top < 64 || r.top > hoehe - 40) kopf.scrollIntoView({ block: "center", behavior: "auto" });
      } else if (rest) setTimeout(() => zeigen(rest - 1), 120);
    };
    requestAnimationFrame(() => requestAnimationFrame(() => zeigen(5)));
  }

  // Ein Klick, der den Bereich selbst trifft (nicht seinen Inhalt), und zwar in der Zeile ganz unten
  klick(e) {
    const d = e.target;
    if (!d || d.localName !== "details" || !d.open || d.getAttribute("data-pebs-klapp") === "aus") return;
    if (!PebsKlappen.inZeileUnten(d, e.clientY)) return;
    e.preventDefault();
    d.open = false;
    const kopf = d.querySelector(":scope > summary") || d;
    const zeigen = () => {
      const r = kopf.getBoundingClientRect();
      const hoehe = window.innerHeight || document.documentElement.clientHeight;
      if (r.top < 64 || r.bottom > hoehe) kopf.scrollIntoView({ block: "center", behavior: "auto" });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(zeigen);
    else zeigen();
  }

  static inZeileUnten(d, y) {
    const r = d.getBoundingClientRect();
    let hoehe = 40, rand = 0;
    try {
      const zeile = getComputedStyle(d, "::after"), eigen = getComputedStyle(d);
      const px = (v) => parseFloat(v) || 0;
      hoehe = (px(zeile.height) || 20) + px(zeile.paddingTop) + px(zeile.paddingBottom) + px(zeile.borderTopWidth);
      rand = px(eigen.paddingBottom) + px(eigen.borderBottomWidth);
    } catch (e) {
      /* dann mit den üblichen Maßen */
    }
    return y >= r.bottom - rand - hoehe - 1 && y <= r.bottom;
  }

  static pfeil(pfad) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#8a8a8a" d="${pfad}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  }

  static stil() {
    const K = `details:not([data-pebs-klapp="aus"])`;
    const runter = PebsKlappen.pfeil("M16.59,5.59L18,7L12,13L6,7L7.41,5.59L12,10.17L16.59,5.59M16.59,11.59L18,13L12,19L6,13L7.41,11.59L12,16.17L16.59,11.59Z");
    const hoch = PebsKlappen.pfeil("M7.41,18.41L6,17L12,11L18,17L16.59,18.41L12,13.83L7.41,18.41M7.41,12.41L6,11L12,5L18,11L16.59,12.41L12,7.83L7.41,12.41Z");
    return `
      ${K} > summary { cursor: pointer; list-style: none; position: relative; box-sizing: border-box; padding-right: 30px;
        min-height: 28px; -webkit-tap-highlight-color: transparent; }
      ${K} > summary::-webkit-details-marker { display: none; }
      ${K} > summary::marker { content: ""; }
      ${K} > summary::after { content: ""; position: absolute; right: 4px; top: 50%; width: 22px; height: 22px;
        margin: -11px 0 0; padding: 0; border: 0; transform: none; background: ${runter} center / 22px 22px no-repeat; }
      ${K}[open] > summary::after { background-image: ${hoch}; }
      ${K}[open]::after { content: "Zuklappen"; display: block; box-sizing: content-box; height: 20px; line-height: 20px;
        margin: 8px 0 0; padding: 10px 30px 10px 4px; border-top: 1px solid var(--divider-color, rgba(127, 127, 127, 0.3));
        color: var(--secondary-text-color, #727272); font-size: 13px; font-weight: 400; text-align: left; cursor: pointer;
        background: ${hoch} right 4px center / 22px 22px no-repeat; -webkit-tap-highlight-color: transparent; }
      [data-pebs-kopf] { position: relative; box-sizing: border-box; cursor: pointer; padding-right: 34px !important;
        -webkit-tap-highlight-color: transparent; }
      [data-pebs-kopf][data-pebs-innen] { padding-right: 0 !important; }
      [data-pebs-kopf]::after { content: ""; position: absolute; right: 6px; top: 50%; width: 22px; height: 22px; margin: -11px 0 0;
        padding: 0; border: 0; transform: none; background: #8a8a8a; pointer-events: none;
        -webkit-mask: ${runter} center / 22px 22px no-repeat; mask: ${runter} center / 22px 22px no-repeat; }
      [data-pebs-kopf="auf"]::after { -webkit-mask-image: ${hoch}; mask-image: ${hoch}; }
      [data-pebs-kopf][data-pebs-innen]::after { top: 10px; margin: 0; }
      [data-pebs-kopf][data-pebs-wort] { padding-right: 112px !important; }
      [data-pebs-kopf][data-pebs-wort]::before { content: "aufklappen"; position: absolute; right: 31px; top: 50%; height: 20px;
        margin: -10px 0 0; line-height: 20px; font-size: 12px; font-weight: 600; color: var(--primary-color, #03a9f4);
        white-space: nowrap; pointer-events: none; }
      [data-pebs-kopf="auf"][data-pebs-wort]::before { content: "zuklappen"; }
      [data-pebs-kopf][data-pebs-wort]::after { background: var(--primary-color, #03a9f4); }
      [data-pebs-auf]::after { content: ""; display: inline-block; flex: none; width: 16px; height: 16px; margin: 0 -2px 0 4px; padding: 0;
        border: 0; vertical-align: -3px; background: currentColor; -webkit-mask: ${runter} center / 16px 16px no-repeat;
        mask: ${runter} center / 16px 16px no-repeat; }
      [data-pebs-auf="auf"]::after { -webkit-mask-image: ${hoch}; mask-image: ${hoch}; }
      :is(.kpi, .kachel)[data-pebs-auf] { position: relative; }
      :is(.kpi, .kachel)[data-pebs-auf]::after { position: absolute; top: 7px; right: 8px; margin: 0; background: #8a8a8a; }
      .pebs-klapp-fuss { display: block; box-sizing: border-box; width: 100%; margin: 8px 0 2px; padding: 8px 34px 8px 10px;
        min-height: 36px; line-height: 20px; border: 0; border-radius: 8px; font-size: 13px; font-weight: 600; text-align: left;
        color: var(--secondary-text-color, #727272); cursor: pointer; user-select: none; -webkit-user-select: none;
        background: ${hoch} right 6px center / 22px 22px no-repeat rgba(127, 127, 127, 0.14);
        -webkit-tap-highlight-color: transparent; }
      @media (max-width: 480px) {
        [data-pebs-kopf][data-pebs-wort] { padding-right: 34px !important; }
        [data-pebs-kopf][data-pebs-wort]::before { display: none; }
      }
    `;
  }
}
PebsKlappen.gebunden = new WeakMap();
// ------------------------------------------------------------------ Ende „Auf- und Zuklappen“

// ------------------------------------------------------------------ Fragezeichen und Zahnrad (gleich in allen peBs-Karten)
// Über der Karte steht rechts außen eine schmale Zeile mit zwei Zeichen: Fragezeichen = Erklärungen (grün umrandet),
// Zahnrad = Einstellungen (blau umrandet). Nur die Zeichen öffnen (nicht die Zeile, kein Pfeil nach unten); der Bereich
// geht direkt darunter auf und schiebt die Karte nach unten. Oben und unten hat er je eine Zeile in der Rahmenfarbe mit
// Pfeil nach oben, die auf ganzer Breite schließt. Die Erklärungen sind nach Abschnitten gegliedert (Balken über die
// ganze Breite): „Zu den Einstellungen“ (nur solange sie offen sind), „Zum Reiter …“ (nur der gerade offene), „Allgemein“.
// Muster: peBs FRITZ!Box-Infos 1.14.0 (Wünsche des Nutzers vom 30.12.2026); Stand des Bausteins: 30.12.2026.
//
// Einbinden (Karten, die alles neu zeichnen – shadowRoot.innerHTML = …):
//   direkt nach dem Zeichnen, vor dem Anbinden der Klicks:
//     PebsLeiste.zeichnen(this, { hilfe: () => [[titel, html], …], einst: () => html, geaendert: bool, neu: () => this._render() });
//   hilfe  – Abschnitte der Erklärungen; leere fallen weg. Fehlt hilfe, gibt es kein Fragezeichen.
//   einst  – eigene Einstellungen der Karte als HTML (wird in den blauen Bereich gesetzt). Fehlt einst, zeigt die Karte
//            das Zahnrad nur, wenn „peBs Menü-Zahlen“ Schalter für sie hat (es fragt dann pebsEinstellungenPlatz() ab).
//   einstHilfe – Erklärung zu den Einstellungen (HTML), steht bei offenen Einstellungen als erster Abschnitt.
//   geaendert – oranger Punkt am Zahnrad (nicht gespeicherte Änderungen).
//   schonen – true: Erklärungen und Einstellungen nur bei Änderung neu setzen, die Einstellungen nie, während darin
//            getippt wird (für Karten, die nur Teile neu zeichnen und ihre Klicks an der Wurzel abfangen).
//   neu    – zeichnet die Karte neu, wenn ein Bereich auf- oder zugeht. Fehlt neu (Karten, die ihr Gerüst nur einmal bauen),
//            zeichnet nur der Baustein seine Zeile und Bereiche neu.
//   In der Karte außerdem: pebsEinstellungenPlatz() { return PebsLeiste.platz(this); }
// Der Baustein hält seine Zeile und die beiden Bereiche in einem eigenen Knoten und setzt ihn nach jedem Zeichnen wieder
// an den Anfang – so überleben die Schalter von „peBs Menü-Zahlen“ das Neuzeichnen. Offen/zu merkt er sich selbst:
// PebsLeiste.offen(karte, "einst" | "hilfe") und PebsLeiste.oeffnen(karte, name, auf = true, zeichnen = true).
class PebsLeiste {
  static stand(karte) {
    return (karte._pl ||= { hilfe: false, einst: false, mz: 0, knoten: null, opt: {}, gebunden: false });
  }

  static offen(karte, name) { return !!PebsLeiste.stand(karte)[name === "hilfe" ? "hilfe" : "einst"]; }

  static oeffnen(karte, name, auf = true, zeichnen = true) {
    const p = PebsLeiste.stand(karte), n = name === "hilfe" ? "hilfe" : "einst";
    if (p[n] === !!auf) return;
    p[n] = !!auf;
    if (!zeichnen) return;
    if (typeof p.opt.neu === "function") p.opt.neu(); else PebsLeiste.zeichnen(karte, p.opt); // ohne „neu“ zeichnet nur der Baustein neu
  }

  // Für „peBs Menü-Zahlen“ (ab 2.14.0): Platz für seine Schalter, solange die Einstellungen offen sind
  static platz(karte) {
    const p = PebsLeiste.stand(karte), neu = !PebsLeiste.mzDa(p);
    p.mz = Date.now();
    if (neu && p.knoten) PebsLeiste.leiste(karte); // jetzt ist bekannt, dass es Schalter gibt: Zahnrad zeigen
    return p.einst && p.knoten ? p.knoten.querySelector("#pl-mz") : null;
  }

  static mzDa(p) { return Date.now() - p.mz < 20000; }

  static esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  static bauen(karte) {
    const p = PebsLeiste.stand(karte);
    if (p.knoten) return p.knoten;
    const k = p.knoten = document.createElement("div");
    k.id = "pl";
    const zu = (name, icon, text) => `<div id="pl-${name}" class="pl pl-${name}" hidden><button type="button" class="pl-zu" data-pl="${name}-zu" title="${text} schließen"><ha-icon icon="${icon}"></ha-icon><span>${text}</span><i class="pl-version"></i><b>▴</b></button><div id="pl-${name}-inhalt" class="pl-inhalt"></div>${name === "einst" ? `<div id="pl-mz" class="pl-inhalt pl-mz"></div>` : ""}<button type="button" class="pl-zu unten" data-pl="${name}-zu" data-unten="1" title="${text} schließen"><b>▴</b>${text} schließen</button></div>`;
    k.innerHTML = `<style>${PebsLeiste.stil()}</style><div id="pl-leiste"></div>${zu("hilfe", "mdi:help-circle-outline", "Erklärungen")}${zu("einst", "mdi:cog-outline", "Einstellungen")}`;
    return k;
  }

  static binden(karte) {
    const p = PebsLeiste.stand(karte), w = karte.shadowRoot;
    if (p.gebunden || !w || typeof w.addEventListener !== "function") return;
    p.gebunden = true;
    w.addEventListener("click", (ev) => {
      const el = (ev.composedPath?.() || []).find((x) => x?.dataset?.pl);
      if (!el || !p.knoten?.contains(el)) return;
      ev.stopPropagation();
      const a = el.dataset.pl;
      if (a === "hilfe") PebsLeiste.oeffnen(karte, "hilfe", !p.hilfe);
      else if (a === "einst") PebsLeiste.oeffnen(karte, "einst", !p.einst);
      else if (a === "hilfe-zu" || a === "einst-zu") {
        PebsLeiste.oeffnen(karte, a.startsWith("hilfe") ? "hilfe" : "einst", false);
        // unten geschlossen: die Zeile mit den Zeichen wieder ins Bild holen (nur so weit wie nötig)
        if (el.dataset.unten) {
          const z = p.knoten.querySelector("#pl-leiste");
          if (typeof PebsPosition !== "undefined" && PebsPosition.zeigen) PebsPosition.zeigen(z);
        }
      }
    }, true);
  }

  static leiste(karte) {
    const p = PebsLeiste.stand(karte), o = p.opt, ziel = p.knoten.querySelector("#pl-leiste");
    const mitHilfe = typeof o.hilfe === "function", mitEinst = typeof o.einst === "function" || PebsLeiste.mzDa(p);
    if (!mitEinst && p.einst) p.einst = false;
    const html = !mitHilfe && !mitEinst ? "" : `<div class="pl-leiste">${mitHilfe ? `<button type="button" class="pl-knopf pl-k-hilfe${p.hilfe ? " an" : ""}" data-pl="hilfe" aria-expanded="${p.hilfe}" aria-label="Erklärungen" title="Erklärungen zu dem, was gerade offen ist"><ha-icon icon="mdi:help-circle-outline"></ha-icon></button>` : ""}${mitEinst ? `<button type="button" class="pl-knopf pl-k-einst${p.einst ? " an" : ""}" data-pl="einst" aria-expanded="${p.einst}" aria-label="Einstellungen" title="Einstellungen${o.geaendert ? " – nicht gespeicherte Änderungen" : ""}"><ha-icon icon="mdi:cog-outline"></ha-icon>${o.geaendert ? `<span class="pl-punkt">•</span>` : ""}</button>` : ""}</div>`;
    if (p.leisteHtml !== html) { ziel.innerHTML = html; p.leisteHtml = html; }
  }

  static zeichnen(karte, opt = {}) {
    const w = karte.shadowRoot;
    if (!w || typeof document === "undefined" || typeof w.insertBefore !== "function") return; // Tests ohne echtes DOM: ohne Zeile
    const p = PebsLeiste.stand(karte);
    p.opt = opt;
    const k = PebsLeiste.bauen(karte);
    PebsLeiste.binden(karte);
    if (w.firstChild !== k) w.insertBefore(k, w.firstChild);
    // Versionsnummer der Karte rechts in der Kopfzeile beider Bereiche (opt.version), statt unten in den Erklärungen
    k.querySelectorAll(".pl-version").forEach((v) => { const nr = opt.version || karte.pebsVersion; const s = nr ? `Version ${nr}` : ""; if (v.textContent !== s) v.textContent = s; });
    PebsLeiste.leiste(karte);
    const teil = (titel, html) => (html ? `<div class="pl-teil"><div class="pl-titel">${titel}</div>${html}</div>` : "");
    const hilfe = k.querySelector("#pl-hilfe"), einst = k.querySelector("#pl-einst");
    // zuerst die Einstellungen: Ihre Erklärung („Zu den Einstellungen“) kann dabei erst entstehen
    einst.hidden = !p.einst;
    const eigen = p.einst && typeof opt.einst === "function" ? opt.einst() || "" : "";
    const ziel = k.querySelector("#pl-einst-inhalt");
    // schonen: Bereich nur bei Änderung neu setzen und nie, während darin getippt wird (Karten, die nur Teile neu zeichnen)
    const aktiv = w.activeElement, tippt = opt.schonen && aktiv && ziel.contains(aktiv) && /^(INPUT|TEXTAREA|SELECT)$/.test(aktiv.tagName);
    if (!(opt.schonen && (tippt || p.einstHtml === eigen))) { ziel.innerHTML = eigen; p.einstHtml = eigen; }
    ziel.hidden = !eigen;
    const hilfeAuf = p.hilfe && typeof opt.hilfe === "function";
    hilfe.hidden = !hilfeAuf;
    const hilfeHtml = hilfeAuf
      ? (p.einst && opt.einstHilfe ? teil("Zu den Einstellungen", typeof opt.einstHilfe === "function" ? opt.einstHilfe() : opt.einstHilfe) : "")
        + (opt.hilfe() || []).filter(Boolean).map(([t, h]) => teil(t, h)).join("")
      : "";
    // schonen: Aufgeklapptes bleibt offen, solange sich der Text nicht ändert
    if (!(opt.schonen && p.hilfeHtml === hilfeHtml)) { k.querySelector("#pl-hilfe-inhalt").innerHTML = hilfeHtml; p.hilfeHtml = hilfeHtml; }
  }

  static stil() {
    const grund = "var(--card-background-color, var(--ha-card-background, #fff))";
    return `
      #pl { display: block; color: var(--primary-text-color); font-size: 14px; }
      .pl-leiste { display: flex; justify-content: flex-end; align-items: center; gap: 2px; min-height: 32px; padding: 0 8px; }
      .pl-knopf { position: relative; flex: none; display: flex; align-items: center; justify-content: center; width: 40px; height: 32px; padding: 0; border: 0; border-radius: 8px; background: none; color: var(--secondary-text-color); cursor: pointer; --mdc-icon-size: 20px; }
      .pl-knopf:hover, .pl-knopf:focus-visible { color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 10%, transparent); outline: none; }
      .pl-knopf.pl-k-einst.an { color: #1976d2; } .pl-knopf.pl-k-hilfe.an { color: var(--success-color, #43a047); }
      .pl-punkt { position: absolute; top: -2px; right: 4px; font-size: 20px; line-height: 1; color: var(--accent-color, #ff9800); }
      .pl { --pl-farbe: #1976d2; --pl-grund: color-mix(in srgb, var(--primary-text-color) 7%, ${grund}); --pl-kopf: color-mix(in srgb, var(--primary-text-color) 28%, ${grund});
        margin: 0 8px 8px; border: 2px solid var(--pl-farbe); border-radius: 12px; overflow: hidden; background: var(--pl-grund); color: var(--primary-text-color); }
      .pl[hidden], .pl-inhalt[hidden] { display: none; }
      .pl-hilfe { --pl-farbe: var(--success-color, #43a047); --pl-grund: color-mix(in srgb, var(--success-color, #43a047) 9%, ${grund}); --pl-kopf: color-mix(in srgb, var(--success-color, #43a047) 46%, ${grund}); }
      .pl-zu { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 26px; margin: 0; padding: 2px 12px; border: 0; border-radius: 0; background: var(--pl-farbe); font: inherit; font-size: 13px; font-weight: 600; color: #fff; cursor: pointer; text-align: left; --mdc-icon-size: 16px; }
      .pl-zu span { flex: 1; min-width: 0; } .pl-zu .pl-version { flex: none; font-style: normal; font-weight: 400; font-size: 12px; opacity: .9; } .pl-zu b { flex: none; font-size: 13px; padding: 0 6px; }
      .pl-zu.unten { justify-content: center; font-weight: 500; } .pl-zu.unten b { padding: 0 6px 0 0; }
      .pl-inhalt { padding: 6px 12px 8px; } .pl-mz:empty { display: none; } .pl-inhalt:not([hidden]) + .pl-mz { border-top: 1px solid var(--divider-color); }
      .pl-titel { margin: 10px -12px 4px; padding: 6px 12px; background: var(--pl-kopf); font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--primary-text-color); }
      .pl-hilfe .pl-inhalt { padding-top: 0; } .pl-hilfe .pl-teil:first-child > .pl-titel { margin-top: 0; }
      .pl-einst #pl-einst-inhalt h3, .pl-einst #pl-einst-inhalt h4 { margin: 14px -12px 8px; padding: 6px 12px; background: var(--pl-kopf); font-size: 13.5px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
      .pl-einst #pl-einst-inhalt > :first-child > h4:first-child, .pl-einst #pl-einst-inhalt > h4:first-child { margin-top: -6px; }
      /* Einstellungen, die die Karte bisher als eigenen Kasten (.einst) in sich zeigte: ohne dessen Rahmen */
      #pl .pl-einst .einst { border: 0; border-radius: 0; padding: 0; margin: 0; background: none; }
      /* Einstellungen, die die Karte bisher als Fenster (.dialog) zeigte: hier ohne Kasten, Schatten und feste Breite */
      #pl .pl-einst .dialog { position: static; width: auto; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; border-radius: 0; box-shadow: none; background: none; overflow: visible; transform: none; animation: none; }
      /* … oder als Kasten in der Kopfzeile (.panel.settings mit eigener Überschrift .p-title) */
      #pl .pl-einst .panel { max-width: none; margin: 0; padding: 0; border: 0; border-radius: 0; box-shadow: none; background: none; }
      #pl .pl-einst .panel > .p-title:first-child { display: none; }
      /* Erklärungen als Zeilen – gleich, wie die Karte ihre zugeklappten Erklärungen baut (details.pebs-hilfe, .hilfe, .erkl …) */
      #pl .pl-hilfe details { margin: 0; padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none; }
      #pl .pl-hilfe details + details { border-top: 1px solid color-mix(in srgb, var(--pl-farbe) 18%, transparent); }
      #pl .pl-hilfe details > summary { display: flex; align-items: center; gap: 6px; margin: 0; padding: 8px 0; font-size: 14px; font-weight: 400; color: var(--primary-text-color); cursor: pointer; list-style: none; }
      #pl .pl-hilfe details > summary::-webkit-details-marker { display: none; }
      #pl .pl-hilfe details > summary ha-icon { --mdc-icon-size: 18px; flex: none; color: var(--secondary-text-color); transform: none; }
      #pl .pl-hilfe details > summary .pebs-hilfe-pfeil, #pl .pl-hilfe details > summary .pfeil, #pl .pl-hilfe details > summary ha-icon[icon^="mdi:chevron"] { display: none; }
      #pl .pl-hilfe details > :not(summary) { font-size: 13.5px; line-height: 1.45; color: var(--primary-text-color); }
      #pl .pl-hilfe details ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; }
      #pl .pl-hilfe details p { margin: 6px 0 0; }
      /* Aufklappbare Zeilen hinterlegt: zugeklappt grau, aufgeklappt oben und unten in der Farbe des Bereichs (hellgrün bzw. hellblau) */
      .pl { --pl-zeile: color-mix(in srgb, var(--primary-text-color) 9%, var(--pl-grund)); --pl-zeile-offen: color-mix(in srgb, var(--pl-farbe) 26%, var(--pl-grund)); }
      #pl .pl details > summary { background-color: var(--pl-zeile); }
      #pl .pl details[open] > summary, #pl .pl details[open]::after { background-color: var(--pl-zeile-offen); }
      #pl .pl details[open]::after { border-top: 0; color: var(--primary-text-color); }
      #pl .pl-hilfe details > summary { margin: 0 -12px; padding: 4px 42px 4px 12px; min-height: 0; }
      #pl .pl-hilfe details > summary::after { right: 12px; }
      #pl .pl-hilfe details[open]::after { margin: 10px -12px 0; padding: 2px 42px 2px 12px; background-position: right 12px center; }
      #pl .pl-einst details[open]::after { padding-top: 2px; padding-bottom: 2px; }
      /* Keine feinen Trennlinien zwischen den Abschnitten der Einstellungen: Die Überschriften-Balken trennen schon */
      #pl .pl-einst #pl-einst-inhalt section { border-top: 0; border-bottom: 0; margin: 0; padding: 0; }
      /* Kein Leerraum vor den Überschriften-Balken: oben direkt unter der Kopfzeile, dazwischen nur 6 px Luft zum Inhalt davor */
      #pl .pl-einst .pl-inhalt { padding-top: 0; }
      #pl .pl-einst #pl-einst-inhalt h3, #pl .pl-einst #pl-einst-inhalt h4 { margin-top: 6px; }
      #pl .pl-einst #pl-einst-inhalt > :first-child > h3:first-child, #pl .pl-einst #pl-einst-inhalt > :first-child > h4:first-child, #pl .pl-einst #pl-einst-inhalt > h3:first-child, #pl .pl-einst #pl-einst-inhalt > h4:first-child { margin-top: 0; }
      #pl .pl-einst #pl-einst-inhalt section > :last-child { margin-bottom: 0; }
      #pl .pl-einst #pl-einst-inhalt hr { display: none; }
      #pl .pl-hilfe details > :not(summary) { margin-top: 8px; }
      @media print { #pl { display: none; } }
    `;
  }
}
// ------------------------------------------------------------------ Ende „Fragezeichen und Zahnrad“

// ------------------------------------------------------------------ Animierter Aktualisieren-Knopf (gleich in allen peBs-Karten)
// Knöpfe, die Daten neu holen, tragen data-pebs-ak. Gedrückt dreht sich das ⟳, ein Lichtstreifen läuft über den Knopf und
// dort steht „Wird aktualisiert …“; danach steht kurz „Aktualisiert“ mit ✓ (grün) oder „Nicht aktualisiert“ (rot, Grund
// darunter). Läuft eine Aktualisierung im Hintergrund (Zeitplan, anderes Gerät), setzt die Karte data-pebs-ak="laeuft" –
// dann dreht sich der Knopf ebenso (ohne ✓ am Ende). Der Zustand hängt am Merkmal des Knopfs (Aktion,
// Kennung, Beschriftung) und übersteht das Neuzeichnen der Karte; die Drehung läuft dabei ohne Sprung weiter. Eigene
// Texte: data-pebs-ak-text="Wird eingelesen …|Eingelesen|Nicht eingelesen" am Knopf oder optionen beim Drücken.
// Einbinden: PebsAktualisieren.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
// Drücken: PebsAktualisieren.anbinden(wurzel).aktualisieren(knopf, arbeit, optionen). arbeit() meldet: false = nicht
// aktualisiert, Text = nicht aktualisiert mit Grund, Fehler werfen = nicht aktualisiert mit Fehlertext, null = abgebrochen
// (keine Anzeige), alles andere = aktualisiert. optionen: { laeuft, ok, fehler } ersetzt die Texte; warten (ms, Standard
// 15 s): so lange weiterdrehen, wie die Karte den Knopf danach noch als laufend zeigt.
class PebsAktualisieren {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let a = PebsAktualisieren.gebunden.get(wurzel);
    if (!a) {
      a = new PebsAktualisieren(wurzel);
      PebsAktualisieren.gebunden.set(wurzel, a);
    }
    return a;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.staende = new Map(); // Merkmal → { phase, beginn, texte, grund }
    this.extern = new Map(); // Merkmal → Beginn einer Aktualisierung, die die Karte als laufend zeigt
    this.geaendert = new Set();
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsAktualisieren.STIL);
      wurzel.adoptedStyleSheets = [...wurzel.adoptedStyleSheets, blatt];
    } catch (e) {
      /* ohne eigenen Stil: nur Symbol und Text wechseln */
    }
    this.beobachter = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => this.anwenden());
    this.anwenden();
  }

  static merkmal(knopf) {
    if (knopf._pebsAk) return knopf._pebsAk.merkmal;
    const attr = (el) => [...el.attributes]
      .filter((a) => /^(data-|id$|name$|value$|type$)/.test(a.name) && !a.name.startsWith("data-pebs-"))
      .map((a) => `${a.name}=${a.value}`).join(",");
    const teile = [`${knopf.tagName}[${attr(knopf)}]`];
    for (let el = knopf.parentElement; el; el = el.parentElement) {
      const d = el.dataset || {};
      if (d.id || d.key || d.uid) {
        teile.push(`${el.tagName}[${d.id || ""},${d.key || ""},${d.uid || ""}]`);
        break;
      }
    }
    teile.push((knopf.textContent || "").trim());
    return teile.join("|");
  }

  static texte(knopf, s) {
    const [laeuft, ok, fehler] = String(knopf.getAttribute("data-pebs-ak-text") || "").split("|");
    const eigen = Object.fromEntries(Object.entries({ laeuft, ok, fehler }).filter(([, t]) => t));
    return { ...PebsAktualisieren.TEXTE, ...eigen, ...(s ? s.texte : {}) };
  }

  // Zeigt die Karte den Knopf (nach dem Neuzeichnen) als laufend?
  laeuftExtern(merkmal) {
    if (typeof this.wurzel.querySelectorAll !== "function") return false;
    return [...this.wurzel.querySelectorAll('[data-pebs-ak="laeuft"]')].some((k) => PebsAktualisieren.merkmal(k) === merkmal);
  }

  // arbeit ausführen und den Stand am Knopf zeigen
  async aktualisieren(knopf, arbeit, optionen = {}) {
    if (!knopf || !knopf.isConnected) return arbeit();
    if (!knopf.hasAttribute("data-pebs-ak")) knopf.setAttribute("data-pebs-ak", "");
    const merkmal = PebsAktualisieren.merkmal(knopf);
    const alt = this.staende.get(merkmal);
    if (alt && alt.phase === "laeuft") return undefined; // läuft schon
    clearTimeout(alt?.uhr);
    const { warten = 15000, ...texte } = optionen || {};
    const s = { merkmal, phase: "laeuft", beginn: this.extern.get(merkmal) ?? Date.now(), grund: "", texte };
    this.staende.set(merkmal, s);
    this.anwenden();
    const start = Date.now();
    let ergebnis;
    let grund = "";
    try {
      ergebnis = await arbeit();
    } catch (e) {
      ergebnis = false;
      grund = String(e?.message || e || "");
    }
    if (ergebnis === null && !grund) {
      if (this.staende.get(merkmal) === s) this.loesen(merkmal);
      return null;
    }
    if (typeof ergebnis === "string") grund = ergebnis;
    const ok = ergebnis !== false && typeof ergebnis !== "string" && !grund;
    const rest = 1000 - (Date.now() - start); // mindestens eine Umdrehung – man sieht, dass der Druck ankam
    if (rest > 0) await new Promise((fertig) => setTimeout(fertig, rest));
    // Zeigt die Karte noch „läuft“ (Arbeit im Hintergrund), weiterdrehen, bis sie fertig meldet
    const bis = Date.now() + warten;
    while (ok && this.staende.get(merkmal) === s && Date.now() < bis && this.laeuftExtern(merkmal)) {
      await new Promise((fertig) => setTimeout(fertig, 250));
    }
    if (this.staende.get(merkmal) !== s) return ergebnis;
    this.extern.delete(merkmal); // das ✓ kommt von hier, nicht noch einmal vom Ende im Hintergrund
    s.phase = ok ? "ok" : "fehler";
    s.grund = ok ? "" : grund;
    this.anwenden();
    s.uhr = setTimeout(() => {
      if (this.staende.get(merkmal) === s) this.loesen(merkmal);
    }, ok ? 2200 : 6000);
    return ergebnis;
  }

  loesen(merkmal) {
    clearTimeout(this.staende.get(merkmal)?.uhr);
    this.staende.delete(merkmal);
    this.anwenden();
  }

  anwenden() {
    if (!this.wurzel || typeof this.wurzel.querySelectorAll !== "function") return;
    this.beobachter?.disconnect();
    try {
      const jetzt = Date.now();
      const knoepfe = [...this.wurzel.querySelectorAll("[data-pebs-ak]")];
      const gesehen = new Map(); // Merkmal → läuft laut Karte
      for (const k of knoepfe) {
        const m = PebsAktualisieren.merkmal(k);
        gesehen.set(m, gesehen.get(m) || k.getAttribute("data-pebs-ak") === "laeuft");
      }
      // Lauf im Hintergrund zu Ende (oder Knopf nicht mehr zu sehen): einfach wieder normal – das ✓ gibt es nur nach dem Drücken
      for (const m of this.extern.keys()) {
        if (!gesehen.get(m)) this.extern.delete(m);
      }
      for (const [m, laeuft] of gesehen) {
        if (laeuft && !this.extern.has(m)) this.extern.set(m, this.staende.get(m)?.beginn ?? jetzt);
      }
      for (const k of this.geaendert) {
        if (!k.isConnected) {
          k._pebsAkGrund?.remove();
          this.geaendert.delete(k);
        }
      }
      for (const k of knoepfe) {
        const m = PebsAktualisieren.merkmal(k);
        const s = this.staende.get(m);
        const phase = s ? s.phase : this.extern.has(m) ? "laeuft" : "";
        this.zeigen(k, phase, s, s?.beginn ?? this.extern.get(m) ?? jetzt);
      }
    } finally {
      this.beobachter?.observe(this.wurzel, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-pebs-ak"] });
    }
  }

  zeigen(k, phase, s, beginn) {
    if (!phase) {
      if (k._pebsAk) this.zuruecksetzen(k);
      return;
    }
    const grund = phase === "fehler" && s ? s.grund : "";
    if (!k._pebsAk) {
      k._pebsAk = {
        merkmal: PebsAktualisieren.merkmal(k), html: k.innerHTML, phase: "", grund: "",
        titel: k.getAttribute("title"), aria: k.getAttribute("aria-label"),
      };
      this.geaendert.add(k);
    }
    if (k._pebsAk.phase === phase && k._pebsAk.grund === grund) return;
    if (phase === "laeuft" && k._pebsAk.phase !== "laeuft") {
      k.style.setProperty("--pebs-ak-phase", `-${(Date.now() - beginn) % 1000}ms`); // Drehung ohne Sprung fortsetzen
    }
    k._pebsAk.phase = phase;
    k._pebsAk.grund = grund;
    const texte = PebsAktualisieren.texte(k, s);
    const vorlage = document.createElement("template");
    vorlage.innerHTML = k._pebsAk.html;
    const inhalt = vorlage.content;
    const symbol = { laeuft: "mdi:refresh", ok: "mdi:check", fehler: "mdi:alert-circle-outline" }[phase];
    let ikon = inhalt.querySelector("ha-icon");
    if (!ikon) {
      ikon = document.createElement("ha-icon");
      const anderes = inhalt.querySelector("ha-svg-icon, svg");
      if (anderes) anderes.replaceWith(ikon);
      else inhalt.prepend(ikon);
    }
    ikon.setAttribute("icon", symbol);
    ikon.classList.add("pebs-ak-ikon");
    // Beschriftung: der erste Text außerhalb des Symbols bekommt den neuen Text (Leerzeichen davor und danach bleiben),
    // weitere Texte werden leer
    let beschriftet = false;
    const gang = document.createTreeWalker(inhalt, NodeFilter.SHOW_TEXT);
    for (let t = gang.nextNode(); t; t = gang.nextNode()) {
      if (ikon.contains(t) || !t.nodeValue.trim()) continue;
      const [, vor, , nach] = t.nodeValue.match(/^(\s*)([\s\S]*?)(\s*)$/);
      t.nodeValue = beschriftet ? "" : vor + texte[phase] + nach;
      beschriftet = true;
    }
    k.replaceChildren(inhalt);
    k.classList.remove("pebs-ak-laeuft", "pebs-ak-ok", "pebs-ak-fehler");
    k.classList.add(`pebs-ak-${phase}`);
    k.classList.toggle("pebs-ak-rund", !beschriftet);
    if (phase === "laeuft") k.setAttribute("aria-busy", "true");
    else k.removeAttribute("aria-busy");
    const titel = grund ? `${texte[phase]}: ${grund}` : texte[phase];
    k.setAttribute("title", titel);
    if (!beschriftet) k.setAttribute("aria-label", titel);
    k._pebsAkGrund?.remove();
    k._pebsAkGrund = null;
    if (grund && beschriftet) {
      const g = document.createElement("span");
      g.className = "pebs-ak-grund";
      g.setAttribute("role", "alert");
      g.textContent = grund;
      if (k.parentElement) k.parentElement.appendChild(g); // unter die Knopfreihe, nicht zwischen die Knöpfe
      else k.insertAdjacentElement("afterend", g);
      k._pebsAkGrund = g;
    }
  }

  zuruecksetzen(k) {
    const a = k._pebsAk;
    k._pebsAkGrund?.remove();
    k.innerHTML = a.html;
    k.classList.remove("pebs-ak-laeuft", "pebs-ak-ok", "pebs-ak-fehler", "pebs-ak-rund");
    k.removeAttribute("aria-busy");
    k.style.removeProperty("--pebs-ak-phase");
    if (a.titel === null) k.removeAttribute("title");
    else k.setAttribute("title", a.titel);
    if (a.aria === null) k.removeAttribute("aria-label");
    else k.setAttribute("aria-label", a.aria);
    delete k._pebsAk;
    delete k._pebsAkGrund;
    this.geaendert.delete(k);
  }
}
PebsAktualisieren.gebunden = new WeakMap();
PebsAktualisieren.TEXTE = { laeuft: "Wird aktualisiert …", ok: "Aktualisiert", fehler: "Nicht aktualisiert" };
PebsAktualisieren.STIL = `
  [data-pebs-ak] { transition:transform .12s ease, background-color .25s ease, border-color .25s ease, color .25s ease; }
  [data-pebs-ak]:active { transform:scale(.94); }
  [data-pebs-ak] ha-icon { display:inline-flex; transition:transform .45s ease; }
  @media (hover: hover) {
    [data-pebs-ak]:not(.pebs-ak-laeuft, .pebs-ak-ok, .pebs-ak-fehler, :disabled):hover ha-icon { transform:rotate(180deg); }
  }
  .pebs-ak-laeuft, .pebs-ak-ok, .pebs-ak-fehler { position:relative; overflow:hidden; opacity:1 !important; }
  .pebs-ak-laeuft { pointer-events:none; cursor:progress; }
  .pebs-ak-laeuft .pebs-ak-ikon { animation:pebs-ak-drehen 1s linear infinite; animation-delay:var(--pebs-ak-phase, 0ms); }
  .pebs-ak-laeuft:not(.pebs-ak-rund)::after {
    content:""; position:absolute; inset:0; border-radius:inherit; pointer-events:none;
    background:linear-gradient(105deg, transparent 30%, rgba(255,255,255,.5) 50%, transparent 70%) no-repeat;
    background:linear-gradient(105deg, transparent 30%, color-mix(in srgb, currentColor 40%, transparent) 50%, transparent 70%) no-repeat;
    background-size:250% 100%; animation:pebs-ak-streifen 1.4s ease-in-out infinite;
  }
  .pebs-ak-laeuft.pebs-ak-rund { color:var(--primary-color, #03a9f4) !important; animation:pebs-ak-puls 1.2s ease-out infinite; }
  .pebs-ak-ok { background:var(--success-color, #43a047) !important; border-color:var(--success-color, #43a047) !important; color:#fff !important; }
  .pebs-ak-fehler { background:var(--error-color, #db4437) !important; border-color:var(--error-color, #db4437) !important; color:#fff !important;
    animation:pebs-ak-wackeln .45s ease-in-out; }
  .pebs-ak-ok .pebs-ak-ikon { animation:pebs-ak-hupf .5s cubic-bezier(.3, 1.6, .5, 1) both; }
  .pebs-ak-grund { display:block; flex-basis:100%; margin-top:4px; color:var(--error-color, #db4437); font-size:.8rem; line-height:1.3; }
  @keyframes pebs-ak-drehen { to { transform:rotate(360deg); } }
  @keyframes pebs-ak-streifen { from { background-position:130% 0; } to { background-position:-30% 0; } }
  @keyframes pebs-ak-puls {
    from { box-shadow:0 0 0 0 rgba(3, 169, 244, .45); box-shadow:0 0 0 0 color-mix(in srgb, var(--primary-color, #03a9f4) 45%, transparent); }
    to { box-shadow:0 0 0 10px rgba(3, 169, 244, 0); box-shadow:0 0 0 10px color-mix(in srgb, var(--primary-color, #03a9f4) 0%, transparent); }
  }
  @keyframes pebs-ak-hupf { from { transform:scale(.2) rotate(-120deg); opacity:0; } to { transform:none; opacity:1; } }
  @keyframes pebs-ak-wackeln { 20%, 60% { transform:translateX(-3px); } 40%, 80% { transform:translateX(3px); } }
  @media (prefers-reduced-motion: reduce) {
    .pebs-ak-laeuft .pebs-ak-ikon { animation-duration:2.5s; }
    .pebs-ak-laeuft::after, .pebs-ak-laeuft.pebs-ak-rund, .pebs-ak-ok .pebs-ak-ikon, .pebs-ak-fehler { animation:none; }
  }
`;

// ------------------------------------------------------------------ Zeile „Zuletzt aktualisiert“ (gleich in allen peBs-Karten)
// Steht neben jedem Aktualisieren-Knopf: immer mit Datum und Uhrzeit, z. B. „Zuletzt aktualisiert: 27.12.2026, 17:13 Uhr“.
// zeit: ISO-Text, Millisekunden oder leer (dann „noch nie“). Reiner Text ohne HTML.
const pebsStand = (zeit) => {
  const d = new Date(typeof zeit === "string" ? zeit.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d)/, "$1T") : zeit || NaN);
  if (Number.isNaN(d.getTime())) return "Zuletzt aktualisiert: noch nie";
  const z = (n) => String(n).padStart(2, "0");
  return `Zuletzt aktualisiert: ${z(d.getDate())}.${z(d.getMonth() + 1)}.${d.getFullYear()}, ${z(d.getHours())}:${z(d.getMinutes())} Uhr`;
};

// ------------------------------------------------------------------ Weitergeben (gleich in allen peBs-Karten)
// Unter jeder Einschätzung und jedem Eintrag – Befunden, Hinweisen, Empfehlungen, Fristen, Buchungen, Antworten von
// Claude … – stehen vier Knöpfe: „Kopieren“ legt Titel und Text in die Zwischenablage (auch ohne HTTPS). „Teilen“ schickt
// sie an eine App: in der Android-App von Home Assistant über die Android-Auswahl „Teilen mit …“ (ein intent:-Link, den
// die App an Android weiterreicht), im Browser mit HTTPS über die Teilen-Funktion des Systems, sonst wird kopiert.
// „Als Aufgabe“ öffnet das Formular „Neue Aufgabe“ von peBs Familienaufgaben vorausgefüllt über der Seite (ohne
// Familienaufgaben fehlt der Knopf). „Claude fragen“ schickt eine Frage samt Text des Eintrags an den peBs Assistenten
// (Dienst frage); dieselbe Claude-Aufgabe, die dort die Dokumente auswertet, beantwortet sie. Frage, Stand und Antwort
// stehen danach unter dem Eintrag (Websocket pebs_assistent/fragen) – die Antwort wieder mit Kopieren, Teilen, Als
// Aufgabe. Unter der letzten Antwort steht „Antworten“: Das Feld öffnet sich genau dort, die Antwort geht mit
// antwort_auf als weitere Frage zum selben Eintrag (Assistent ab 1.68.0). Mit erledigen = { domain, ziel, was } – nur
// bei Einträgen, die sich abhaken lassen, z. B. offenen Hinweisen – darf Claude den Eintrag abhaken, wenn die Frage
// sagt, dass er erledigt ist: Der Assistent ruft dann <domain>.eintrag_erledigt auf (ziel, auftrag, grund, antwort →
// ok, text, ziele); das Ergebnis steht unter der Antwort, mit „Rückgängig“ (Dienst auftrag, aktion erledigt_zurueck).
// Angelegte Aufgaben merkt sich peBs Familienaufgaben (ab 1.13.0, Feld „verweis“ = Schlüssel des Eintrags,
// Dienst verweise): Unter dem Eintrag steht dann auf jedem Gerät „Als Aufgabe angelegt: …“ mit Link, erledigte mit
// „erledigt“, gelöschte nicht mehr (bei älteren Fassungen nur auf dem Gerät, das sie angelegt hat).
// Karte: PebsWeitergeben.knoepfe(this, { id, titel, text, quelle, tags, aufgabe, notiz, kopieren, betreff, frist,
// geplant, fragen, dom }[, { klasse, kompakt }]) gibt die Leiste als HTML zurück – id = fester Schlüssel des Eintrags
// (sonst der Titel), quelle = Name der Integration, aufgabe = Titel der Aufgabe (sonst titel), notiz = Notiz der Aufgabe
// (sonst Titel, Text und Herkunft), kopieren = nur dieser Text beim Kopieren, frist bzw. geplant = Frist bzw. Termin der
// Aufgabe (JJJJ-MM-TT; vergangene Daten bleiben leer), fragen: false = ohne „Claude fragen“ (z. B. wo die Karte eigene
// Rückfragen hat), dom: true bzw. ein CSS-Selektor = den Text erst beim Tippen aus dem umgebenden Bereich lesen (was
// dort zu sehen ist, ohne Knöpfe und Eingabefelder) – für Abschnitte, deren Text sich schwer zusammensetzen lässt.
// Klicks und Eingaben fängt der Baustein selbst an this.shadowRoot ab, in der Erfassungsphase – so klappt ein
// umgebender Klick-Bereich nichts auf oder zu. PebsWeitergeben.text(...teile) setzt Zeilen ohne leere Teile zusammen.
class PebsWeitergeben {
  static knoepfe(karte, e, opt = {}) {
    if (!karte || !e || !(e.titel || e.text)) return "";
    const k = PebsWeitergeben.schluessel(e);
    PebsWeitergeben.ablegen(karte, k, e);
    PebsWeitergeben.binden(karte);
    if (!PebsWeitergeben.karten) PebsWeitergeben.karten = new Set();
    PebsWeitergeben.karten.add(karte);
    PebsWeitergeben.verweiseLaden(karte);
    const esc = PebsWeitergeben.esc;
    const knopf = (art, icon, text, hinweis) => `<button type="button" class="pebs-wg-knopf" data-pebs-wg="${art}" data-pebs-wg-k="${k}" title="${esc(hinweis)}"><ha-icon icon="${icon}"></ha-icon><span>${text}</span></button>`;
    const fragen = PebsWeitergeben.fragenDa(karte, e);
    if (fragen) PebsWeitergeben.fragenLaden(karte, e.quelle);
    const klassen = ["pebs-wg", opt.klasse || "", opt.kompakt ? "pebs-wg-kompakt" : ""].filter(Boolean).join(" ");
    return `<div class="${esc(klassen)}" data-pebs-wg-leiste="${k}">`
      + knopf("kopieren", "mdi:content-copy", "Kopieren", "Text in die Zwischenablage kopieren")
      + knopf("teilen", "mdi:share-variant", "Teilen", "An eine App senden, z. B. WhatsApp oder E-Mail")
      + (PebsWeitergeben.aufgabenDa(karte) ? knopf("aufgabe", "mdi:clipboard-plus-outline", "Als Aufgabe", "Als Aufgabe in peBs Familienaufgaben anlegen – das Formular öffnet sich vorausgefüllt") : "")
      + (fragen ? knopf("fragen", "mdi:chat-question-outline", "Claude fragen", "Frage zu diesem Eintrag an Claude – die Antwort erscheint hier") : "")
      + `<div class="pebs-wg-unten" data-pebs-wg-unten="${k}">${PebsWeitergeben.untenHtml(karte, k, e)}</div></div>`;
  }

  // Zeilen zusammensetzen: leere Teile fallen weg, Listen werden aufgelöst
  static text(...teile) {
    return teile.flat(3).map((t) => (t === null || t === undefined || t === false ? "" : String(t).trim())).filter(Boolean).join("\n");
  }

  static schluessel(e) {
    const s = `${e.quelle || ""}|${e.id || e.titel || e.text || ""}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `w${h.toString(36)}`;
  }

  static ablegen(karte, k, e) {
    if (!karte.__pebsWg) karte.__pebsWg = new Map();
    const m = karte.__pebsWg;
    m.delete(k);
    m.set(k, e);
    if (m.size > 800) [...m.keys()].slice(0, 400).forEach((alt) => m.delete(alt));
  }

  static binden(karte) {
    const w = karte.shadowRoot;
    if (!w || typeof w.addEventListener !== "function") return;
    if (!w.__pebsWgBlatt) {
      try {
        w.__pebsWgBlatt = new CSSStyleSheet();
        w.__pebsWgBlatt.replaceSync(PebsWeitergeben.STIL);
      } catch (x) {
        w.__pebsWgBlatt = "ohne"; // ältere Browser: ohne eigenen Stil
      }
    }
    // Setzt eine Karte ihre Stile später neu, den eigenen wieder dazunehmen
    if (w.__pebsWgBlatt !== "ohne" && Array.isArray(w.adoptedStyleSheets) && !w.adoptedStyleSheets.includes(w.__pebsWgBlatt)) {
      try {
        w.adoptedStyleSheets = [...w.adoptedStyleSheets, w.__pebsWgBlatt];
      } catch (x) {
        /* ohne eigenen Stil */
      }
    }
    if (w.__pebsWgAn) return;
    w.__pebsWgAn = true;
    w.addEventListener("click", (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest("[data-pebs-wg]") : null;
      if (el) {
        ev.preventDefault();
        ev.stopPropagation();
        PebsWeitergeben.klick(karte, el);
      } else if (ev.target && ev.target.closest && ev.target.closest(".pebs-wg-form")) {
        ev.stopPropagation(); // Tipp ins Frage-Feld: nichts auf- oder zuklappen
      }
    }, true);
    // Eingaben im Frage-Feld merken (übersteht das Neuzeichnen der Karte) und nicht an die Karte weitergeben
    const eingabe = (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || !el.dataset.pebsWgFeld) return;
      ev.stopPropagation();
      const f = karte.__pebsWgFrage;
      if (f) f[el.dataset.pebsWgFeld] = el.value;
      PebsWeitergeben.schreibmarke(karte, el);
    };
    w.addEventListener("input", eingabe, true);
    w.addEventListener("change", eingabe, true);
    w.addEventListener("keydown", (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.pebsWgFeld) ev.stopPropagation();
    }, true);
    ["focusin", "keyup", "pointerup"].forEach((art) => w.addEventListener(art, (ev) => PebsWeitergeben.schreibmarke(karte, ev.target), true));
    // Verlässt man das Frage-Feld selbst (es ist danach noch da), bleibt es beim Neuzeichnen unausgewählt
    w.addEventListener("focusout", (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
      setTimeout(() => {
        const f = karte.__pebsWgFrage;
        if (f && el.isConnected && w.activeElement !== el) f.tippt = 0;
      }, 0);
    }, true);
    // Zeichnet die Karte neu, während im Frage-Feld getippt wird: Feld wieder auswählen, Schreibmarke an dieselbe Stelle
    if (!w.__pebsWgBeobachter && typeof MutationObserver === "function") {
      w.__pebsWgBeobachter = new MutationObserver(() => {
        const f = karte.__pebsWgFrage;
        if (!f || !f.tippt || Date.now() - f.tippt > 300000) return;
        const feld = w.querySelector(`[data-pebs-wg-unten="${f.k}"] textarea`);
        if (!feld || w.activeElement === feld || (w.activeElement && w.activeElement !== feld)) return;
        const pos = Math.min(typeof f.pos === "number" ? f.pos : feld.value.length, feld.value.length);
        try {
          feld.focus({ preventScroll: true }); // löst „focusin“ aus und würde die Stelle überschreiben – daher vorher gemerkt
          feld.setSelectionRange(pos, pos);
          f.pos = pos;
        } catch (x) {
          /* Feld nicht auswählbar */
        }
      });
      w.__pebsWgBeobachter.observe(w, { childList: true, subtree: true });
    }
  }

  // Merkt, dass im Frage-Feld getippt wird, und wo die Schreibmarke steht
  static schreibmarke(karte, el) {
    if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
    const f = karte.__pebsWgFrage;
    if (!f) return;
    f.tippt = Date.now();
    if (typeof el.selectionStart === "number") f.pos = el.selectionStart;
  }

  static async klick(karte, el) {
    const art = el.dataset.pebsWg;
    if (art === "oeffnen") {
      PebsWeitergeben.navigieren(el.getAttribute("href"));
      return;
    }
    if (el.disabled) return;
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    if (art === "frage-weg") {
      await PebsWeitergeben.frageWeg(karte, el);
      return;
    }
    if (art === "erledigt-zurueck") {
      await PebsWeitergeben.erledigtZurueck(karte, el);
      return;
    }
    if (!e) return;
    if (e.dom) {
      e.text = PebsWeitergeben.bereichText(el, e);
      if (e.text.startsWith(`${e.titel}\n`)) e.text = e.text.slice(e.titel.length + 1);
    }
    if (art === "kopieren") {
      const ok = await PebsWeitergeben.kopieren(PebsWeitergeben.kopierText(e));
      PebsWeitergeben.meldung(karte, el, ok ? "Kopiert" : "Kopieren ging nicht", ok);
    } else if (art === "teilen") {
      await PebsWeitergeben.teilen(karte, el, e);
    } else if (art === "aufgabe") {
      await PebsWeitergeben.alsAufgabe(karte, el, e, k);
    } else if (art === "fragen") {
      PebsWeitergeben.fragenFormular(karte, k);
    } else if (art === "antworten") {
      PebsWeitergeben.fragenFormular(karte, k, el.dataset.pebsWgQ || "");
    } else if (art === "fragen-zu") {
      karte.__pebsWgFrage = null;
      PebsWeitergeben.aktualisieren(karte, k);
    } else if (art === "senden") {
      await PebsWeitergeben.fragenSenden(karte, el, e, k);
    }
  }

  // Sichtbarer Text des Bereichs um die Leiste (ohne Knöpfe, Felder, Symbole und Erklärungen)
  static bereichText(el, e) {
    const leiste = el && el.closest ? el.closest("[data-pebs-wg-leiste]") : null;
    if (!leiste) return e.text || "";
    const wurzel = (typeof e.dom === "string" && leiste.closest(e.dom)) || leiste.parentElement;
    return PebsWeitergeben.domText(wurzel);
  }

  static domText(wurzel) {
    if (!wurzel) return "";
    const BLOCK = /^(DIV|P|LI|TR|H[1-6]|SECTION|TABLE|THEAD|TBODY|UL|OL|DL|DT|DD|DETAILS|SUMMARY|FIGURE|ARTICLE|HEADER|FOOTER|BLOCKQUOTE|PRE|HA-CARD)$/;
    const WEG = /^(BUTTON|SELECT|OPTION|INPUT|TEXTAREA|SCRIPT|STYLE|SVG|HA-ICON|DATALIST|TEMPLATE|CANVAS|IMG)$/;
    // Anzeigeart laut Stil: Ausgeblendetes fällt weg; Kästchen in der Zeile (Chips, Marken) bekommen Abstand
    const anzeige = (n) => {
      try {
        return typeof getComputedStyle === "function" && n.isConnected ? getComputedStyle(n).display || "" : "";
      } catch (_) {
        return "";
      }
    };
    let aus = "";
    const gehe = (n) => {
      if (n.nodeType === 3) {
        aus += n.nodeValue.replace(/\s+/g, " ");
        return;
      }
      if (n.nodeType !== 1) return;
      const t = String(n.tagName).toUpperCase();
      const kl = n.classList;
      if (WEG.test(t) || (kl && (kl.contains("pebs-wg") || kl.contains("pebs-hilfe") || kl.contains("pebs-mk-zettel")))) return;
      if (t === "BR") {
        aus += "\n";
        return;
      }
      const d = n === wurzel ? "" : anzeige(n);
      if (d === "none") return;
      const block = BLOCK.test(t);
      const kaestchen = !block && d !== "" && d !== "inline" && d !== "contents" && !/^table-/.test(d);
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
      if (t === "DETAILS" && !n.open) {
        const kopf = [...n.children].find((c) => String(c.tagName).toUpperCase() === "SUMMARY");
        if (kopf) gehe(kopf);
        aus += "\n";
        return;
      }
      n.childNodes.forEach(gehe);
      if (t === "TH") aus += ": ";
      else if (t === "TD") aus += "  ";
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
    };
    gehe(wurzel);
    return aus.split("\n").map((z) => z.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  }

  static kopierText(e) {
    if (e.kopieren !== undefined && e.kopieren !== null) return String(e.kopieren);
    return [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean).join("\n\n");
  }

  static teilText(e) {
    const teile = [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean);
    if (e.quelle) teile.push(`– aus ${e.quelle} (Home Assistant)`);
    return teile.join("\n\n");
  }

  static kuerzen(t, n) {
    const x = String(t || "").trim();
    return x.length <= n ? x : `${x.slice(0, n - 1).trimEnd()}…`;
  }

  // Zwischenablage – ohne HTTPS (lokale Adresse, VPN) gibt es navigator.clipboard nicht, dann über ein Textfeld
  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (x) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    try {
      feld.setSelectionRange(0, text.length);
    } catch (x) {
      /* nicht überall nötig */
    }
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (x) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  // Android-App von Home Assistant (WebView mit der Schnittstelle „externalApp“)
  static androidApp() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return !!window.externalApp || (/Android/i.test(ua) && /Home ?Assistant\//i.test(ua));
  }

  // Die WebView der Android-App kennt navigator.share nicht – dort öffnet ein intent:-Link die Auswahl „Teilen mit …“
  static async teilen(karte, el, e) {
    const titel = e.betreff || e.titel || "";
    const text = PebsWeitergeben.teilText(e);
    if (PebsWeitergeben.androidApp()) {
      const k = encodeURIComponent;
      window.location.href = `intent:#Intent;action=android.intent.action.SEND;type=text/plain;S.android.intent.extra.SUBJECT=${k(titel)};S.android.intent.extra.TEXT=${k(text)};end`;
      return;
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: titel, text });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return; // Auswahl geschlossen
      }
    }
    const ok = await PebsWeitergeben.kopieren(text);
    PebsWeitergeben.meldung(karte, el, ok ? "Kopiert – in der App einfügen" : "Teilen geht hier nicht", ok);
  }

  static aufgabenDa(karte) {
    const h = karte && karte._hass;
    return !!((h && h.services && h.services.familienaufgaben)
      || (typeof customElements !== "undefined" && customElements.get(PebsWeitergeben.FA_KARTE)));
  }

  // Sprunglink zur Aufgabe auf der Seite mit der Karte von peBs Familienaufgaben (Option „Link“ der Integration)
  static faLink(hass, id) {
    const st = (hass && hass.states) || {};
    let s = st["sensor.familienaufgaben"];
    if (!s) {
      const n = Object.keys(st).find((x) => x.startsWith("sensor.familienaufgaben") && "in_planung" in ((st[x] && st[x].attributes) || {}));
      s = n ? st[n] : null;
    }
    const basis = (s && s.attributes && s.attributes.link) || "/familienaufgaben";
    return `${basis}${basis.includes("?") ? "&" : "?"}aufgabe=${encodeURIComponent(id)}`;
  }

  // Formular von peBs Familienaufgaben vorausgefüllt über dieser Seite (ab Familienaufgaben 1.10.0); ältere Fassungen
  // legen nach Rückfrage direkt an. Abbrechen, Schließen oder die Zurück-Taste legen nichts an.
  static async alsAufgabe(karte, el, e, k) {
    const hass = karte._hass;
    const vorlage = {
      titel: PebsWeitergeben.kuerzen(String(e.aufgabe || e.titel || e.text || "").replace(/\s+/g, " "), 120),
      notiz: PebsWeitergeben.kuerzen(e.notiz || PebsWeitergeben.teilText(e), 5000),
      tags: Array.isArray(e.tags) ? e.tags : e.tags ? [e.tags] : [],
      quelle: e.quelle || "",
      verweis: k,
    };
    const tag = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : "");
    if (tag(e.frist)) vorlage.frist = tag(e.frist);
    if (tag(e.geplant)) vorlage.geplant = tag(e.geplant);
    const K = typeof customElements !== "undefined" ? customElements.get(PebsWeitergeben.FA_KARTE) : null;
    let r = null;
    el.disabled = true;
    try {
      if (K && typeof K.neueAufgabe === "function") {
        r = await K.neueAufgabe(hass, vorlage); // null = abgebrochen
      } else if (hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.speichern) {
        // eslint-disable-next-line no-alert
        if (!confirm(`Aufgabe „${vorlage.titel}“ in peBs Familienaufgaben anlegen?`)) return;
        const aufgabe = { titel: vorlage.titel, notiz: vorlage.notiz, tags: vorlage.tags, verweis: k };
        if (vorlage.frist && vorlage.frist >= PebsWeitergeben.heute()) aufgabe.frist = vorlage.frist;
        if (vorlage.geplant && vorlage.geplant >= PebsWeitergeben.heute()) aufgabe.geplant = vorlage.geplant;
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "speichern", service_data: { aufgabe }, return_response: true });
        const a = (w && w.response) || {};
        if (!a.ok || !a.aufgabe) throw new Error(a.fehler || "Speichern ging nicht.");
        r = { id: a.aufgabe.id, titel: a.aufgabe.titel };
        PebsWeitergeben.meldung(karte, el, "Aufgabe angelegt", true);
      } else {
        PebsWeitergeben.meldung(karte, el, "peBs Familienaufgaben fehlt", false);
      }
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (r && r.id) {
      const mitVerweis = !!(hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.verweise);
      PebsWeitergeben.merken(k, { id: r.id, titel: r.titel || vorlage.titel, link: r.link || PebsWeitergeben.faLink(hass, r.id), verweis: mitVerweis });
      PebsWeitergeben.aktualisieren(karte, k);
      PebsWeitergeben.verweiseLaden(karte, true);
    }
  }

  static heute() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // Angelegte Aufgaben aus peBs Familienaufgaben (ab 1.13.0): Verweis → { id, titel, status, link } – für alle Karten
  // der Seite zusammen, höchstens einmal je Minute (sofort = nach dem Anlegen); ohne den Dienst bleibt es beim Gerät
  static async verweiseLaden(karte, sofort = false) {
    const hass = karte && karte._hass;
    if (!hass || !hass.services || !hass.services.familienaufgaben || !hass.services.familienaufgaben.verweise) return;
    if (typeof hass.callWS !== "function") return;
    const s = PebsWeitergeben.server || (PebsWeitergeben.server = { zeit: 0, laeuft: null, liste: null });
    if (s.laeuft) {
      if (!sofort) return;
      await s.laeuft;
    }
    if (!sofort && Date.now() - s.zeit < 60000) return;
    const start = Date.now();
    s.zeit = start;
    s.laeuft = (async () => {
      try {
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "verweise", service_data: {}, return_response: true });
        const v = w && w.response && w.response.verweise;
        if (v && typeof v === "object") {
          s.liste = v;
          s.stand = start;
        }
      } catch (x) {
        /* ohne Liste: nur, was dieses Gerät sich gemerkt hat */
      }
    })();
    await s.laeuft;
    s.laeuft = null;
    for (const kk of [...(PebsWeitergeben.karten || [])]) {
      if (!kk.isConnected) PebsWeitergeben.karten.delete(kk);
      else if (kk.shadowRoot && typeof kk.shadowRoot.querySelectorAll === "function") {
        kk.shadowRoot.querySelectorAll("[data-pebs-wg-unten]").forEach((u) => PebsWeitergeben.angelegtZeigen(kk, u.dataset.pebsWgUnten));
      }
    }
  }

  // Aufgabe zu einem Eintrag: aus peBs Familienaufgaben (jedes Gerät), sonst was sich dieses Gerät gemerkt hat
  static angelegt(k) {
    const liste = PebsWeitergeben.server && PebsWeitergeben.server.liste;
    const a = liste && liste[k];
    if (a && a.id) return { id: a.id, titel: a.titel, link: a.link, erledigt: a.status === "erledigt" };
    const g = PebsWeitergeben.gemerkt()[k] || null;
    // mit Verweis angelegt, laut der Liste (geholt nach dem Anlegen) aber nicht mehr da: inzwischen gelöscht
    if (g && (g.verweis || g.server) && liste && (PebsWeitergeben.server.stand || 0) > (g.zeit || 0)) return null;
    return g;
  }

  static angelegtHtml(k) {
    const a = PebsWeitergeben.angelegt(k);
    if (!a || !a.link) return "";
    const esc = PebsWeitergeben.esc;
    return `<span class="pebs-wg-angelegt"><ha-icon icon="mdi:clipboard-check-outline"></ha-icon><span>Als Aufgabe angelegt: <a href="${esc(a.link)}" data-pebs-wg="oeffnen" title="In peBs Familienaufgaben öffnen">${esc(a.titel || "öffnen")}</a>${a.erledigt ? " · erledigt" : ""}</span></span>`;
  }

  // Nur den Hinweis „Als Aufgabe angelegt“ unter einer Leiste erneuern (das Frage-Feld bleibt, wie es ist)
  static angelegtZeigen(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const neu = PebsWeitergeben.angelegtHtml(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      const alt = u.querySelector(".pebs-wg-angelegt");
      if ((alt ? alt.outerHTML : "") === neu) return;
      if (alt) alt.remove();
      if (neu) u.insertAdjacentHTML("afterbegin", neu);
    });
  }

  // Angelegte Aufgaben je Eintrag auf diesem Gerät (Browser bzw. App) – peBs Familienaufgaben gleicht den Speicher ab,
  // daher nach 20 Sekunden neu lesen
  static gemerkt() {
    if (!PebsWeitergeben.liste || Date.now() - (PebsWeitergeben.listeZeit || 0) > 20000) {
      PebsWeitergeben.listeZeit = Date.now();
      let d = {};
      try {
        d = JSON.parse(window.localStorage.getItem(PebsWeitergeben.SPEICHER) || "{}") || {};
      } catch (x) {
        d = {};
      }
      PebsWeitergeben.liste = d && typeof d === "object" ? d : {};
    }
    return PebsWeitergeben.liste;
  }

  static merken(k, a) {
    PebsWeitergeben.liste = null; // andere Karten haben vielleicht inzwischen etwas gemerkt
    const d = PebsWeitergeben.gemerkt();
    d[k] = { ...a, zeit: Date.now() };
    const alle = Object.entries(d);
    if (alle.length > 300) alle.sort((x, y) => (x[1].zeit || 0) - (y[1].zeit || 0)).slice(0, alle.length - 300).forEach(([n]) => delete d[n]);
    try {
      window.localStorage.setItem(PebsWeitergeben.SPEICHER, JSON.stringify(d));
    } catch (x) {
      /* ohne Speicher nur bis zum Neuladen */
    }
  }

  // Unter den Knöpfen: angelegte Aufgabe, Hinweis nach dem Senden, Frage-Feld, Fragen mit Antworten
  static untenHtml(karte, k, e) {
    const esc = PebsWeitergeben.esc;
    let html = PebsWeitergeben.angelegtHtml(k);
    if (!e || e.fragen === false) return html;
    const h = PebsWeitergeben.hinweise.get(k);
    if (h && Date.now() - h.zeit < 120000) html += `<div class="pebs-wg-klein">${esc(h.text)}</div>`;
    const f = karte.__pebsWgFrage;
    if (f && f.k === k && !f.auf) html += PebsWeitergeben.formularHtml(f, k, e); // „Antworten“: unter der Antwort
    return html + PebsWeitergeben.fragenHtml(karte, k, e);
  }

  // Nach einer Änderung nur die Teile unter den Knöpfen neu zeichnen (die Karte selbst bleibt, wie sie ist)
  static aktualisieren(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      u.innerHTML = PebsWeitergeben.untenHtml(karte, k, e);
    });
  }

  // ---- Claude fragen (über den peBs Assistenten)

  static fragenDa(karte, e) {
    if (!e || e.fragen === false || !e.quelle) return false;
    const h = karte && karte._hass;
    if (!(h && h.services && h.services.pebs_assistent && h.services.pebs_assistent.frage)) return false;
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    return !(c && c.darf === false);
  }

  static fragenLaden(karte, herkunft, jetzt = false) {
    const hass = karte && karte._hass;
    if (!hass || typeof hass.callWS !== "function") return Promise.resolve();
    let c = PebsWeitergeben.fragenCache.get(herkunft);
    if (!c) {
      c = { zeit: 0, liste: [], darf: true, laedt: null, karten: new Set() };
      PebsWeitergeben.fragenCache.set(herkunft, c);
    }
    c.karten.add(karte);
    if (c.laedt) return c.laedt;
    if (!jetzt && Date.now() - c.zeit < 120000) return Promise.resolve();
    c.laedt = hass.callWS({ type: "pebs_assistent/fragen", herkunft }).then((r) => {
      c.liste = (r && r.fragen) || [];
      c.sofort = !!(r && r.sofort);
      c.naechster = (r && r.naechster_lauf) || "";
      c.darf = true;
    }).catch((err) => {
      if (err && (err.code === "unauthorized" || /unauthori/i.test(String(err.message || err.code || "")))) c.darf = false;
    }).finally(() => {
      c.zeit = Date.now();
      c.laedt = null;
      [...c.karten].forEach((kt) => {
        if (kt.isConnected === false) {
          c.karten.delete(kt);
          return;
        }
        (kt.__pebsWg ? [...kt.__pebsWg.entries()] : []).forEach(([k, e]) => {
          if (e.quelle === herkunft) PebsWeitergeben.aktualisieren(kt, k);
        });
      });
      // Offene Fragen: in einer Minute wieder nachsehen
      clearTimeout(c.uhr);
      if (c.karten.size && c.liste.some((f) => (f.auftraege || []).some((x) => PebsWeitergeben.OFFEN.includes(x.status)))) {
        c.uhr = setTimeout(() => {
          const kt = [...c.karten].find((x) => x.isConnected !== false);
          if (kt) PebsWeitergeben.fragenLaden(kt, herkunft, true);
        }, 60000);
      }
    });
    return c.laedt;
  }

  // auf = Kennung der Antwort von Claude, auf die man antwortet („Antworten“) – das Feld steht dann unter ihr
  static fragenFormular(karte, k, auf = "") {
    const alt = karte.__pebsWgFrage;
    karte.__pebsWgFrage = alt && alt.k === k && (alt.auf || "") === auf ? null : { k, text: "", wann: "sofort", auf };
    if (alt && alt.k !== k) PebsWeitergeben.aktualisieren(karte, alt.k);
    PebsWeitergeben.aktualisieren(karte, k);
    if (karte.__pebsWgFrage) {
      const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
      if (feld) feld.focus();
    }
  }

  static formularHtml(f, k, e) {
    const esc = PebsWeitergeben.esc;
    const c = PebsWeitergeben.fragenCache.get(e.quelle) || {};
    const optionen = [["sofort", c.sofort === false ? "Sofort (ohne Token: beim nächsten Lauf)" : "Sofort"], ["stunden:1", "In 1 Stunde"],
      ["stunden:3", "In 3 Stunden"], ["morgen", "Morgen früh"], ["lauf", "Mit dem nächsten Lauf"]];
    const platz = f.auf ? "Deine Antwort – z. B. „Passt so, ist für mich in Ordnung“"
      : "Frage an Claude zu diesem Eintrag – z. B. „Was ist das?“ oder „Was soll ich tun?“";
    const abhaken = e.erledigen ? " Schreibst du, dass die Sache für dich erledigt oder in Ordnung ist, hakt Claude den Eintrag selbst ab – mit „Rückgängig“ darunter." : "";
    return `<div class="pebs-wg-form${f.auf ? " pebs-wg-antwort" : ""}"><textarea data-pebs-wg-feld="text" rows="2" placeholder="${esc(platz)}">${esc(f.text || "")}</textarea>`
      + `<div class="pebs-wg-zeile"><select data-pebs-wg-feld="wann">${optionen.map(([w, t]) => `<option value="${w}"${w === f.wann ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`
      + `<button type="button" class="pebs-wg-knopf" data-pebs-wg="senden" data-pebs-wg-k="${k}"><ha-icon icon="mdi:send"></ha-icon><span>Senden</span></button>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="fragen-zu" data-pebs-wg-k="${k}"><span>Abbrechen</span></button></div>`
      + `<div class="pebs-wg-klein">${f.auf ? "Claude sieht dazu seine Antwort darüber und den Text dieses Eintrags." : "Claude bekommt dazu den Text dieses Eintrags (wie bei „Kopieren“) und kann in peBs Kontoauszüge und Paperless nachsehen – nur lesend."}${abhaken} Beantwortet wird über die Claude-Aufgabe des peBs Assistenten.</div></div>`;
  }

  static async fragenSenden(karte, el, e, k) {
    const f = karte.__pebsWgFrage || {};
    const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
    const text = String((feld && feld.value) || f.text || "").trim();
    if (!text) {
      PebsWeitergeben.meldung(karte, el, "Bitte eine Frage eingeben", false);
      return;
    }
    const [wann, stunden] = String(f.wann || "sofort").split(":");
    if (e.dom) e.text = PebsWeitergeben.bereichText(el, e);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({
        type: "call_service", domain: "pebs_assistent", service: "frage", return_response: true,
        service_data: {
          herkunft: e.quelle, schluessel: k, titel: PebsWeitergeben.kuerzen(e.titel || "", 160),
          kontext: PebsWeitergeben.kuerzen([e.titel, e.text].filter(Boolean).join("\n\n"), 4000), text, wann,
          ...(stunden ? { stunden: Number(stunden) } : {}), pfad: `${window.location.pathname}${window.location.search}`.slice(0, 300),
          ...(f.auf ? { antwort_auf: f.auf } : {}), ...(e.erledigen ? { erledigen: e.erledigen } : {}),
          ...(PebsWeitergeben.reiterVon(karte) ? { reiter: PebsWeitergeben.reiterVon(karte) } : {}),
        },
      });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Senden ging nicht.");
      karte.__pebsWgFrage = null;
      PebsWeitergeben.hinweise.set(k, { text: a.hinweis || "Gesendet.", zeit: Date.now() });
      PebsWeitergeben.aktualisieren(karte, k);
      await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
  }

  // ---- Fragen an Claude zählen (orange Zahl am Eintrag, am Bereich und am Reiter)

  static reiterVon(karte) {
    try {
      const r = karte && typeof karte.pebsReiter === "function" ? karte.pebsReiter() : "";
      const t = String(r || "").trim();
      return /^[^\s<>"'`\\/?#&]{1,40}$/.test(t) ? t : "";
    } catch (x) {
      return "";
    }
  }

  static claudeWerte(karte) {
    const h = karte && karte._hass;
    const st = h && h.states && h.states[PebsWeitergeben.CLAUDE_SENSOR];
    return (st && st.attributes) || {};
  }

  static claudeOffen(karte, ...eintraege) {
    const s = PebsWeitergeben.claudeWerte(karte).claude_schluessel;
    if (!s || typeof s !== "object") return 0;
    return eintraege.flat(4).filter(Boolean).reduce((n, e) => {
      const k = typeof e === "string" ? e : PebsWeitergeben.schluessel(e);
      return n + (Number(s[k]) || 0);
    }, 0);
  }

  static claudeAnzahl(karte, quelle, ...ids) {
    return PebsWeitergeben.claudeOffen(karte, ids.flat(4).filter((id) => id !== undefined && id !== null && id !== "").map((id) => ({ id: String(id), quelle })));
  }

  static claudeJeReiter(karte, quelle, reiter = [], rest = reiter[0]) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" && r[quelle] && typeof r[quelle] === "object" ? r[quelle] : {};
    const aus = {};
    reiter.forEach((x) => { aus[x] = 0; });
    Object.entries(q).forEach(([x, n]) => {
      const ziel = Object.prototype.hasOwnProperty.call(aus, x) ? x : rest;
      if (ziel !== undefined) aus[ziel] = (aus[ziel] || 0) + (Number(n) || 0);
    });
    return aus;
  }

  static claudeReiter(karte, quelle, reiter) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" ? r[quelle] : null;
    if (!q || typeof q !== "object") return 0;
    if (reiter === undefined || reiter === null) return Object.values(q).reduce((n, x) => n + (Number(x) || 0), 0);
    return Number(q[String(reiter)]) || 0;
  }

  static claudeZahl(karte, n, opt = {}) {
    const z = Number(n) || 0;
    if (z <= 0) return "";
    if (karte) PebsWeitergeben.binden(karte);
    const titel = opt.titel || `${z === 1 ? "1 Frage" : `${z} Fragen`} an Claude – offen oder die Antwort noch nicht gesehen`;
    return `<span class="pebs-claude-zahl" title="${PebsWeitergeben.esc(titel)}"><ha-icon icon="mdi:chat-question-outline"></ha-icon>${z > 99 ? "99+" : z}</span>`;
  }

  static claudeNeu(karte, hass) {
    const st = hass && hass.states && hass.states[PebsWeitergeben.CLAUDE_SENSOR];
    if (!karte || karte.__pebsClaudeObj === st) return false;
    karte.__pebsClaudeObj = st;
    const a = (st && st.attributes) || {};
    const stand = JSON.stringify([a.claude_schluessel || null, a.claude_reiter || null]);
    const erst = karte.__pebsClaudeStand === undefined;
    if (karte.__pebsClaudeStand === stand) return false;
    karte.__pebsClaudeStand = stand;
    return !erst;
  }

  static zeitText(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const heute = new Date();
    const uhr = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === heute.toDateString()) return `heute ${uhr}`;
    const morgen = new Date(heute.getTime() + 86400000);
    if (d.toDateString() === morgen.toDateString()) return `morgen ${uhr}`;
    return `${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })} ${uhr}`;
  }

  static fragenHtml(karte, k, e) {
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    const f = c && (c.liste || []).find((x) => x.schluessel === k);
    if (!f || !(f.auftraege || []).length) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    const lauf = `beim nächsten Lauf${c.naechster ? ` (${zt(c.naechster)})` : ""}`;
    const liste = f.auftraege.slice(-5);
    const offenesFeld = karte.__pebsWgFrage && karte.__pebsWgFrage.k === k ? karte.__pebsWgFrage : null;
    return liste.map((x, i) => {
      const stand = {
        geplant: `geplant für ${zt(x.faellig)}`,
        faellig: x.wann === "lauf" || !c.sofort ? `kommt ${lauf} dran` : "Claude wird gestartet …",
        laeuft: `Claude arbeitet daran${x.gestartet ? ` (seit ${zt(x.gestartet)})` : ""}`,
        beantwortet: `beantwortet ${zt(x.beantwortet)}`,
        abgebrochen: "abgebrochen",
        fehler: x.fehler || "nicht beantwortet",
      }[x.status] || x.status;
      const neu = x.status === "beantwortet" && (!x.gelesen || PebsWeitergeben.neuGezeigt.has(x.id));
      if (x.status === "beantwortet" && !x.gelesen && !PebsWeitergeben.neuGezeigt.has(x.id)) {
        PebsWeitergeben.neuGezeigt.add(x.id);
        karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", service_data: { aktion: "gelesen", auftrag: x.id } }).catch(() => {});
      }
      const offen = PebsWeitergeben.OFFEN.includes(x.status);
      let html = `<div class="pebs-wg-auftrag${neu ? " pebs-wg-neu" : ""}"><div class="pebs-wg-q"><ha-icon icon="mdi:account-question-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.text)}</div><div class="pebs-wg-klein">${esc(stand)}${neu ? " · <b>neu</b>" : ""}</div></div></div>`;
      if (x.antwort) {
        const quellen = (x.quellen || []).map((q) => q.titel || (q.paperless_id ? `Paperless #${q.paperless_id}` : "")).filter(Boolean);
        const wg = PebsWeitergeben.knoepfe(karte, {
          id: `antwort:${x.id}`, titel: `Antwort von Claude: ${e.titel || ""}`, fragen: false, quelle: e.quelle, tags: e.tags,
          aufgabe: `${e.titel || ""}: ${String(x.text || "").split("\n")[0]}`, kopieren: x.antwort,
          text: [`Frage (${zt(x.erstellt)}):\n${x.text}`, `Antwort von Claude (${zt(x.beantwortet)}):\n${x.antwort}`, x.erledigt && x.erledigt.ok && !x.erledigt.zurueck ? `Von Claude abgehakt: ${x.erledigt.text}` : "", quellen.length ? `Quellen:\n${quellen.map((q) => `• ${q}`).join("\n")}` : "", `Zum Eintrag:\n${e.text || ""}`].filter(Boolean).join("\n\n"),
        }, { kompakt: true });
        html += `<div class="pebs-wg-a"><ha-icon icon="mdi:robot-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.antwort)}</div>${quellen.length ? `<div class="pebs-wg-klein">Quellen: ${esc(quellen.join(" · "))}</div>` : ""}${PebsWeitergeben.erledigtHtml(k, x)}${wg}</div></div>`;
      }
      // „Antworten“ nur unter der letzten Antwort – das Feld öffnet sich direkt darunter
      const antworten = i === liste.length - 1 && x.status === "beantwortet" ? `<button type="button" class="pebs-wg-knopf" data-pebs-wg="antworten" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Claude auf diese Antwort antworten – direkt hier"><ha-icon icon="mdi:reply-outline"></ha-icon><span>Antworten</span></button>` : "";
      html += `<div class="pebs-wg-zeile">${antworten}<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="frage-weg" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" data-pebs-wg-aktion="${offen ? "abbrechen" : "entfernen"}"><span>${offen ? "Abbrechen" : "Entfernen"}</span></button></div>`;
      if (offenesFeld && offenesFeld.auf === x.id) html += PebsWeitergeben.formularHtml(offenesFeld, k, e);
      return `${html}</div>`;
    }).join("");
  }

  static async frageWeg(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: el.dataset.pebsWgAktion, auftrag: el.dataset.pebsWgQ } });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Ab Assistent 1.68.0: Claude hat den Eintrag abgehakt (bzw. es ging nicht, bzw. es ist zurückgenommen)
  static erledigtHtml(k, x) {
    const r = x && x.erledigt;
    if (!r || !r.text) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    if (r.zurueck) return `<div class="pebs-wg-erl pebs-wg-erl-zurueck"><ha-icon icon="mdi:undo-variant"></ha-icon><span>${esc(r.zurueck_text || "Abhaken zurückgenommen")} · ${esc(zt(r.zurueck))}</span></div>`;
    if (!r.ok) return `<div class="pebs-wg-erl pebs-wg-erl-fehler"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><span>Nicht abgehakt: ${esc(r.text)}</span></div>`;
    return `<div class="pebs-wg-erl"><ha-icon icon="mdi:check-circle-outline"></ha-icon><span>${esc(String(r.text).replace(/\.\s*$/, ""))} – von Claude${r.zeit ? `, ${esc(zt(r.zeit))}` : ""}</span>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="erledigt-zurueck" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Den Eintrag wieder öffnen"><ha-icon icon="mdi:undo-variant"></ha-icon><span>Rückgängig</span></button></div>`;
  }

  static async erledigtZurueck(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: "erledigt_zurueck", auftrag: el.dataset.pebsWgQ } });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Zurücknehmen ging nicht.");
      PebsWeitergeben.hinweise.set(k, { text: a.text || "Zurückgenommen.", zeit: Date.now() });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Kurze Rückmeldung am Knopf (ist er inzwischen neu gezeichnet, am neuen)
  static meldung(karte, el, text, ok = true) {
    const w = karte.shadowRoot;
    if (el && !el.isConnected && w && typeof w.querySelector === "function") {
      el = w.querySelector(`[data-pebs-wg="${el.dataset.pebsWg}"][data-pebs-wg-k="${el.dataset.pebsWgK}"]`) || el;
    }
    if (!el || !el.isConnected) return;
    if (el.__pebsWgVorher === undefined) el.__pebsWgVorher = el.innerHTML;
    el.innerHTML = `<ha-icon icon="${ok ? "mdi:check" : "mdi:alert-circle-outline"}"></ha-icon><span>${PebsWeitergeben.esc(text)}</span>`;
    el.classList.toggle("pebs-wg-ok", !!ok);
    el.classList.toggle("pebs-wg-fehler", !ok);
    clearTimeout(el.__pebsWgUhr);
    el.__pebsWgUhr = setTimeout(() => {
      el.innerHTML = el.__pebsWgVorher;
      el.__pebsWgVorher = undefined;
      el.classList.remove("pebs-wg-ok", "pebs-wg-fehler");
    }, 2500);
  }

  static navigieren(pfad) {
    if (!pfad) return;
    if (/^https?:/i.test(pfad)) {
      window.open(pfad, "_blank", "noopener");
      return;
    }
    window.history.pushState(null, "", pfad);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  }

  static esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
}
PebsWeitergeben.FA_KARTE = "familienaufgaben-karte";
PebsWeitergeben.SPEICHER = "pebs-weitergeben-aufgaben";
PebsWeitergeben.OFFEN = ["geplant", "faellig", "laeuft"];
PebsWeitergeben.liste = null;
PebsWeitergeben.fragenCache = new Map(); // Herkunft → { zeit, liste, darf, sofort, naechster, laedt, karten, uhr }
PebsWeitergeben.hinweise = new Map(); // Schlüssel → Hinweis nach dem Senden
PebsWeitergeben.neuGezeigt = new Set(); // Antworten, die beim Zeigen neu waren (bleiben bis zum Neuladen markiert)
PebsWeitergeben.CLAUDE_SENSOR = "sensor.pebs_assistent_in_arbeit"; // Zahlen der Fragen an Claude (Assistent ab 1.97.0)
PebsWeitergeben.STIL = `.pebs-claude-zahl { display:inline-flex; align-items:center; justify-content:center; gap:2px; box-sizing:border-box;
    min-width:20px; height:20px; padding:0 6px 0 4px; margin-inline-start:6px; border-radius:10px; font-size:12px; font-weight:600; line-height:1;
    letter-spacing:0; vertical-align:middle; flex:none; white-space:nowrap; background:var(--accent-color, #ff9800); color:var(--text-accent-color, #fff); }
  .pebs-claude-zahl ha-icon { --mdc-icon-size:13px; width:13px; height:13px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:8px 0 2px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf { all:unset; box-sizing:border-box; display:inline-flex; align-items:center; gap:5px; min-height:30px;
    padding:4px 12px; margin:0; border-radius:16px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.85rem; line-height:1.2;
    white-space:nowrap; color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:hover { background:rgba(var(--rgb-primary-color, 3, 169, 244), .08); }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf[disabled] { opacity:.55; cursor:progress; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-ok { color:var(--success-color, #43a047); border-color:currentColor; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-fehler { color:var(--error-color, #db4437); border-color:currentColor; white-space:normal; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-leise { color:var(--secondary-text-color, #727272); }
  .pebs-wg.pebs-wg-kompakt { margin:6px 0 0; gap:4px; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf { min-height:26px; padding:2px 9px; font-size:.78rem; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:16px; width:16px; height:16px; }
  .pebs-wg .pebs-wg-unten { flex-basis:100%; min-width:0; display:flex; flex-direction:column; gap:6px; }
  .pebs-wg .pebs-wg-unten:empty { display:none; }
  .pebs-wg .pebs-wg-angelegt { display:flex; align-items:center; gap:6px; font-size:.82rem; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-angelegt ha-icon { --mdc-icon-size:16px; width:16px; height:16px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-angelegt a { color:var(--primary-color, #03a9f4); cursor:pointer; text-decoration:none; }
  .pebs-wg .pebs-wg-klein { font-size:.78rem; line-height:1.35; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-form { display:flex; flex-direction:column; gap:6px; padding:8px; border:1px solid var(--divider-color, #ddd); border-radius:10px; }
  .pebs-wg .pebs-wg-form textarea { box-sizing:border-box; width:100%; min-height:54px; resize:vertical; margin:0; font:inherit; font-size:.9rem;
    padding:6px 8px; border-radius:8px; border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-form select { box-sizing:border-box; max-width:100%; margin:0; font:inherit; font-size:.85rem; padding:4px 6px; border-radius:8px;
    border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-zeile { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .pebs-wg .pebs-wg-auftrag { border:1px solid var(--divider-color, #ddd); border-radius:10px; padding:6px 10px; font-size:.88rem; line-height:1.4; }
  .pebs-wg .pebs-wg-auftrag.pebs-wg-neu { border-color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-q, .pebs-wg .pebs-wg-a { display:flex; align-items:flex-start; gap:8px; }
  .pebs-wg .pebs-wg-q > div, .pebs-wg .pebs-wg-a > div { min-width:0; flex:1; }
  .pebs-wg .pebs-wg-a { margin-top:6px; padding-top:6px; border-top:1px dashed var(--divider-color, #ddd); }
  .pebs-wg .pebs-wg-q > ha-icon, .pebs-wg .pebs-wg-a > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:1px 0 0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-a > ha-icon { color:var(--primary-color, #03a9f4); }
  .pebs-wg .pebs-wg-text { white-space:pre-line; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-zeile { margin-top:4px; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-form.pebs-wg-antwort { margin-top:6px; }
  .pebs-wg .pebs-wg-erl { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:6px; padding:4px 8px; border-radius:8px;
    font-size:.85rem; line-height:1.35; background:rgba(67, 160, 71, .1); }
  .pebs-wg .pebs-wg-erl > span { flex:1; min-width:160px; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-erl > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler { background:rgba(219, 68, 55, .08); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler > ha-icon { color:var(--error-color, #db4437); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck { background:transparent; padding-left:0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck > ha-icon { color:inherit; }
  @media print { .pebs-wg { display:none !important; } }`;
// ------------------------------------------------------------------ Ende „Weitergeben“

// ----- Darstellung ------------------------------------------------------------------------------------------------

const SAA_HINWEIS = {
  time_to_bed_alarm_alert: "Erinnerung: Zeit fürs Bett", wake_up_check: "Wach-Kontrolle",
  show_skip_next_alarm: "Hinweis: nächsten Wecker auslassen?",
};

const SAA_CSS = `
:host { display: block; }
ha-card { padding: 12px 14px 12px; overflow: hidden; }
.kopf { display: flex; align-items: center; gap: 8px; }
.kopf .titel { display: flex; align-items: center; gap: 8px; font-size: 1.25em; font-weight: 500; flex: 1; min-width: 0; }
.kopf .titel ha-icon { color: var(--state-icon-color, var(--primary-color)); }
.kopf .titel span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kopf .stand { font-size: .74em; line-height: 1.3; text-align: right; color: var(--secondary-text-color); }
.neu { all: unset; cursor: pointer; display: inline-flex; width: 34px; height: 34px; align-items: center; justify-content: center;
  border-radius: 50%; color: var(--secondary-text-color); }
.neu:hover { background: rgba(127,127,127,.12); }
.neu:focus-visible { outline: 2px solid var(--primary-color); }
@keyframes saa-dreh { to { transform: rotate(360deg); } }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 2px; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 14px; font-size: .8em;
  background: rgba(127,127,127,.12); }
.chip ha-icon { --mdc-icon-size: 16px; color: var(--secondary-text-color); }
.chip.live { background: rgba(67,160,71,.18); }
.chip .punkt { width: 8px; height: 8px; border-radius: 50%; background: #43a047; animation: saa-puls 1.6s ease-in-out infinite; }
@keyframes saa-puls { 50% { opacity: .25; } }
.wahl { display: flex; align-items: center; gap: 6px; margin: 10px 0 6px; }
.wahl .mitte { flex: 1; text-align: center; min-width: 0; }
.wahl .mitte b { display: block; font-size: 1.05em; }
.wahl .mitte small { color: var(--secondary-text-color); font-size: .78em; }
.pfeil { all: unset; cursor: pointer; width: 36px; height: 36px; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%; color: var(--primary-color); }
.pfeil:hover { background: rgba(127,127,127,.12); }
.pfeil[disabled] { opacity: .25; cursor: default; pointer-events: none; }
.kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(124px, 1fr)); gap: 8px; margin: 6px 0 10px; }
.kpi { border-radius: 12px; padding: 8px 10px; background: rgba(127,127,127,.08); border-left: 3px solid var(--f, var(--divider-color));
  min-width: 0; box-sizing: border-box; }
.kpi .w { font-size: 1.2em; font-weight: 600; line-height: 1.2; }
.kpi .w small { font-size: .62em; font-weight: 500; color: var(--secondary-text-color); }
.kpi .n { font-size: .76em; color: var(--secondary-text-color); margin-top: 1px; }
.kpi .x { font-size: .72em; color: var(--secondary-text-color); margin-top: 3px; line-height: 1.3; overflow-wrap: anywhere; }
.kpi .balken { height: 4px; border-radius: 2px; background: rgba(127,127,127,.2); margin-top: 6px; overflow: hidden; }
.kpi .balken i { display: block; height: 100%; background: var(--f, var(--primary-color)); }
.kpi[data-tip] { cursor: help; }
.diagramm { width: 100%; margin: 4px 0 0; }
.diagramm svg { width: 100%; height: auto; display: block; overflow: visible; }
.diagramm text { fill: var(--secondary-text-color); font-size: 11px; font-family: inherit; }
.diagramm [data-nacht] { cursor: pointer; }
.legende { display: flex; flex-wrap: wrap; gap: 3px 12px; font-size: .74em; color: var(--secondary-text-color); margin: 4px 0 8px; }
.legende i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
.text { font-size: .88em; line-height: 1.45; margin: 4px 0 2px; }
.text p { margin: 0 0 3px; }
.notiz { font-size: .8em; color: var(--secondary-text-color); margin: -2px 0 8px; }
.tag { display: inline-block; padding: 0 6px; border-radius: 8px; background: rgba(127,127,127,.14); margin: 0 4px 2px 0; }
.abschnitt { margin-top: 16px; border-top: 1px solid var(--divider-color); padding-top: 10px; }
.abschnitt > .h { font-weight: 500; font-size: 1.02em; margin-bottom: 6px; }
.abschnitt > .h small { font-weight: normal; color: var(--secondary-text-color); font-size: .78em; margin-left: 6px; }
.unter { font-size: .8em; color: var(--secondary-text-color); margin: 10px 0 2px; font-weight: 500; }
.tabelle { overflow-x: auto; margin-top: 8px; }
table { width: 100%; border-collapse: collapse; font-size: .8em; }
th, td { padding: 5px 5px; text-align: right; border-bottom: 1px solid var(--divider-color); white-space: nowrap; }
th:first-child, td:first-child { text-align: left; }
th { color: var(--secondary-text-color); font-weight: 500; }
tr[data-nacht] { cursor: pointer; }
tr.gewaehlt td { background: rgba(var(--rgb-primary-color, 3, 169, 244), .12); }
.q { display: inline-block; min-width: 24px; padding: 1px 6px; border-radius: 10px; color: #fff; font-weight: 600; text-align: center; }
.leer { padding: 16px 4px; color: var(--secondary-text-color); text-align: center; font-size: .9em; }
.fehler { color: var(--error-color, #db4437); }
details { margin-top: 10px; font-size: .84em; }
summary { cursor: pointer; color: var(--primary-color); }
details ul { margin: 8px 0 0; padding-left: 18px; line-height: 1.45; }
details li { margin-bottom: 4px; }
details p { margin: 8px 2px 0; color: var(--secondary-text-color); line-height: 1.45; }
details code { font-size: .95em; }
`;

function saaTitel(text) {
  return `<title>${saaEsc(text)}</title>`;
}

function saaZahlFix(v) {
  return Math.round(v * 10) / 10;
}

// Schlafverlauf einer Nacht: Phasen (live oder Blockgrafik der App), Wecker, Geräusche
function saaHypnoSvg(n, tz, jetzt, W = 640) {
  const von = n.bettStart;
  const bis = n.live ? Math.max(jetzt, von + 30 * SAA_MIN) : n.bettEnde;
  if (!(bis > von)) return "";
  const L = 62;
  const R = 8;
  const oben = 18;
  const zeile = 22;
  const gerY = oben + 4 * zeile + 6;
  const gerH = 26;
  const achse = gerY + gerH + 4;
  const H = achse + 14;
  const breite = W - L - R;
  const x = (t) => saaZahlFix(L + (Math.min(bis, Math.max(von, t)) - von) / (bis - von) * breite);
  const u = (t) => saaUhr(t, tz);
  const reihen = ["wach", "rem", "leicht", "tief"];
  const yr = (art) => oben + reihen.indexOf(art) * zeile;
  const o = [];
  reihen.forEach((art) => {
    o.push(`<rect x="${L}" y="${yr(art)}" width="${breite}" height="${zeile - 2}" rx="3" fill="rgba(127,127,127,.07)"/>`);
    o.push(`<text x="${L - 6}" y="${yr(art) + zeile / 2 + 3}" text-anchor="end">${SAA_PHASEN[art].name.replace("schlaf", "")}</text>`);
  });
  o.push(`<text x="${L - 6}" y="${gerY + 9}" text-anchor="end">Schnarchen</text>`);
  o.push(`<text x="${L - 6}" y="${gerY + 23}" text-anchor="end">Geräusche</text>`);
  if (n.quelle === "kalender" && n.schlafStart - n.bettStart >= SAA_MIN) {
    o.push(`<rect x="${x(n.bettStart)}" y="${oben}" width="${saaZahlFix(x(n.schlafStart) - x(n.bettStart))}" height="${4 * zeile - 2}" fill="rgba(127,127,127,.18)">`
      + `${saaTitel(`Einschlafen laut App: ${saaDauer(n.einschlafen, true)} (Tracking ab ${u(n.bettStart)}, Schlaf ab ${u(n.schlafStart)})`)}</rect>`);
  }
  if (n.smart && n.smart.ab) {
    const e = (n.wecker && n.wecker.aus) || bis;
    o.push(`<rect x="${x(n.smart.ab)}" y="${oben}" width="${Math.max(1, saaZahlFix(x(e) - x(n.smart.ab)))}" height="${4 * zeile - 2}" fill="rgba(251,192,45,.18)">`
      + `${saaTitel(`Smartes Aufwecken ab ${u(n.smart.ab)}`)}</rect>`);
  }
  if (n.segmente.length) {
    let pfad = "";
    n.segmente.forEach((s, i) => {
      const x1 = x(s.von);
      const x2 = x(s.bis);
      const y = yr(s.art);
      const yc = y + (zeile - 2) / 2;
      o.push(`<rect x="${x1}" y="${y + 3}" width="${Math.max(1, saaZahlFix(x2 - x1))}" height="${zeile - 8}" rx="2" fill="${SAA_PHASEN[s.art].farbe}">`
        + `${saaTitel(`${SAA_PHASEN[s.art].name} ${u(s.von)}–${u(s.bis)} (${saaDauer((s.bis - s.von) / SAA_MIN, true)})`)}</rect>`);
      pfad += (i ? `V${yc}` : `M${x1},${yc}`) + `H${x2}`;
    });
    o.push(`<path d="${pfad}" fill="none" stroke="var(--secondary-text-color)" stroke-opacity=".45" stroke-width="1"/>`);
  } else if (n.graph && n.graph.length) {
    const art = { 1: "tief", 2: "leicht", 3: "rem", 4: "wach" };
    for (const g of n.graph) {
      const st = (g.bis - g.von) / g.stufen.length;
      g.stufen.forEach((s, i) => {
        if (!s) return;
        const a = art[s];
        const t1 = g.von + i * st;
        const t2 = t1 + st;
        o.push(`<rect x="${x(t1)}" y="${yr(a) + 3}" width="${Math.max(1, saaZahlFix(x(t2) - x(t1) - 0.6))}" height="${zeile - 8}" rx="2" fill="${SAA_PHASEN[a].farbe}" fill-opacity=".8">`
          + `${saaTitel(`App-Grafik ${u(t1)}–${u(t2)}: ${SAA_PHASEN[a].name}`)}</rect>`);
      });
    }
  }
  // Wecker, Schlummern, Aus, Schlaflied, Hinweise
  if (n.smart && n.smart.vorher && n.smart.vorher >= von) {
    o.push(`<g>${saaTitel(`45 min vor dem smarten Aufwecken: ${u(n.smart.vorher)}`)}<path d="M${x(n.smart.vorher)},3 v11" stroke="#fbc02d" stroke-width="2" stroke-dasharray="2 2"/></g>`);
  }
  if (n.wecker) {
    for (const t of n.wecker.klingeln) {
      o.push(`<g>${saaTitel(`Wecker klingelt ${u(t)}`)}<path d="M${x(t)},13 V${oben + 4 * zeile - 2}" stroke="#fb8c00" stroke-width="1" stroke-dasharray="3 3"/>`
        + `<circle cx="${x(t)}" cy="8" r="5" fill="#fb8c00"/></g>`);
    }
    for (const t of n.wecker.schlummern) {
      o.push(`<g>${saaTitel(`Schlummern ${u(t)}`)}<text x="${x(t)}" y="12" text-anchor="middle" style="fill:#9e9e9e;font-weight:700;font-size:11px">z</text></g>`);
    }
    if (n.wecker.aus) {
      o.push(`<g>${saaTitel(`Wecker aus ${u(n.wecker.aus)}`)}<path d="M${saaZahlFix(x(n.wecker.aus) - 5)},8 l3,4 l7,-8" stroke="#43a047" stroke-width="2.2" fill="none"/></g>`);
    }
  }
  if (n.schlaflied) {
    const e = n.schlaflied.stopp || bis;
    o.push(`<g>${saaTitel(`Schlaflied ${u(n.schlaflied.start)}–${n.schlaflied.stopp ? u(n.schlaflied.stopp) : "…"}`)}`
      + `<path d="M${x(n.schlaflied.start)},4 H${Math.max(x(n.schlaflied.start) + 2, x(e))}" stroke="#7e57c2" stroke-width="3" stroke-linecap="round"/></g>`);
  }
  for (const h of n.hinweise || []) {
    if (h.t >= von && h.t <= bis) o.push(`<g>${saaTitel(`${SAA_HINWEIS[h.typ] || h.typ} ${u(h.t)}`)}<circle cx="${x(h.t)}" cy="8" r="3.5" fill="#03a9f4"/></g>`);
  }
  // Geräusche
  for (const ep of n.schnarchEpisoden) {
    o.push(`<rect x="${x(ep.von)}" y="${gerY + 2}" width="${Math.max(1.5, saaZahlFix(x(ep.ende) - x(ep.von)))}" height="9" rx="1.5" fill="${SAA_GERAEUSCHE.snore.farbe}" fill-opacity=".85">`
      + `${saaTitel(`Schnarchen ${u(ep.von)}–${u(ep.ende)}: ${ep.n} Meldungen ≈ ${saaDauer(ep.n * SAA_SCHNARCH_SEK / 60, true)}`)}</rect>`);
  }
  if (n.antiSchnarchen && n.antiSchnarchen.length) {
    for (const ep of saaEpisoden(n.antiSchnarchen, 150e3, 60e3)) {
      o.push(`<rect x="${x(ep.von)}" y="${gerY + 12}" width="${Math.max(1.5, saaZahlFix(x(ep.ende) - x(ep.von)))}" height="3" fill="#b71c1c">`
        + `${saaTitel(`Anti-Schnarchen ${u(ep.von)}–${u(ep.bis)}: ${ep.n}×`)}</rect>`);
    }
  }
  for (const e of n.geraeuschListe) {
    const g = SAA_GERAEUSCHE[e.typ] || { name: e.typ, farbe: "#9e9e9e" };
    o.push(`<rect x="${saaZahlFix(x(e.t) - 1)}" y="${gerY + 17}" width="2.5" height="8" fill="${g.farbe}">${saaTitel(`${g.name} ${u(e.t)}`)}</rect>`);
  }
  for (const e of n.apnoe || []) {
    o.push(`<path d="M${x(e.t)},${gerY + 1} l4,7 h-8 z" fill="#d50000">${saaTitel(`Apnoe-Warnung ${u(e.t)}`)}</path>`);
  }
  if (!n.mitGeraeuschen) {
    o.push(`<text x="${L + 4}" y="${gerY + 16}" style="font-style:italic">${n.laedtGeraeusche ? "Geräusche werden geladen …" : "Geräusche für diese Nacht nicht im Verlauf"}</text>`);
  }
  // Zeitachse
  const schritt = bis - von > 9 * SAA_STD ? 2 : 1;
  const p0 = saaTeile(von, tz);
  for (let t = von - p0.min * SAA_MIN - (von % SAA_MIN) + SAA_STD; t <= bis; t += SAA_STD) {
    const p = saaTeile(t, tz);
    if (p.h % schritt) continue;
    o.push(`<path d="M${x(t)},${oben} V${gerY + gerH}" stroke="rgba(127,127,127,.25)" stroke-width="1"/>`
      + `<text x="${x(t)}" y="${achse + 9}" text-anchor="middle">${String(p.h).padStart(2, "0")}:00</text>`);
  }
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Schlafverlauf">${o.join("")}</svg>`;
}

function saaNachtKurztext(n, tz) {
  const t = [`Nacht auf ${saaTagText(n.key, true)}`, `Im Bett ${saaUhr(n.bettStart, tz)}–${n.live ? "jetzt" : saaUhr(n.bettEnde, tz)} (${saaDauer(n.imBett)})`];
  if (n.dauer !== null) t.push(`Schlaf ${saaDauer(n.dauer)}`);
  if (n.tief !== null) t.push(`Tiefschlaf ${saaProzent(n.tief)}`);
  if (n.schnarchen !== null) t.push(`Schnarchen ${saaDauer(n.schnarchen, true)}`);
  if (n.aufwachen !== null) t.push(`Aufgewacht ${n.aufwachen}×`);
  if (n.qualitaet) t.push(`Qualität ${n.qualitaet.punkte}/100 (${n.qualitaet.stufe})`);
  return t.join("\n");
}

// Nächte als Balken: Tiefschlaf, übriger Schlaf, wach im Bett; darüber die Schlafqualität
function saaNaechteSvg(a, gewaehlt, tz, W = 640) {
  const N = a.keys.length;
  const L = 30;
  const R = 4;
  const oben = 26;
  const hoch = 140;
  const unten = oben + hoch;
  const H = unten + 28;
  const naechte = a.keys.map((k) => a.proKey.get(k) || null);
  const maxMin = Math.max(10 * 60, a.zielMin + 60, ...naechte.filter(Boolean).map((n) => n.imBett || 0));
  const y = (m) => saaZahlFix(unten - m / maxMin * hoch);
  const slot = (W - L - R) / N;
  const bw = saaZahlFix(Math.max(6, Math.min(30, slot * 0.6)));
  const o = [];
  for (let h = 2; h * 60 <= maxMin; h += 2) {
    o.push(`<path d="M${L},${y(h * 60)} H${W - R}" stroke="rgba(127,127,127,.2)" stroke-width="1"/><text x="${L - 4}" y="${y(h * 60) + 3}" text-anchor="end">${h} h</text>`);
  }
  naechte.forEach((n, i) => {
    const key = a.keys[i];
    const cx = saaZahlFix(L + slot * (i + 0.5));
    const x0 = saaZahlFix(cx - bw / 2);
    const kt = saaKeyTeile(key);
    const sel = key === gewaehlt;
    const tage = `<text x="${cx}" y="${unten + 12}" text-anchor="middle"${sel ? ' style="fill:var(--primary-text-color);font-weight:700"' : ""}>${SAA_WT[kt.wt]}</text>`
      + `<text x="${cx}" y="${unten + 23}" text-anchor="middle">${kt.t}.</text>`;
    if (!n) {
      o.push(`${tage}<text x="${cx}" y="${unten - 4}" text-anchor="middle" style="opacity:.5">–</text>`);
      return;
    }
    const teile = [];
    if (n.dauer !== null) {
      const tief = n.tief !== null ? n.dauer * n.tief / 100 : 0;
      teile.push(["tief", tief], ["leicht", n.dauer - tief], ["wach", Math.max(0, n.imBett - n.dauer)]);
    } else {
      teile.push(["unbekannt", n.imBett]);
    }
    let basis = 0;
    const rects = [];
    for (const [art, m] of teile) {
      if (!(m > 0)) continue;
      const y1 = y(basis + m);
      const y2 = y(basis);
      const farbe = art === "unbekannt" ? "#9e9e9e" : SAA_PHASEN[art].farbe;
      rects.push(`<rect x="${x0}" y="${y1}" width="${bw}" height="${Math.max(0.5, saaZahlFix(y2 - y1))}" fill="${farbe}"${art === "wach" ? ' fill-opacity=".7"' : ""}/>`);
      basis += m;
    }
    const q = n.qualitaet;
    const yTop = y(Math.max(basis, 0));
    const kreis = q && !n.live ? `<circle cx="${cx}" cy="${saaZahlFix(yTop - 11)}" r="9" fill="${saaStufeFarbe(q.stufe)}"/>`
      + `<text x="${cx}" y="${saaZahlFix(yTop - 7.5)}" text-anchor="middle" style="fill:#fff;font-size:9px;font-weight:700">${q.punkte}</text>` : "";
    const live = n.live ? `<text x="${cx}" y="${saaZahlFix(yTop - 6)}" text-anchor="middle" style="fill:#43a047;font-size:12px">●</text>` : "";
    o.push(`<g data-nacht="${key}">${saaTitel(saaNachtKurztext(n, tz))}`
      + `<rect x="${saaZahlFix(cx - slot / 2)}" y="2" width="${saaZahlFix(slot)}" height="${H - 2}" rx="6" fill="${sel ? "rgba(var(--rgb-primary-color, 3, 169, 244), .12)" : "transparent"}"/>`
      + `${rects.join("")}${kreis}${live}${tage}</g>`);
  });
  o.push(`<path d="M${L},${y(a.zielMin)} H${W - R}" stroke="var(--primary-color)" stroke-dasharray="5 4" stroke-width="1.3" pointer-events="none"/>`
    + `<text x="${L + 4}" y="${y(a.zielMin) - 4}" style="fill:var(--primary-color)" pointer-events="none">Ziel ${saaDauer(a.zielMin)}</text>`);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Schlafdauer der letzten Nächte">${o.join("")}</svg>`;
}

// Schnarchen je Nacht (Minuten)
function saaSchnarchSvg(a, gewaehlt, W = 640) {
  const werte = a.keys.map((k) => {
    const n = a.proKey.get(k);
    return n && n.schnarchen !== null && n.schnarchen !== undefined ? n.schnarchen : null;
  });
  if (!werte.some((v) => v > 0)) return "";
  const N = a.keys.length;
  const L = 30;
  const R = 4;
  const oben = 14;
  const hoch = 40;
  const H = oben + hoch + 4;
  const max = Math.max(60, ...werte.filter((v) => v !== null));
  const slot = (W - L - R) / N;
  const bw = saaZahlFix(Math.max(6, Math.min(30, slot * 0.6)));
  const o = [`<text x="${L - 4}" y="${oben + hoch - 2}" text-anchor="end">0</text>`];
  werte.forEach((v, i) => {
    const key = a.keys[i];
    const cx = saaZahlFix(L + slot * (i + 0.5));
    if (v === null) return;
    const h = saaZahlFix(v / max * hoch);
    const sel = key === gewaehlt;
    o.push(`<g data-nacht="${key}">${saaTitel(`Schnarchen ${saaTagText(key)}: ${saaDauer(v, true)}`)}`
      + `<rect x="${saaZahlFix(cx - slot / 2)}" y="0" width="${saaZahlFix(slot)}" height="${H}" fill="${sel ? "rgba(var(--rgb-primary-color, 3, 169, 244), .12)" : "transparent"}"/>`
      + `<rect x="${saaZahlFix(cx - bw / 2)}" y="${saaZahlFix(oben + hoch - h)}" width="${bw}" height="${Math.max(0.5, h)}" fill="${SAA_GERAEUSCHE.snore.farbe}" fill-opacity=".85"/>`
      + (v > 0 ? `<text x="${cx}" y="${saaZahlFix(oben + hoch - h - 3)}" text-anchor="middle" style="font-size:9px">${Math.round(v)}′</text>` : "")
      + "</g>");
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Schnarchen je Nacht">${o.join("")}</svg>`;
}

// Schlafenszeiten: wann ins Bett, wann eingeschlafen, wann aufgestanden
function saaZeitenSvg(a, tz, gewaehlt, W = 640) {
  const naechte = a.keys.slice().reverse().map((k) => a.proKey.get(k)).filter(Boolean);
  if (!naechte.length) return "";
  const lage = (n) => {
    const b = saaAbMittag(n.bettStart, tz);
    let s = saaAbMittag(n.schlafStart, tz);
    let e = saaAbMittag(n.schlafEnde, tz);
    let f = saaAbMittag(n.bettEnde, tz);
    if (s < b) s += 1440;
    if (e < b) e += 1440;
    if (f < b) f += 1440;
    const w = n.wecker && n.wecker.erst ? saaAbMittag(n.wecker.erst, tz) : null;
    return { b, s, e, f, w: w !== null && w < b ? w + 1440 : w };
  };
  const lagen = naechte.map(lage);
  let lo = Math.min(...lagen.map((l) => l.b));
  let hi = Math.max(...lagen.map((l) => l.f));
  lo = Math.max(0, Math.floor(lo / 60) * 60 - 30);
  hi = Math.ceil(hi / 60) * 60 + 30;
  if (hi - lo < 8 * 60) hi = lo + 8 * 60;
  const L = 62;
  const R = 8;
  const zeile = 17;
  const oben = 2;
  const H = oben + naechte.length * zeile + 16;
  const xm = (m) => saaZahlFix(L + (m - lo) / (hi - lo) * (W - L - R));
  const o = [];
  const schritt = hi - lo > 14 * 60 ? 180 : 120;
  for (let m = Math.ceil(lo / schritt) * schritt; m <= hi; m += schritt) {
    o.push(`<path d="M${xm(m)},${oben} V${H - 14}" stroke="rgba(127,127,127,.2)" stroke-width="1"/>`
      + `<text x="${xm(m)}" y="${H - 3}" text-anchor="middle">${saaUhrAbMittag(m)}</text>`);
  }
  naechte.forEach((n, i) => {
    const l = lagen[i];
    const y = oben + i * zeile;
    const sel = n.key === gewaehlt;
    const teile = [`<rect x="0" y="${y}" width="${W}" height="${zeile}" fill="${sel ? "rgba(var(--rgb-primary-color, 3, 169, 244), .12)" : "transparent"}"/>`,
      `<text x="${L - 6}" y="${y + 12}" text-anchor="end"${sel ? ' style="fill:var(--primary-text-color);font-weight:700"' : ""}>${saaTagText(n.key)}</text>`];
    if (l.s > l.b) teile.push(`<rect x="${xm(l.b)}" y="${y + 4}" width="${Math.max(1, xm(l.s) - xm(l.b))}" height="${zeile - 8}" rx="2" fill="#9e9e9e" fill-opacity=".55"/>`);
    teile.push(`<rect x="${xm(l.s)}" y="${y + 3}" width="${Math.max(1.5, xm(l.e) - xm(l.s))}" height="${zeile - 6}" rx="3" fill="${n.live ? "#43a047" : "#5c6bc0"}"/>`);
    if (l.f > l.e) teile.push(`<rect x="${xm(l.e)}" y="${y + 4}" width="${Math.max(1, xm(l.f) - xm(l.e))}" height="${zeile - 8}" rx="2" fill="${SAA_PHASEN.wach.farbe}" fill-opacity=".6"/>`);
    if (l.w !== null) teile.push(`<circle cx="${xm(l.w)}" cy="${y + zeile / 2}" r="3.2" fill="#fb8c00" stroke="var(--card-background-color, #fff)" stroke-width="1"/>`);
    const tip = `${saaTagText(n.key, true)}: im Bett ${saaUhr(n.bettStart, tz)}, Schlaf ${saaUhr(n.schlafStart, tz)}–${n.live ? "…" : saaUhr(n.schlafEnde, tz)}`
      + `${n.wecker && n.wecker.erst ? `, Wecker ${saaUhr(n.wecker.erst, tz)}` : ""}${n.live ? "" : `, aufgestanden ${saaUhr(n.bettEnde, tz)}`}`;
    o.push(`<g data-nacht="${n.key}">${saaTitel(tip)}${teile.join("")}</g>`);
  });
  const s = a.schnitt;
  if (s.bett !== null && s.naechte > 1) {
    o.push(`<path d="M${xm(s.bett)},${oben} V${H - 14}" stroke="#5c6bc0" stroke-dasharray="3 3" stroke-width="1.2" pointer-events="none"/>`);
  }
  if (s.auf !== null && s.naechte > 1) {
    o.push(`<path d="M${xm(s.auf < lo ? s.auf + 1440 : s.auf)},${oben} V${H - 14}" stroke="${SAA_PHASEN.wach.farbe}" stroke-dasharray="3 3" stroke-width="1.2" pointer-events="none"/>`);
  }
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Schlafenszeiten">${o.join("")}</svg>`;
}

function saaKpi(name, wert, extra, farbe, anteil, tip) {
  const balken = anteil !== undefined && anteil !== null && Number.isFinite(anteil)
    ? `<div class="balken"><i style="width:${Math.max(0, Math.min(100, Math.round(anteil)))}%"></i></div>` : "";
  return `<div class="kpi" style="--f:${farbe || "var(--divider-color)"}"${tip ? ` data-tip="${saaEsc(tip)}"` : ""}>`
    + `<div class="w">${wert}</div><div class="n">${saaEsc(name)}</div>${extra ? `<div class="x">${extra}</div>` : ""}${balken}</div>`;
}

function saaQualiTip(q) {
  return `<b>Schlafqualität ${q.punkte}/100 (${q.stufe})</b><br>` + q.teile.map((t) => `${saaEsc(t.name)}: ${saaFmt(t.punkte)} von ${t.max} – ${saaEsc(t.text)}`).join("<br>")
    + (q.vollstaendig ? "" : "<br>Fehlende Werte zählen nicht; die übrigen werden auf 100 hochgerechnet.");
}

function saaKpis(n, a, tz) {
  const k = [];
  const e = saaEsc;
  const q = n.qualitaet;
  if (q) k.push(saaKpi(n.live ? "Schlafqualität bisher" : "Schlafqualität", `${q.punkte}<small> /100</small>`, e(q.stufe), saaStufeFarbe(q.stufe), q.punkte, saaQualiTip(q)));
  if (n.dauer !== null) {
    const fehlt = a.zielMin - n.dauer;
    k.push(saaKpi(n.live ? "Schlaf bisher" : "Schlafdauer", saaDauer(n.dauer), `Ziel ${saaDauer(a.zielMin)}${n.live ? "" : fehlt > 0 ? ` · ${saaDauer(fehlt)} fehlen` : " · erreicht"}`,
      "#5c6bc0", n.dauer / a.zielMin * 100));
  }
  k.push(saaKpi(n.live ? "Im Bett seit" : "Im Bett", n.live ? saaUhr(n.bettStart, tz) : `${saaUhr(n.bettStart, tz)}–${saaUhr(n.bettEnde, tz)}`,
    `${saaDauer(n.imBett)}${n.effizienz !== null ? ` · Effizienz ${saaProzent(n.effizienz)}` : ""}${n.pausen ? ` · ${n.pausen}× pausiert` : ""}`, "#78909c",
    null, n.effizienz !== null ? "Schlafeffizienz = Schlafdauer ÷ Zeit im Bett (Tracking-Start bis Tracking-Ende)" : ""));
  if (n.quelle === "kalender") {
    k.push(saaKpi("Einschlafen", saaDauer(n.einschlafen, true), n.einschlafen >= 1 ? `Tracking ${saaUhr(n.bettStart, tz)} · Schlaf ab ${saaUhr(n.schlafStart, tz)}` : "gleich eingeschlafen", "#90a4ae"));
  }
  if (n.tief !== null && n.dauer !== null) {
    k.push(saaKpi("Tiefschlaf", saaProzent(n.tief), `≈ ${saaDauer(n.dauer * n.tief / 100)} · ${n.quelle === "kalender" ? "laut App" : "aus Live-Phasen"}`, SAA_PHASEN.tief.farbe, n.tief));
  }
  if (n.rem !== null) {
    k.push(saaKpi("REM (live)", saaProzent(n.rem), `Leichtschlaf ${saaProzent(n.leicht)}`, SAA_PHASEN.rem.farbe, n.rem,
      "Aus den Live-Phasen der Nacht. Die App bestimmt die Phasen erst am Morgen genau – die Live-Werte sind nur ungefähr."));
  }
  if (n.aufwachen !== null) {
    const liste = (n.wachPhasen || []).slice(0, 4).map((w) => `${saaUhr(w.von, tz)} (${saaDauer((w.bis - w.von) / SAA_MIN, true)})`).join(", ");
    k.push(saaKpi("Aufgewacht", `${n.aufwachen}×`, n.aufwachen ? (liste ? `${liste}${n.wachPhasen.length > 4 ? " …" : ""}` : "aus der App-Grafik") : "durchgeschlafen",
      SAA_PHASEN.wach.farbe));
  }
  if (n.schnarchen !== null && n.schnarchen !== undefined) {
    const anteil = n.dauer ? n.schnarchen / n.dauer * 100 : null;
    k.push(saaKpi("Schnarchen", saaDauer(n.schnarchen, true), [anteil !== null ? `${saaProzent(anteil)} der Schlafzeit` : "",
      n.antiSchnarchen && n.antiSchnarchen.length ? `Anti-Schnarchen ${n.antiSchnarchen.length}×` : ""].filter(Boolean).join(" · "), SAA_GERAEUSCHE.snore.farbe, anteil));
  }
  if (n.zyklen !== null && n.zyklen !== undefined) k.push(saaKpi("Schlafzyklen", saaFmt(n.zyklen), "laut App", "#26a69a"));
  const andere = Object.entries(n.geraeuschZahl || {}).filter(([t]) => t !== "snore").map(([t, z]) => `${e((SAA_GERAEUSCHE[t] || {}).name || t)} ${z}×`);
  if ((n.geraeusche !== null && n.geraeusche !== undefined) || andere.length) {
    k.push(saaKpi("Geräusche", n.geraeusche !== null && n.geraeusche !== undefined ? saaProzent(n.geraeusche) : `${andere.length} Arten`,
      andere.join(" · ") || "Anteil laut App", "#8d6e63"));
  }
  if (n.wecker) {
    const w = n.wecker;
    k.push(saaKpi("Wecker", saaUhr(w.erst || w.aus, tz), [`${w.schlummern.length}× Schlummern`, w.aus ? `aus ${saaUhr(w.aus, tz)}` : "",
      n.smart && n.smart.ab ? `smart ab ${saaUhr(n.smart.ab, tz)}` : ""].filter(Boolean).join(" · "), "#fb8c00"));
  }
  if (n.apnoe && n.apnoe.length) k.push(saaKpi("Apnoe-Warnungen", `${n.apnoe.length}×`, n.apnoe.slice(0, 5).map((x) => saaUhr(x.t, tz)).join(", "), "#d50000"));
  if (n.schlaflied) k.push(saaKpi("Schlaflied", saaUhr(n.schlaflied.start, tz), n.schlaflied.stopp ? `bis ${saaUhr(n.schlaflied.stopp, tz)}` : "läuft", "#7e57c2"));
  if (n.bewertung !== null && n.bewertung !== undefined) k.push(saaKpi("Bewertung (App)", `${saaFmt(n.bewertung, n.bewertung % 1 ? 1 : 0)} ★`, "deine Sterne in der App", "#fdd835"));
  if (n.fehlstarts) {
    k.push(saaKpi("Fehlstarts vorher", `${n.fehlstarts}×`, `${saaUhr(n.fehlstartVon, tz)}–${saaUhr(n.fehlstartBis, tz)} · kurze Tracking-Abschnitte`, "#9e9e9e", null,
      "Tracking-Abschnitte vor dieser Nacht, die die App nicht als Schlaf gespeichert hat bzw. die kürzer als 30 Minuten waren."));
  }
  for (const h of n.hinweise || []) {
    k.push(saaKpi(SAA_HINWEIS[h.typ] || h.typ, saaUhr(h.t, tz), "Hinweis der App", "#03a9f4"));
  }
  return `<div class="kpis">${k.join("")}</div>`;
}

function saaEinschaetzung(n, a, tz) {
  const s = [];
  const S = a.schnitt;
  const mehr = S.naechte > 1;
  if (n.live) s.push(`Das Tracking läuft seit ${saaUhr(n.bettStart, tz)} – die Werte sind vorläufig.`);
  if (n.dauer !== null && !n.live) {
    const diff = n.dauer - a.zielMin;
    s.push(`Geschlafen: ${saaDauer(n.dauer)} – ${Math.abs(diff) < 15 ? "genau dein Ziel" : diff > 0 ? `${saaDauer(diff)} über deinem Ziel` : `${saaDauer(-diff)} unter deinem Ziel`}`
      + ` von ${saaDauer(a.zielMin)}${mehr && S.dauer !== null ? `. Schnitt der letzten ${S.naechte} Nächte: ${saaDauer(S.dauer)}` : ""}.`);
  }
  if (n.tief !== null) s.push(`Tiefschlaf ${saaProzent(n.tief)}${mehr && S.tief !== null ? ` (Schnitt ${saaProzent(S.tief)})` : ""}.`);
  if (n.einschlafen >= 20) s.push(`Bis zum Einschlafen hat es ${saaDauer(n.einschlafen, true)} gedauert.`);
  if (n.aufwachen) s.push(`Zwischendurch warst du ${n.aufwachen}× wach.`);
  if (n.schnarchen) {
    s.push(`Geschnarcht: ${saaDauer(n.schnarchen, true)}${n.dauer ? ` (${saaProzent(n.schnarchen / n.dauer * 100)} der Schlafzeit)` : ""}`
      + `${n.antiSchnarchen && n.antiSchnarchen.length ? `; die Anti-Schnarch-Funktion hat ${n.antiSchnarchen.length}× ausgelöst` : ""}.`);
  }
  if (n.apnoe && n.apnoe.length) {
    s.push(`Die App hat ${n.apnoe.length}× vor einer Atempause gewarnt. Kommt das öfter vor, lohnt es sich, das ärztlich abklären zu lassen.`);
  }
  if (n.wecker && n.wecker.schlummern.length) {
    s.push(`Beim Wecker ${n.wecker.schlummern.length}× geschlummert${n.wecker.erst && n.wecker.aus ? ` – vom ersten Klingeln bis „aus“ ${saaDauer((n.wecker.aus - n.wecker.erst) / SAA_MIN, true)}` : ""}.`);
  }
  if (n.fehlstarts) s.push(`Vorher gab es ${n.fehlstarts} kurze Tracking-Abschnitte (${saaUhr(n.fehlstartVon, tz)}–${saaUhr(n.fehlstartBis, tz)}), die nicht zur Nacht zählen.`);
  if (n.qualitaet && !n.live) s.push(`Schlafqualität: ${n.qualitaet.punkte} von 100 (${n.qualitaet.stufe}).`);
  return s;
}

function saaSchnittKpis(a) {
  const S = a.schnitt;
  if (!S.naechte) return "";
  const k = [];
  k.push(saaKpi("Ø Schlafdauer", saaDauer(S.dauer), `Ziel ${saaDauer(a.zielMin)}`, "#5c6bc0", S.dauer !== null ? S.dauer / a.zielMin * 100 : null));
  if (S.qualitaet !== null) k.push(saaKpi("Ø Schlafqualität", `${Math.round(S.qualitaet)}<small> /100</small>`, "", saaStufeFarbe(S.qualitaet >= 80 ? "gut" : S.qualitaet >= 60 ? "mittel" : "schlecht"), S.qualitaet));
  if (S.tief !== null) k.push(saaKpi("Ø Tiefschlaf", saaProzent(S.tief), "", SAA_PHASEN.tief.farbe, S.tief));
  if (S.schnarchen !== null) k.push(saaKpi("Ø Schnarchen", saaDauer(S.schnarchen, true), S.dauer ? `${saaProzent(S.schnarchen / S.dauer * 100)} der Schlafzeit` : "", SAA_GERAEUSCHE.snore.farbe));
  k.push(saaKpi("Ø im Bett", `${saaUhrAbMittag(S.bett)}–${saaUhrAbMittag(S.auf)}`,
    S.bettStreuung !== null ? `Zubettgehen schwankt um ±${saaDauer(S.bettStreuung, true)}` : "", "#78909c", null,
    "Mittlere Uhrzeit von Tracking-Start und Tracking-Ende. Die Schwankung ist die Standardabweichung der Zubettgeh-Zeiten – je kleiner, desto regelmäßiger."));
  if (S.defizitNaechte) {
    k.push(saaKpi("Schlafdefizit", saaDauer(S.defizit), `letzte 7 Tage · ${S.defizitNaechte} ${S.defizitNaechte === 1 ? "Nacht" : "Nächte"} mit Daten`, "#e53935", null,
      "Summe der fehlenden Schlafzeit unter deinem Ziel (Nächte über dem Ziel gleichen nichts aus). Nächte ohne Daten zählen nicht."));
  }
  if (S.aufwachen !== null) k.push(saaKpi("Ø Aufgewacht", `${saaFmt(S.aufwachen, 1)}×`, "", SAA_PHASEN.wach.farbe));
  if (S.einschlafen !== null && S.einschlafen > 0) k.push(saaKpi("Ø Einschlafen", saaDauer(S.einschlafen, true), "", "#90a4ae"));
  if (S.schlummern !== null) k.push(saaKpi("Ø Schlummern", `${saaFmt(S.schlummern, 1)}×`, "je Nacht mit Wecker", "#fb8c00"));
  return `<div class="kpis">${k.join("")}</div>`;
}

function saaTabelle(a, tz, gewaehlt) {
  const zeilen = a.keys.slice().reverse().map((k) => a.proKey.get(k)).filter(Boolean);
  if (!zeilen.length) return "";
  const z = zeilen.map((n) => {
    const q = n.qualitaet;
    return `<tr data-nacht="${n.key}"${n.key === gewaehlt ? ' class="gewaehlt"' : ""}>`
      + `<td>${saaTagText(n.key)}${n.live ? " ●" : ""}</td>`
      + `<td>${saaUhr(n.bettStart, tz)}–${n.live ? "…" : saaUhr(n.bettEnde, tz)}</td>`
      + `<td>${saaDauer(n.dauer)}</td><td>${saaProzent(n.tief)}</td>`
      + `<td>${n.schnarchen !== null && n.schnarchen !== undefined ? saaDauer(n.schnarchen, true) : "–"}</td>`
      + `<td>${n.aufwachen !== null ? `${n.aufwachen}×` : "–"}</td>`
      + `<td>${n.wecker && (n.wecker.erst || n.wecker.aus) ? saaUhr(n.wecker.erst || n.wecker.aus, tz) : "–"}</td>`
      + `<td>${n.wecker ? `${n.wecker.schlummern.length}×` : "–"}</td>`
      + `<td>${q ? `<span class="q" style="background:${saaStufeFarbe(q.stufe)}">${q.punkte}</span>` : "–"}</td></tr>`;
  });
  return `<div class="tabelle"><table><thead><tr><th>Nacht</th><th>Im Bett</th><th>Schlaf</th><th>Tief</th><th>Schnarchen</th>`
    + `<th>Wach</th><th>Wecker</th><th>Schlummern</th><th>Qualität</th></tr></thead><tbody>${z.join("")}</tbody></table></div>`;
}

const SAA_WG_ERKL = "<b>Kopieren</b>, <b>Teilen</b>, <b>Als Aufgabe</b> und <b>Claude fragen</b>: Teilen schickt den Text an eine App (in der Android-App von Home Assistant „Teilen mit …“, dort „Nur einmal“ wählen), Als Aufgabe öffnet das Formular von peBs Familienaufgaben vorausgefüllt (Tag #Gesundheit), Claude fragen schickt die Frage samt Text an den peBs Assistenten – die Antwort steht darunter. Die Werte verlassen Home Assistant nur, wenn du teilst oder fragst; Claude stellt keine Diagnose. Unter der letzten Antwort von Claude steht <b>Antworten</b> (neu in 1.2): Das Feld öffnet sich genau dort, und Claude sieht beim Antworten seine Antwort davor.";

// Erklärungen (ab 1.4.0 hinter dem Fragezeichen über der Karte): teil „karte“ = zu dieser Karte, „allgemein“ = Bedienung
function saaErklaerungen(ctx, offen, teil) {
  const auf = (id) => (offen && offen.has(id) ? " open" : "");
  const kal = ctx.kalender ? `„${saaEsc((ctx.hass.states[ctx.kalender] && ctx.hass.states[ctx.kalender].attributes.friendly_name) || ctx.kalender)}“` : "keiner gefunden";
  const karte = `<details data-d="daten"${auf("daten")}><summary>So liest die Karte die Daten</summary><ul>`
    + "<li><b>Zuletzt aktualisiert (neu in 1.3):</b> Beim ⟳ steht immer mit Datum und Uhrzeit, wann die Daten zuletzt geholt wurden. Drückst du darauf, dreht es sich, bis es fertig ist – danach steht dort die neue Zeit.</li>"
    + `<li><b>Kalender der App</b> (bei dir ${kal}): Jede gespeicherte Nacht steht dort mit Schlafdauer, Tiefschlaf, Zyklen, Geräuschen, Schnarchen, Kommentar, Ort und einer kleinen Blockgrafik. Die App rechnet diese Werte am Morgen aus der ganzen Nacht aus – sie sind die genauesten und gehen allem anderen vor. Der Kalender reicht so weit zurück, wie die App einträgt.</li>`
    + "<li><b>Ereignisse</b> der Integration „Sleep as Android“: Tracking-Start und -Stopp (Zeit im Bett), Schlafphasen, Wecker (Klingeln, Schlummern, Aus), smartes Aufwecken, Geräusche, Anti-Schnarchen, Apnoe-Warnungen, Schlaflied, Hinweise sowie der nächste Wecker. Home Assistant hebt sie so lange auf wie den übrigen Verlauf (meist 10 Tage); ältere Nächte zeigt die Karte nur mit den Kalenderwerten.</li>"
    + "<li><b>Schlafphasen im Verlauf</b> sind die Live-Meldungen der Nacht. Die App erkennt Phasen erst mit den Daten der ganzen Nacht sicher – Tiefschlaf live und laut App weichen deshalb voneinander ab. Ohne Live-Meldungen zeichnet die Karte die Blockgrafik der App: ▁ Tiefschlaf, ▂ leicht, ▅ REM, ▇ wach (so liest die Karte die Zeichen).</li>"
    + `<li><b>Schnarchen</b>: Jede Schnarch-Meldung steht für ${SAA_SCHNARCH_SEK} Sekunden – so kommt auch die App auf ihre Schnarchzeit. Geräusche und Schlafgesundheit lädt die Karte zuerst für die letzten ${SAA_GROSS_TAGE} Tage, ältere Nächte erst beim Antippen.</li>`
    + "<li><b>Einschlafen</b> = Tracking-Start bis zum Schlafbeginn, den die App einträgt. <b>Aufgewacht</b> = Wachphasen nach dem ersten Einschlafen; liegen weniger als 3 Minuten Schlaf dazwischen, zählen sie als eine, das Aufwachen am Morgen zählt nicht.</li>"
    + `<li><b>Nächte</b> zählen zum Datum des Morgens. Tracking-Abschnitte, die die App nicht gespeichert hat oder die kürzer als ${SAA_FEHLSTART_MIN} Minuten sind, gelten als Fehlstart. Läuft das Tracking gerade, zeigt die Karte die Nacht live (grüner Punkt).</li>`
    + "<li>Antippen eines Balkens, einer Zeile oder ‹ › wählt eine Nacht. Antippen von Diagrammteilen und Kacheln mit Hinweis zeigt die Werte zum Kopieren.</li>"
    + "<li><b>Ansicht bleibt stehen (neu in 1.1):</b> Was du antippst, bleibt an seiner Stelle auf dem Bildschirm – auch wenn die Karte neu zeichnet oder kurz lädt. Verschwindet es (etwa weil es erledigt ist), rückt das Nächste an seinen Platz. Aufgeklapptes rollt nur so weit ins Bild, dass sein Anfang zu sehen ist – nie mehr von selbst ganz nach oben. Sobald du selbst rollst, hält die Karte nichts mehr fest.</li>"
    + "</ul></details>"
    + `<details data-d="quali"${auf("quali")}><summary>Schlafqualität – so rechnet die Karte</summary><ul>`
    + "<li>Eigene Schätzung von 0 bis 100 Punkten, keine medizinische Bewertung. Die App selbst liefert keinen Qualitätswert; gibst du dort Sterne, zeigt die Karte sie zusätzlich.</li>"
    + `<li><b>Schlafdauer</b> bis 40 Punkte – volle Punkte ab deinem Ziel von ${saaDauer(ctx.zielMin)}.</li>`
    + "<li><b>Tiefschlaf</b> bis 25 Punkte – volle Punkte ab 30 % (Wert der App).</li>"
    + "<li><b>Durchschlafen</b> bis 20 Punkte – Schlafeffizienz (Schlafdauer ÷ Zeit im Bett): volle Punkte ab 95 %, keine unter 70 %.</li>"
    + "<li><b>Schnarchen</b> bis 15 Punkte – keine Punkte, wenn du die Hälfte der Schlafzeit oder mehr schnarchst.</li>"
    + "<li>Fehlt ein Wert, zählen die übrigen anteilig. Ab 80 Punkten <b>gut</b>, ab 60 <b>mittel</b>, darunter <b>schlecht</b>. Das Schlafdefizit summiert die fehlende Zeit unter dem Ziel der letzten 7 Tage.</li>"
    + "</ul></details>";
  const allgemein = `<details data-d="pl"${auf("pl")}><summary>Wichtig zu wissen</summary><ul>`
    + "<li><b>Fragezeichen und Zahnrad (neu in 1.4):</b> Alle Erklärungen stehen hinter dem Fragezeichen rechts über der Karte, grün umrandet. Die Kopfzeile oder die Zeile unten schließt sie wieder. Das Zahnrad daneben zeigt die Schalter „Im Menü mitzählen“. Die Versionsnummer steht rechts in der Kopfzeile.</li>"
    + "<li><b>Auf- und Zuklappen (neu in 1.4):</b> Jede aufklappbare Zeile zeigt rechts einen Doppelpfeil und reagiert auf ganzer Breite. Ist sie offen, steht an ihrem Ende die Zeile „Zuklappen“.</li>"
    + "<li><b>Markieren und kopieren:</b> Texte und Zahlen lange antippen (Handy, Tablet) oder mit der Maus ziehen bzw. doppelt klicken – dann wie gewohnt kopieren. Solange etwas markiert ist, zeichnet sich die Karte nicht neu, damit die Markierung bleibt; danach holt sie es nach.</li>"
    + "<li><b>✕ zum Leeren:</b> Im Textfeld von „Claude fragen“ bzw. „Antworten“ steht oben rechts ein ✕, sobald etwas drinsteht und du darin schreibst (am Rechner auch beim Darüberfahren) – ein Tipp darauf leert das Feld, Strg+Z holt den Text gleich danach zurück. Auch die Felder im Karten-Editor haben eins.</li>"
    + "<li><b>Volle Breite:</b> Die Karte nutzt immer die ganze Breite des Fensters – am Handy, am Tablet und am Rechner.</li>"
    + "</ul></details>"
    + `<details data-d="wg"${auf("wg")}><summary>Kopieren, Teilen, Aufgabe, Claude fragen</summary><p>${SAA_WG_ERKL}</p></details>`
    + `<details data-d="einst"${auf("einst")}><summary>Einstellungen der Karte</summary><ul>`
    + "<li><code>titel</code>: Überschrift (Standard „Schlaf“)</li>"
    + "<li><code>kalender</code>: Kalender, in den Sleep as Android die Nächte schreibt – leer = automatisch (ein Kalender mit „sleep“ oder „schlaf“ im Namen)</li>"
    + "<li><code>geraet</code>: Gerät der Integration – leer = das mit den neuesten Ereignissen</li>"
    + "<li><code>naechte</code>: Nächte im Verlauf, 3 bis 60 (Standard 10)</li>"
    + "<li><code>ziel_stunden</code>: Ziel-Schlafdauer in Stunden (Standard 7,5)</li>"
    + "</ul></details>";
  return teil === "karte" ? karte : teil === "allgemein" ? allgemein : karte + allgemein;
}

function saaWg(karte, id, titel, text) {
  return PebsWeitergeben.knoepfe(karte, { id, titel, text, quelle: SAA_HERKUNFT, tags: ["Gesundheit"] }, { kompakt: true });
}

function saaKopf(ctx, laedt) {
  const c = ctx.cfg;
  const stand = ctx.d && ctx.d.geladen ? pebsStand(Math.max(ctx.d.geladen, ctx.d.bis || 0)) : "";
  return `<div class="kopf"><div class="titel"><ha-icon icon="mdi:sleep"></ha-icon><span>${saaEsc(c.titel || SAA_STANDARD.titel)}</span></div>`
    + `<div class="stand">${stand}</div>`
    + `<button type="button" class="neu" data-a="neu" data-pebs-ak="${laedt ? "laeuft" : ""}" title="Aktualisieren – alles neu laden" aria-label="Aktualisieren"><ha-icon icon="mdi:refresh"></ha-icon></button></div>`;
}

function saaChips(ctx, a) {
  const h = ctx.hass;
  const r = (ctx.ents && ctx.ents.rollen) || {};
  const c = [];
  if (a && a.live) {
    const ph = ((ctx.d.ereignisse || {}).phase || []).filter((e) => e.t >= a.live.bettStart && SAA_PHASE[e.typ]);
    const letzte = ph[ph.length - 1];
    c.push(`<span class="chip live"><span class="punkt"></span>Tracking läuft seit ${saaUhr(a.live.bettStart, ctx.tz)}`
      + `${letzte ? ` · zuletzt ${SAA_PHASEN[SAA_PHASE[letzte.typ]].name} (${saaUhr(letzte.t, ctx.tz)})` : ""}</span>`);
  }
  const st = r.naechster && h.states[r.naechster];
  const t = st ? Date.parse(st.state) : NaN;
  if (Number.isFinite(t) && t > Date.now() - SAA_STD) {
    const lb = r.label && h.states[r.label] ? h.states[r.label].state : "";
    const label = lb && !["unknown", "unavailable", "alarm"].includes(lb) ? ` · ${saaEsc(lb)}` : "";
    c.push(`<span class="chip"><ha-icon icon="mdi:alarm"></ha-icon>Nächster Wecker ${saaTagText(saaTeile(t, ctx.tz).key)} ${saaUhr(t, ctx.tz)}${label}</span>`);
  }
  return c.length ? `<div class="chips">${c.join("")}</div>` : "";
}

// Ganze Karte als HTML; gibt auch die Analyse und die gewählte Nacht zurück
function saaHtml(karte, ctx) {
  const d = ctx.d;
  const laedt = !!(d && d.laedt);
  const kopf = saaKopf(ctx, laedt);
  if (!ctx.ents) {
    return { html: `${kopf}<div class="leer">Keine Entitäten der Integration „Sleep as Android“ gefunden. Richte sie unter Einstellungen → Geräte & Dienste ein.</div>`, a: null, n: null };
  }
  if (!d || !d.geladen) {
    const f = d && d.fehler ? `<div class="leer fehler">${saaEsc(d.fehler)}</div>` : `<div class="leer">Schlafdaten werden geladen …</div>`;
    return { html: kopf + f, a: null, n: null };
  }
  const a = saaAnalyse(d, ctx.tz, ctx.jetzt, ctx.cfg);
  ctx.zielMin = a.zielMin;
  // Diagramme in der echten Breite zeichnen – so bleibt die Schrift am Handy lesbar
  const W = Math.max(300, Math.min(1400, Math.round(ctx.breite || 640)));
  const sortiert = a.alle.slice().sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  let gew = ctx.gewaehlt && a.proKey.get(ctx.gewaehlt) ? ctx.gewaehlt : null;
  if (!gew) gew = a.live ? a.live.key : (sortiert.length ? sortiert[sortiert.length - 1].key : null);
  const n = gew ? a.proKey.get(gew) : null;
  if (n) n.laedtGeraeusche = !!ctx.laedtGeraeusche;
  const o = [kopf, saaChips(ctx, a)];
  if (d.fehler) o.push(`<div class="leer fehler">${saaEsc(d.fehler)}</div>`);
  if (d.kalenderFehler) o.push(`<div class="notiz fehler">${saaEsc(d.kalenderFehler)} – die Karte rechnet ohne die Werte der App.</div>`);
  if (!n) {
    o.push(`<div class="leer">Noch keine Nacht gefunden. Starte das Schlaf-Tracking in Sleep as Android${ctx.kalender ? "" : " oder lass die App die Nächte in einen Kalender schreiben"}.</div>`);
  } else {
    const i = sortiert.findIndex((x) => x.key === gew);
    const tz = ctx.tz;
    o.push(`<div class="wahl"><button type="button" class="pfeil" data-a="zurueck"${i > 0 ? "" : " disabled"} title="Nacht davor" aria-label="Nacht davor"><ha-icon icon="mdi:chevron-left"></ha-icon></button>`
      + `<div class="mitte"><b>${n.live ? "Heute Nacht" : `Nacht auf ${saaTagText(n.key, true)}`}</b>`
      + `<small>${saaUhr(n.bettStart, tz)}–${n.live ? "jetzt" : saaUhr(n.bettEnde, tz)} · ${n.quelle === "kalender" ? "Werte der App" : n.quelle === "live" ? "aus den Live-Phasen" : "nur Tracking-Zeiten"}</small></div>`
      + `<button type="button" class="pfeil" data-a="vor"${i < sortiert.length - 1 ? "" : " disabled"} title="Nacht danach" aria-label="Nacht danach"><ha-icon icon="mdi:chevron-right"></ha-icon></button></div>`);
    o.push(saaKpis(n, a, tz));
    if (n.notiz || (n.tags && n.tags.length) || n.ort) {
      o.push(`<div class="notiz">${n.notiz ? `${saaEsc(n.notiz)} ` : ""}${(n.tags || []).map((t) => `<span class="tag">${saaEsc(t)}</span>`).join("")}${n.ort ? `<span class="tag">Ort: ${saaEsc(n.ort)}</span>` : ""}</div>`);
    }
    const svg = saaHypnoSvg(n, tz, ctx.jetzt, W);
    if (svg) {
      o.push(`<div class="diagramm">${svg}</div>`);
      const leg = [];
      if (n.segmente.length && n.phasenMin) {
        const pm = n.phasenMin;
        const summe = pm.wach + pm.leicht + pm.tief + pm.rem || 1;
        for (const art of ["tief", "leicht", "rem", "wach"]) leg.push(`<span><i style="background:${SAA_PHASEN[art].farbe}"></i>${SAA_PHASEN[art].name} ${saaProzent(pm[art] / summe * 100)}</span>`);
        leg.push("<span>Live-Phasen, nur ungefähr</span>");
      } else if (n.graph && n.graph.length) {
        for (const art of ["tief", "leicht", "rem", "wach"]) leg.push(`<span><i style="background:${SAA_PHASEN[art].farbe}"></i>${SAA_PHASEN[art].name}</span>`);
        leg.push("<span>aus der Blockgrafik der App</span>");
      }
      if (n.schnarchEpisoden.length) leg.push(`<span><i style="background:${SAA_GERAEUSCHE.snore.farbe}"></i>Schnarchen</span>`);
      if (n.antiSchnarchen && n.antiSchnarchen.length) leg.push(`<span><i style="background:#b71c1c"></i>Anti-Schnarchen</span>`);
      for (const t of Object.keys(n.geraeuschZahl || {})) if (t !== "snore") leg.push(`<span><i style="background:${(SAA_GERAEUSCHE[t] || {}).farbe || "#9e9e9e"}"></i>${(SAA_GERAEUSCHE[t] || {}).name || t}</span>`);
      if (n.wecker) leg.push(`<span><i style="background:#fb8c00;border-radius:50%"></i>Wecker · z Schlummern · ✓ aus</span>`);
      if (n.smart && n.smart.ab) leg.push(`<span><i style="background:rgba(251,192,45,.45)"></i>smartes Aufwecken</span>`);
      if (n.quelle === "kalender" && n.einschlafen >= 1) leg.push(`<span><i style="background:rgba(127,127,127,.35)"></i>Einschlafen</span>`);
      o.push(`<div class="legende">${leg.join("")}</div>`);
    }
    const saetze = saaEinschaetzung(n, a, tz);
    if (saetze.length) {
      o.push(`<div class="text">${saetze.map((s) => `<p>${saaEsc(s)}</p>`).join("")}</div>`);
      o.push(saaWg(karte, `nacht:${n.key}`, n.live ? "Schlaf heute Nacht (läuft)" : `Schlaf in der Nacht auf ${saaTagText(n.key, true)}`,
        PebsWeitergeben.text(saetze, "", saaNachtKurztext(n, tz).split("\n").slice(1))));
    }
  }
  // Verlauf der letzten Nächte
  if (a.alle.length) {
    const tz = ctx.tz;
    o.push(`<div class="abschnitt"><div class="h">Letzte ${a.anzahl} Nächte<small>${saaTagText(a.keys[0])} bis ${saaTagText(a.keys[a.keys.length - 1])}</small></div>`);
    o.push(saaSchnittKpis(a));
    o.push(`<div class="unter">Schlafdauer und Qualität</div><div class="diagramm">${saaNaechteSvg(a, gew, tz, W)}</div>`);
    o.push(`<div class="legende"><span><i style="background:${SAA_PHASEN.tief.farbe}"></i>Tiefschlaf</span><span><i style="background:${SAA_PHASEN.leicht.farbe}"></i>übriger Schlaf</span>`
      + `<span><i style="background:${SAA_PHASEN.wach.farbe};opacity:.7"></i>wach im Bett</span><span><i style="background:#43a047;border-radius:50%"></i>Qualität (Punkte)</span></div>`);
    const sn = saaSchnarchSvg(a, gew, W);
    if (sn) o.push(`<div class="unter">Schnarchen (Minuten)</div><div class="diagramm">${sn}</div>`);
    const zeiten = saaZeitenSvg(a, tz, gew, W);
    if (zeiten) {
      o.push(`<div class="unter">Schlafenszeiten</div><div class="diagramm">${zeiten}</div>`);
      o.push(`<div class="legende"><span><i style="background:#9e9e9e;opacity:.55"></i>Einschlafen</span><span><i style="background:#5c6bc0"></i>Schlaf</span>`
        + `<span><i style="background:${SAA_PHASEN.wach.farbe};opacity:.6"></i>bis Tracking-Ende</span><span><i style="background:#fb8c00;border-radius:50%"></i>erster Wecker</span>`
        + `${a.schnitt.naechte > 1 ? "<span>- - - Schnitt Zubettgehen / Aufstehen</span>" : ""}</div>`);
    }
    o.push(saaTabelle(a, tz, gew));
    const S = a.schnitt;
    if (S.naechte) {
      const zeilen = a.keys.slice().reverse().map((k) => a.proKey.get(k)).filter((x) => x && !x.live)
        .map((x) => `${saaTagText(x.key)}: ${saaUhr(x.bettStart, tz)}–${saaUhr(x.bettEnde, tz)}, Schlaf ${saaDauer(x.dauer)}, Tief ${saaProzent(x.tief)}, Schnarchen ${x.schnarchen !== null && x.schnarchen !== undefined ? saaDauer(x.schnarchen, true) : "–"}, wach ${x.aufwachen !== null ? `${x.aufwachen}×` : "–"}${x.qualitaet ? `, Qualität ${x.qualitaet.punkte}` : ""}`);
      o.push(saaWg(karte, `naechte:${a.keys[0]}:${a.letzter}`, `Schlaf der letzten ${a.anzahl} Nächte`, PebsWeitergeben.text(
        `Schnitt aus ${S.naechte} ${S.naechte === 1 ? "Nacht" : "Nächten"}: Schlaf ${saaDauer(S.dauer)} (Ziel ${saaDauer(a.zielMin)}), Tiefschlaf ${saaProzent(S.tief)}, Schnarchen ${saaDauer(S.schnarchen, true)}, `
        + `Qualität ${S.qualitaet !== null ? Math.round(S.qualitaet) : "–"}/100, im Bett ${saaUhrAbMittag(S.bett)}–${saaUhrAbMittag(S.auf)}, Schlafdefizit 7 Tage ${saaDauer(S.defizit)}.`,
        "", zeilen)));
    }
    o.push("</div>");
  }
  return { html: o.join(""), a, n };
}

// ----- Karte und Editor -------------------------------------------------------------------------------------------

if (typeof HTMLElement !== "undefined" && typeof customElements !== "undefined") {
  class SaaKarte extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      PebsPosition.anbinden(this.shadowRoot);
      // Markieren und kopieren; Antippen von Diagrammteilen und Kacheln zeigt die Werte (nicht bei Nacht-Auswahl und Knöpfen)
      this._mk = new PebsMarkieren(this.shadowRoot, { titel: true, aktionen: "[data-nacht], [data-a]" });
      PebsLeeren.anbinden(this.shadowRoot); // ✕ zum Leeren in allen Eingabe- und Suchfeldern
      PebsAktualisieren.anbinden(this.shadowRoot); // animierter Aktualisieren-Knopf
      PebsKlappen.anbinden(this.shadowRoot); // Doppelpfeil und Zeile „Zuklappen“ an allem Aufklappbaren
      this._offen = new Set();
      this._nacht = null;
      this._laedtGross = new Set();
      this.shadowRoot.addEventListener("click", (e) => this._klick(e));
      this.shadowRoot.addEventListener("toggle", (e) => {
        const el = e.target;
        if (!el || !el.dataset || !el.dataset.d) return;
        if (el.open) this._offen.add(el.dataset.d);
        else this._offen.delete(el.dataset.d);
      }, true);
    }

    static getConfigElement() {
      return document.createElement("sleep-as-android-karte-editor");
    }

    static getStubConfig() {
      return { titel: SAA_STANDARD.titel, naechte: SAA_STANDARD.naechte, ziel_stunden: SAA_STANDARD.ziel_stunden };
    }

    setConfig(cfg) {
      if (!cfg || typeof cfg !== "object") throw new Error("Ungültige Konfiguration");
      this._cfg = { ...cfg };
      this._bindung = null;
      if (this._hass) this._binden();
      this._zeichnen();
    }

    set hass(h) {
      const alt = this._hass;
      this._hass = h;
      if (!this._cfg) return;
      if (this._binden()) return;
      if (!alt || !this._ents) return;
      let anders = false;
      for (const [rolle, eid] of Object.entries(this._ents.rollen)) {
        const st = h.states[eid];
        if (!st || alt.states[eid] === st) continue;
        anders = true;
        if (this._d && SAA_EREIGNIS_ROLLEN.includes(rolle) && saaLiveEreignis(this._d, rolle, st)) {
          if (rolle === "tracking" && st.attributes.event_type === "stopped") this._kalenderSpaeter();
          this._d.karten.forEach((k) => k !== this && k._spaeterZeichnen());
        }
      }
      if (anders) this._spaeterZeichnen();
    }

    connectedCallback() {
      this._verbunden = true;
      if (this._d) this._d.karten.add(this);
      clearInterval(this._takt);
      this._takt = setInterval(() => this._laden("neu"), 30 * SAA_MIN);
      // Breite geändert (Handy gedreht, Spalten umgebrochen)? Dann die Diagramme passend neu zeichnen
      if (!this._groesse && typeof ResizeObserver !== "undefined") {
        this._groesse = new ResizeObserver(() => {
          const el = this.shadowRoot.querySelector("ha-card");
          const b = (el && el.clientWidth) || 0;
          if (b && Math.abs(b - (this._breite || 0)) > 16) this._spaeterZeichnen();
        });
      }
      if (this._groesse) this._groesse.observe(this);
      this._laden("auto");
      this._zeichnen();
    }

    disconnectedCallback() {
      this._verbunden = false;
      if (this._groesse) this._groesse.disconnect();
      clearInterval(this._takt);
      (this._kalTimer || []).forEach((t) => clearTimeout(t));
      this._kalTimer = [];
      clearTimeout(this._zeichnenTimer);
      this._zeichnenTimer = null;
      if (this._d) this._d.karten.delete(this);
    }

    getCardSize() {
      return 14;
    }

    getGridOptions() {
      return { columns: "full", min_columns: 6, rows: "auto" };
    }

    _anzahl() {
      return Math.max(3, Math.min(60, Math.round(saaZahl(this._cfg.naechte) || SAA_STANDARD.naechte)));
    }

    // Entitäten, Kalender und Zwischenspeicher zuordnen; true, wenn sich etwas geändert hat
    _binden() {
      // Nur neu zuordnen, wenn sich Einstellungen, Entitätsregister oder der Kalender geändert haben
      const kalDa = this._kalender ? !!this._hass.states[this._kalender] : null;
      if (this._bindung && this._hass.entities === this._bindReg && kalDa === this._bindKal) return false;
      this._bindReg = this._hass.entities;
      const ents = saaEntitaeten(this._hass, this._cfg);
      const kalender = saaKalenderFinden(this._hass, this._cfg);
      const g = ents.gewaehlt;
      const bindung = `${g ? g.id : "-"}|${g ? Object.values(g.rollen).join(",") : ""}|${kalender || "-"}|${this._anzahl()}`;
      this._bindKal = kalender ? !!this._hass.states[kalender] : null;
      if (bindung === this._bindung) return false;
      this._bindung = bindung;
      if (this._d) this._d.karten.delete(this);
      this._ents = g;
      this._geraete = ents.geraete;
      this._kalender = kalender;
      this._d = g ? saaSpeicher(`${g.id}|${kalender || "-"}|${this._anzahl()}`) : null;
      if (this._d && this._verbunden) this._d.karten.add(this);
      this._laden("auto");
      this._zeichnen();
      return true;
    }

    _laden(art = "auto") {
      const d = this._d;
      const h = this._hass;
      if (!d || !h || !this._ents) return Promise.resolve();
      if (d.laedt) return d.laedt;
      const jetzt = Date.now();
      let modus = art;
      if (art === "auto") {
        if (!d.geladen) modus = "voll";
        else if (jetzt - d.geladen > 3 * SAA_MIN) modus = "neu";
        else return Promise.resolve();
      }
      if (modus === "neu" && !d.geladen) modus = "voll";
      d.laedt = (modus === "voll" ? saaVollLaden(d, h, this._ents.rollen, this._kalender, this._anzahl(), jetzt)
        : saaNeuesLaden(d, h, this._ents.rollen, this._kalender, jetzt))
        .then(() => {
          d.fehler = null;
        })
        .catch((e) => {
          d.fehler = `Schlafdaten nicht lesbar: ${(e && (e.message || e.code)) || e}`;
        })
        .finally(() => {
          d.laedt = null;
          if (!d.karten.has(this)) this._zeichnen();
          d.karten.forEach((k) => k._zeichnen());
        });
      if (!d.karten.has(this)) this._zeichnen();
      d.karten.forEach((k) => k._zeichnen());
      return d.laedt;
    }

    // Nach dem Ende einer Nacht trägt die App sie in den Kalender ein – zweimal nachsehen
    _kalenderSpaeter() {
      (this._kalTimer || []).forEach((t) => clearTimeout(t));
      this._kalTimer = [3, 16].map((m) => setTimeout(() => this._laden("neu"), m * SAA_MIN));
    }

    _spaeterZeichnen() {
      if (this._zeichnenTimer) return;
      this._zeichnenTimer = setTimeout(() => {
        this._zeichnenTimer = null;
        this._zeichnen();
      }, 400);
    }

    _zeichnen() {
      if (!this._cfg) return;
      if (this._mk.halten(() => this._zeichnen())) return;
      const karteEl = this.shadowRoot.querySelector("ha-card");
      const breite = (karteEl && karteEl.clientWidth) || this.clientWidth || 0;
      this._breite = breite;
      const ctx = {
        cfg: this._cfg, hass: this._hass, d: this._d, ents: this._ents, kalender: this._kalender, tz: saaTz(this._hass),
        jetzt: Date.now(), gewaehlt: this._nacht, offen: this._offen, laedtGeraeusche: false, breite: breite ? breite - 28 : 640,
      };
      if (!this._hass) {
        this.shadowRoot.innerHTML = `<style>${SAA_CSS}</style><ha-card>${saaKopf(ctx, false)}<div class="leer">Wird geladen …</div></ha-card>`;
        this._plZeichnen(ctx);
        return;
      }
      // Geräusche einer älteren Nacht fehlen? Dann nachladen
      let r = saaHtml(this, ctx);
      const n = r.n;
      if (n && !n.mitGeraeuschen && !n.live && this._d && this._d.kleinVon !== null && n.bettStart >= this._d.kleinVon - SAA_TAG) {
        const k = n.key;
        if (!this._laedtGross.has(k)) {
          this._laedtGross.add(k);
          saaGrossNachladen(this._d, this._hass, this._ents.rollen, n.schlafStart - 10 * SAA_MIN, n.schlafEnde + 10 * SAA_MIN)
            .catch(() => {})
            .finally(() => {
              this._laedtGross.delete(k);
              this._d.karten.forEach((kt) => kt._zeichnen());
              this._zeichnen();
            });
        }
        ctx.laedtGeraeusche = true;
        r = saaHtml(this, ctx);
      }
      this._a = r.a;
      this._gew = r.n ? r.n.key : null;
      this.shadowRoot.innerHTML = `<style>${SAA_CSS}</style><ha-card>${r.html}</ha-card>`;
      this._plZeichnen(ctx);
    }

    // Fragezeichen über der Karte (ab 1.4.0, Baustein PebsLeiste): Erklärungen nicht mehr unten in der Karte
    _plZeichnen(ctx) {
      PebsLeiste.zeichnen(this, {
        hilfe: () => (ctx.hass ? [["Zu dieser Karte", saaErklaerungen(ctx, this._offen, "karte")], ["Allgemein", saaErklaerungen(ctx, this._offen, "allgemein")]] : []),
        neu: () => this._zeichnen(),
      });
    }

    pebsEinstellungenPlatz() { return PebsLeiste.platz(this); }

    get pebsVersion() { return SAA_VERSION; }

    _klick(e) {
      if (this._mk.markiert()) return;
      let ziel = null;
      for (const el of e.composedPath()) {
        if (el === this.shadowRoot) break;
        if (el && el.nodeType === 1 && (el.hasAttribute("data-a") || el.hasAttribute("data-nacht"))) {
          ziel = el;
          break;
        }
      }
      if (!ziel) return;
      const a = ziel.getAttribute("data-a");
      if (a === "neu") {
        // gemeinsamer animierter Knopf: ⟳ dreht sich, danach ✓ bzw. ⚠ mit Grund
        PebsAktualisieren.anbinden(this.shadowRoot).aktualisieren(ziel, async () => {
          await this._laden("voll");
          return (this._d && this._d.fehler) || true;
        });
        return;
      }
      if (a === "zurueck" || a === "vor") {
        if (!this._a) return;
        const keys = this._a.alle.map((x) => x.key).sort();
        const i = keys.indexOf(this._gew);
        const j = a === "zurueck" ? i - 1 : i + 1;
        if (i >= 0 && j >= 0 && j < keys.length) {
          this._nacht = keys[j];
          this._zeichnen();
        }
        return;
      }
      const key = ziel.getAttribute("data-nacht");
      if (key && this._a && this._a.proKey.get(key)) {
        this._nacht = key;
        this._zeichnen();
      }
    }
  }

  // HA lädt seine Formular-Bausteine (ha-selector, ha-form) erst mit einem Editor – einmal den Editor der
  // Entitäten-Karte laden, dann sind sie da.
  let saaFormularVersprechen = null;
  const saaFormularLaden = () => {
    if (!saaFormularVersprechen) {
      saaFormularVersprechen = (async () => {
        try {
          if (window.loadCardHelpers) {
            const helpers = await window.loadCardHelpers();
            const c = await helpers.createCardElement({ type: "entities", entities: [] });
            if (c && c.constructor && c.constructor.getConfigElement) await c.constructor.getConfigElement();
          }
        } catch (e) {
          /* egal – die Auswahlfelder kommen dann mit dem Editor */
        }
      })();
    }
    return saaFormularVersprechen;
  };

  class SaaEditor extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      PebsLeeren.anbinden(this.shadowRoot); // ✕ zum Leeren in allen Eingabefeldern
      this._cfg = {};
    }

    setConfig(cfg) {
      this._cfg = { ...cfg };
      this._werteSetzen();
    }

    set hass(h) {
      this._hass = h;
      if (!this._gebaut) this._bauen();
      else this.shadowRoot.querySelectorAll("ha-selector").forEach((s) => {
        s.hass = h;
      });
    }

    async _bauen() {
      this._gebaut = true;
      this.shadowRoot.innerHTML = `<style>
        .ed { display: grid; gap: 14px; padding: 4px 0; }
        label.feld { display: grid; gap: 4px; font-size: .9em; color: var(--secondary-text-color); }
        input { font: inherit; font-size: 1rem; padding: 10px 12px; border-radius: 6px; border: 1px solid var(--divider-color, #ccc);
          background: var(--card-background-color, #fff); color: var(--primary-text-color); box-sizing: border-box; width: 100%; }
        .hilfe { font-size: .8em; color: var(--secondary-text-color); }
        .zwei { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      </style>
      <div class="ed">
        <label class="feld">Überschrift<input type="text" data-k="titel" placeholder="${SAA_STANDARD.titel}"></label>
        <div><ha-selector data-k="kalender"></ha-selector><div class="hilfe">Kalender, in den Sleep as Android die Nächte schreibt – leer = automatisch suchen</div></div>
        <div><ha-selector data-k="geraet"></ha-selector><div class="hilfe">Gerät der Integration „Sleep as Android“ – leer = das mit den neuesten Ereignissen</div></div>
        <div class="zwei">
          <label class="feld">Nächte im Verlauf<input type="number" data-k="naechte" min="3" max="60" step="1" placeholder="${SAA_STANDARD.naechte}"></label>
          <label class="feld">Ziel-Schlafdauer (Stunden)<input type="number" data-k="ziel_stunden" min="4" max="12" step="0.25" placeholder="${String(SAA_STANDARD.ziel_stunden).replace(".", ",")}"></label>
        </div>
        <div class="hilfe">peBs Sleep as Android ${SAA_VERSION}</div>
      </div>`;
      this.shadowRoot.querySelectorAll("input[data-k]").forEach((el) => {
        el.addEventListener("change", () => this._eingabe(el));
        el.addEventListener("input", () => {
          if (el.type === "text") this._eingabe(el);
        });
      });
      await saaFormularLaden();
      const sel = {
        kalender: { selector: { entity: { domain: "calendar" } }, label: "Kalender der App" },
        geraet: { selector: { device: { integration: "sleep_as_android" } }, label: "Gerät" },
      };
      this.shadowRoot.querySelectorAll("ha-selector").forEach((s) => {
        const k = s.getAttribute("data-k");
        s.hass = this._hass;
        s.selector = sel[k].selector;
        s.label = sel[k].label;
        s.required = false;
        s.addEventListener("value-changed", (ev) => this._setzen(k, ev.detail ? ev.detail.value : null));
      });
      this._werteSetzen();
    }

    _werteSetzen() {
      if (!this._gebaut || !this.shadowRoot) return;
      this.shadowRoot.querySelectorAll("input[data-k]").forEach((el) => {
        const v = this._cfg[el.getAttribute("data-k")];
        const neu = v === undefined || v === null ? "" : String(v);
        if (el !== this.shadowRoot.activeElement && el.value !== neu) el.value = neu;
      });
      this.shadowRoot.querySelectorAll("ha-selector").forEach((s) => {
        s.value = this._cfg[s.getAttribute("data-k")] || undefined;
      });
    }

    _eingabe(el) {
      const k = el.getAttribute("data-k");
      if (el.type === "number") {
        const v = saaZahl(el.value);
        this._setzen(k, v === null ? null : v);
      } else {
        this._setzen(k, el.value);
      }
    }

    _setzen(k, v) {
      const cfg = { ...this._cfg };
      if (v === null || v === undefined || v === "") delete cfg[k];
      else cfg[k] = v;
      if (JSON.stringify(cfg) === JSON.stringify(this._cfg)) return;
      this._cfg = cfg;
      this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: cfg }, bubbles: true, composed: true }));
    }
  }

  if (!customElements.get("sleep-as-android-karte")) customElements.define("sleep-as-android-karte", SaaKarte);
  if (!customElements.get("sleep-as-android-karte-editor")) customElements.define("sleep-as-android-karte-editor", SaaEditor);
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c.type === "sleep-as-android-karte")) {
    window.customCards.push({
      type: "sleep-as-android-karte", name: "peBs Sleep as Android",
      description: "Schlaf aus Sleep as Android: letzte Nacht mit Verlauf, Tiefschlaf, Schnarchen, Aufwachen, Wecker und Schlafqualität, dazu die letzten Nächte als Diagramme",
      preview: false, documentationURL: "https://github.com/bryce2071/peBs-ha-sleep-as-android",
    });
  }
  console.info("%c PEBS SLEEP AS ANDROID %c " + SAA_VERSION, "background:#3949ab;color:#fff", "");
}

// Für Tests (Node): reine Funktionen ohne Browser
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    SAA_VERSION, saaKalenderLesen, saaGraphStufen, saaEreignisseAusVerlauf, saaSitzungen, saaSegmente, saaWachPhasen,
    saaEpisoden, saaNaechte, saaNachtAuswerten, saaQualitaet, saaAnalyse, saaEntitaeten, saaKalenderFinden, saaLiveEreignis,
    saaSpeicher, saaVollLaden, saaNeuesLaden, saaGrossNachladen, saaHtml, saaHypnoSvg, saaNaechteSvg, saaZeitenSvg,
    saaSchnarchSvg, saaErklaerungen, saaTeile, saaUhr, saaDauer, saaNachtKey, saaTagText, saaKeyPlus, SAA_SPEICHER,
  };
}
