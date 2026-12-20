'use strict';
/* Notiz-Inbox: Sprachaufnahmen und Handschrift mit Gemini transkribieren
   und zusammen mit dem Original in einen OneDrive-Ordner legen. */

const $ = (id) => document.getElementById(id);
const APP_VERSION = '2.0';
const DEFAULT_MODEL = 'gemini-flash-latest';
const MAX_INLINE_BYTES = 14 * 1024 * 1024; // Gemini: Anfrage max. 20 MB (Base64 ≈ +33 %)
const KEEP_DONE = 50;

/* ---------- Einstellungen ---------- */
const cfg = {
  get geminiKey() { return localStorage.getItem('geminiKey') || ''; },
  get geminiModel() { return localStorage.getItem('geminiModel') || DEFAULT_MODEL; },
  get clientId() { return localStorage.getItem('clientId') || ''; },
  get folder() { return localStorage.getItem('folder') || 'Notizen'; },
  get format() { return localStorage.getItem('format') || 'pdf'; }, // pdf | md | beides
};
const redirectUri = () => location.origin + location.pathname;

class AppError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; } // kind: auth | config | netz | sonst
}

/* ---------- IndexedDB (Warteschlange, damit nichts verloren geht) ---------- */
let dbPromise;
function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('notiz-inbox', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('items', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function dbOp(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('items', mode);
    const req = fn(tx.objectStore('items'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const dbAll = () => dbOp('readonly', (s) => s.getAll());
const dbPut = ({ busy, ...item }) => dbOp('readwrite', (s) => s.put(item)); // 'busy' ist nur Laufzeit-Zustand
const dbDel = (id) => dbOp('readwrite', (s) => s.delete(id));

/* ---------- Hilfsfunktionen ---------- */
const pad = (n) => String(n).padStart(2, '0');
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
function cleanName(s) {
  return s.replace(/["*:<>?/\\|#%~&{}\r\n\t]/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 60).trim();
}
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
const KIND_LABEL = { besprechung: 'Besprechung', audio: 'Sprachaufnahme', hand: 'Handschrift', bild: 'Handschrift', pdf: 'Handschrift (PDF)' };
const kindOf = (item) => (item.audio && item.pages?.length ? 'besprechung' : item.audio ? 'audio' : item.pages?.length ? 'hand' : item.kind);
const kindLabel = (item) => KIND_LABEL[kindOf(item)] || 'Eintrag';
const textOf = (item) => [item.handText, item.audioText].filter(Boolean).join('\n\n———\n\n') || item.text || '';
const EXT_BY_MIME = {
  'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/aac': 'aac', 'audio/flac': 'flac',
  'audio/x-m4a': 'm4a', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/heic': 'heic', 'application/pdf': 'pdf',
};
async function fetchNet(url, opts) {
  try { return await fetch(url, opts); }
  catch (e) { throw new AppError('Keine Verbindung – wird später erneut versucht.', 'netz'); }
}

/* ---------- Gemini ---------- */
const PROMPT_AUDIO = `Transkribiere diese Sprachaufnahme wortgetreu in der gesprochenen Sprache (meist Deutsch, teils österreichischer Dialekt – in Standardsprache wiedergeben). Setze Satzzeichen und sinnvolle Absätze, lasse Füllwörter wie "äh" weg, erfinde nichts dazu. Unverständliche Stellen markiere mit [unverständlich].`;
const PROMPT_HAND = `Lies diese handschriftliche Aufzeichnung und gib den Text vollständig und wortgetreu als Markdown wieder. Erhalte die Struktur (Überschriften, Aufzählungen, Einrückungen, Tabellen). Skizzen beschreibe kurz in eckigen Klammern, z. B. [Skizze: …]. Unleserliche Stellen markiere mit [unleserlich], unsichere Wörter mit nachgestelltem [?]. Erfinde nichts dazu.`;
const PROMPT_PAGES = ` Die Dateien sind die Seiten derselben Aufzeichnung in der richtigen Reihenfolge; gib sie als einen zusammenhängenden Text wieder.`;
const PROMPT_FORMAT = `

Antwortformat – genau so, ohne Einleitung:
TITEL: <aussagekräftiger Titel, höchstens 6 Wörter>

<der Text>`;

async function scaleImage(blob, max = 2400, quality = 0.88) {
  // Verkleinert große Fotos; das Original bleibt für den Upload erhalten.
  try {
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const f = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * f); c.height = Math.round(bmp.height * f);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
    return out ? { blob: out, mime: 'image/jpeg', width: c.width, height: c.height } : { blob, mime: blob.type };
  } catch { return { blob, mime: blob.type }; }
}

async function geminiCall(files, prompt) {
  if (!cfg.geminiKey) throw new AppError('Gemini-API-Schlüssel fehlt (Einstellungen).', 'config');
  const total = files.reduce((n, f) => n + f.blob.size, 0);
  if (total > MAX_INLINE_BYTES) {
    throw new AppError(`Zu groß für die Transkription (${(total / 1048576).toFixed(1)} MB, max. 14 MB).`, 'sonst');
  }
  const parts = [];
  for (const f of files) parts.push({ inline_data: { mime_type: f.mime, data: await blobToBase64(f.blob) } });
  parts.push({ text: prompt + PROMPT_FORMAT });
  const res = await fetchNet(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}:generateContent`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0 } }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || `HTTP ${res.status}`;
    throw new AppError(`Gemini: ${msg}`, res.status === 400 || res.status === 403 || res.status === 404 ? 'config' : 'sonst');
  }
  const cand = data.candidates?.[0];
  let text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
  if (!text) throw new AppError(`Gemini lieferte keinen Text (${cand?.finishReason || data.promptFeedback?.blockReason || 'unbekannt'}).`, 'sonst');
  let title = '';
  const m = text.match(/^\s*TITEL:\s*(.+)\n?/i);
  if (m) { title = m[1].replace(/[*_`#]/g, '').trim(); text = text.slice(m[0].length).trim(); }
  if (cand.finishReason === 'MAX_TOKENS') text += '\n\n[Transkript abgeschnitten – Längenlimit des Modells erreicht]';
  return { title, text };
}
const transcribeAudio = (item) => geminiCall([item.audio], PROMPT_AUDIO);
async function transcribeHand(item) {
  const files = [];
  for (const pg of item.pages) files.push(pg.mime.startsWith('image/') ? await scaleImage(pg.blob) : pg);
  return geminiCall(files, PROMPT_HAND + (files.length > 1 ? PROMPT_PAGES : ''));
}

async function loadModels() {
  const key = $('setGeminiKey').value.trim();
  if (!key) throw new AppError('Bitte zuerst den API-Schlüssel eintragen.', 'config');
  const res = await fetchNet('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(data.error?.message || `HTTP ${res.status}`, 'config');
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''));
}

/* ---------- OneDrive (Microsoft Graph, OAuth 2.0 mit PKCE) ---------- */
const AUTH_BASE = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const SCOPE = 'Files.ReadWrite offline_access';
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const loggedIn = () => !!localStorage.getItem('msRefresh') || Number(localStorage.getItem('msExpires')) > Date.now();

async function login() {
  if (!cfg.clientId) throw new AppError('Client-ID fehlt (Einstellungen).', 'config');
  const verifier = randomString(), state = randomString();
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  localStorage.setItem('pkce', JSON.stringify({ verifier, state }));
  const p = new URLSearchParams({
    client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query',
    scope: SCOPE, code_challenge: challenge, code_challenge_method: 'S256', state,
  });
  location.assign(`${AUTH_BASE}/authorize?${p}`);
}
function logout() {
  ['msAccess', 'msExpires', 'msRefresh'].forEach((k) => localStorage.removeItem(k));
}
async function tokenRequest(params) {
  const res = await fetchNet(`${AUTH_BASE}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(`Microsoft-Anmeldung: ${data.error_description || data.error || res.status}`, 'auth');
  localStorage.removeItem('loginError');
  localStorage.setItem('msAccess', data.access_token);
  localStorage.setItem('msExpires', String(Date.now() + (data.expires_in - 60) * 1000));
  if (data.refresh_token) localStorage.setItem('msRefresh', data.refresh_token);
  return data.access_token;
}
async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  const pkce = JSON.parse(localStorage.getItem('pkce') || 'null');
  localStorage.removeItem('pkce');
  history.replaceState(null, '', location.pathname);
  if (q.has('error')) throw new AppError(`Microsoft-Anmeldung: ${q.get('error_description') || q.get('error')}`, 'auth');
  if (!pkce || pkce.state !== q.get('state')) throw new AppError('Microsoft-Anmeldung: ungültige Antwort (state).', 'auth');
  await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(), code_verifier: pkce.verifier });
}
async function getToken() {
  if (Number(localStorage.getItem('msExpires')) > Date.now()) return localStorage.getItem('msAccess');
  const refresh = localStorage.getItem('msRefresh');
  if (!refresh) throw new AppError('Nicht bei OneDrive angemeldet (Einstellungen).', 'auth');
  try {
    return await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh, scope: SCOPE });
  } catch (e) {
    if (e.kind === 'auth') { logout(); throw new AppError('OneDrive-Anmeldung abgelaufen – bitte neu anmelden.', 'auth'); }
    throw e;
  }
}

async function graphError(res) {
  const data = await res.json().catch(() => ({}));
  const kind = res.status === 401 ? 'auth' : 'sonst';
  if (res.status === 401) { localStorage.removeItem('msAccess'); localStorage.removeItem('msExpires'); }
  return new AppError(`OneDrive: ${data.error?.message || 'HTTP ' + res.status}`, kind);
}
async function uploadFile(name, blob) {
  const token = await getToken();
  const path = [...cfg.folder.split('/'), name].map((s) => s.trim()).filter(Boolean).map(encodeURIComponent).join('/');
  const base = `https://graph.microsoft.com/v1.0/me/drive/root:/${path}:`;
  if (blob.size <= 4 * 1024 * 1024) {
    const res = await fetchNet(`${base}/content?@microsoft.graph.conflictBehavior=rename`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': blob.type || 'application/octet-stream' }, body: blob,
    });
    if (!res.ok) throw await graphError(res);
    return;
  }
  // Große Dateien: Upload-Sitzung in Teilen (Vielfache von 320 KiB)
  const sres = await fetchNet(`${base}/createUploadSession`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }),
  });
  if (!sres.ok) throw await graphError(sres);
  const { uploadUrl } = await sres.json();
  const CHUNK = 320 * 1024 * 10;
  for (let start = 0; start < blob.size; start += CHUNK) {
    const end = Math.min(start + CHUNK, blob.size);
    const res = await fetchNet(uploadUrl, {
      method: 'PUT', headers: { 'Content-Range': `bytes ${start}-${end - 1}/${blob.size}` }, body: blob.slice(start, end),
    });
    if (!res.ok) throw await graphError(res);
  }
}

/* ---------- Ordner-Auswahl ---------- */
let browsePath = '';
async function listFolders(path) {
  const token = await getToken();
  const enc = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  let url = `https://graph.microsoft.com/v1.0/me/drive/${enc ? `root:/${enc}:` : 'root'}/children?$select=name,folder&$top=200`;
  const names = [];
  while (url) {
    const res = await fetchNet(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) { const err = await graphError(res); err.status = res.status; throw err; }
    const data = await res.json();
    names.push(...(data.value || []).filter((v) => v.folder).map((v) => v.name));
    url = data['@odata.nextLink'];
  }
  return names.sort((a, b) => a.localeCompare(b, 'de'));
}
async function showFolder(path) {
  browsePath = path.split('/').filter(Boolean).join('/');
  $('folderPath').textContent = 'OneDrive' + (browsePath ? ' / ' + browsePath.split('/').join(' / ') : ' (oberste Ebene)');
  $('btnFolderUp').hidden = !browsePath;
  $('folderList').replaceChildren();
  $('folderMsg').textContent = 'Lade Ordner …';
  try {
    const names = await listFolders(browsePath);
    $('folderMsg').textContent = names.length ? 'Unterordner – antippen zum Öffnen:' : 'Keine Unterordner.';
    $('folderList').replaceChildren(...names.map((n) => el('li', {},
      el('button', { type: 'button', textContent: '📁 ' + n, onclick: () => showFolder(browsePath ? `${browsePath}/${n}` : n) }))));
  } catch (e) {
    if (e.status === 404 && browsePath) return showFolder(''); // eingetragener Ordner existiert noch nicht
    $('folderMsg').textContent = e.message;
  }
}
function openFolderPicker() {
  if (!loggedIn()) { alert('Bitte zuerst bei OneDrive anmelden.'); return; }
  $('dlgFolder').showModal();
  showFolder($('setFolder').value.trim());
}

const dateText = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
function markdownFor(item) {
  let md = `# ${item.title || kindLabel(item)}\n\n- Datum: ${dateText(item.created)}\n- Typ: ${kindLabel(item)}\n`;
  if (item.handText) md += `\n## Handschriftliche Notizen\n\n${item.handText}\n`;
  if (item.audioText) md += `\n## Transkript der Aufnahme\n\n${item.audioText}\n`;
  return md;
}

/* ---------- PDF ---------- */
// Die Standardschrift im PDF kennt nur westeuropäische Zeichen; alles andere wird ersetzt.
const PDF_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const PDF_MAP = { 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '✓': '[x]', '✔': '[x]', '☑': '[x]', '☐': '[ ]', '✗': '[-]', '≤': '<=', '≥': '>=', '≠': '!=', '≈': '~', '−': '-', '‐': '-', '‑': '-', '\u00a0': ' ', '\u202f': ' ', '\u2009': ' ', '\t': '    ' };
function pdfSafe(text) {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if ((c >= 32 && c < 127) || (c >= 161 && c <= 255) || PDF_EXTRA.includes(ch)) out += ch;
    else if (PDF_MAP[ch] !== undefined) out += PDF_MAP[ch];
    else {
      const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      out += /^[\x20-\x7e]+$/.test(base) ? base : (c > 0xffff || (c >= 0x2600 && c <= 0x27bf) || c === 0xfe0f ? '' : '?');
    }
  }
  return out;
}
async function buildPdf(item) {
  const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const M = 20, W = 210 - 2 * M, BOTTOM = 297 - 22;
  let y = M;
  const write = (text, { size = 11, bold = false, gap = 0, indent = 0 } = {}) => {
    doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(size);
    const lh = size * 0.3528 * 1.42; // Punkt -> mm, mit Zeilenabstand
    y += gap;
    for (const line of doc.splitTextToSize(pdfSafe(text), W - indent)) {
      if (y + lh > BOTTOM) { doc.addPage(); y = M; }
      y += lh; doc.text(line, M + indent, y);
    }
  };
  const inline = (t) => t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1');
  const writeMarkdown = (md) => {
    for (const raw of md.split('\n')) {
      const line = raw.replace(/\s+$/, '');
      let m;
      if (!line.trim()) y += 2.5;
      else if ((m = line.match(/^(#{1,6})\s+(.*)/))) write(inline(m[2]), { size: m[1].length === 1 ? 14 : m[1].length === 2 ? 13 : 12, bold: true, gap: 2 });
      else if ((m = line.match(/^(\s*)[-*+•]\s+(.*)/))) write('• ' + inline(m[2]), { indent: 4 + Math.min(3, Math.floor(m[1].length / 2)) * 5 });
      else if ((m = line.match(/^(\s*)(\d+[.)])\s+(.*)/))) write(`${m[2]} ${inline(m[3])}`, { indent: 4 + Math.min(3, Math.floor(m[1].length / 2)) * 5 });
      else write(inline(line));
    }
  };
  write(item.title || kindLabel(item), { size: 18, bold: true });
  write(`${kindLabel(item)} · ${dateText(item.created)}`, { size: 10, gap: 1 });
  y += 4; doc.setDrawColor(150); doc.line(M, y, M + W, y); y += 2;
  if (item.handText) { write('Handschriftliche Notizen', { size: 14, bold: true, gap: 4 }); y += 1; writeMarkdown(item.handText); }
  if (item.audioText) { write('Transkript der Aufnahme', { size: 14, bold: true, gap: 6 }); y += 1; writeMarkdown(item.audioText); }
  // Fotos der Handschrift als eigene Seiten anhängen
  let n = 0;
  for (const pg of item.pages || []) {
    n += 1;
    if (!pg.mime.startsWith('image/')) continue;
    const img = await scaleImage(pg.blob, 1700, 0.8);
    if (!img.width) continue; // Bildformat vom Gerät nicht lesbar – Original liegt trotzdem in der OneDrive
    doc.addPage(); y = M;
    write(`Handschrift – Seite ${n}`, { size: 10 });
    const maxH = BOTTOM - y - 4, f = Math.min(W / img.width, maxH / img.height);
    doc.addImage('data:image/jpeg;base64,' + await blobToBase64(img.blob), 'JPEG', M, y + 4, img.width * f, img.height * f);
  }
  const total = doc.getNumberOfPages();
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(120);
  for (let i = 1; i <= total; i++) { doc.setPage(i); doc.text(`Seite ${i} / ${total}`, 105, 297 - 12, { align: 'center' }); }
  return doc.output('blob');
}

/* ---------- Verarbeitung ---------- */
let items = [];
let running = false;

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
function fileInfo(file) {
  const nameExt = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
  // Manche Android-Dateiauswahlen liefern keinen Typ – dann aus der Endung ableiten
  const mime = (file.type || '').split(';')[0] || Object.keys(EXT_BY_MIME).find((m) => EXT_BY_MIME[m] === nameExt) || '';
  const type = mime.startsWith('audio/') ? 'audio' : mime === 'application/pdf' || mime.startsWith('image/') ? 'seite' : null;
  if (!type) { alert(`Nicht unterstützter Dateityp: ${file.name}`); return null; }
  return { type, part: { blob: file, mime, ext: EXT_BY_MIME[mime] || nameExt || 'bin' } };
}
async function createItem(audio, pages, stage) {
  const item = { id: newId(), created: Date.now(), audio, pages, title: '', audioText: null, handText: null,
    uploaded: [], stage, error: null, errorKind: null };
  item.kind = kindOf(item);
  items.unshift(item);
  await dbPut(item);
  render();
  return item;
}
async function finalize(item) {
  item.kind = kindOf(item); item.stage = 'transkribieren';
  await dbPut(item); render(); processAll();
}
// Ältere Einträge (eine Datei pro Eintrag) auf das neue Format mit Aufnahme + Seiten umstellen
function migrate(item) {
  if (!item.blob) return item;
  const part = { blob: item.blob, mime: item.mime, ext: item.ext };
  const isAudio = item.kind === 'audio';
  const out = { ...item, audio: isAudio ? part : null, pages: isAudio ? [] : [part],
    audioText: isAudio ? item.text || null : null, handText: isAudio ? null : item.text || null, uploaded: [] };
  delete out.blob; delete out.mime; delete out.ext;
  out.kind = kindOf(out);
  return out;
}

async function processItem(item) {
  if (item.stage === 'transkribieren') {
    if (item.audio && item.audioText == null) {
      const r = await transcribeAudio(item);
      item.audioText = r.text; item.title ||= r.title;
      await dbPut(item); render();
    }
    if (item.pages.length && item.handText == null) {
      const r = await transcribeHand(item);
      item.handText = r.text; item.title ||= r.title;
    }
    item.stage = 'hochladen';
    await dbPut(item); render();
  }
  if (item.stage === 'hochladen') {
    const base = `${stamp(item.created)}_${cleanName(item.title) || kindLabel(item)}`;
    const put = async (name, makeBlob) => {
      if (item.uploaded.includes(name)) return;
      await uploadFile(name, await makeBlob());
      item.uploaded.push(name); await dbPut(item);
    };
    if (item.audio) await put(`${base}.${item.audio.ext}`, () => item.audio.blob);
    for (let i = 0; i < item.pages.length; i++) {
      await put(`${base}_Seite-${i + 1}.${item.pages[i].ext}`, () => item.pages[i].blob);
    }
    item.noText = !item.audioText && !item.handText;
    if (!item.noText) {
      if (cfg.format !== 'md') await put(`${base}.pdf`, () => buildPdf(item));
      if (cfg.format !== 'pdf') await put(`${base}.md`, () => new Blob([markdownFor(item)], { type: 'text/markdown' }));
    }
    item.stage = 'fertig'; item.audio = null; item.pages = []; item.fileName = base;
    await dbPut(item);
  }
}

/* ---------- Entwurf: Aufnahme und Handschrift zu einem Eintrag zusammenführen ---------- */
let draft = null;
function updateDraftUi() {
  const n = draft.pages.length;
  $('pagesTitle').textContent = draft.audio ? 'Aufnahme gespeichert' : 'Handschrift';
  $('pagesText').textContent = draft.audio
    ? (n ? 'Möchtest du noch eine Seite hinzufügen?' : 'Möchtest du auch handschriftliche Notizen dazu fotografieren?')
    : 'Möchtest du noch eine Seite hinzufügen?';
  $('pagesCount').textContent = n ? `${n} ${n === 1 ? 'Seite' : 'Seiten'} hinzugefügt.` : '';
  $('btnPagesDone').textContent = n || !draft.audio ? 'Fertig – jetzt transkribieren' : 'Nein, nur die Aufnahme transkribieren';
}
function openDraft(item) {
  draft = item; updateDraftUi();
  if (!$('dlgPages').open) $('dlgPages').showModal();
}
async function addPages(item, files) {
  for (const f of files) { const info = fileInfo(f); if (info?.type === 'seite') item.pages.push(info.part); }
  item.kind = kindOf(item);
  await dbPut(item); render();
}
async function onFiles(input, files) {
  if (draft) { await addPages(draft, files); updateDraftUi(); return; }
  const infos = files.map(fileInfo).filter(Boolean);
  const audios = infos.filter((i) => i.type === 'audio').map((i) => i.part);
  const pages = infos.filter((i) => i.type === 'seite').map((i) => i.part);
  if (input === 'inCamera' && pages.length) return openDraft(await createItem(null, pages, 'entwurf'));
  if (audios.length === 1 && !pages.length) return openDraft(await createItem(audios[0], [], 'entwurf'));
  for (const a of audios) await finalize(await createItem(a, [], 'entwurf'));
  if (pages.length) await finalize(await createItem(null, pages, 'entwurf')); // gemeinsam gewählte Seiten = ein Dokument
}

async function processAll() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const item = items.filter((i) => i.stage !== 'fertig' && i.stage !== 'entwurf' && !i.error && !i.busy).pop(); // älteste zuerst
      if (!item) break;
      item.busy = true; render();
      try { await processItem(item); }
      catch (e) {
        item.error = e.message || String(e); item.errorKind = e.kind || 'sonst';
        await dbPut(item);
      }
      delete item.busy; render();
    }
    // Alte, erledigte Einträge aufräumen
    const done = items.filter((i) => i.stage === 'fertig');
    for (const old of done.slice(KEEP_DONE)) { items = items.filter((i) => i !== old); await dbDel(old.id); }
  } finally { running = false; render(); }
}
async function retry(kinds) {
  for (const i of items) {
    if (i.error && (!kinds || kinds.includes(i.errorKind))) { i.error = null; i.errorKind = null; await dbPut(i); }
  }
  render(); processAll();
}

/* ---------- Aufnahme ---------- */
let recorder = null, recChunks = [], recStart = 0, recTimer = null, wakeLock = null;

async function toggleRecord() {
  if (recorder) { recorder.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { alert('Kein Zugriff auf das Mikrofon: ' + e.message); return; }
  const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
    .find((t) => MediaRecorder.isTypeSupported(t)) || '';
  recorder = new MediaRecorder(stream, { ...(type && { mimeType: type }), audioBitsPerSecond: 32000 });
  recChunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(recTimer);
    wakeLock?.release().catch(() => {}); wakeLock = null;
    window.AndroidApp?.keepScreenOn(false);
    const mime = (recorder.mimeType || type || 'audio/webm').split(';')[0];
    recorder = null; updateRecordUi();
    const blob = new Blob(recChunks, { type: mime });
    if (blob.size) openDraft(await createItem({ blob, mime, ext: EXT_BY_MIME[mime] || 'webm' }, [], 'entwurf'));
  };
  recorder.start(1000);
  recStart = Date.now();
  recTimer = setInterval(updateRecordUi, 500);
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  window.AndroidApp?.keepScreenOn(true); // nur in der Android-App vorhanden
  updateRecordUi();
}
function updateRecordUi() {
  const on = !!recorder;
  $('btnRecord').classList.toggle('active', on);
  $('btnRecord').querySelector('.icon').textContent = on ? '■' : '●';
  $('recLabel').textContent = on ? 'Aufnahme beenden' : 'Sprachaufnahme starten';
  $('recTime').hidden = !on;
  if (on) { const s = Math.floor((Date.now() - recStart) / 1000); $('recTime').textContent = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; }
}

/* ---------- PIN-Sperre ---------- */
// Sperrt die Oberfläche beim Start und nach 2 Minuten im Hintergrund.
// Gespeichert wird nur ein gesalzener Hash der PIN, nie die PIN selbst.
const LOCK_AFTER_MS = 2 * 60 * 1000;
const pinData = () => JSON.parse(localStorage.getItem('pin') || 'null');
const isLocked = () => !$('lock').hidden;
const bytesToB64 = (bytes) => btoa(String.fromCharCode(...bytes));
async function pinHash(pin, saltB64) {
  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 200000 }, key, 256);
  return bytesToB64(new Uint8Array(bits));
}
async function setPin(pin) {
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
  localStorage.setItem('pin', JSON.stringify({ salt, hash: await pinHash(pin, salt) }));
  localStorage.removeItem('pinFails');
}
// Fingerabdruck gibt es nur in der Android-App (dort stellt sie die Brücke "AndroidApp" bereit).
const bioAvailable = () => { try { return !!window.AndroidApp?.canBiometric?.(); } catch { return false; } };
const bioEnabled = () => localStorage.getItem('bio') === '1' && bioAvailable();
window.onBiometricUnlock = () => { if (isLocked()) { localStorage.removeItem('pinFails'); setLocked(false); } };
function markActive() { if (!isLocked()) sessionStorage.setItem('lastActive', String(Date.now())); }
function shouldLock() {
  return !!pinData() && Date.now() - Number(sessionStorage.getItem('lastActive') || 0) > LOCK_AFTER_MS;
}
function setLocked(on) {
  $('lock').hidden = !on;
  $('app').inert = on;
  if (on) {
    if ($('dlgFolder').open) $('dlgFolder').close();
    if ($('dlgPages').open) $('dlgPages').close(); // der Entwurf bleibt in der Liste erhalten
    if ($('dlgSettings').open) $('dlgSettings').close();
    $('lockPin').value = ''; $('lockMsg').textContent = '';
    $('btnBio').hidden = !bioEnabled();
    if (bioEnabled()) window.AndroidApp.authenticate(); else $('lockPin').focus();
  } else markActive();
}
async function tryUnlock() {
  const fails = JSON.parse(localStorage.getItem('pinFails') || '{"n":0,"until":0}');
  if (fails.until > Date.now()) {
    $('lockMsg').textContent = `Zu viele Fehlversuche – bitte ${Math.ceil((fails.until - Date.now()) / 1000)} Sekunden warten.`;
    return;
  }
  const data = pinData(), pin = $('lockPin').value;
  if (!data || (await pinHash(pin, data.salt)) === data.hash) {
    localStorage.removeItem('pinFails');
    setLocked(false);
    return;
  }
  fails.n += 1;
  // ab dem 5. Fehlversuch Wartezeit: 30 s, 60 s, 120 s … höchstens 15 Minuten
  fails.until = fails.n >= 5 ? Date.now() + Math.min(30000 * 2 ** (fails.n - 5), 900000) : 0;
  localStorage.setItem('pinFails', JSON.stringify(fails));
  $('lockPin').value = '';
  $('lockMsg').textContent = fails.until ? 'Falsche PIN – zu viele Fehlversuche, bitte warten.' : 'Falsche PIN.';
}
async function resetApp() {
  if (!confirm('App zurücksetzen? Dabei werden PIN, Einstellungen, Anmeldung und alle Einträge auf diesem Gerät gelöscht – auch solche, die noch nicht hochgeladen sind. Dateien in der OneDrive bleiben erhalten.')) return;
  localStorage.clear(); sessionStorage.clear();
  (await db()).close();
  await new Promise((res) => { const r = indexedDB.deleteDatabase('notiz-inbox'); r.onsuccess = r.onerror = r.onblocked = res; });
  location.replace(location.pathname);
}
function updatePinUi() {
  const has = !!pinData();
  $('pinState').textContent = has ? 'PIN-Sperre ist aktiv.' : 'Keine PIN gesetzt – die App öffnet ohne Sperre.';
  $('btnPinSet').textContent = has ? 'PIN ändern' : 'PIN setzen';
  $('btnPinRemove').hidden = !has;
  $('setPin').value = '';
  $('bioRow').hidden = !has || !bioAvailable();
  $('setBio').checked = bioEnabled();
}

/* ---------- Oberfläche ---------- */
function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}
function render() {
  const missing = [];
  if (!cfg.geminiKey) missing.push('Gemini-API-Schlüssel');
  if (!cfg.clientId) missing.push('OneDrive-Client-ID');
  else if (!loggedIn()) missing.push('OneDrive-Anmeldung');
  $('hint').hidden = !missing.length;
  $('hint').textContent = missing.length ? `Bitte in den Einstellungen ergänzen: ${missing.join(', ')}. Einträge bleiben bis dahin am Gerät gespeichert.` : '';
  const loginError = !loggedIn() && localStorage.getItem('loginError');
  if (loginError) { $('hint').hidden = false; $('hint').textContent = `OneDrive-Anmeldung fehlgeschlagen: ${loginError}`; renderList(); return; }

  renderList();
}
function renderList() {
  $('empty').hidden = items.length > 0;
  $('list').replaceChildren(...items.map((item) => {
    const d = new Date(item.created);
    const meta = `${kindLabel(item)} · ${pad(d.getDate())}.${pad(d.getMonth() + 1)}. ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    let status, cls;
    if (item.error) { status = item.error; cls = 'err'; }
    else if (item.stage === 'fertig') { status = `✓ In OneDrive/${cfg.folder} abgelegt${item.noText ? ' (ohne Transkript)' : ''}`; cls = 'ok'; }
    else if (item.stage === 'entwurf') { status = 'Entwurf – noch nicht abgeschlossen'; cls = 'work'; }
    else if (item.busy) { status = item.stage === 'transkribieren' ? 'Wird transkribiert …' : 'Wird hochgeladen …'; cls = 'work'; }
    else { status = 'Wartet …'; cls = 'work'; }
    const li = el('li', { className: 'item' },
      el('div', { className: 'top' },
        el('span', { className: 'title', textContent: item.title || kindLabel(item) }),
        el('span', { className: 'meta', textContent: meta })),
      el('div', { className: `status ${cls}`, textContent: status }));
    if (textOf(item)) li.append(el('details', {}, el('summary', { textContent: 'Text anzeigen' }), el('pre', { textContent: textOf(item) })));
    const btns = el('div', { className: 'btns' });
    if (item.stage === 'entwurf') btns.append(el('button', { className: 'small', textContent: 'Fortsetzen', onclick: () => openDraft(item) }));
    if (item.error) {
      btns.append(el('button', { className: 'small', textContent: 'Erneut versuchen',
        onclick: async () => { item.error = null; item.errorKind = null; await dbPut(item); render(); processAll(); } }));
      if (item.stage === 'transkribieren') {
        btns.append(el('button', { className: 'small ghost', textContent: 'Ohne Transkript hochladen',
          onclick: async () => { item.error = null; item.errorKind = null; item.stage = 'hochladen'; await dbPut(item); render(); processAll(); } }));
      }
    }
    if (!item.busy) {
      btns.append(el('button', { className: 'small ghost', textContent: 'Entfernen',
        onclick: async () => {
          if (item.stage !== 'fertig' && !confirm('Dieser Eintrag wurde noch nicht in die OneDrive hochgeladen. Wirklich entfernen?')) return;
          items = items.filter((i) => i !== item); await dbDel(item.id); render();
        } }));
    }
    li.append(btns);
    return li;
  }));
}

function openSettings() {
  $('setGeminiKey').value = cfg.geminiKey;
  $('setGeminiModel').value = cfg.geminiModel;
  $('setClientId').value = cfg.clientId;
  $('setFolder').value = cfg.folder;
  $('setFormat').value = cfg.format;
  $('redirectUri').textContent = redirectUri();
  $('modelsMsg').textContent = '';
  const on = loggedIn();
  $('loginState').textContent = on ? 'Bei OneDrive angemeldet.' : 'Nicht bei OneDrive angemeldet.';
  $('appVersion').textContent = `Version ${APP_VERSION}${window.AndroidApp ? ' (Android-App)' : ''}`;
  $('btnLogin').hidden = on; $('btnLogout').hidden = !on;
  updatePinUi();
  $('dlgSettings').showModal();
}
function saveSettings() {
  localStorage.setItem('geminiKey', $('setGeminiKey').value.trim());
  localStorage.setItem('geminiModel', $('setGeminiModel').value.trim() || DEFAULT_MODEL);
  const newId = $('setClientId').value.trim();
  if (newId !== cfg.clientId) logout();
  localStorage.setItem('clientId', newId);
  localStorage.setItem('format', $('setFormat').value);
  localStorage.setItem('folder', $('setFolder').value.trim().replace(/^\/+|\/+$/g, '') || 'Notizen');
}

async function init() {
  if (shouldLock()) setLocked(true); // vor allem anderen, damit nichts aufblitzt
  $('frmLock').onsubmit = (e) => { e.preventDefault(); tryUnlock(); };
  $('btnForgot').onclick = resetApp;
  $('btnBio').onclick = () => window.AndroidApp.authenticate();
  $('setBio').onchange = (e) => localStorage.setItem('bio', e.target.checked ? '1' : '0');
  $('btnPinSet').onclick = async () => {
    const pin = $('setPin').value;
    if (!/^\d{4,8}$/.test(pin)) { alert('Die PIN muss aus 4 bis 8 Ziffern bestehen.'); return; }
    await setPin(pin); markActive(); updatePinUi();
  };
  $('btnPinRemove').onclick = () => { localStorage.removeItem('pin'); localStorage.removeItem('pinFails'); localStorage.removeItem('bio'); updatePinUi(); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) markActive();
    else if (!recorder && shouldLock()) setLocked(true); // eine laufende Aufnahme wird nicht unterbrochen
  });
  window.addEventListener('pagehide', markActive);
  setInterval(() => { if (!document.hidden) markActive(); }, 15000);
  $('btnRecord').onclick = toggleRecord;
  $('btnCamera').onclick = () => $('inCamera').click();
  $('btnAudio').onclick = () => $('inAudio').click();
  $('btnPhoto').onclick = () => $('inPhoto').click();
  for (const id of ['inCamera', 'inAudio', 'inPhoto']) {
    $(id).onchange = async (e) => { const files = [...e.target.files]; e.target.value = ''; await onFiles(id, files); };
  }
  $('btnPagesCamera').onclick = () => $('inCamera').click();
  $('btnPagesFile').onclick = () => $('inPhoto').click();
  $('btnPagesLater').onclick = () => $('dlgPages').close();
  $('dlgPages').onclose = () => { draft = null; render(); };
  $('btnPagesDone').onclick = async () => { const item = draft; $('dlgPages').close(); if (item) await finalize(item); };
  {
  }
  $('btnSettings').onclick = openSettings;
  $('btnCancel').onclick = () => $('dlgSettings').close();
  $('btnBrowse').onclick = openFolderPicker;
  $('btnFolderUp').onclick = () => showFolder(browsePath.split('/').slice(0, -1).join('/'));
  $('btnFolderCancel').onclick = () => $('dlgFolder').close();
  $('btnFolderUse').onclick = () => {
    if (!browsePath) { alert('Bitte einen Ordner öffnen – die oberste Ebene der OneDrive kann nicht Zielordner sein.'); return; }
    $('setFolder').value = browsePath; $('dlgFolder').close();
  };
  $('frmSettings').onsubmit = () => { saveSettings(); retry(['config', 'auth']); };
  $('btnLogin').onclick = async () => { saveSettings(); try { await login(); } catch (e) { alert(e.message); } };
  $('btnLogout').onclick = () => { logout(); $('dlgSettings').close(); render(); };
  $('btnModels').onclick = async () => {
    $('modelsMsg').textContent = 'Lade …';
    try {
      const models = await loadModels();
      $('modelList').replaceChildren(...models.map((m) => el('option', { value: m })));
      $('modelsMsg').textContent = `${models.length} Modelle – im Feld „Modell“ auswählbar.`;
    } catch (e) { $('modelsMsg').textContent = e.message; }
  };
  window.addEventListener('online', () => retry(['netz']));
  window.addEventListener('beforeunload', (e) => { if (recorder) e.preventDefault(); });

  items = (await dbAll()).map(migrate).sort((a, b) => b.created - a.created);
  render();
  try { await handleRedirect(); }
  catch (e) { localStorage.setItem('loginError', e.message || String(e)); render(); alert(e.message); }
  if ('serviceWorker' in navigator && !window.AndroidApp) navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.storage?.persist?.().catch(() => {});
  await retry(['netz', 'auth', 'config'].filter((k) => k !== 'auth' || loggedIn()));
}
init();
