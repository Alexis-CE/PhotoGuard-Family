// Verificación de la PWA en un Chromium REAL (Edge o Chrome) controlado por CDP, sirviendo dist/
// bajo /photoguard-family/ (como GitHub Pages). Opcional: requiere Edge/Chrome instalados.
//   npm run build && node scripts/verify-pwa.mjs
// Comprueba: manifest/instalabilidad, SW, offline, navegación a Inicio, flujo de actualización,
// supervivencia de IndexedDB/localStorage/Cache de modelos y que el editor+exportación sigan bien.
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildJpegWithExif, containsAscii, inspectJpeg, listPngChunks } from './lib/jpeg.mjs';

const ROOT = join(import.meta.dirname, '..');
const PORT = 4180;
const DEBUG = 9333;
const BASE = `http://localhost:${PORT}/photoguard-family/`;
const BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const browserPath = BROWSERS.find(existsSync);
if (!browserPath) throw new Error('No se encontró Edge ni Chrome.');

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAMILIES = { inter: 'Inter', roboto: 'Roboto', montserrat: 'Montserrat', 'source-sans-3': 'Source Sans 3' };
const FONT_SPECS = Object.values(FAMILIES).flatMap((fam) => [400, 700].map((w) => `${w} 16px "${fam}"`));

const server = spawn(process.execPath, [join(ROOT, 'scripts', 'serve-subpath.mjs'), String(PORT)], { stdio: 'ignore' });
const profile = mkdtempSync(join(tmpdir(), 'pg-verify-'));
const browser = spawn(
  browserPath,
  ['--headless=new', `--remote-debugging-port=${DEBUG}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--disable-gpu', 'about:blank'],
  { stdio: 'ignore' }
);

const cleanupFiles = () => {
  try { execSync(`taskkill /PID ${browser.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  server.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
process.on('exit', cleanupFiles);

for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`http://127.0.0.1:${DEBUG}/json/version`)).ok) break; } catch {}
  await sleep(250);
}
const target = await (await fetch(`http://127.0.0.1:${DEBUG}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));

let nextId = 0;
const pending = new Map();
const listeners = new Map();
const consoleErrors = [];
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
  } else if (msg.method) {
    (listeners.get(msg.method) ?? []).forEach((fn) => fn(msg.params));
  }
};
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
const once = (method) => new Promise((r) => { const fn = (p) => { listeners.get(method).splice(listeners.get(method).indexOf(fn), 1); r(p); }; listeners.set(method, [...(listeners.get(method) ?? []), fn]); });
const on = (method, fn) => listeners.set(method, [...(listeners.get(method) ?? []), fn]);

on('Runtime.exceptionThrown', (p) => consoleErrors.push(`excepción: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`));
on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(`console.error: ${p.args.map((a) => a.value ?? a.description).join(' ')}`); });
on('Log.entryAdded', (p) => { if (p.entry.level === 'error') consoleErrors.push(`log: ${p.entry.text} ${p.entry.url ?? ''}`); });

const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expression, timeout = 15000) => {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    try { const v = await ev(expression); if (v) return v; } catch {}
    await sleep(200);
  }
  return false;
};
const navigate = async (url) => { const l = once('Page.loadEventFired'); await send('Page.navigate', { url }); await l; };
const reload = async () => { const l = once('Page.loadEventFired'); await send('Page.reload'); await l; };

await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable');

// ---------- Fase A: instalabilidad, SW, offline, navegación ----------
console.log('\n== A. Instalabilidad, Service Worker y offline ==');
await navigate(BASE);
const scope = await waitFor('navigator.serviceWorker.ready.then(r => r.scope)', 20000);
check('Service Worker registrado con alcance de la ruta del repo', scope === BASE, String(scope));

const manifest = await send('Page.getAppManifest');
check('Manifest sin errores', (manifest.errors ?? []).length === 0, JSON.stringify(manifest.errors));
const m = JSON.parse(manifest.data || '{}');
check('Manifest: nombres, standalone, scope', m.name === 'PhotoGuard Family' && m.short_name === 'PhotoGuard' && m.display === 'standalone', `${m.name}/${m.short_name}/${m.display}`);
check('Manifest URL bajo el repo', manifest.url === `${BASE}manifest.webmanifest`, manifest.url);
const inst = await send('Page.getInstallabilityErrors');
check('Chromium no reporta errores de instalabilidad', (inst.installabilityErrors ?? []).length === 0, JSON.stringify(inst.installabilityErrors));

const icons = await ev(`Promise.all(${JSON.stringify(m.icons ?? [])}.map(async i => { const r = await fetch(new URL(i.src, ${JSON.stringify(manifest.url)})); const b = await createImageBitmap(await r.blob()); return [i.src, i.purpose, r.status, b.width, b.height]; }))`);
check('Iconos 192, 512 y maskable 512 cargan con su tamaño', JSON.stringify(icons.map((i) => i.slice(2))) === JSON.stringify([[200, 192, 192], [200, 512, 512], [200, 512, 512]]), JSON.stringify(icons));
const apple = await ev(`fetch(document.querySelector('link[rel=apple-touch-icon]').href).then(r => r.status)`);
check('apple-touch-icon carga (iOS)', apple === 200, String(apple));

const cards = await ev(`[...document.querySelectorAll('.card')].map(c => c.querySelector('.title').textContent + ' | ' + c.querySelector('.status').textContent.trim())`);
check('Inicio muestra las 6 herramientas', cards.length === 6, JSON.stringify(cards));
const ready = cards.filter((c) => c.endsWith('Disponible')).map((c) => c.split(' | ')[0]);
check('Proteger, Presets, Por lotes y Videos figuran «Disponible»', ready.length === 4 && ['Proteger', 'Presets', 'Por lotes', 'Videos'].every((n) => ready.includes(n)), JSON.stringify(ready));
check('Sin promoción de instalación en escritorio', (await ev(`document.querySelector('.install')`)) === null);

const precache = await ev(`caches.keys().then(async ks => { const k = ks.find(x => x.includes('precache')); return k ? (await (await caches.open(k)).keys()).map(r => new URL(r.url).pathname) : []; })`);
check('Precache incluye HTML, JS, CSS e iconos', ['index.html', '.js', '.css', 'icon-192.png'].every((p) => precache.some((u) => u.includes(p))), `${precache.length} entradas`);
check('Precache incluye las 8 fuentes WOFF2 (offline)', precache.filter((u) => u.endsWith('.woff2')).length === 8, `${precache.filter((u) => u.endsWith('.woff2')).length} WOFF2`);

await reload();
check('Tras recargar, la página está controlada por el SW', await waitFor('navigator.serviceWorker.controller !== null'));
await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
await reload();
const offlineCards = await ev(`document.querySelectorAll('.card').length`);
check('OFFLINE: la app carga y muestra Inicio', offlineCards === 6, `${offlineCards} tarjetas`);
check('OFFLINE: se muestra el aviso «Sin conexión»', await waitFor(`document.querySelector('.chip')?.textContent.includes('Sin conexión')`, 3000));
const offlineFonts = await ev(`Promise.all(${JSON.stringify(FONT_SPECS)}.map((s) => document.fonts.load(s).then((f) => f.length)))`);
check('OFFLINE: las 4 familias × 2 pesos se cargan desde la caché', offlineFonts.length === 8 && offlineFonts.every((n) => n > 0), JSON.stringify(offlineFonts));
await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
await reload();

console.log('\n== Navegación y regresiones de la Fase 1 ==');
await ev(`document.querySelectorAll('.card')[0].click()`);
check('Proteger abre desde Inicio', await waitFor(`document.querySelector('.protect') !== null`, 3000) && (await ev('history.state.section')) === 'protect');
await ev('history.back()');
check('«Atrás» vuelve a Inicio', await waitFor(`document.querySelector('.home') !== null`, 3000));
await ev(`document.querySelectorAll('.card')[0].click()`);
await waitFor(`document.querySelector('.protect')`);
await reload();
check('Al recargar SIEMPRE se abre Inicio (no recuerda la herramienta)', await waitFor(`document.querySelector('.home') !== null && document.querySelector('.protect') === null`, 4000));

const importPhoto = async () => {
  await ev(`document.querySelectorAll('.card')[0].click()`);
  await waitFor(`document.querySelector('.protect')`);
  await ev(`(async () => {
    const c = document.createElement('canvas'); c.width = 800; c.height = 600;
    const g = c.getContext('2d'); const grad = g.createLinearGradient(0, 0, 800, 600);
    grad.addColorStop(0, '#2a6'); grad.addColorStop(1, '#36c'); g.fillStyle = grad; g.fillRect(0, 0, 800, 600);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
    window.__src = blob;
    const input = document.querySelector('input[type=file]');
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'prueba.jpg', { type: 'image/jpeg' }));
    input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  return waitFor(`document.querySelector('.frame canvas') && document.querySelector('.file strong')?.textContent === 'prueba.jpg'`, 8000);
};
check('Editor: importar foto y mostrar vista previa', await importPhoto());

await ev(`window.__blobs = []; const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__blobs.push(b); return o(b); }; true`);
await ev(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Exportar').click()`);
check('Exportación genera un archivo', await waitFor('window.__blobs.length > 0', 10000));
const exp = await ev(`(async () => {
  const b = window.__blobs[0]; const out = await createImageBitmap(b); const src = await createImageBitmap(window.__src);
  const px = (bm) => { const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height; const g = c.getContext('2d'); g.drawImage(bm, 0, 0); return g.getImageData(0, 0, bm.width, bm.height).data; };
  const a = px(out), s = px(src); let diff = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - s[i]) > 24 || Math.abs(a[i+1] - s[i+1]) > 24) diff++;
  return { type: b.type, size: b.size, w: out.width, h: out.height, diffPct: +(100 * diff / (out.width * out.height)).toFixed(2) };
})()`);
check('Exportación: JPEG a la resolución original', exp.type === 'image/jpeg' && exp.w === 800 && exp.h === 600, JSON.stringify(exp));
check('Exportación: la marca de agua modifica píxeles (no es la foto sin tocar)', exp.diffPct > 0.5, `${exp.diffPct}% de píxeles distintos`);

// ---------- Fase C: tipografías locales y eliminación de EXIF ----------
console.log('\n== C. Tipografías locales y eliminación de EXIF ==');
await ev(`window.__b64 = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); }); window.__imgs = {}; true`);

const exportNow = async () => {
  await ev('window.__blobs.length = 0; true');
  await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Exportar').click()`);
  if (!(await waitFor('window.__blobs.length > 0', 20000))) throw new Error('La exportación no generó archivo');
  const b64 = await ev('window.__b64(window.__blobs[0])');
  const meta = await ev(`(async () => { const bm = await createImageBitmap(window.__blobs[0]); return { type: window.__blobs[0].type, w: bm.width, h: bm.height }; })()`);
  return { bytes: Buffer.from(b64, 'base64'), ...meta };
};

// 1) EXIF: JPEG sintético con APP1/Exif (GPS-marcador + orientación 6) por el flujo REAL de la app
const baseB64 = await ev(`(async () => {
  const c = document.createElement('canvas'); c.width = 800; c.height = 600;
  const g = c.getContext('2d'); const gr = g.createLinearGradient(0, 0, 800, 600);
  gr.addColorStop(0, '#c63'); gr.addColorStop(1, '#39c'); g.fillStyle = gr; g.fillRect(0, 0, 800, 600);
  g.fillStyle = '#fff'; g.fillRect(40, 40, 120, 60);
  const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
  return window.__b64(b);
})()`);
const withExif = buildJpegWithExif(Buffer.from(baseB64, 'base64'), { orientation: 6, marker: 'PG-GPS-TEST-19.4326N' });
const pre = inspectJpeg(withExif);
check('Entrada sintética: JPEG con APP1/Exif (orientación 6 y marcador de GPS de prueba)', pre.valid && pre.app1.length === 1 && pre.app1[0].kind === 'exif' && containsAscii(withExif, 'PG-GPS-TEST'), pre.segments.map((s) => s.name).join(','));
await ev(`(async () => {
  const u8 = Uint8Array.from(atob(${JSON.stringify(Buffer.from(withExif).toString('base64'))}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer(); dt.items.add(new File([u8], 'IMG_exif.jpg', { type: 'image/jpeg' }));
  const input = document.querySelector('input[type=file]'); input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true })); return true;
})()`);
check('Importar el JPEG con EXIF aplica la orientación (600 × 800)', await waitFor(`document.querySelector('.file strong')?.textContent === 'IMG_exif.jpg' && document.querySelector('.file span')?.textContent.includes('600 × 800')`, 10000));

const outJ = await exportNow();
const post = inspectJpeg(outJ.bytes);
console.log(`  evidencia: segmentos del JPEG exportado = [${post.segments.map((s) => s.name).join(', ')}], bytes iniciales ${outJ.bytes.subarray(0, 4).toString('hex')}`);
check('EXIF: el JPEG exportado es válido (SOI → SOS → EOI)', outJ.type === 'image/jpeg' && post.valid);
check('EXIF: NO contiene ningún segmento APP1 (Exif/XMP)', post.app1.length === 0, `${post.app1.length} APP1`);
check('EXIF: no queda la cadena «Exif» ni el marcador de GPS de prueba', !post.hasExifString && !containsAscii(outJ.bytes, 'PG-GPS-TEST'));
check('EXIF: la orientación quedó aplicada a los píxeles (600×800), sin etiqueta residual', outJ.w === 600 && outJ.h === 800, `${outJ.w}×${outJ.h}`);

await ev(`[...document.querySelectorAll('.segmented label')].find((l) => l.textContent.trim() === 'PNG').click()`);
await sleep(300);
const outP = await exportNow();
const pngChunks = listPngChunks(outP.bytes);
check('PNG exportado: sin chunks eXIf/tEXt/iTXt/zTXt (solo se comprobó esto)', outP.type === 'image/png' && !pngChunks.some((c) => ['eXIf', 'tEXt', 'iTXt', 'zTXt'].includes(c)), `chunks distintos: ${[...new Set(pngChunks)].join(', ')}`);
await ev(`[...document.querySelectorAll('.segmented label')].find((l) => l.textContent.trim() === 'JPEG').click()`);
await sleep(300);

// 2) Tipografías: cada familia y peso se usa de verdad, y vista previa = exportación
const setAll = (id, bold) => ev(`(() => {
  for (const s of document.querySelectorAll('select')) { s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change', { bubbles: true })); }
  for (const c of document.querySelectorAll('.panel input[type=checkbox]')) { if (c.checked !== ${bold}) c.click(); }
  return document.querySelectorAll('select').length;
})()`);
const pairDiff = (k1, k2) => ev(`(() => { const a = window.__imgs[${JSON.stringify(k1)}], b = window.__imgs[${JSON.stringify(k2)}]; let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 24 || Math.abs(a[i + 1] - b[i + 1]) > 24 || Math.abs(a[i + 2] - b[i + 2]) > 24) n++; return +(100 * n / (a.length / 4)).toFixed(2); })()`);
let worstPreview = 0;
let sizeMismatch = false;
for (const bold of [false, true]) {
  for (const id of Object.keys(FAMILIES)) {
    await setAll(id, bold);
    await sleep(700);
    await exportNow();
    const d = await ev(`(async () => {
      const bm = await createImageBitmap(window.__blobs[0]);
      const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height;
      const g = c.getContext('2d'); g.drawImage(bm, 0, 0);
      const a = g.getImageData(0, 0, c.width, c.height).data;
      window.__imgs[${JSON.stringify(`${id}-${bold}`)}] = a;
      const pv = document.querySelector('.frame canvas');
      if (pv.width !== c.width || pv.height !== c.height) return { mismatch: true };
      const b = pv.getContext('2d').getImageData(0, 0, pv.width, pv.height).data;
      let sum = 0; for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      return { mean: sum / ((a.length / 4) * 3) };
    })()`);
    if (d.mismatch) sizeMismatch = true; else worstPreview = Math.max(worstPreview, d.mean);
  }
}
check('Vista previa = exportación (mismo tamaño y diferencia media < 4/255 en las 8 combinaciones)', !sizeMismatch && worstPreview < 4, `peor diferencia media: ${worstPreview.toFixed(2)}`);
const famDiffs = {};
for (const id of Object.keys(FAMILIES).slice(1)) famDiffs[id] = await pairDiff('inter-false', `${id}-false`);
check('Cada familia produce una exportación distinta de Inter (no hay fuente sustituta)', Object.values(famDiffs).every((v) => v > 0.2), JSON.stringify(famDiffs));
const boldDiffs = {};
for (const id of Object.keys(FAMILIES)) boldDiffs[id] = await pairDiff(`${id}-false`, `${id}-true`);
check('La negrita (700) cambia el resultado en las 4 familias', Object.values(boldDiffs).every((v) => v > 0.1), JSON.stringify(boldDiffs));
const loadedFaces = await ev(`[...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, '') + '|' + f.weight)`);
const expectedFaces = Object.values(FAMILIES).flatMap((fam) => ['400', '700'].map((w) => `${fam}|${w}`));
check('Las 8 caras locales (4 familias × 400/700) quedan cargadas en document.fonts', expectedFaces.every((x) => loadedFaces.includes(x)), `${loadedFaces.length} cargadas`);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Restablecer valores').click()`);

// ---------- Fase D: presets persistentes (IndexedDB real) ----------
console.log('\n== D. Presets persistentes ==');
const goTo = (label) => ev(`[...document.querySelectorAll('nav button')].find((b) => b.querySelector('.long')?.textContent.trim() === ${JSON.stringify(label)}).click()`);
const presetBtn = (name, label) => ev(`[...document.querySelectorAll('.list li')].find((li) => li.querySelector('h3').textContent.trim() === ${JSON.stringify(name)}).querySelectorAll('button')`
  + `.forEach((b) => { if (b.textContent.trim() === ${JSON.stringify(label)}) b.click(); }); true`);
const presetNames = () => ev(`[...document.querySelectorAll('.list li h3')].map((h) => h.textContent.trim())`);
const selectsAre = (id, bold) => `(() => { const s = [...document.querySelectorAll('.panel select')]; const c = [...document.querySelectorAll('.panel input[type=checkbox]')]; return s.length > 0 && s.every((x) => x.value === ${JSON.stringify(id)}) && c.every((x) => x.checked === ${bold}); })()`;
const PRESET = 'Preset verify';

await setAll('roboto', true);
await sleep(300);
await goTo('Presets');
check('Presets abre y muestra el preset de fábrica de solo lectura', await waitFor(`document.querySelector('.list li') !== null`, 5000) && (await presetNames())[0] === 'De fábrica');
const factoryButtons = await ev(`[...document.querySelectorAll('.list li')[0].querySelectorAll('button')].map((b) => b.textContent.trim())`);
check('El de fábrica no ofrece Editar, Eliminar ni Predeterminado', !factoryButtons.some((t) => ['Editar', 'Eliminar', 'Usar como predeterminado'].includes(t)), JSON.stringify(factoryButtons));
await ev(`(() => { const i = document.querySelector('.save input[type=text]'); i.value = ${JSON.stringify(PRESET)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await sleep(200);
await ev(`document.querySelector('.save button[type=submit]').click()`);
check('Guardar la configuración actual crea el preset', await waitFor(`[...document.querySelectorAll('.list li h3')].some((h) => h.textContent.trim() === ${JSON.stringify(PRESET)})`, 5000));
check('IndexedDB real: la base «photoguard-family» tiene las tablas presets, assets y meta', JSON.stringify(await ev(`new Promise((res, rej) => { const r = indexedDB.open('photoguard-family'); r.onsuccess = () => { const n = [...r.result.objectStoreNames].sort(); r.result.close(); res(n); }; r.onerror = rej; })`)) === JSON.stringify(['assets', 'meta', 'presets']));

await goTo('Proteger');
await waitFor(`document.querySelector('.protect')`, 3000);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Restablecer valores').click()`);
check('Restablecer vuelve a los valores de fábrica (patrón Inter, emblema Montserrat en negrita)', await waitFor(`(() => { const s = [...document.querySelectorAll('.panel select')]; const c = [...document.querySelectorAll('.panel input[type=checkbox]')]; return s[0]?.value === 'inter' && s[1]?.value === 'montserrat' && c[0]?.checked === false && c[1]?.checked === true; })()`, 3000));
await goTo('Presets');
await waitFor(`document.querySelector('.list li')`, 3000);
await presetBtn(PRESET, 'Aplicar');
check('Aplicar muestra el aviso y ofrece ir a Proteger', await waitFor(`document.querySelector('.banner[role=status]')?.textContent.includes('aplicado')`, 5000));
await goTo('Proteger');
check('Aplicar actualizó el editor: Roboto en negrita (fontId y bold)', await waitFor(selectsAre('roboto', true), 5000));
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Restablecer valores').click()`);

await goTo('Presets');
await waitFor(`document.querySelector('.list li')`, 3000);
await presetBtn(PRESET, 'Usar como predeterminado');
check('Elegir predeterminado muestra la insignia', await waitFor(`[...document.querySelectorAll('.list li')].some((li) => li.querySelector('h3').textContent.trim() === ${JSON.stringify(PRESET)} && li.textContent.includes('Predeterminado'))`, 5000));

await reload();
await waitFor(`document.querySelector('.home')`, 5000);
await goTo('Presets');
check('Tras recargar, el preset sigue guardado', await waitFor(`[...document.querySelectorAll('.list li h3')].some((h) => h.textContent.trim() === ${JSON.stringify(PRESET)})`, 5000));
await goTo('Proteger');
check('Tras recargar, el predeterminado elegido se aplica solo al abrir la app', await waitFor(selectsAre('roboto', true), 5000));
await goTo('Presets');
await waitFor(`document.querySelector('.list li')`, 3000);
await presetBtn(PRESET, 'Duplicar');
check('Duplicar crea una copia independiente', await waitFor(`[...document.querySelectorAll('.list li h3')].some((h) => h.textContent.trim() === ${JSON.stringify(PRESET + ' (copia)')})`, 5000));
await presetBtn(PRESET + ' (copia)', 'Eliminar');
check('Eliminar pide confirmación', await waitFor(`document.querySelector('[role=alertdialog]') !== null`, 3000));
await ev(`document.querySelector('[role=alertdialog] .btn.danger').click()`);
check('Confirmar elimina la copia (queda el original)', await waitFor(`![...document.querySelectorAll('.list li h3')].some((h) => h.textContent.trim().endsWith('(copia)'))`, 5000) && (await presetNames()).includes(PRESET));
await goTo('Inicio');
check('Tras usar Presets, el editor sigue operativo (importar foto y vista previa)', await importPhoto());

// ---------- Fase E: .jfif y validación por firma binaria ----------
console.log('\n== E. Importación .jfif y validación binaria ==');
await ev(`window.__b64 = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
  window.__blobs = []; const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__blobs.push(b); return o(b); };
  window.__names = []; const oc = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { window.__names.push(this.download); return oc.call(this); };
  true`);
const pickFile = (name, type, b64) => ev(`(async () => {
  const u8 = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer(); dt.items.add(new File([u8], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} }));
  const input = document.querySelector('input[type=file]'); input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true })); return true;
})()`);
const fileLabel = `document.querySelector('.file strong')?.textContent`;
const canvasB64 = (mime) => ev(`(async () => { const c = document.createElement('canvas'); c.width = 64; c.height = 48; const g = c.getContext('2d'); g.fillStyle = '#39c'; g.fillRect(0, 0, 64, 48); const b = await new Promise((r) => c.toBlob(r, ${JSON.stringify(mime)}, 0.9)); return window.__b64(b); })()`);

const pickers = await ev(`[...document.querySelectorAll('input[type=file]')].map((i) => ({ accept: i.accept, capture: i.getAttribute('capture') }))`);
check(
  'Selectores independientes: galería (solo MIME, sin capture), cámara (capture) y archivos (.jfif)',
  pickers.length === 3 &&
    pickers[0].accept === 'image/jpeg,image/png,image/webp' && pickers[0].capture === null &&
    pickers[1].accept === 'image/*' && pickers[1].capture === 'environment' &&
    pickers[2].accept.includes('.jfif') && pickers[2].capture === null,
  JSON.stringify(pickers)
);

// JFIF real (JPEG con EXIF y orientación 6) con MIME vacío, como lo entrega Windows a veces.
await pickFile('IMG_exif.jfif', '', Buffer.from(withExif).toString('base64'));
check('JFIF con MIME vacío se importa y aplica la orientación (600 × 800)', await waitFor(`${fileLabel} === 'IMG_exif.jfif' && document.querySelector('.file span')?.textContent.includes('600 × 800')`, 10000));
const outJfif = await exportNow();
const postJfif = inspectJpeg(outJfif.bytes);
const jfifName = await ev('window.__names.at(-1)');
check('JFIF exportado: nombre pg-AAMMDD-xxx.jpg (nunca .jfif)', /^pg-\d{6}-[0-9a-z]{3}\.jpg$/.test(jfifName), String(jfifName));
check('JFIF exportado: JPEG válido sin APP1/EXIF ni marcador de GPS', outJfif.type === 'image/jpeg' && postJfif.valid && postJfif.app1.length === 0 && !containsAscii(outJfif.bytes, 'PG-GPS-TEST'), `${postJfif.app1.length} APP1`);

// Formatos que ya funcionaban (regresión)
const okJpg = await canvasB64('image/jpeg');
const okPng = await canvasB64('image/png');
const okWebp = await canvasB64('image/webp');
for (const [name, type, b64] of [['ok.jpg', 'image/jpeg', okJpg], ['ok.png', 'image/png', okPng], ['ok.webp', 'image/webp', okWebp], ['ok-sin-mime.jpg', '', okJpg]]) {
  await pickFile(name, type, b64);
  check(`Regresión: ${name} (MIME «${type}») sigue importándose`, await waitFor(`${fileLabel} === ${JSON.stringify(name)} && document.querySelector('.banner.error') === null`, 8000));
}

// Rechazos
await pickFile('falsa.jpg', 'image/jpeg', okPng);
check('PNG renombrado a .jpg se rechaza con un aviso claro', await waitFor(`document.querySelector('.banner.error')?.textContent.includes('su contenido es PNG')`, 5000));
check('…y la foto anterior sigue abierta', (await ev(fileLabel)) === 'ok-sin-mime.jpg');
await pickFile('texto.jfif', '', Buffer.from('hola mundo, esto no es una imagen').toString('base64'));
check('Texto renombrado a .jfif se rechaza', await waitFor(`document.querySelector('.banner.error')?.textContent.includes('no es una imagen JPG, PNG o WEBP')`, 5000));
await pickFile('chico.jfif', '', Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'));
check('Archivo de 4 bytes se rechaza sin romper la app', await waitFor(`document.querySelector('.banner.error')?.textContent.includes('demasiado pequeño')`, 5000) && (await ev(fileLabel)) === 'ok-sin-mime.jpg');
// ---------- Fase B: actualización ----------
console.log('\n== B. Actualización (nueva versión desplegada) ==');
await ev(`(async () => {
  localStorage.setItem('pg-verify', 'vive');
  await new Promise((res, rej) => { const r = indexedDB.open('pg-verify', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => { const t = r.result.transaction('s', 'readwrite'); t.objectStore('s').put('preset-de-prueba', 'k'); t.oncomplete = res; t.onerror = rej; }; r.onerror = rej; });
  await (await caches.open('photoguard-models-v1')).put('/modelo-falso.onnx', new Response('x'));
  return true;
})()`);
const scriptBefore = await ev(`document.querySelector('script[type=module]').src`);

const cssPath = join(ROOT, 'src', 'styles', 'global.css');
const cssOriginal = readFileSync(cssPath, 'utf8');
writeFileSync(cssPath, cssOriginal + '\nbody{--verify-update:1}\n');
try {
  execSync('npm run build', { cwd: ROOT, stdio: 'ignore' });
} finally {
  writeFileSync(cssPath, cssOriginal);
}
await ev(`navigator.serviceWorker.getRegistration().then(r => r.update())`);
check('Aviso «Hay una nueva versión» aparece', await waitFor(`document.querySelector('.toast h3')?.textContent.includes('nueva versión')`, 20000));
check('Mientras tanto la versión actual sigue funcionando (editor abierto)', (await ev(`document.querySelector('.frame canvas') !== null`)) === true);

await ev(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.includes('Más tarde')).click()`);
check('«Más tarde» pospone el aviso y deja un acceso en el encabezado', await waitFor(`!document.querySelector('.toast') && document.querySelector('.chip.update')`, 3000));
await ev(`document.querySelector('.chip.update').click()`);
await waitFor(`document.querySelector('.toast')`, 3000);
await ev(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.trim() === 'Actualizar').click()`);
check('Con una foto abierta pide confirmación antes de recargar', await waitFor(`document.querySelector('.toast p')?.textContent.includes('se cerrará la foto')`, 3000));
await ev(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.includes('Cancelar')).click()`);
check('Cancelar no recarga (la foto sigue abierta)', await waitFor(`!document.querySelector('.toast')`, 3000) && (await ev(`document.querySelector('.frame canvas') !== null`)));
await ev(`document.querySelector('.chip.update').click()`);
await waitFor(`document.querySelector('.toast')`, 3000);
await ev(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.trim() === 'Actualizar').click()`);
const loaded = once('Page.loadEventFired');
await ev(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.includes('Sí, actualizar')).click()`);
await loaded;
await sleep(1500);
const scriptAfter = await ev(`document.querySelector('script[type=module]').src`);
check('Tras aceptar, la app se recarga con la versión nueva', scriptBefore !== scriptAfter, `${scriptBefore.split('/').pop()} → ${scriptAfter.split('/').pop()}`);
check('La página queda controlada por el SW nuevo y sin aviso pendiente', (await waitFor('navigator.serviceWorker.controller !== null')) && (await ev(`document.querySelector('.toast')`)) === null);
const survived = await ev(`(async () => ({
  ls: localStorage.getItem('pg-verify'),
  idb: await new Promise((res, rej) => { const r = indexedDB.open('pg-verify', 1); r.onsuccess = () => { const q = r.result.transaction('s').objectStore('s').get('k'); q.onsuccess = () => res(q.result); q.onerror = rej; }; r.onerror = rej; }),
  model: !!(await (await caches.open('photoguard-models-v1')).match('/modelo-falso.onnx'))
}))()`);
check('IndexedDB, localStorage y caché de modelos sobreviven a la actualización', survived.ls === 'vive' && survived.idb === 'preset-de-prueba' && survived.model === true, JSON.stringify(survived));
await goTo('Presets');
check('Los presets guardados (IndexedDB de la app) sobreviven a la actualización', await waitFor(`[...document.querySelectorAll('.list li h3')].some((h) => h.textContent.trim() === ${JSON.stringify(PRESET)})`, 5000));

// ---------- Fase F: presets desde Proteger ----------
console.log('\n== F. Presets desde Proteger ==');
const PRESET_F = 'Desde Proteger';
const clickButton = (label) => ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
// Estado de los checkboxes de modo, en el orden de la pantalla: Patrón, Emblema.
const modeNow = `[...document.querySelectorAll('.modes input')].map((i) => i.checked).join()`;
const modeClick = (label) => ev(`[...document.querySelectorAll('.modes label')].find((l) => l.textContent.trim() === ${JSON.stringify(label)}).click()`);
await goTo('Proteger');
await ev(`(async () => {
  const c = document.createElement('canvas'); c.width = 800; c.height = 600;
  const g = c.getContext('2d'); g.fillStyle = '#2a6'; g.fillRect(0, 0, 800, 600);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  const input = document.querySelector('input[type=file]');
  const dt = new DataTransfer(); dt.items.add(new File([blob], 'prueba.jpg', { type: 'image/jpeg' }));
  input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
check('Fase F: foto abierta en Proteger', await waitFor(`document.querySelector('.frame canvas') && document.querySelector('.file strong')?.textContent === 'prueba.jpg'`, 8000));
check('Proteger muestra el selector de presets, Aplicar y Guardar como preset', await waitFor(`document.querySelector('.presetbar select') !== null && [...document.querySelectorAll('.presetbar button')].some((b) => b.textContent.trim() === 'Aplicar') && [...document.querySelectorAll('.presetbar button')].some((b) => b.textContent.trim() === 'Guardar como preset')`, 5000));
check('Modos: dos checkboxes (Patrón y Emblema), sin opción Híbrido', (await ev(`[...document.querySelectorAll('.modes label')].map((l) => l.textContent.trim()).join()`)) === 'Patrón,Emblema');
check('Modos: por defecto Patrón y Emblema marcados (híbrido)', (await ev(modeNow)) === 'true,true');
const patternText = `document.querySelector('.panel input[type=text]').value`;
await ev(`(() => { const i = document.querySelector('.panel input[type=text]'); i.value = 'Texto previo'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await modeClick('Patrón');
check('Modos: desmarcar Patrón deja solo Emblema', (await ev(modeNow)) === 'false,true');
await modeClick('Patrón');
check('Modos: reactivar Patrón vuelve a la combinación y conserva su configuración', (await ev(modeNow)) === 'true,true' && (await ev(patternText)) === 'Texto previo');
await modeClick('Emblema');
check('Modos: desmarcar Emblema deja solo Patrón', (await ev(modeNow)) === 'true,false');
await modeClick('Patrón');
check('Modos: ambos desmarcados muestran la validación', (await ev(modeNow)) === 'false,false' && (await waitFor(`document.querySelector('.modes + .hint[role=alert]')?.textContent.includes('Activa Patrón o Emblema')`, 2000)));
check('Modos: sin ninguna capa no se puede exportar ni guardar preset', await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Exportar').disabled && [...document.querySelectorAll('.presetbar button')].find((b) => b.textContent.trim() === 'Guardar como preset').disabled`));
await ev(`window.__blobs = []; const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__blobs.push(b); return o(b); }; true`);
await ev(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Exportar').click()`);
await new Promise((r) => setTimeout(r, 400));
check('Modos: sin ninguna capa no se genera archivo', (await ev('window.__blobs.length')) === 0);
await modeClick('Emblema');
check('Modos: reactivar un componente quita la validación', (await ev(modeNow)) === 'false,true' && (await ev(`document.querySelector('.modes + .hint')`)) === null);
await modeClick('Patrón');
await modeClick('Patrón');
check('Modos: Patrón + Emblema → solo Emblema para el preset de prueba', (await ev(modeNow)) === 'false,true');
await clickButton('Guardar como preset');
await waitFor(`document.querySelector('.saveform input[type=text]')`, 3000);
await ev(`(() => { const i = document.querySelector('.saveform input[type=text]'); i.value = ${JSON.stringify(PRESET_F)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await ev(`document.querySelector('.saveform button[type=submit]').click()`);
check('Guardar como preset desde Proteger lo añade al selector', await waitFor(`[...document.querySelectorAll('.presetbar option')].some((o) => o.textContent.includes(${JSON.stringify(PRESET_F)}))`, 5000));
const stored = await ev(`(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('photoguard-family'); r.onsuccess = () => res(r.result); r.onerror = rej; });
  const all = await new Promise((res, rej) => { const q = db.transaction('presets').objectStore('presets').getAll(); q.onsuccess = () => res(q.result); q.onerror = rej; });
  const rec = all.find((x) => x.name === ${JSON.stringify(PRESET_F)});
  return rec ? { mode: rec.config.mode, keys: Object.keys(rec), size: JSON.stringify(rec).length } : null;
})()`);
check('El preset guardado contiene solo configuración (sin fotografía)', stored && stored.mode === 'emblem' && !stored.keys.some((k) => /photo|image|blob|bitmap|file/i.test(k)) && stored.size < 4000, JSON.stringify(stored));
await reload();
await waitFor(`document.querySelector('.home')`, 5000);
await goTo('Proteger');
await waitFor(`document.querySelector('.presetbar select')`, 5000);
check('Tras recargar el preset sigue en el selector', await waitFor(`[...document.querySelectorAll('.presetbar option')].some((o) => o.textContent.includes(${JSON.stringify(PRESET_F)}))`, 5000));
check('Tras recargar el modo vuelve al de fábrica (ambos componentes)', (await ev(modeNow)) === 'true,true');
await ev(`(() => { const s = document.querySelector('.presetbar select'); const o = [...s.options].find((x) => x.textContent.includes(${JSON.stringify(PRESET_F)})); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
await sleep(200);
await clickButton('Aplicar');
check('Aplicar desde Proteger restaura la configuración guardada (solo Emblema)', await waitFor(`(${modeNow}) === 'false,true'`, 5000));
check('Aplicar muestra confirmación', await waitFor(`document.querySelector('.presetbar .msg')?.textContent.includes('aplicado')`, 3000));
// ---------- Fase G: procesamiento por lotes ----------
console.log('\n== G. Procesamiento por lotes ==');
await goTo('Por lotes');
check('Por lotes: la pantalla está accesible desde la navegación', await waitFor(`document.querySelector('.batch h2')?.textContent.trim() === 'Por lotes'`, 5000));
const batchBtn = (label) => `[...document.querySelectorAll('.batch button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)}))`;
check('Por lotes: sin fotos no se puede procesar', await ev(`${batchBtn('Procesar')}.disabled`));
const batchInputs = await ev(`[...document.querySelectorAll('.batch ~ input, input[type=file][multiple]')].map((i) => ({ accept: i.accept, multiple: i.multiple, capture: i.getAttribute('capture') }))`);
check('Por lotes: selectores múltiples de galería (solo MIME) y archivos, sin capture', batchInputs.length === 2 && batchInputs[0].accept === 'image/jpeg,image/png,image/webp' && batchInputs[0].capture === null && batchInputs[1].accept.includes('.jfif'), JSON.stringify(batchInputs));
await ev(`(async () => {
  const make = async (w, h, color, name, mtime) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, w, h);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    return new File([blob], name, { type: 'image/jpeg', lastModified: mtime });
  };
  const dt = new DataTransfer();
  dt.items.add(await make(800, 600, '#2a6', 'uno.jpg', 1));
  dt.items.add(await make(640, 480, '#26a', 'dos.jpg', 2));
  dt.items.add(await make(600, 800, '#a62', 'tres.jpg', 3));
  dt.items.add(new File([new Uint8Array([1, 2, 3, 4])], 'roto.jpg', { type: 'image/jpeg', lastModified: 4 }));
  const input = document.querySelectorAll('input[type=file][multiple]')[0];
  input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
check('Por lotes: muestra cantidad y tamaño total seleccionado', await waitFor(`/3 fotos.*en total/.test(document.querySelector('.batch .summary')?.textContent ?? '')`, 8000));
check('Por lotes: valida antes de procesar y explica por qué se rechazó «roto.jpg»', await ev(`document.querySelector('.batch .rejected')?.textContent.includes('roto.jpg') ?? false`));
await ev(`document.querySelector('.batch li .x').click()`);
check('Por lotes: se puede quitar una foto antes de iniciar', await waitFor(`/2 fotos/.test(document.querySelector('.batch .summary')?.textContent ?? '')`, 3000));
await ev(`(async () => {
  const dt = new DataTransfer();
  const c = document.createElement('canvas'); c.width = 800; c.height = 600; c.getContext('2d').fillRect(0, 0, 800, 600);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  dt.items.add(new File([blob], 'cuatro.jpg', { type: 'image/jpeg', lastModified: 5 }));
  const input = document.querySelectorAll('input[type=file][multiple]')[0];
  input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
check('Por lotes: vuelve a haber 3 fotos tras añadir otras', await waitFor(`/3 fotos/.test(document.querySelector('.batch .summary')?.textContent ?? '')`, 5000));
check('Por lotes: ofrece la configuración actual de Proteger y los presets', await ev(`[...document.querySelectorAll('.batch select option')].map((o) => o.textContent.trim()).join('|')`).then((t) => t.startsWith('La configuración actual de Proteger|Preset:')), '');
await ev(`window.__gblobs = []; const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__gblobs.push(b); return o(b); }; true`);
await ev(`${batchBtn('Procesar 3')}.click()`);
check('Por lotes: muestra el progreso general mientras procesa o al terminar', await waitFor(`document.querySelector('.batch [role=progressbar]') !== null`, 8000));
check('Por lotes: las 3 fotos terminan correctamente', await waitFor(`document.querySelectorAll('.batch .status li.done').length === 3`, 60000));
check('Por lotes: el lote termina y ofrece «Nuevo lote»', await ev(`${batchBtn('Nuevo lote')} !== undefined`));
check('Por lotes: cada foto tiene su botón Descargar', await ev(`document.querySelectorAll('.batch .status li.done .btn').length >= 3`));
check('Por lotes: en escritorio no aparece el botón de compartir', await ev(`!${batchBtn('Compartir')} && !${batchBtn('Compartir o guardar')}`));
await ev(`${batchBtn('Descargar todo')}.click()`);
check('Por lotes: «Descargar todo (ZIP)» genera un ZIP', await waitFor(`window.__gblobs.some((b) => b.type === 'application/zip')`, 15000));
const zipNames = await ev(`(async () => {
  const blob = window.__gblobs.find((b) => b.type === 'application/zip');
  const bytes = new Uint8Array(await blob.arrayBuffer()); const dv = new DataView(bytes.buffer);
  let e = bytes.length - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  const total = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true); const names = []; const methods = [];
  for (let i = 0; i < total; i++) { const n = dv.getUint16(p + 28, true), x = dv.getUint16(p + 30, true), c = dv.getUint16(p + 32, true); methods.push(dv.getUint16(p + 10, true)); names.push(new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + n))); p += 46 + n + x + c; }
  return { names, methods };
})()`);
check('Por lotes: el ZIP contiene 3 fotos con nombres únicos pg-AAMMDD-001.jpg… y sin compresión', zipNames.names.length === 3 && zipNames.names.every((n, i) => new RegExp('^pg-\\d{6}-00' + (i + 1) + '\\.jpg$').test(n)) && zipNames.methods.every((m) => m === 0), JSON.stringify(zipNames));
await ev(`document.querySelector('.batch .status li.done .btn').click()`);
check('Por lotes: la descarga individual entrega un JPEG', await waitFor(`window.__gblobs.some((b) => b.type === 'image/jpeg')`, 5000));
await ev(`${batchBtn('Nuevo lote')}.click()`);
check('Por lotes: «Nuevo lote» vuelve a la selección', await waitFor(`document.querySelector('.batch .drop') !== null && document.querySelector('.batch [role=progressbar]') === null`, 5000));
await goTo('Proteger');
check('Por lotes: no abrió ninguna foto en Proteger (el flujo individual queda aparte)', await waitFor(`document.querySelector('.protect .file span')?.textContent.trim() === 'Sin fotografía' && document.querySelector('.protect .file strong') === null`, 5000));
// ---------- Fase H: videos ----------
console.log('\n== H. Videos ==');
await goTo('Videos');
check('Videos: la pantalla está accesible desde la navegación', await waitFor(`document.querySelector('.videos h2')?.textContent.trim() === 'Videos'`, 5000));
const vAccept = await ev(`document.querySelector('input[type=file]').accept`);
check('Videos: el selector admite MP4, MOV, M4V y WEBM', ['.mp4', '.mov', '.m4v', '.webm'].every((e) => vAccept.includes(e)), vAccept);
const vBtn = (label) => `[...document.querySelectorAll('.videos button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)}))`;
const setVideoFile = (expr) => ev(`(async () => { const file = ${expr}; const dt = new DataTransfer(); dt.items.add(file); const input = document.querySelector('input[type=file]'); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

await setVideoFile(`new File([new Uint8Array(20)], 'foto.jpg', { type: 'image/jpeg' })`);
check('Videos: rechaza un formato no compatible con un mensaje claro', await waitFor(`document.querySelector('.videos .banner.error')?.textContent.includes('Formato no compatible')`, 5000));

// Un video REAL grabado con MediaRecorder en el propio navegador (WebM sin índice de duración).
await ev(`window.__makeVideo = async () => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 240; const g = c.getContext('2d');
  const stream = c.captureStream(15);
  const mime = ['video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime });
  const chunks = []; rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise((r) => (rec.onstop = r));
  rec.start(100);
  let n = 0; const t = setInterval(() => { g.fillStyle = 'hsl(' + (220 + (n++ % 10)) + ',70%,35%)'; g.fillRect(0, 0, 320, 240); }, 50);
  await new Promise((r) => setTimeout(r, 1600)); clearInterval(t); rec.stop(); await done;
  stream.getTracks().forEach((x) => x.stop());
  return new File([new Blob(chunks, { type: 'video/webm' })], 'prueba.webm', { type: 'video/webm', lastModified: 7 });
}; true`);
await setVideoFile(`await window.__makeVideo()`);
check('Videos: acepta un video real, lee su tamaño y duración', await waitFor(`/320×240/.test(document.querySelector('.videos .fileinfo')?.textContent ?? '')`, 20000), await ev(`document.querySelector('.videos .fileinfo')?.textContent ?? document.querySelector('.videos .banner')?.textContent ?? ''`));
check('Videos: muestra la vista previa con la marca de agua superpuesta', await waitFor(`document.querySelector('.videos .stage video') !== null && document.querySelector('.videos .stage canvas.overlay') !== null`, 5000));
const expectedContainer = await ev(`['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'].some((m) => MediaRecorder.isTypeSupported(m)) ? 'MP4' : 'WebM'`);
check(`Videos: anuncia el formato REAL que este navegador puede crear (${expectedContainer})`, await ev(`document.querySelector('.videos')?.textContent.includes('Se guardará como ${expectedContainer}')`));
check('Videos: avisa del audio antes de procesar', await ev(`/audio/i.test([...document.querySelectorAll('.videos .note')].map((n) => n.textContent).join(' '))`));
check('Videos: la configuración de video es propia (hay controles de Patrón y Emblema)', await ev(`document.querySelectorAll('.videos .modes input').length === 2 && document.querySelector('.videos .panel') !== null`));

await ev(`window.__vblobs = []; const orig = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__vblobs.push(b); return orig(b); }; true`);
await ev(`${vBtn('Procesar video')}.click()`);
check('Videos: muestra el progreso mientras procesa', await waitFor(`document.querySelector('.videos [role=progressbar]') !== null`, 8000));
check('Videos: termina y muestra el video resultante', await waitFor(`document.querySelector('.videos video.result') !== null`, 90000), await ev(`document.querySelector('.videos .banner')?.textContent ?? ''`));
const dlLabel = await ev(`[...document.querySelectorAll('.videos button')].map((b) => b.textContent.trim()).find((t) => t.startsWith('Descargar')) ?? ''`);
check(`Videos: el nombre del archivo identifica el resultado y su formato real (.${expectedContainer.toLowerCase()})`, new RegExp('^Descargar pg-video-\\d{6}-\\d{6}\\.' + expectedContainer.toLowerCase() + '$').test(dlLabel), dlLabel);
const vOut = await ev(`(async () => {
  // El último blob de video es el RESULTADO (antes se registró la URL del original durante el proceso).
  const blob = window.__vblobs.filter((b) => b.type.startsWith('video/')).at(-1);
  if (!blob) return { error: 'sin blob de video' };
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.src = url;
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('el resultado no se puede reproducir')); });
  await v.play();
  await new Promise((r) => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(() => r()) : setTimeout(r, 400)));
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  const g = c.getContext('2d'); g.drawImage(v, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data; let light = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] > 60) light++;
  const out = { type: blob.type, size: blob.size, w: v.videoWidth, h: v.videoHeight, lightFraction: light / (d.length / 4) };
  v.pause(); v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url);
  return out;
})()`);
check('Videos: el archivo resultante es un video reproducible del mismo tamaño', !vOut.error && vOut.w === 320 && vOut.h === 240 && vOut.size > 2000 && vOut.type.startsWith('video/' + expectedContainer.toLowerCase()), JSON.stringify(vOut));
check('Videos: la marca de agua está GRABADA en el archivo exportado (no solo en la vista previa)', vOut.lightFraction > 0.01, `píxeles con marca: ${(vOut.lightFraction * 100).toFixed(1)} %`);

await ev(`${vBtn('Procesar de nuevo')}.click()`);
await waitFor(`document.querySelector('.videos [role=progressbar]') !== null`, 8000);
await ev(`${vBtn('Cancelar')}.click()`);
check('Videos: se puede cancelar y no queda resultado', await waitFor(`document.querySelector('.videos .banner')?.textContent.includes('Se canceló') && document.querySelector('.videos video.result') === null`, 10000));
check('Videos: tras cancelar se puede procesar otra vez', await waitFor(`${vBtn('Procesar video')} !== undefined && !${vBtn('Procesar video')}.disabled`, 5000));
await ev(`${vBtn('Quitar')}.click()`);
check('Videos: «Quitar» vuelve a la selección', await waitFor(`document.querySelector('.videos .fileinfo') === null`, 3000));
// ---------- Resumen ----------
const real = consoleErrors.filter((e) => !/Failed to load resource.*(404|offline)|ERR_INTERNET_DISCONNECTED/i.test(e));
console.log('\n== Errores de consola ==');
check('Sin errores de consola/excepciones inesperadas', real.length === 0, real.slice(0, 4).join(' | '));
console.log(failures ? `\n✗ ${failures} comprobación(es) fallida(s)` : '\n✓ Todo en orden');
try { execSync('npm run build', { cwd: ROOT, stdio: 'ignore' }); } catch {}
process.exit(failures ? 1 : 0);
