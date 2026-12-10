const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onRequest } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const crypto = require("node:crypto");
const { defineSecret } = require("firebase-functions/params");

const MUSE_API_KEY = defineSecret("MUSE_API_KEY");

initializeApp();

const APP_URL = "https://chermisiart.github.io/promemoria-chermisiart/";
const ICON    = APP_URL + "icon-192.png";
// Origine del sito pubblico di prenotazione: unica autorizzata a chiamare le funzioni pubbliche sotto.
const BOOKING_SITE_ORIGIN = "https://chermisiartlory.netlify.app";

function setCors(res) {
  res.set("Access-Control-Allow-Origin", BOOKING_SITE_ORIGIN);
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
}

async function getOwnerUid(db) {
  const configSnap = await db.collection("chermisiart").doc("config").get();
  if (!configSnap.exists) return null;
  return configSnap.data().ownerUid || null;
}

// Sequenza automatica dei richiami: dopo lo stage 1 (follow-up) inviato, se la cliente non
// riprenota entro N giorni si genera e invia SUBITO lo stage successivo (mai in anticipo,
// mai come promemoria "in attesa" visibile). Dopo lo stage finale (recupero) non resta nulla:
// la "sveglia" si spegne, l'eventuale cliente rimasta scoperta si vede solo nella lista
// "da recuperare" in app come rete di sicurezza finale.
const NEXT_STAGE = {
  followup:  { type: "sollecito", afterDays: 7,  defaultText: "Ciao {nome}! Ti ricordi il messaggio che ti ho mandato qualche giorno fa? Fammi sapere quando hai un attimo per riprenotare 😊" },
  sollecito: { type: "recupero",  afterDays: 21, defaultText: "Ciao {nome}, ho visto che è passato un po' di tempo dalla tua ultima {trattamento}. Se vuoi riprenotare, scrivimi pure quando preferisci 😊" },
};

function fillTemplate(text, vars) {
  return (text || "")
    .replace(/{nome}/gi, vars.nome || "")
    .replace(/{trattamento}/gi, vars.trattamento || "");
}

function buildPushMessage({ token, nome, phone, testo, tag }) {
  const TITLE = "⏰ ChèrmisiArt — Promemoria";
  const BODY  = "È ora di scrivere a " + nome + " su WhatsApp!";

  const rawPhone = (phone || "").replace(/\D/g, "");
  const waText   = testo || ("Ciao " + nome + "!");
  const waNum  = rawPhone.startsWith('39') ? rawPhone : '39' + (rawPhone.startsWith('0') ? rawPhone.slice(1) : rawPhone);
  const waUrl  = rawPhone
    ? "https://api.whatsapp.com/send?phone=" + waNum + "&text=" + encodeURIComponent(waText)
    : "";

  const actions = waUrl
    ? [{ action: "whatsapp", title: "💬 WhatsApp" }, { action: "dismiss", title: "Ignora" }]
    : [{ action: "open",     title: "Apri app" },              { action: "dismiss", title: "Ignora" }];

  return {
    data: { title: TITLE, body: BODY, reminderId: tag || "", clientName: nome, phone: phone || "", message: testo || "", waUrl },
    android: { priority: "high" },
    webpush: {
      headers: { Urgency: "high" },
      notification: {
        title: TITLE, body: BODY, icon: ICON, badge: ICON,
        tag: tag || "reminder", requireInteraction: true, renotify: true,
        vibrate: [200, 100, 200, 100, 400],
        data: { waUrl, reminderId: tag || "" },
        actions,
      },
      fcm_options: { link: APP_URL },
    },
    token,
  };
}

exports.sendReminderNotifications = onSchedule(
  { schedule: "every 1 minutes", timeZone: "Europe/Rome" },
  async (event) => {
    const db = getFirestore();
    const messaging = getMessaging();

    // Leggi UID del proprietario dalla configurazione
    const configSnap = await db.collection("chermisiart").doc("config").get();
    if (!configSnap.exists) { console.log('Nessun config trovato'); return; }
    const ownerUid = configSnap.data().ownerUid;
    if (!ownerUid) { console.log('Owner UID non configurato'); return; }

    // Leggi token FCM dal percorso sicuro
    const tokenSnap = await db.doc(`users/${ownerUid}/config/fcm_token`).get();
    if (!tokenSnap.exists) { console.log('Nessun token FCM trovato'); return; }
    const token = tokenSnap.data().token;
    if (!token) { console.log('Token vuoto'); return; }

    const remRef = db.doc(`users/${ownerUid}/data/chermisi_reminders`);
    const cliRef = db.doc(`users/${ownerUid}/data/chermisi_clients`);
    const tplRef = db.doc(`users/${ownerUid}/data/chermisi_templates`);

    const [remSnap, cliSnap, tplSnap] = await Promise.all([remRef.get(), cliRef.get(), tplRef.get()]);
    if (!remSnap.exists) return;
    let reminders = JSON.parse(remSnap.data().data || "[]");
    let clients   = cliSnap.exists ? JSON.parse(cliSnap.data().data || "[]") : [];
    const templates = tplSnap.exists ? JSON.parse(tplSnap.data().data || "[]") : [];

    const now = new Date();
    const windowMs = 60 * 1000; // finestra di 1 minuto

    // sendAt è salvato come orario locale italiano (es. "2026-04-14T19:00") senza timezone.
    // La Function gira in UTC, quindi new Date("2026-04-14T19:00") lo interpreta come UTC.
    // Fix: convertiamo "now" in orario italiano locale con lo stesso trucco,
    // così il confronto avviene tra due valori nello stesso "spazio" (locale italiano).
    // Usa il minuto pianificato anche se Scheduler avvia la funzione in ritardo.
    // Non estende la finestra ai vecchi promemoria e non cambia i dati salvati.
    const scheduledAt = event?.scheduleTime ? new Date(event.scheduleTime) : now;
    const reference = Number.isNaN(scheduledAt.getTime()) ? now : scheduledAt;
    const nowItaly = new Date(reference.toLocaleString('en-US', { timeZone: 'Europe/Rome' }));
    nowItaly.setSeconds(0, 0);
    const pad = n => String(n).padStart(2, '0');
    const todayStr = nowItaly.getFullYear() + '-' + pad(nowItaly.getMonth() + 1) + '-' + pad(nowItaly.getDate());

    let remindersChanged = false;
    let clientsChanged = false;

    // ── 1) Promemoria normali in scadenza (conferma, appuntamento, ciclo, compleanno, stage 1 follow-up) ──
    const toSend = reminders.filter(r => {
      if (r.status !== "pending") return false;
      const sendAt = new Date(r.sendAt);
      const diff = sendAt - nowItaly;
      return diff >= 0 && diff < windowMs;
    });

    for (const r of toSend) {
      const client = clients.find(c => c.id === r.clientId);
      const nome = client?.name || "cliente";
      const message = buildPushMessage({ token, nome, phone: client?.phone, testo: r.message, tag: r.id });

      let sent = false;
      try {
        const result = await messaging.send(message);
        console.log(`Notifica inviata per ${nome} (${r.id}, ${r.type}): ${result}`);
        sent = true;
      } catch (e) {
        console.error("Errore invio notifica:", e);
      }
      if (!sent) continue;

      // Stage 1 (follow-up) inviato: non resta "in attesa" — si accende la "sveglia" invisibile
      // per lo stage successivo, che scatterà da sola quando sarà il momento.
      if (r.autoGenerated && r.type === "followup" && client) {
        const idx = clients.findIndex(c => c.id === r.clientId);
        if (idx !== -1) {
          const pipelines = Array.isArray(clients[idx].recallPipelines) ? clients[idx].recallPipelines : [];
          pipelines.push({ categorieIds: r.categorieIds || [], trattamento: r.trattamento || "", stage: 1, firedAt: todayStr });
          clients[idx] = { ...clients[idx], recallPipelines: pipelines };
          clientsChanged = true;
        }
      }
      if (r.autoGenerated && ["followup", "sollecito", "recupero"].includes(r.type)) {
        reminders = reminders.filter(x => x.id !== r.id);
        remindersChanged = true;
      }
    }

    // ── 2) "Sveglie" invisibili: controlla se per qualche cliente è scattato il momento
    //     di generare E inviare, nello stesso istante, lo stage successivo del richiamo ──
    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      const pipelines = Array.isArray(client.recallPipelines) ? client.recallPipelines : [];
      if (!pipelines.length) continue;
      const remaining = [];
      let changed = false;
      for (const p of pipelines) {
        const next = NEXT_STAGE[p.stage === 1 ? "followup" : "sollecito"];
        const fireDate = new Date(p.firedAt + "T10:00");
        const dueDate = new Date(fireDate.getTime() + next.afterDays * 86400000);
        const diff = dueDate - nowItaly;
        if (!(diff >= 0 && diff < windowMs)) { remaining.push(p); continue; }

        const tpl = templates.find(t => t.type === next.type);
        const firstName = (client.name || "").split(" ")[0];
        const testo = fillTemplate(tpl ? tpl.text : next.defaultText, { nome: firstName, trattamento: p.trattamento });
        const message = buildPushMessage({ token, nome: client.name || "cliente", phone: client.phone, testo, tag: "richiamo_" + client.id + "_" + next.type });
        try {
          const result = await messaging.send(message);
          console.log(`Richiamo automatico (${next.type}) inviato per ${client.name} (${client.id}): ${result}`);
        } catch (e) {
          console.error("Errore invio richiamo automatico:", e);
          remaining.push(p); // riprova al prossimo giro se l'invio fallisce
          continue;
        }
        changed = true;
        // Stage "recupero" = finale: non si ripubblica nulla, la sveglia si spegne
        if (next.type !== "recupero") remaining.push({ ...p, stage: 2, firedAt: todayStr });
      }
      if (changed) {
        clients[i] = { ...client, recallPipelines: remaining };
        clientsChanged = true;
      }
    }

    if (remindersChanged) await remRef.set({ data: JSON.stringify(reminders), updatedAt: new Date().toISOString() });
    if (clientsChanged)   await cliRef.set({ data: JSON.stringify(clients),   updatedAt: new Date().toISOString() });
  }
);

// ── Pagina pubblica di prenotazione: disponibilità (sola lettura, mai nomi/trattamenti) ──
// GET ?from=YYYY-MM-DD&to=YYYY-MM-DD  →  { "2026-08-24": { busy:[{start,end}] }, ... }
exports.getAvailability = onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "GET") { res.status(405).json({ error: "Metodo non permesso" }); return; }

  const from = String(req.query.from || "");
  const to   = String(req.query.to || from);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    res.status(400).json({ error: "Parametri from/to non validi (formato YYYY-MM-DD)" });
    return;
  }

  try {
    const db = getFirestore();
    const ownerUid = await getOwnerUid(db);
    if (!ownerUid) { res.status(503).json({ error: "Servizio non configurato" }); return; }

    const calSnap = await db.doc(`users/${ownerUid}/data/chermisi_cal_events`).get();
    const calEvents = calSnap.exists ? JSON.parse(calSnap.data().data || "[]") : [];

    const byDate = {};
    calEvents.forEach(ev => {
      if (!ev.date || !ev.timeStart || ev.date < from || ev.date > to) return;
      if (!byDate[ev.date]) byDate[ev.date] = { busy: [] };
      byDate[ev.date].busy.push({ start: ev.timeStart, end: ev.timeEnd || ev.timeStart });
    });
    Object.values(byDate).forEach(d => d.busy.sort((a, b) => a.start.localeCompare(b.start)));

    res.status(200).json(byDate);
  } catch (e) {
    console.error("Errore getAvailability:", e);
    res.status(500).json({ error: "Errore interno" });
  }
});

// ── Pagina pubblica di prenotazione: invio richiesta (finisce in coda di approvazione nell'app) ──
// POST { nome, telefono, trattamento, data, ora }
exports.submitBookingRequest = onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ error: "Metodo non permesso" }); return; }

  const { nome, telefono, trattamento, data, ora } = req.body || {};
  const errors = [];
  if (!nome || !String(nome).trim()) errors.push("nome");
  if (!telefono || !String(telefono).trim()) errors.push("telefono");
  if (!trattamento || !String(trattamento).trim()) errors.push("trattamento");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data || "")) errors.push("data");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(ora || "")) errors.push("ora");
  if (errors.length) { res.status(400).json({ error: "Campi mancanti o non validi: " + errors.join(", ") }); return; }

  try {
    const db = getFirestore();
    const ownerUid = await getOwnerUid(db);
    if (!ownerUid) { res.status(503).json({ error: "Servizio non configurato" }); return; }

    const reqRef = db.doc(`users/${ownerUid}/data/chermisi_richieste_prenotazione`);
    const snap = await reqRef.get();
    const richieste = snap.exists ? JSON.parse(snap.data().data || "[]") : [];

    const nuovaRichiesta = {
      id: "req_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      nome: String(nome).trim().slice(0, 100),
      telefono: String(telefono).trim().slice(0, 30),
      trattamento: String(trattamento).trim().slice(0, 500),
      data, ora,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    richieste.push(nuovaRichiesta);

    await reqRef.set({ data: JSON.stringify(richieste), updatedAt: new Date().toISOString() });

    // Notifica push: se fallisce non blocca la richiesta, che resta comunque salvata
    try {
      const tokenSnap = await db.doc(`users/${ownerUid}/config/fcm_token`).get();
      const token = tokenSnap.exists ? tokenSnap.data().token : null;
      if (token) {
        const messaging = getMessaging();
        const dataFmt = new Date(data + "T12:00:00").toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" });
        const testo = `Ciao ${nuovaRichiesta.nome.split(" ")[0]}! Ho ricevuto la tua richiesta per ${nuovaRichiesta.trattamento} — ${dataFmt} alle ${ora}. Ti confermo a breve!`;
        const message = buildPushMessage({ token, nome: nuovaRichiesta.nome, phone: nuovaRichiesta.telefono, testo, tag: "richiesta_" + nuovaRichiesta.id });
        await messaging.send(message);
      }
    } catch (e) {
      console.warn("Notifica nuova richiesta non inviata (non bloccante):", e);
    }

    res.status(200).json({ success: true });
  } catch (e) {
    console.error("Errore submitBookingRequest:", e);
    res.status(500).json({ error: "Errore interno" });
  }
});
// ── Muse: agenda in sola lettura, protetta da chiave segreta ──
exports.getMuseAgenda = onRequest(
  { secrets: [MUSE_API_KEY] },
  async (req, res) => {
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "GET") {
      res.status(405).json({ error: "Metodo non permesso" });
      return;
    }
    const provided = String(req.header("x-muse-key") || "");
    const expected = String(MUSE_API_KEY.value() || "");
    const providedBuf = Buffer.from(provided);
    const expectedBuf = Buffer.from(expected);
    const ok =
      expected.length > 0 &&
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf);
    if (!ok) { res.status(401).json({ error: "Non autorizzato" }); return; }
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const todayItaly = new Date()
      .toLocaleDateString("en-CA", { timeZone: "Europe/Rome" });
    const from = String(req.query.from || todayItaly);
    let to = String(req.query.to || "");
    if (!dateRe.test(from)) {
      res.status(400).json({ error: "Parametro from non valido (formato YYYY-MM-DD)" });
      return;
    }
    if (!to) {
      const d = new Date(from + "T12:00:00");
      d.setDate(d.getDate() + 2);
      to = d.toISOString().slice(0, 10);
    }
    if (!dateRe.test(to) || to < from) {
      res.status(400).json({ error: "Parametro to non valido" });
      return;
    }
    const days = (new Date(to) - new Date(from)) / 86400000;
    if (days > 31) {
      res.status(400).json({ error: "Intervallo massimo 31 giorni" });
      return;
    }
    try {
      const db = getFirestore();
      const ownerUid = await getOwnerUid(db);
      if (!ownerUid) { res.status(503).json({ error: "Servizio non configurato" }); return; }
      const [calSnap, cliSnap] = await Promise.all([
        db.doc(`users/${ownerUid}/data/chermisi_cal_events`).get(),
        db.doc(`users/${ownerUid}/data/chermisi_clients`).get(),
      ]);
      const calEvents = calSnap.exists ? JSON.parse(calSnap.data().data || "[]") : [];
      const clients = cliSnap.exists ? JSON.parse(cliSnap.data().data || "[]") : [];
      const clientNameById = new Map(clients.map((c) => [c.id, c.name]));
      const events = calEvents
        .filter((ev) => ev && ev.date >= from && ev.date <= to)
        .sort((a, b) =>
          (a.date + (a.timeStart || "")).localeCompare(b.date + (b.timeStart || "")))
        .slice(0, 200)
        .map((ev) => ({
          id: ev.id,
          date: ev.date,
          timeStart: ev.timeStart || null,
          timeEnd: ev.timeEnd || null,
          type: ev.type || null,
          title: ev.type === "personal" ? (ev.title || null) : null,
          trattamento: ev.type === "client" ? (ev.trattamento || null) : null,
          client:
            ev.type === "client"
              ? (clientNameById.get(ev.clientId) || ev.clientNameFree || null)
              : null,
        }));
      res.status(200).json({ from, to, count: events.length, events });
    } catch (e) {
      console.error("Errore getMuseAgenda:", e);
      res.status(500).json({ error: "Errore interno" });
    }
  }
);
