'use strict';
/* ============================================================
   ModMatrix, ядро лаунчера: загрузка версий Minecraft, загрузчиков
   (Fabric / Quilt / Forge / NeoForge), Java, ассетов, запуск игры
   и установка модов из Modrinth в выбранную установку.
   Без зависимостей от Electron, только Node (adm-zip подгружается лениво).
   ============================================================ */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { AsyncLocalStorage } = require('async_hooks');
const { netFetch } = require('./netfetch');

const UA = 'ModMatrix-Launcher/1.0 (+https://modmatrix.app)';
const OS = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const CP_SEP = OS === 'windows' ? ';' : ':';

const URLS = {
  manifest: 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
  javaAll: 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json',
  assets: 'https://resources.download.minecraft.net/',
  libs: 'https://libraries.minecraft.net/',
  modrinth: 'https://api.modrinth.com/v2'
};

/* ---------- отмена долгих задач (скачивание версии, установка сборки) ----------
   Задача запускается через startJob(); всё, что она скачивает и запускает, помнит свою задачу
   (AsyncLocalStorage), поэтому отмена не трогает параллельную установку модов. */
const CANCELLED = 'Скачивание отменено';
const jobs = new AsyncLocalStorage();
const activeJobs = new Map();   // ключ задачи -> задача: сборка/создание ('create') и установка модов ('mod') отменяются независимо
function startJob(fn, key = 'create') {
  const job = { cancelled: false, ctrls: new Set(), procs: new Set() };
  activeJobs.set(key, job);
  return jobs.run(job, async () => { try { return await fn(); } finally { if (activeJobs.get(key) === job) activeJobs.delete(key); } });
}
function cancelJob(key = 'create') {
  const j = activeJobs.get(key);
  if (!j || j.cancelled) return false;
  j.cancelled = true;
  for (const c of j.ctrls) { try { c.abort(new Error(CANCELLED)); } catch { /* уже остановлено */ } }
  for (const p of j.procs) { try { p.kill(); } catch { /* уже завершён */ } }
  return true;
}
function checkCancel() { const j = jobs.getStore(); if (j && j.cancelled) throw new Error(CANCELLED); }

let ROOT = null;
const DIRS = {};
function init(root) {
  ROOT = root;
  for (const d of ['versions', 'libraries', 'assets', 'runtime', 'instances']) {
    DIRS[d] = path.join(root, d);
    fs.mkdirSync(DIRS[d], { recursive: true });
  }
  DIRS.root = root;
  // временные папки (установщики загрузчиков, скачанные сборки) создаются только на время работы;
  // всё, что осталось от прерванной или старой установки, убираем
  DIRS.installers = path.join(root, 'installers');
  DIRS.packs = path.join(root, 'packs');
  DIRS.parts = path.join(root, 'parts');   // недокачанные файлы экземпляров (моды, ресурспаки, шейдеры): в самих папках экземпляра .part не лежат
  for (const d of [DIRS.installers, DIRS.packs, DIRS.parts]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* занято, уберём в следующий раз */ } }
  purgeTempInstances();
  sweepAllInstanceParts();
}
/* Файл внутри папки экземпляров? Для таких загрузок временный .part кладём не рядом, а в DIRS.parts */
function inInstances(file) {
  if (!DIRS.instances) return false;
  const rel = path.relative(DIRS.instances, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function partPath(dest) {
  if (!inInstances(dest)) return dest + '.part';
  return path.join(DIRS.parts, crypto.createHash('sha1').update(path.resolve(dest)).digest('hex') + '.part');
}
/* Убрать «*.part» из папки (остатки старых версий лаунчера или аварийного закрытия). Папки экземпляра больше ничего временного не держат. */
function sweepParts(dir) {
  let names = []; try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) if (/\.(part|reuse)$/i.test(n)) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* занят, уберём в следующий раз */ } }
}
function sweepInstanceParts(id) { for (const sub of ['mods', 'resourcepacks', 'shaderpacks', 'datapacks']) sweepParts(path.join(instDir(id), sub)); }
function sweepAllInstanceParts() {
  try { for (const d of fs.readdirSync(DIRS.instances, { withFileTypes: true })) if (d.isDirectory()) sweepInstanceParts(d.name); } catch { /* не страшно */ }
}
/* временные экземпляры (их создаёт «Скачать всё → ZIP») живут только на время сборки архива; если лаунчер закрыли посреди работы, убираем остатки */
function purgeTempInstances() {
  try {
    const all = loadInstances();
    const tmp = all.filter(i => i.tmp);
    if (tmp.length) saveInstances(all.filter(i => !i.tmp));
    for (const i of tmp) { try { fs.rmSync(instDir(i.id), { recursive: true, force: true }); } catch { /* занято */ } }
    for (const n of fs.readdirSync(DIRS.instances)) if (n.startsWith('.dlall-')) { try { fs.rmSync(path.join(DIRS.instances, n), { recursive: true, force: true }); } catch { /* занято */ } }
  } catch { /* первого запуска ещё нет файлов */ }
}

/* ---------- вывод процессов: UTF-8, а если не получается, кодовая страница Windows ---------- */
const FALLBACK_ENC = OS === 'windows' ? 'windows-1251' : 'latin1';
function decodeBytes(buf, enc = FALLBACK_ENC) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* не UTF-8 */ }
  try { return new TextDecoder(enc).decode(buf); } catch { return Buffer.from(buf).toString('latin1'); }
}
function lineFeeder(onLine, enc) {
  let pending = Buffer.alloc(0);
  const emit = b => { const t = decodeBytes(b, enc).replace(/\r$/, ''); if (t) onLine(t); };
  return {
    push(chunk) {
      pending = Buffer.concat([pending, chunk]);
      let i;
      while ((i = pending.indexOf(10)) >= 0) { emit(pending.subarray(0, i)); pending = pending.subarray(i + 1); }
    },
    flush() { if (pending.length) emit(pending); pending = Buffer.alloc(0); }
  };
}

/* ---------- сеть и файлы ---------- */
async function fetchJson(url, opts = {}) {
  const r = await netFetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, ...opts });
  if (!r.ok) throw new Error(`${r.status} при запросе ${url}`);
  return r.json();
}

async function fetchText(url) {
  const r = await netFetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`${r.status} при запросе ${url}`);
  return r.text();
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

/* файл уже лежит на месте и подходит (по контрольной сумме или, если её нет, по размеру) */
async function isCached(dest, { sha1, size } = {}) {
  let st; try { st = await fsp.stat(dest); } catch { return false; }
  if (sha1) return (await sha1File(dest)) === sha1;
  return !!size && st.size === size;
}

/* ---------- переиспользование одинаковых файлов по SHA-1 ----------
   Один и тот же файл (например, библиотека или файл Java) часто нужен нескольким версиям или рантаймам под разными путями.
   Индекс «контрольная сумма → где такой файл уже лежит» хранится в sha1-index.json. Перед скачиванием лаунчер смотрит в него
   и, если нужный файл уже есть на диске, создаёт ссылку (или копию), а не качает заново. */
let sha1Index = null, sha1Dirty = false, sha1Timer = null;
function sha1IndexFile() { return path.join(DIRS.root, 'sha1-index.json'); }
function loadSha1Index() {
  if (sha1Index) return sha1Index;
  sha1Index = { files: new Map(), seeded: new Set() };
  try {
    const j = JSON.parse(fs.readFileSync(sha1IndexFile(), 'utf8'));
    for (const [h, rel] of Object.entries(j.files || {})) sha1Index.files.set(h, rel);
    for (const d of j.seeded || []) sha1Index.seeded.add(d);
  } catch { /* индекса ещё нет */ }
  return sha1Index;
}
function saveSha1IndexSoon() {
  sha1Dirty = true;
  if (sha1Timer) return;
  sha1Timer = setTimeout(flushSha1Index, 2000);
  if (sha1Timer.unref) sha1Timer.unref();
}
function flushSha1Index() {
  clearTimeout(sha1Timer); sha1Timer = null;
  if (!sha1Dirty || !sha1Index) return;
  sha1Dirty = false;
  try {
    const out = { files: Object.fromEntries(sha1Index.files), seeded: [...sha1Index.seeded] };
    const tmp = sha1IndexFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, sha1IndexFile());
  } catch { /* индекс только ускоряет работу: не получилось сохранить, соберём заново */ }
}
function rememberSha1(sha1, file) {
  if (!sha1 || !DIRS.root) return;
  const rel = path.relative(DIRS.root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.endsWith('.part')) return;
  const idx = loadSha1Index();
  if (idx.files.get(sha1) === rel) return;
  // если прежний файл ещё цел, оставляем его: ссылка на него надёжнее нового пути
  const old = idx.files.get(sha1);
  if (old && fs.existsSync(path.join(DIRS.root, old))) return;
  idx.files.set(sha1, rel);
  saveSha1IndexSoon();
}
/* Положить в dest файл с такой же суммой, если он уже есть где-то в папке лаунчера. true, если получилось. */
async function reuseLocal(dest, sha1) {
  if (!sha1 || !DIRS.root) return false;
  const rel = loadSha1Index().files.get(sha1);
  if (!rel) return false;
  const src = path.join(DIRS.root, rel);
  if (path.resolve(src) === path.resolve(dest)) return false;
  try {
    if ((await sha1File(src)) !== sha1) { sha1Index.files.delete(sha1); saveSha1IndexSoon(); return false; }   // файл изменили или удалили
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = dest + '.reuse';
    await fsp.rm(tmp, { force: true });
    try { await fsp.link(src, tmp); } catch { await fsp.copyFile(src, tmp); }   // жёсткая ссылка не поддерживается (другой диск, FAT): копируем
    await fsp.rename(tmp, dest);
    return true;
  } catch { return false; }
}
/* Один раз проиндексировать уже скачанные файлы в папке (например, другой рантайм Java), чтобы их можно было переиспользовать */
async function seedSha1Dir(dir) {
  const idx = loadSha1Index();
  const key = path.relative(DIRS.root, dir);
  if (idx.seeded.has(key)) return;
  const files = [];
  (function walk(d) {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && !/\.(part|reuse|ok)$/.test(e.name)) files.push(f);
    }
  })(dir);
  const known = new Set([...idx.files.values()].map(r => path.join(DIRS.root, r)));
  await pool(files.filter(f => !known.has(f)), 8, async f => {
    try { rememberSha1(await sha1File(f), f); } catch { /* файл исчез */ }
  });
  // папку помечаем проиндексированной только если рантайм скачан целиком, иначе проверим её в следующий раз
  if (fs.existsSync(path.join(dir, '.ok'))) { idx.seeded.add(key); saveSha1IndexSoon(); }
}

/* Скачивание с докачкой (Range) и сторожем: если 30 секунд нет данных, обрыв и повтор с того же места.
   Возвращает 'cached', если файл уже был, иначе 'downloaded'. */
async function download(url, dest, o = {}) {
  checkCancel();
  if (!url) return 'skipped';
  if (fs.existsSync(dest)) {
    if (o.skipIfExists) return 'cached';
    if (await isCached(dest, o)) { rememberSha1(o.sha1, dest); return 'cached'; }
  }
  // такой же файл уже скачан для другой версии или Java: берём его, а не качаем заново
  if (o.sha1 && await reuseLocal(dest, o.sha1)) return 'reused';
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = partPath(dest);
  const dropOnCancel = o.dropPartOnCancel || inInstances(dest);
  await fsp.mkdir(path.dirname(tmp), { recursive: true });
  const job = jobs.getStore();
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    let timer, ctrl;
    try {
      let start = 0;
      try { start = (await fsp.stat(tmp)).size; } catch { /* начинаем с нуля */ }
      ctrl = new AbortController();
      if (job) job.ctrls.add(ctrl);
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(new Error('Загрузка зависла: 30 секунд нет данных')), 30000); };
      arm();
      const headers = { 'User-Agent': UA };
      if (start > 0) headers.Range = `bytes=${start}-`;
      const r = await netFetch(url, { headers, signal: ctrl.signal }, { retries: 0 });   // повторы делает цикл выше (с докачкой)
      if (r.status === 416) { await fsp.rm(tmp, { force: true }); throw new Error('Докачка не удалась, начинаю заново'); }
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      const append = start > 0 && r.status === 206;     // сервер не поддержал докачку, пишем заново
      const len = parseInt(r.headers.get('content-length'), 10) || 0;
      const total = len ? (append ? start + len : len) : (o.size || 0);
      let got = append ? start : 0, last = 0;
      const src = Readable.fromWeb(r.body);
      src.on('data', ch => {
        got += ch.length; arm();
        const now = Date.now();
        if (o.onProgress && now - last > 120) { last = now; o.onProgress(got, total); }
      });
      await pipeline(src, fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' }));
      clearTimeout(timer);
      if (o.onProgress) o.onProgress(got, total || got);
      if (o.onVerify) o.onVerify();
      if (o.sha1 && (await sha1File(tmp)) !== o.sha1) {
        await fsp.rm(tmp, { force: true });
        throw new Error(`Контрольная сумма не совпала: ${url}`);
      }
      try { await fsp.rename(tmp, dest); }
      catch (re) {
        if (re && re.code !== 'EXDEV') throw re;   // другой диск: переименовать нельзя, копируем рядом и переименовываем уже там
        const side = dest + '.reuse';
        await fsp.copyFile(tmp, side); await fsp.rename(side, dest); await fsp.rm(tmp, { force: true });
      }
      rememberSha1(o.sha1, dest);
      return 'downloaded';
    } catch (e) {
      clearTimeout(timer);
      if (job && job.cancelled) {
        // пользователь отменил: недокачанный .part оставлять незачем (для модов он только мусорит в папке)
        if (dropOnCancel) await fsp.rm(tmp, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
        throw new Error(CANCELLED);
      }
      lastErr = e;
      if (attempt < 5) await new Promise(res => setTimeout(res, 500 * attempt));
    } finally {
      if (job && ctrl) job.ctrls.delete(ctrl);
    }
  }
  throw lastErr;
}

/* скачать файл мода с событиями для панели загрузок: «уже есть», проверка, ошибка */
async function fetchModFile({ url, dest, sha1, size, file, isDep, report }) {
  const base = { file, dependency: !!isDep };
  if (await isCached(dest, { sha1, size })) {
    report(null, null, { ...base, received: 1, total: 1, done: true, cached: true });
    return 'cached';
  }
  report(`Скачиваю ${file}`, null, { ...base, received: 0, total: size || 0 });
  try {
    await download(url, dest, {
      sha1, size, dropPartOnCancel: true,
      onProgress: (got, total) => report(null, null, { ...base, received: got, total: total || size || 0 }),
      onVerify: () => report(null, null, { ...base, received: 1, total: 1, verifying: true })
    });
  } catch (e) {
    if (e && String(e.message).includes(CANCELLED)) await fsp.rm(partPath(dest), { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    report(null, null, { ...base, received: 0, total: 0, error: true });
    throw e;
  }
  report(null, null, { ...base, received: 1, total: 1, done: true });
  return 'downloaded';
}

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      checkCancel();
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

/* возвращает reporter, отображающий долю [from..to] общего прогресса */
function stage(report, from, to) {
  return (frac, text) => report(text, Math.round((from + (to - from) * Math.max(0, Math.min(1, frac))) * 100) / 100);
}

/* ---------- правила и библиотеки ---------- */
function ruleOk(rules, features = {}) {
  if (!rules || !rules.length) return true;
  let ok = false;
  for (const r of rules) {
    let m = true;
    if (r.os) {
      if (r.os.name && r.os.name !== OS) m = false;
      if (r.os.arch === 'x86') m = false;
      if (r.os.arch === 'arm64' && ARCH !== 'arm64') m = false;
    }
    if (r.features) for (const k in r.features) if (!!features[k] !== r.features[k]) m = false;
    if (m) ok = r.action === 'allow';
  }
  return ok;
}

function mavenPath(name) {
  const [coords, ext = 'jar'] = String(name).split('@');
  const [g, a, v, c] = coords.split(':');
  return `${g.replace(/\./g, '/')}/${a}/${v}/${a}-${v}${c ? '-' + c : ''}.${ext}`;
}

/* Список файлов-библиотек версии: classpath + нативные архивы для распаковки */
function resolveLibs(v) {
  const out = [];
  const seen = new Set();
  for (const lib of v.libraries || []) {
    if (!ruleOk(lib.rules)) continue;
    const name = lib.name || '';
    const parts = name.split('@')[0].split(':');
    const key = parts.slice(0, 2).join(':') + (parts[3] ? ':' + parts[3] : '');

    let art = lib.downloads && lib.downloads.artifact;
    if (!art && !lib.downloads && name) {
      const rel = mavenPath(name);
      art = { path: rel, url: (lib.url || URLS.libs) + rel, sha1: undefined };
    }
    if (art && !seen.has(key)) {
      seen.add(key);
      out.push({ key, file: path.join(DIRS.libraries, art.path || mavenPath(name)), url: art.url, sha1: art.sha1, cp: true });
    }
    if (lib.natives && lib.natives[OS]) {
      const cls = lib.natives[OS].replace('${arch}', ARCH === 'x64' ? '64' : '32');
      const nat = lib.downloads && lib.downloads.classifiers && lib.downloads.classifiers[cls];
      if (nat) out.push({ key: key + ':native', file: path.join(DIRS.libraries, nat.path), url: nat.url, sha1: nat.sha1, native: true, exclude: (lib.extract && lib.extract.exclude) || [] });
    }
  }
  return out;
}

async function extractNatives(libs, nativesDir) {
  const AdmZip = require('adm-zip');
  await fsp.mkdir(nativesDir, { recursive: true });
  for (const l of libs.filter(x => x.native)) {
    const zip = new AdmZip(l.file);
    for (const e of zip.getEntries()) {
      if (e.isDirectory) continue;
      if (e.entryName.startsWith('META-INF')) continue;
      if (l.exclude.some(x => e.entryName.startsWith(x))) continue;
      const dest = path.join(nativesDir, e.entryName);
      if (!dest.startsWith(nativesDir)) continue; // защита от zip-slip
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      try {
        const st = await fsp.stat(dest).catch(() => null);
        if (st && st.size === e.header.size) continue;   // такой файл уже на месте
        await fsp.writeFile(dest, e.getData());
      } catch (err) {
        if (!fs.existsSync(dest)) throw err;             // занятый, но существующий файл не считаем ошибкой
      }
    }
  }
}

/* ---------- версии Minecraft ---------- */
/* ---------- кэш списков версий ----------
   Манифест Mojang, списки Forge, NeoForge, Fabric и Quilt раньше качались заново при каждом открытии «Создать экземпляр»,
   причём без таймаута: один медленный сервер задерживал весь список. Теперь ответы лежат ещё и на диске (папка meta-cache):
   свежие отдаются сразу, устаревшие (до 14 дней) тоже сразу, а обновляются в фоне. Сбой сети не ломает список, если он уже был. */
const META_STALE_MAX = 14 * 24 * 3600 * 1000;
const metaInflight = new Map();
async function metaFetch(url, asText) {
  const r = await netFetch(url, { headers: { 'User-Agent': UA, Accept: asText ? '*/*' : 'application/json' }, signal: AbortSignal.timeout(8000) }, { retries: 1 });
  if (!r.ok) throw new Error(`${r.status} при запросе ${url}`);
  return asText ? r.text() : r.json();
}
async function metaCached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const file = DIRS.root ? path.join(DIRS.root, 'meta-cache', key.replace(/[^\w.-]/g, '_') + '.json') : null;
  let disk = null;
  if (file) { try { disk = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { /* кэша ещё нет */ } }
  if (disk && !(Number.isFinite(disk.t) && 'v' in disk)) disk = null;
  const refresh = () => {
    if (metaInflight.has(key)) return metaInflight.get(key);
    const p = (async () => {
      const v = await fn();
      cache.set(key, { t: Date.now(), v });
      if (file) { try { await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, JSON.stringify({ t: Date.now(), v })); } catch { /* кэш на диске необязателен */ } }
      return v;
    })().finally(() => metaInflight.delete(key));
    metaInflight.set(key, p);
    return p;
  };
  if (disk) {
    const age = Date.now() - disk.t;
    if (age < ttlMs) { cache.set(key, { t: disk.t, v: disk.v }); return disk.v; }
    if (age < META_STALE_MAX) {
      cache.set(key, { t: Date.now() - ttlMs + 60000, v: disk.v });   // минуту не дёргаем сеть повторно
      refresh().catch(() => { /* останемся на прежних данных */ });
      return disk.v;
    }
    try { return await refresh(); } catch { return disk.v; }
  }
  return refresh();
}

async function getManifest() {
  return metaCached('manifest', 30 * 60 * 1000, () => metaFetch(URLS.manifest));
}

async function listVersions() {
  const m = await getManifest();
  return {
    latest: m.latest,
    releases: m.versions.filter(v => v.type === 'release').map(v => v.id),
    snapshots: m.versions.filter(v => v.type === 'snapshot').map(v => v.id)
  };
}

async function installVanillaJson(mc) {
  const file = path.join(DIRS.versions, mc, mc + '.json');
  const m = await getManifest();
  const entry = m.versions.find(v => v.id === mc);
  if (!entry) throw new Error(`Версия ${mc} не найдена в манифесте Mojang`);
  await download(entry.url, file, { sha1: entry.sha1 });
}

async function readVersion(id) {
  const p = path.join(DIRS.versions, id, id + '.json');
  const v = JSON.parse(await fsp.readFile(p, 'utf8'));
  if (!v.inheritsFrom) { v._jarId = id; return v; }
  const parent = await readVersion(v.inheritsFrom);
  const merged = { ...parent, ...v };
  merged.libraries = [...(v.libraries || []), ...(parent.libraries || [])];
  if (parent.arguments || v.arguments) {
    merged.arguments = {
      jvm: [...((parent.arguments && parent.arguments.jvm) || []), ...((v.arguments && v.arguments.jvm) || [])],
      game: [...((parent.arguments && parent.arguments.game) || []), ...((v.arguments && v.arguments.game) || [])]
    };
  }
  merged._jarId = parent._jarId;
  merged.id = v.id;
  return merged;
}

/* ---------- Java (официальный рантайм Mojang) ---------- */
function javaKey() {
  if (OS === 'windows') return ARCH === 'arm64' ? 'windows-arm64' : 'windows-x64';
  if (OS === 'osx') return ARCH === 'arm64' ? 'mac-os-arm64' : 'mac-os';
  return 'linux';
}
function javaExePath(comp) {
  return path.join(DIRS.runtime, comp, 'bin', OS === 'windows' ? 'java.exe' : 'java');
}
async function ensureJava(v, rep) {
  const comp = (v.javaVersion && v.javaVersion.component) || 'jre-legacy';
  const exe = javaExePath(comp);
  const ok = path.join(DIRS.runtime, comp, '.ok');
  if (fs.existsSync(exe) && fs.existsSync(ok)) return exe;
  rep(0, `Java: получаю список (${comp})`);
  const all = await fetchJson(URLS.javaAll);
  const arr = all[javaKey()] && all[javaKey()][comp];
  if (!arr || !arr.length) throw new Error(`Java (${comp}) недоступна для ${javaKey()}`);
  const manifest = await fetchJson(arr[0].manifest.url);
  const files = Object.entries(manifest.files).filter(([, f]) => f.type === 'file');
  await seedOtherJava(comp, rep);
  let done = 0;
  await pool(files, 12, async ([name, f]) => {
    const dest = path.join(DIRS.runtime, comp, name);
    await download(f.downloads.raw.url, dest, { sha1: f.downloads.raw.sha1 });
    if (f.executable && OS !== 'windows') await fsp.chmod(dest, 0o755);
    done++;
    if (done % 20 === 0 || done === files.length) rep(done / files.length, `Java ${comp}: ${done}/${files.length}`);
  });
  await fsp.writeFile(ok, javaMarker(arr[0].version && arr[0].version.name));
  flushSha1Index();
  return exe;
}

/* Метка «Java скачана полностью» (.ok) хранит имя сборки Mojang (например 8u51-cacert462b08).
   Сравнивать нужно именно его: версия в файле release внутри Java (1.8.0_51) записывается в другом виде
   и никогда не совпадёт с именем сборки в списке Mojang. */
/* Другие уже скачанные рантаймы Java (у разных версий игры они сильно пересекаются): индексируем, чтобы не качать те же файлы снова */
async function seedOtherJava(comp, rep) {
  for (const other of javaInstalledComps()) {
    if (other === comp) continue;
    if (rep && !loadSha1Index().seeded.has(path.relative(DIRS.root, path.join(DIRS.runtime, other)))) rep(0, `Java: ищу уже скачанные файлы (${other})`);
    await seedSha1Dir(path.join(DIRS.runtime, other));
  }
}
function javaMarker(name) { return JSON.stringify({ name: String(name || ''), date: new Date().toISOString() }); }
function javaBuildName(comp) {
  try { const m = JSON.parse(fs.readFileSync(path.join(DIRS.runtime, comp, '.ok'), 'utf8')); return m && m.name ? String(m.name) : ''; }
  catch { return ''; }   // метка от старой версии лаунчера (там была только дата): сборка неизвестна
}

/* ---------- обновление Java ---------- */
function javaReleaseVersion(comp) {
  try {
    const t = fs.readFileSync(path.join(DIRS.runtime, comp, 'release'), 'utf8');
    const m = /JAVA_VERSION="?([^"\r\n]+)"?/.exec(t);
    return m ? m[1] : '';
  } catch { return ''; }
}
function javaInstalledComps() {
  try {
    return fs.readdirSync(DIRS.runtime).filter(n => fs.existsSync(path.join(DIRS.runtime, n, '.ok')));
  } catch { return []; }
}
/* Что установлено и что доступно у Mojang: [{ comp, major, installed, latest, upToDate }] */
async function javaStatus() {
  const comps = javaInstalledComps();
  let all = null, offline = false;
  try { all = await fetchJson(URLS.javaAll); } catch { offline = true; }
  const list = comps.map(comp => {
    const arr = all && all[javaKey()] && all[javaKey()][comp];
    const latest = arr && arr[0] && arr[0].version ? String(arr[0].version.name || '') : '';
    const installed = javaReleaseVersion(comp);
    const build = javaBuildName(comp);
    const major = (installed.match(/^(?:1\.)?(\d+)/) || [])[1] || '';
    return { comp, major, installed, build, latest, upToDate: !!build && !!latest && build === latest };
  });
  return { list, offline, running: running.size > 0 };
}
/* Удалить скачанную Java (папка runtime/<comp>). Лаунчер докачает её сам, если она понадобится для запуска игры. */
async function javaRemove(comp) {
  if (running.size) throw new Error('Сначала закройте игру: файлы Java сейчас используются');
  let names = [];
  try { names = fs.readdirSync(DIRS.runtime); } catch { /* папки ещё нет */ }
  if (typeof comp !== 'string' || !names.includes(comp)) throw new Error('Такой Java нет среди скачанных');   // только имена из самой папки, никаких путей
  const dir = path.join(DIRS.runtime, comp);
  await fsp.rm(path.join(dir, '.ok'), { force: true });     // сначала снимаем метку «скачана», чтобы недоудалённая папка не считалась рабочей
  await fsp.rm(dir, { recursive: true, force: true });
  if (fs.existsSync(dir)) throw new Error('Не удалось удалить папку Java: возможно, её использует другая программа');
  return { comp };
}
/* Проверить и докачать все установленные Java по актуальному списку Mojang (изменившиеся и повреждённые файлы заменяются) */
async function javaUpdate(report) {
  if (running.size) throw new Error('Сначала закройте игру: файлы Java сейчас используются');
  const comps = javaInstalledComps();
  if (!comps.length) throw new Error('Java ещё не скачана: она установится при первом запуске игры');
  report('Java: получаю список обновлений', 0);
  const all = await fetchJson(URLS.javaAll);
  const out = [];
  for (let ci = 0; ci < comps.length; ci++) {
    const comp = comps[ci];
    const arr = all[javaKey()] && all[javaKey()][comp];
    if (!arr || !arr.length) continue;
    const before = javaReleaseVersion(comp);
    const manifest = await fetchJson(arr[0].manifest.url);
    const files = Object.entries(manifest.files).filter(([, f]) => f.type === 'file');
    const ok = path.join(DIRS.runtime, comp, '.ok');
    await fsp.rm(ok, { force: true });          // пока идёт обновление, Java считается неполной
    let done = 0, changed = 0;
    await pool(files, 12, async ([name, f]) => {
      const dest = path.join(DIRS.runtime, comp, name);
      const r = await download(f.downloads.raw.url, dest, { sha1: f.downloads.raw.sha1 });
      if (r === 'downloaded') changed++;
      if (f.executable && OS !== 'windows') await fsp.chmod(dest, 0o755);
      done++;
      if (done % 20 === 0 || done === files.length) report(`Java ${comp}: ${done}/${files.length}`, (ci + done / files.length) / comps.length);
    });
    await fsp.writeFile(ok, javaMarker(arr[0].version && arr[0].version.name));
    out.push({ comp, before, after: javaReleaseVersion(comp) || arr[0].version.name, changed });
  }
  return out;
}

/* ---------- выборочная установка Java ---------- */
/* Основная версия Java из имени сборки Mojang: «8u51-cacert462b08» → 8, «21.0.7.6.1» → 21, «17.0.8» → 17 */
function javaMajorOf(name) {
  const m = /^(\d+)u/.exec(String(name || '')) || /^(?:1\.)?(\d+)/.exec(String(name || ''));
  return m ? m[1] : '';
}
/* Все рантаймы Mojang, доступные для этой системы: [{ comp, major, latest, installed, upToDate }] */
async function javaCatalog() {
  const all = await fetchJson(URLS.javaAll);
  const plat = all[javaKey()] || {};
  const list = Object.keys(plat).filter(comp => plat[comp] && plat[comp].length).map(comp => {
    const latest = plat[comp][0].version ? String(plat[comp][0].version.name || '') : '';
    const installed = fs.existsSync(javaExePath(comp)) && fs.existsSync(path.join(DIRS.runtime, comp, '.ok'));
    const build = installed ? javaBuildName(comp) : '';
    return { comp, major: javaMajorOf(latest), latest, installed, upToDate: installed && !!build && build === latest };
  });
  // сначала новые версии: по убыванию основной версии, внутри неё по имени компонента
  list.sort((a, b) => (Number(b.major) || 0) - (Number(a.major) || 0) || a.comp.localeCompare(b.comp));
  return { list, running: running.size > 0 };
}
/* Скачать только выбранные рантаймы (comps: массив имён компонентов, например ['jre-legacy', 'java-runtime-delta']).
   Уже установленные пропускаются, обновляет их javaUpdate. */
async function javaInstall(comps, report) {
  if (!Array.isArray(comps) || !comps.length) throw new Error('Не выбрано ни одной версии Java');
  report('Java: получаю список версий', 0);
  const all = await fetchJson(URLS.javaAll);
  const plat = all[javaKey()] || {};
  const want = [...new Set(comps.map(String))];
  for (const comp of want) {
    if (!plat[comp] || !plat[comp].length) throw new Error(`Java (${comp}) недоступна для ${javaKey()}`);
  }
  const todo = want.filter(comp => !(fs.existsSync(javaExePath(comp)) && fs.existsSync(path.join(DIRS.runtime, comp, '.ok'))));
  const out = [];
  for (let ci = 0; ci < todo.length; ci++) {
    const comp = todo[ci];
    const entry = plat[comp][0];
    const manifest = await fetchJson(entry.manifest.url);
    const files = Object.entries(manifest.files).filter(([, f]) => f.type === 'file');
    const ok = path.join(DIRS.runtime, comp, '.ok');
    await fsp.rm(ok, { force: true });          // пока идёт скачивание, Java считается неполной
    await seedOtherJava(comp);
    let done = 0;
    await pool(files, 12, async ([name, f]) => {
      const dest = path.join(DIRS.runtime, comp, name);
      await download(f.downloads.raw.url, dest, { sha1: f.downloads.raw.sha1 });
      if (f.executable && OS !== 'windows') await fsp.chmod(dest, 0o755);
      done++;
      if (done % 20 === 0 || done === files.length) report(`Java ${comp}: ${done}/${files.length}`, (ci + done / files.length) / todo.length);
    });
    await fsp.writeFile(ok, javaMarker(entry.version && entry.version.name));
    out.push({ comp, major: javaMajorOf(entry.version && entry.version.name) });
  }
  return out;
}

/* ---------- установка всех файлов игры ---------- */
async function ensureGame(versionId, report, { verify = true } = {}) {
  const v = await readVersion(versionId);
  const rJava = stage(report, 0, 0.25), rJar = stage(report, 0.25, 0.3), rLib = stage(report, 0.3, 0.45), rAss = stage(report, 0.45, 1);

  const javaExe = await ensureJava(v, rJava);

  // клиентский jar
  if (!v.downloads || !v.downloads.client) throw new Error('В описании версии нет клиентского jar');
  const jar = path.join(DIRS.versions, v._jarId, v._jarId + '.jar');
  rJar(0, 'Скачиваю клиент Minecraft');
  await download(v.downloads.client.url, jar, { sha1: v.downloads.client.sha1, skipIfExists: !verify });
  rJar(1, 'Клиент Minecraft готов');

  // библиотеки
  const libs = resolveLibs(v);
  let done = 0;
  await pool(libs, 10, async l => {
    if (l.url) await download(l.url, l.file, { sha1: l.sha1, skipIfExists: !verify });
    done++;
    if (done % 5 === 0 || done === libs.length) rLib(done / libs.length, `Библиотеки: ${done}/${libs.length}`);
  });

  // ассеты
  const ai = v.assetIndex;
  const idxFile = path.join(DIRS.assets, 'indexes', ai.id + '.json');
  await download(ai.url, idxFile, { sha1: ai.sha1 });
  const index = JSON.parse(await fsp.readFile(idxFile, 'utf8'));
  const objs = Object.entries(index.objects || {});
  done = 0;
  await pool(objs, 32, async ([, o]) => {
    const h = o.hash, sub = h.slice(0, 2);
    await download(URLS.assets + sub + '/' + h, path.join(DIRS.assets, 'objects', sub, h), { skipIfExists: true });
    done++;
    if (done % 100 === 0 || done === objs.length) rAss(done / objs.length, `Ресурсы: ${done}/${objs.length}`);
  });

  flushSha1Index();
  return { v, javaExe, libs, jar, index };
}

/* ---------- загрузчики модов: какие есть под версию игры и какие версии рекомендованы ---------- */
const FABRIC_META = { fabric: 'https://meta.fabricmc.net/v2/versions/loader/', quilt: 'https://meta.quiltmc.org/v3/versions/loader/' };
const LOADER_NAMES = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };
const MIN_FORGE_MC = '1.7.10';       // установщики Forge с поддержкой --installClient
const MAX_LISTED = 60;

/* Сравнение версий вида 14.23.5.2860 / 21.1.172 / 1.7.10: по числам, остальное, по строке */
function compareVer(a, b) {
  const pa = String(a).split(/[.\-+_]/), pb = String(b).split(/[.\-+_]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    // у одной версии «кончились» части: продолжение числом (3.0.1), новее, тегом (3.0-beta), старее
    if (x === undefined) return /^\d+$/.test(y) ? -1 : 1;
    if (y === undefined) return /^\d+$/.test(x) ? 1 : -1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x - +y; }
    else if (x !== y) return nx ? 1 : ny ? -1 : (x < y ? -1 : 1);   // «3.0» новее «3.0-beta»
  }
  return 0;
}
const isRelease = v => /^\d+(\.\d+)*$/.test(v);
const isStableTag = v => !/(alpha|beta|rc|pre|snapshot|dev)/i.test(v);

const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

async function fabricLikeFor(mc, loader) {
  let list;
  try { list = await metaCached(`${loader}:${mc}`, 60 * 60 * 1000, () => metaFetch(FABRIC_META[loader] + encodeURIComponent(mc))); } catch { return undefined; }   // undefined: сеть не ответила (не путать с «не поддерживается»)
  if (!Array.isArray(list) || !list.length) return null;
  const versions = list.map(x => x.loader.version);
  const stable = list.find(x => x.loader.stable !== false && !/-/.test(x.loader.version));
  return { recommended: (stable || list[0]).loader.version, latest: versions[0], versions: versions.slice(0, MAX_LISTED) };
}

async function forgeMeta() {
  return metaCached('forge-meta', 30 * 60 * 1000, async () => {
    const [promos, xml] = await Promise.all([
      metaFetch('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json').then(j => j.promos || {}),
      metaFetch('https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml', true)
    ]);
    return { promos, all: [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]) };
  });
}
const forgeShort = v => v.replace(/-\d+(?:\.\d+)*$/, '');
/* полное имя артефакта в maven: может быть с суффиксом ветки */
async function forgeFullName(mc, v) {
  const { all } = await forgeMeta();
  if (all.includes(`${mc}-${v}`)) return `${mc}-${v}`;
  return all.find(x => x.startsWith(`${mc}-${v}-`) && forgeShort(x.slice(mc.length + 1)) === v) || `${mc}-${v}`;
}
async function forgeFor(mc) {
  if (!isRelease(mc) || compareVer(mc, MIN_FORGE_MC) < 0) return null;
  const { promos, all } = await forgeMeta();
  const rec = promos[`${mc}-recommended`] ? forgeShort(promos[`${mc}-recommended`]) : null, latest = promos[`${mc}-latest`] ? forgeShort(promos[`${mc}-latest`]) : null;
  // у старых версий (1.7.10, 1.8, 1.9, 1.10…) в maven к номеру добавлен суффикс ветки: 10.13.4.1614-1.7.10
  const versions = all.filter(v => v.startsWith(mc + '-')).map(v => forgeShort(v.slice(mc.length + 1)));
  for (const x of [rec, latest]) if (x && !versions.includes(x)) versions.push(x);
  if (!versions.length) return null;
  const sorted = [...new Set(versions)].sort(compareVer).reverse();
  return { recommended: rec || latest || sorted[0], latest: latest || sorted[0], versions: sorted.slice(0, MAX_LISTED) };
}

async function neoforgeFor(mc) {
  // Minecraft 1.A.B -> версии вида A.B.x; NeoForge существует с 1.20.2
  const m = /^1\.(\d+)(?:\.(\d+))?$/.exec(mc);
  if (!m || +m[1] < 20 || (+m[1] === 20 && +(m[2] || 0) < 2)) return null;
  const prefix = `${m[1]}.${m[2] || 0}.`;
  const data = await metaCached('neoforge-meta', 30 * 60 * 1000, () => metaFetch('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge'));
  const cands = (data.versions || []).filter(x => x.startsWith(prefix));
  if (!cands.length) return null;
  const sorted = [...cands].sort(compareVer).reverse();
  const stable = sorted.filter(isStableTag);
  return { recommended: (stable[0] || sorted[0]), latest: sorted[0], versions: sorted.slice(0, MAX_LISTED) };
}

/* Что реально существует под эту версию Minecraft: {fabric:{recommended,latest,versions}, ...}. Недоступные загрузчики не попадают в ответ. */
async function loaderOptions(mc) {
  if (!mc) throw new Error('Не указана версия Minecraft');
  const hit = cache.get('lo:' + mc);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.v;
  let failed = false;
  const soft = p => p.catch(() => { failed = true; return null; });
  const [fabric, quilt, forge, neoforge] = await Promise.all([
    fabricLikeFor(mc, 'fabric'), fabricLikeFor(mc, 'quilt'), soft(forgeFor(mc)), soft(neoforgeFor(mc))
  ]);
  if (fabric === undefined || quilt === undefined) failed = true;
  const out = {};
  if (fabric) out.fabric = fabric;
  if (quilt) out.quilt = quilt;
  if (forge) out.forge = forge;
  if (neoforge) out.neoforge = neoforge;
  if (!failed) cache.set('lo:' + mc, { t: Date.now(), v: out });   // неполный ответ (какой-то сервер не ответил) не запоминаем
  return out;
}

/* Прогрев при запуске лаунчера: к моменту открытия «Создать экземпляр» всё уже лежит в кэше */
async function prewarm() {
  try {
    const m = await getManifest();
    const latest = (m.latest && m.latest.release) || (m.versions.find(v => v.type === 'release') || {}).id;
    await Promise.allSettled([forgeMeta(), metaCached('neoforge-meta', 30 * 60 * 1000, () => metaFetch('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge'))]);
    if (latest) await loaderOptions(latest).catch(() => {});
  } catch { /* нет сети: список подгрузится при открытии окна */ }
}

async function installFabricLike(mc, loader, wanted) {
  const base = FABRIC_META[loader];
  let lv = wanted;
  if (!lv) {
    const o = await fabricLikeFor(mc, loader);
    if (!o) throw new Error(`${LOADER_NAMES[loader]} не поддерживает Minecraft ${mc}`);
    lv = o.recommended;
  }
  const prof = await fetchJson(`${base}${encodeURIComponent(mc)}/${encodeURIComponent(lv)}/profile/json`)
    .catch(() => { throw new Error(`${LOADER_NAMES[loader]} ${lv} недоступен для Minecraft ${mc}`); });
  const dest = path.join(DIRS.versions, prof.id, prof.id + '.json');
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, JSON.stringify(prof));
  return { versionId: prof.id, loaderVersion: lv };
}

async function resolveForgeLike(mc, loader, wanted, exact) {
  const o = loader === 'forge' ? await forgeFor(mc) : await neoforgeFor(mc);
  if (!o) throw new Error(`${LOADER_NAMES[loader]} не поддерживает Minecraft ${mc}`);
  const v = wanted || o.recommended;
  if (!exact && !o.versions.includes(v) && v !== o.recommended) throw new Error(`${LOADER_NAMES[loader]} ${v} недоступен для Minecraft ${mc}`);
  if (loader === 'forge') {
    const full = await forgeFullName(mc, v);
    return {
      loaderVersion: v, expectedId: `${mc}-forge-${v}`,
      installer: `https://maven.minecraftforge.net/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`
    };
  }
  return {
    loaderVersion: v, expectedId: `neoforge-${v}`,
    installer: `https://maven.neoforged.net/releases/net/neoforged/neoforge/${v}/neoforge-${v}-installer.jar`
  };
}

function listVersionDirs() {
  try { return fs.readdirSync(DIRS.versions).filter(d => fs.existsSync(path.join(DIRS.versions, d, d + '.json'))); } catch { return []; }
}

async function installForgeLike(mc, loader, rep, onLog, wanted, exact) {
  const info = await resolveForgeLike(mc, loader, wanted, exact);
  if (fs.existsSync(path.join(DIRS.versions, info.expectedId, info.expectedId + '.json'))) {
    return { versionId: info.expectedId, loaderVersion: info.loaderVersion };
  }
  const vanilla = await readVersion(mc);
  const javaExe = await ensureJava(vanilla, stage(rep, 0, 0.5));
  const installer = path.join(DIRS.installers, path.basename(info.installer));
  const profiles = path.join(DIRS.root, 'launcher_profiles.json');
  const hadProfiles = fs.existsSync(profiles);
  const before = new Set(listVersionDirs());
  try {
    rep('Скачиваю установщик загрузчика', 0.5);
    await download(info.installer, installer, {});
    // установщику нужен launcher_profiles.json и клиентский jar ванильной версии
    if (!hadProfiles) await fsp.writeFile(profiles, JSON.stringify({ profiles: {}, version: 3 }));
    await download(vanilla.downloads.client.url, path.join(DIRS.versions, mc, mc + '.jar'), { sha1: vanilla.downloads.client.sha1 });

    rep('Запускаю установщик (это может занять несколько минут)…', 0.55);
    await new Promise((resolve, reject) => {
      const p = spawn(javaExe, ['-jar', installer, '--installClient', DIRS.root], { cwd: DIRS.root, windowsHide: true });
      const job = jobs.getStore();
      if (job) { job.procs.add(p); if (job.cancelled) p.kill(); }
      let tail = '';
      const f1 = lineFeeder(l => { tail = (tail + l + '\n').slice(-4000); if (onLog) onLog(l); });
      const f2 = lineFeeder(l => { tail = (tail + l + '\n').slice(-4000); if (onLog) onLog(l); });
      p.stdout.on('data', f1.push); p.stderr.on('data', f2.push);
      p.on('error', reject);
      p.on('close', code => { f1.flush(); f2.flush(); if (job) job.procs.delete(p); if (job && job.cancelled) return reject(new Error(CANCELLED)); code === 0 ? resolve() : reject(new Error(`Установщик завершился с кодом ${code}\n${tail.slice(-600)}`)); });
    });
  } finally {
    // установщик, его журнал и временный launcher_profiles.json после установки не нужны
    await fsp.rm(installer, { force: true }).catch(() => {});
    await fsp.rm(installer + '.log', { force: true }).catch(() => {});
    await fsp.rmdir(DIRS.installers).catch(() => {});   // пустая папка не нужна; если в ней чужой файл, останется
    if (!hadProfiles) await fsp.rm(profiles, { force: true }).catch(() => {});
  }
  let id = info.expectedId;
  if (!fs.existsSync(path.join(DIRS.versions, id, id + '.json'))) {
    id = listVersionDirs().find(d => !before.has(d));
    if (!id) throw new Error('Установщик не создал профиль версии');
  }
  rep('Загрузчик установлен', 1);
  return { versionId: id, loaderVersion: info.loaderVersion };
}

/* ---------- установки (instances) ---------- */
function instFile() { return path.join(DIRS.root, 'instances.json'); }
function loadInstances() { try { return JSON.parse(fs.readFileSync(instFile(), 'utf8')); } catch { return []; } }
function saveInstances(list) {
  const tmp = instFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, instFile());
}
function instDir(id) { return path.join(DIRS.instances, id); }
/* Время в игре: считается с момента, когда появилось окно Minecraft, и до закрытия процесса */
function recordPlay(id, ms) {
  try {
    if (!(ms > 0)) return;
    const all = loadInstances();
    const rec = all.find(i => i.id === id);
    if (!rec) return;
    rec.playMs = (rec.playMs || 0) + Math.round(ms);
    rec.sessions = (rec.sessions || 0) + 1;
    rec.lastPlayed = Date.now();
    saveInstances(all);
  } catch { /* статистика не должна мешать закрытию игры */ }
}
function slugify(s) { return String(s || 'minecraft').toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'minecraft'; }

function listInstances() { return loadInstances().filter(i => !i.tmp); }   // временные (для ZIP из избранного) не показываем
function getInstance(id) {
  const i = loadInstances().find(x => x.id === id);
  if (!i) throw new Error('Установка не найдена');
  return i;
}

const LOADERS = ['vanilla', 'fabric', 'quilt', 'forge', 'neoforge'];

async function installLoader(mc, loader, wanted, report, onLog, exact) {
  if (loader === 'fabric' || loader === 'quilt') {
    report('Устанавливаю загрузчик', 0.03);
    return installFabricLike(mc, loader, wanted);
  }
  if (loader === 'forge' || loader === 'neoforge') {
    return installForgeLike(mc, loader, (t, p) => report(t, 0.03 + 0.02 * p), onLog, wanted, exact);
  }
  return { versionId: mc, loaderVersion: null };
}

/* Папка экземпляра называется ровно так, как её назвали в лаунчере, без суффиксов.
   Убираем только то, что нельзя в именах файлов; если такая папка уже есть, добавляем « (2)». */
function uniqueInstanceId(title) {
  let base = String(title).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 40).trim();
  if (!base) base = 'minecraft';
  else if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base += '_';
  const taken = new Set(loadInstances().map(i => String(i.id).toLowerCase()));
  let id = base, n = 2;
  while (taken.has(id.toLowerCase()) || fs.existsSync(instDir(id))) id = `${base} (${n++})`;
  return id;
}

async function createInstance({ name, mc, loader, loaderVersion: wantedLoaderVersion, ram, ramAuto, exactLoader }, report, onLog) {
  if (!LOADERS.includes(loader)) throw new Error('Неизвестный загрузчик');
  if (!mc) throw new Error('Выберите версию Minecraft');
  const title = String(name || '').trim() || `Minecraft ${mc}`;
  const id = uniqueInstanceId(title);

  try {
  report('Загружаю описание версии', 0.01);
  await installVanillaJson(mc);

  const { versionId, loaderVersion } = await installLoader(mc, loader, loader === 'vanilla' ? null : wantedLoaderVersion, report, onLog, !!exactLoader);

  await ensureGame(versionId, (t, p) => report(t, 0.05 + 0.95 * p));
  checkCancel();
  await fsp.mkdir(instDir(id), { recursive: true });
  if (loader !== 'vanilla') await fsp.mkdir(path.join(instDir(id), 'mods'), { recursive: true });   // у чистой ванили папка модов не нужна

  const inst = {
    id, name: title, mc, loader, loaderVersion, versionId,
    ramAuto: !!ramAuto,
    ram: ramAuto ? recommendRam({ loader, modCount: 0 }) : clampRam(parseInt(ram, 10) || 2048),
    created: new Date().toISOString(), mods: []
  };
  const all = loadInstances(); all.push(inst); saveInstances(all);
  syncWatchers();
  report('Готово', 1);
  return inst;
  } catch (e) {
    // отмена или ошибка: недоделанную папку экземпляра не оставляем
    if (!loadInstances().some(i => i.id === id)) await fsp.rm(instDir(id), { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/* Смена загрузчика и его версии у готового экземпляра (версия Minecraft остаётся прежней) */
async function changeLoader(id, { loader, loaderVersion: wanted }, report, onLog) {
  if (!LOADERS.includes(loader)) throw new Error('Неизвестный загрузчик');
  const inst = getInstance(id);
  if (running.has(id)) throw new Error('Сначала закройте игру');
  report('Загружаю описание версии', 0.01);
  await installVanillaJson(inst.mc);
  const { versionId, loaderVersion } = await installLoader(inst.mc, loader, loader === 'vanilla' ? null : wanted, report, onLog);
  await ensureGame(versionId, (t, p) => report(t, 0.05 + 0.95 * p));
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  Object.assign(rec, { loader, loaderVersion, versionId });
  saveInstances(all);
  report('Готово', 1);
  return rec;
}

async function deleteInstance(id) {
  // записи может уже не быть (остался хвост от неудачного удаления): тогда просто дочищаем папку
  const known = loadInstances().some(i => i.id === id);
  if (known && running.has(id)) throw new Error('Сначала закройте игру');
  if (typeof id !== 'string' || !id || id !== path.basename(id)) throw new Error('Установка не найдена');
  if (!known && !fs.existsSync(instDir(id))) throw new Error('Установка не найдена');
  // слежение за папкой держит её открытой (в Windows из-за этого удаление падает): закрываем до удаления
  const w = watchers.get(id);
  if (w) { try { w.close(); } catch { /* уже закрыт */ } watchers.delete(id); }
  for (const kind of ['mods', 'screens']) { clearTimeout(watchTimers.get(id + ':' + kind)); watchTimers.delete(id + ':' + kind); }
  await unlinkSaves(instDir(id));   // общие миры не должны удалиться вместе с экземпляром
  try {
    // повторы нужны, когда файл ещё на секунду занят (антивирус, индексация, только что закрытая игра)
    await fsp.rm(instDir(id), { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    syncWatchers();   // запись осталась, возвращаем слежение
    throw new Error('Не удалось удалить папку установки: ' + (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES' ? 'файлы заняты другой программой. Закройте её и повторите' : e.message));
  }
  if (fs.existsSync(instDir(id))) { syncWatchers(); throw new Error('Не удалось полностью удалить папку установки. Повторите попытку'); }
  // запись убираем только когда папки уже нет: иначе в списке пропадёт то, что осталось на диске
  saveInstances(loadInstances().filter(i => i.id !== id));
  syncWatchers();
}

/* ---------- общие миры ----------
   Папка saves у каждого экземпляра — ссылка (junction на Windows, symlink на остальных системах) на одну общую
   папку <root>/shared-saves, поэтому миры из одного экземпляра видны во всех остальных.
   Уже существующие миры экземпляра при первом запуске переносятся в общую папку; если там уже есть мир
   с таким же именем, перенесённый получает приписку с названием экземпляра. */
function sharedSavesDir() { return path.join(DIRS.root, 'shared-saves'); }
async function unlinkSaves(gameDir) {
  const link = path.join(gameDir, 'saves');
  try {
    const st = await fsp.lstat(link);
    if (!st.isSymbolicLink()) return;
    try { await fsp.unlink(link); } catch { await fsp.rmdir(link); }   // junction в Windows удаляется через rmdir
  } catch { /* ссылки нет */ }
}
async function linkSaves(inst, gameDir, onLog) {
  const shared = sharedSavesDir(), link = path.join(gameDir, 'saves');
  try {
    await fsp.mkdir(shared, { recursive: true });
    let st = null;
    try { st = await fsp.lstat(link); } catch { /* папки нет */ }
    if (st && st.isSymbolicLink()) {
      let same = false;
      try { same = path.resolve(gameDir, await fsp.readlink(link)).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(shared).toLowerCase(); } catch { /* битая ссылка */ }
      if (same) return;
      await unlinkSaves(gameDir);
    } else if (st && st.isDirectory()) {
      let moved = 0;
      for (const name of await fsp.readdir(link)) {
        let to = name, n = 1;
        while (fs.existsSync(path.join(shared, to))) to = `${name} (${inst.name}${n > 1 ? ' ' + n : ''})`, n++;
        await fsp.rename(path.join(link, name), path.join(shared, to));
        moved++;
      }
      await fsp.rmdir(link);
      if (moved) onLog(`Миры экземпляра перенесены в общую папку: ${moved}`);
    } else if (st) {
      return;   // на месте saves лежит что-то странное (файл): не трогаем
    }
    await fsp.symlink(shared, link, 'junction');
  } catch (e) {
    onLog(`Общие миры не подключены (${e.message}), используются миры самого экземпляра`);
  }
}

const running = new Map();

/* ---------- характеристики компьютера и память ---------- */
const MB = 1024 * 1024;
function totalMb() { return Math.floor(os.totalmem() / MB); }
function freeMb() { return Math.floor(os.freemem() / MB); }
/* Верхняя граница, которую разумно отдавать игре: не больше 75% всей памяти и минимум 2 ГБ остаётся системе */
function maxRam(total = totalMb()) {
  const cap = Math.min(Math.floor(total * 0.75), total - 2048);
  return Math.max(1024, Math.floor(cap / 512) * 512);
}
function clampRam(mb, total = totalMb()) { return Math.max(1024, Math.min(Math.max(maxRam(total), 1024), Math.floor(mb))); }
/* Рекомендация: зависит от загрузчика и числа модов, но не выше возможностей компьютера */
function recommendRam({ loader, modCount = 0 }, total = totalMb()) {
  let want = loader === 'vanilla' ? 2048 : 3072;
  if (modCount > 20) want = 4096;
  if (modCount > 60) want = 6144;
  if (modCount > 120) want = 8192;
  return Math.max(1024, Math.min(want, maxRam(total)));
}
function sysInfo() {
  const cpus = os.cpus() || [];
  return {
    totalMb: totalMb(), freeMb: freeMb(), maxRamMb: maxRam(), threads: cpus.length,
    cpu: cpus[0] ? cpus[0].model.replace(/\s+/g, ' ').trim() : 'неизвестно', arch: os.arch(), platform: process.platform,
    ramVanilla: recommendRam({ loader: 'vanilla' }), ramModded: recommendRam({ loader: 'fabric' })
  };
}
function countMods(id) {
  try { return fs.readdirSync(path.join(instDir(id), 'mods')).filter(f => /\.jar$/i.test(f)).length; } catch { return 0; }
}
/* Сколько памяти реально получит игра: авто-режим подбирает по ПК и модам, ручной, ограничивается возможностями ПК */
function effectiveRam(inst) {
  if (inst.ramAuto) return recommendRam({ loader: inst.loader, modCount: countMods(inst.id) });
  return Math.max(1024, Math.min(inst.ram || 2048, Math.floor(totalMb() * 0.9)));
}
/* Экземпляры с данными, которые всегда читаются с диска заново (число модов, рекомендация по памяти) */
function listInstancesLive() {
  return listInstances().map(i => {
    const modCount = countMods(i.id);
    const bgMode = i.bgMode || (i.showScreens === false ? 'none' : 'screens');
    let iconUrl = null;
    if (i.iconFile) {
      try { const f = path.join(instDir(i.id), i.iconFile); iconUrl = pathToFileURL(f).href + '?v=' + Math.floor(fs.statSync(f).mtimeMs); } catch { iconUrl = null; }
    }
    return { ...i, bgMode, iconUrl, modCount, ramRecommended: recommendRam({ loader: i.loader, modCount }), ramEffective: effectiveRam(i), running: running.has(i.id) };
  });
}

/* ---------- слежение за файлами экземпляров (моды, скриншоты) ---------- */
const watchers = new Map();
const watchTimers = new Map();
let watchCb = null;
function watchInstances(cb) { watchCb = cb; syncWatchers(); }
function syncWatchers() {
  if (!watchCb) return;
  const ids = new Set(loadInstances().filter(i => !i.tmp).map(i => i.id));
  for (const [id, w] of watchers) if (!ids.has(id)) { try { w.close(); } catch { /* уже закрыт */ } watchers.delete(id); }
  for (const id of ids) {
    if (watchers.has(id)) continue;
    try {
      fs.mkdirSync(instDir(id), { recursive: true });
      const w = fs.watch(instDir(id), { recursive: true, persistent: false }, (_ev, name) => {
        const n = String(name || '').replace(/\\/g, '/');
        const kinds = n.startsWith('mods') ? ['mods'] : n.startsWith('screenshots') ? ['screens'] : (!n ? ['mods', 'screens'] : []);
        for (const kind of kinds) {
          const key = id + ':' + kind;
          clearTimeout(watchTimers.get(key));
          watchTimers.set(key, setTimeout(() => { watchTimers.delete(key); if (watchCb) watchCb({ id, kind }); }, 250));
        }
      });
      w.on('error', () => { try { w.close(); } catch { /* уже закрыт */ } watchers.delete(id); });
      watchers.set(id, w);
    } catch { /* слежение недоступно, интерфейс обновится при следующем действии */ }
  }
}

/* ---------- скины Ely.by: authlib-injector ---------- */
async function ensureAuthlib() {
  const dir = path.join(DIRS.root, 'authlib-injector');
  await fsp.mkdir(dir, { recursive: true });
  const metaFile = path.join(dir, 'meta.json');
  let jar = null;
  try { const m = JSON.parse(await fsp.readFile(metaFile, 'utf8')); if (fs.existsSync(path.join(dir, m.file))) jar = path.join(dir, m.file); } catch { /* ещё не скачан */ }
  if (!jar) {
    let info;
    try { info = await fetchJson('https://authlib-injector.yushi.moe/artifact/latest.json'); }
    catch (e) { throw new Error('Не удалось получить authlib-injector (нужен для скинов Ely.by): ' + e.message); }
    const file = path.basename(new URL(info.download_url).pathname);
    const dest = path.join(dir, file);
    await download(info.download_url, dest, { skipIfExists: false });
    const want = info.checksums && info.checksums.sha256;
    if (want) {
      const got = await new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(dest).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
      if (got !== want) { await fsp.rm(dest, { force: true }); throw new Error('Контрольная сумма authlib-injector не совпала'); }
    }
    await fsp.writeFile(metaFile, JSON.stringify({ file }));
    jar = dest;
  }
  // Java на Windows надёжнее открывает агент по пути без кириллицы
  if (OS === 'windows' && /[^\x00-\x7F]/.test(jar)) {
    const safe = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'modmatrix-authlib-injector.jar');
    try { await fsp.copyFile(jar, safe); } catch { if (!fs.existsSync(safe)) return jar; }
    return safe;
  }
  return jar;
}

/* ---------- запуск ---------- */
function sub(s, vars) { return String(s).replace(/\$\{([^}]+)\}/g, (m, k) => (k in vars ? vars[k] : '')); }
function expandArgs(list, vars, features) {
  const out = [];
  for (const a of list || []) {
    if (typeof a === 'string') out.push(sub(a, vars));
    else if (ruleOk(a.rules, features)) (Array.isArray(a.value) ? a.value : [a.value]).forEach(x => out.push(sub(x, vars)));
  }
  return out;
}

function buildCommand({ v, libs, jar, javaExe, inst, account, gameDir, nativesDir, assetsRoot, agent, ramMb }) {
  const classpath = [...libs.filter(l => l.cp).map(l => l.file), jar].join(CP_SEP);
  const vars = {
    auth_player_name: account.name, version_name: v._jarId || v.id, game_directory: gameDir,
    assets_root: assetsRoot, assets_index_name: v.assetIndex.id, auth_uuid: account.uuid,
    auth_access_token: account.token || '0', clientid: '', auth_xuid: '',
    user_type: account.type === 'microsoft' ? 'msa' : account.type === 'ely' ? 'mojang' : 'legacy', version_type: v.type || 'release',
    user_properties: '{}', game_assets: path.join(assetsRoot, 'virtual', 'legacy'),
    natives_directory: nativesDir, launcher_name: 'MatrixL', launcher_version: '1.0',
    classpath, library_directory: DIRS.libraries, classpath_separator: CP_SEP,
    resolution_width: '854', resolution_height: '480'
  };
  let jvm, game;
  if (v.arguments) {
    jvm = expandArgs(v.arguments.jvm, vars, {});
    game = expandArgs(v.arguments.game, vars, {});
    if (!jvm.includes('-cp') && !jvm.includes('-classpath')) jvm.push('-cp', classpath);
    if (!jvm.some(a => a.startsWith('-Djava.library.path'))) jvm.push('-Djava.library.path=' + nativesDir);
  } else {
    jvm = [`-Djava.library.path=${nativesDir}`, '-cp', classpath];
    game = String(v.minecraftArguments || '').split(/\s+/).filter(Boolean).map(a => sub(a, vars));
  }
  // Кодировку JVM не трогаем: LWJGL 2 переводит пути к своим DLL через кодировку по умолчанию,
  // и принудительный UTF-8 ломает загрузку OpenAL при кириллице в пути (нет звука).
  const mem = [`-Xmx${ramMb || effectiveRam(inst)}M`, '-Xms256M'];
  game.push('--fullscreen');   // игра всегда запускается в полноэкранном режиме
  if (agent) mem.push(`-javaagent:${agent}=ely.by`);   // authlib-injector: скины и серверы Ely.by
  return { cmd: javaExe, args: [...mem, ...jvm, v.mainClass, ...game] };
}

async function launch(inst, account, report, onLog, onExit, onReady, onMinimize, onWatch, onLoaded) {
  if (running.has(inst.id)) throw new Error('Эта установка уже запущена');
  const g = await ensureGame(inst.versionId, report, { verify: false });
  const gameDir = instDir(inst.id);
  await fsp.mkdir(gameDir, { recursive: true });
  if (inst.loader !== 'vanilla') await fsp.mkdir(path.join(gameDir, 'mods'), { recursive: true });
  await linkSaves(inst, gameDir, onLog);
  const nativesDir = path.join(DIRS.versions, g.v._jarId, 'natives');
  await fsp.rm(nativesDir, { recursive: true, force: true }).catch(() => { /* файлы может держать ещё запущенная игра */ });
  await extractNatives(g.libs, nativesDir);

  // старые версии (до 1.7) читают ресурсы из папки, а не из хэшей
  if (g.index.map_to_resources || g.index.virtual) {
    const target = g.index.map_to_resources ? path.join(gameDir, 'resources') : path.join(DIRS.assets, 'virtual', 'legacy');
    for (const [name, o] of Object.entries(g.index.objects)) {
      const dest = path.join(target, name);
      if (fs.existsSync(dest)) continue;
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(path.join(DIRS.assets, 'objects', o.hash.slice(0, 2), o.hash), dest);
    }
  }

  let agent = null;
  if (account.type === 'ely') { report('Подготовка скинов Ely.by', 0.99); agent = await ensureAuthlib(); }
  const ramMb = effectiveRam(inst);
  onLog(`Память для игры: ${ramMb} МБ (${inst.ramAuto ? 'подобрана автоматически' : 'задана вручную'}), всего в ПК: ${totalMb()} МБ`);
  const { cmd, args } = buildCommand({
    v: g.v, libs: g.libs, jar: g.jar, javaExe: g.javaExe, inst, account,
    gameDir, nativesDir, assetsRoot: DIRS.assets, agent, ramMb
  });
  // windowsHide здесь нельзя: Windows прячет и окно самой игры. javaw.exe не открывает консоль.
  let exe = cmd;
  if (OS === 'windows') {
    const w = cmd.replace(/java\.exe$/i, 'javaw.exe');
    if (w !== cmd && fs.existsSync(w)) exe = w;
  }
  const child = spawn(exe, args, { cwd: gameDir });
  running.set(inst.id, child);

  // «Окно игры появилось»: на Windows ждём реальное окно процесса, на остальных системах и как запасной
  // вариант узнаём по строкам журнала, которые игра пишет уже после создания окна.
  let ready = false, ps = null, fallback = null;
  let minPs = null;   // слежение за сворачиванием окна игры (только Windows)
  const stopMin = () => { if (minPs) { try { minPs.kill(); } catch { /* уже завершился */ } minPs = null; } };
  const stopWatch = () => { clearTimeout(fallback); if (ps) { try { ps.kill(); } catch { /* уже завершился */ } ps = null; } };
  /* Наблюдатель за окном игры (Windows): заголовок окна («Singleplayer» / «Multiplayer»),
     свёрнутость и бездействие пользователя (нет ввода 2 минуты = АФК). Пишет в stdout строки M:, T:, A: */
  const startMinWatch = () => {
    if (OS !== 'windows' || !(onMinimize || onWatch) || !child.pid || minPs) return;
    const script = `$ErrorActionPreference='SilentlyContinue'
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class MMW{[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);[StructLayout(LayoutKind.Sequential)]public struct LII{public uint cb;public uint t;}[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LII p);public static uint Idle(){LII l=new LII();l.cb=(uint)Marshal.SizeOf(l);GetLastInputInfo(ref l);return ((uint)Environment.TickCount-l.t)/1000;}}'
$lm='';$lt='';$la=''
while($true){$p=Get-Process -Id ${child.pid | 0};if(-not $p){break};$h=$p.MainWindowHandle
if($h -ne 0){if([MMW]::IsIconic($h)){$s='MIN'}else{$s='NORM'};if($s -ne $lm){$lm=$s;[Console]::Out.WriteLine('M:'+$s)}
$t=[string]$p.MainWindowTitle;if($t -ne $lt){$lt=$t;[Console]::Out.WriteLine('T:'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)))}}
if([MMW]::Idle() -ge 120){$a='1'}else{$a='0'};if($a -ne $la){$la=$a;[Console]::Out.WriteLine('A:'+$a)}
[Console]::Out.Flush();Start-Sleep -Milliseconds 700}`;
    try {
      minPs = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
      let buf = '';
      minPs.stdout.on('data', d => {
        buf += String(d); let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          try {
            if (line.startsWith('M:')) { if (onMinimize) onMinimize(line === 'M:MIN'); }
            else if (line.startsWith('T:')) { if (onWatch) onWatch({ title: Buffer.from(line.slice(2), 'base64').toString('utf8') }); }
            else if (line.startsWith('A:')) { if (onWatch) onWatch({ afk: line === 'A:1' }); }
          } catch { /* не критично */ }
        }
      });
      minPs.on('error', () => { minPs = null; });
    } catch { minPs = null; }
  };
  let readyAt = 0, played = false;
  const finishPlay = () => { if (played) return; played = true; if (readyAt) recordPlay(inst.id, Date.now() - readyAt); };
  const markReady = () => { if (ready) return; ready = true; readyAt = Date.now(); stopWatch(); if (onReady) { try { onReady(); } catch { /* не критично */ } } startMinWatch(); };
  const READY_RE = /Backend library: LWJGL|Reloading ResourceManager|OpenAL initialized|Sound engine started|Created: \d+x\d+/i;
  /* «Игра загрузилась»: звуковой движок стартует в конце загрузки ресурсов, уже после модов.
     Если звук не запустился или строки нет (очень старые версии), срабатывает таймер. */
  const LOADED_RE = /Sound engine started|Error starting SoundSystem|Turning off sounds/i;
  let loaded = false, loadedFallback = null;
  const markLoaded = () => { if (loaded) return; loaded = true; clearTimeout(loadedFallback); if (onLoaded) { try { onLoaded(); } catch { /* не критично */ } } };
  loadedFallback = setTimeout(markLoaded, 15 * 60 * 1000);
  const logLine = l => { onLog(l); if (!ready && READY_RE.test(l)) markReady(); if (!loaded && LOADED_RE.test(l)) markLoaded(); };
  if (OS === 'windows' && child.pid) {
    const script = `$ErrorActionPreference='SilentlyContinue';for($i=0;$i -lt 1500;$i++){$p=Get-Process -Id ${child.pid | 0};if(-not $p){break};if($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle){'READY';break};Start-Sleep -Milliseconds 250}`;
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
      ps.stdout.on('data', d => { if (String(d).includes('READY')) markReady(); });
      ps.on('error', () => { ps = null; });
    } catch { ps = null; }
  }
  fallback = setTimeout(markReady, 5 * 60 * 1000);   // если окно так и не распознали, не оставляем «Запуск» навсегда

  const out = lineFeeder(logLine), err = lineFeeder(logLine);
  child.stdout.on('data', out.push);
  child.stderr.on('data', err.push);
  child.on('error', e => { clearTimeout(loadedFallback); stopWatch(); stopMin(); finishPlay(); running.delete(inst.id); onLog('Ошибка запуска: ' + e.message); onExit(-1); });
  child.on('close', code => { clearTimeout(loadedFallback); stopWatch(); stopMin(); finishPlay(); out.flush(); err.flush(); running.delete(inst.id); onExit(code); });
  return { pid: child.pid };
}
function isRunning(id) { return running.has(id); }
function anyRunning() { return running.size > 0; }

/* ---------- моды из Modrinth в выбранную установку ---------- */
function loadersFor(loader) {
  if (loader === 'quilt') return ['quilt', 'fabric'];
  if (loader === 'vanilla') return [];
  return [loader];
}

async function pickModrinthVersion(projectRef, mc, loaders) {
  const q = new URLSearchParams({ game_versions: JSON.stringify([mc]), loaders: JSON.stringify(loaders) });
  const vs = await fetchJson(`${URLS.modrinth}/project/${encodeURIComponent(projectRef)}/version?${q}`);
  return vs.find(v => v.version_type === 'release') || vs[0] || null;
}

async function installMod({ instanceId, slug }, report) {
  const inst = getInstance(instanceId);
  const loaders = loadersFor(inst.loader);
  if (!loaders.length) throw new Error('В этой установке нет загрузчика модов. Создайте установку с Fabric, Quilt, Forge или NeoForge.');
  const modsDir = path.join(instDir(inst.id), 'mods');
  await fsp.mkdir(modsDir, { recursive: true });

  const installed = [];
  const visited = new Set();
  const known = (loadInstances().find(i => i.id === inst.id) || {}).mods || [];
  const onDisk = m => fs.existsSync(path.join(modsDir, m.file));

  async function one(ref, depth, isDep) {
    if (visited.has(ref) || depth > 4) return;
    visited.add(ref);
    // зависимость, которая уже стоит в этой установке, повторно не качаем и не обновляем
    if (isDep) { const k = known.find(m => (m.projectId === ref || m.slug === ref) && onDisk(m)); if (k) return; }
    const ver = await pickModrinthVersion(ref, inst.mc, loaders);
    if (!ver) {
      if (isDep) return;
      throw new Error(`Для Minecraft ${inst.mc} (${inst.loader}) у этого мода нет подходящей версии`);
    }
    visited.add(ver.project_id);
    const file = ver.files.find(f => f.primary) || ver.files[0];
    if (!file) throw new Error('У версии нет файлов');
    const how = await fetchModFile({ url: file.url, dest: path.join(modsDir, file.filename), sha1: file.hashes && file.hashes.sha1, size: file.size, file: file.filename, isDep, report });
    // обновили мод до другой версии, старый файл убираем, иначе в папке окажутся две копии
    const prev = known.find(m => m.projectId === ver.project_id && m.file !== file.filename);
    if (prev) await fsp.rm(path.join(modsDir, prev.file), { force: true }).catch(() => {});
    let title = ref;
    try { title = (await fetchJson(`${URLS.modrinth}/project/${ver.project_id}`)).title; } catch { /* название необязательно */ }
    installed.push({ projectId: ver.project_id, slug: isDep ? ver.project_id : ref, title, file: file.filename, version: ver.version_number, dependency: !!isDep, cached: how === 'cached' });
    for (const d of ver.dependencies || []) {
      if (d.dependency_type === 'required' && d.project_id && !visited.has(d.project_id)) await one(d.project_id, depth + 1, true);
    }
  }
  await one(slug, 0, false);

  const all = loadInstances();
  const rec = all.find(i => i.id === inst.id);
  rec.mods = (rec.mods || []).filter(m => !installed.some(n => n.projectId === m.projectId)).concat(installed.map(({ cached, ...r }) => r));
  saveInstances(all);
  return installed;
}

/* Установка конкретного файла (строка из списка версий) в mods выбранного экземпляра. Зависимости не подтягиваются. */
async function installModFile({ instanceId, url, filename, title, slug, version }, report) {
  const inst = getInstance(instanceId);
  if (!loadersFor(inst.loader).length) throw new Error('В этой установке нет загрузчика модов. Создайте установку с Fabric, Quilt, Forge или NeoForge.');
  if (!/^https:\/\//i.test(String(url || ''))) throw new Error('Для этой версии нет прямой ссылки на файл');
  let name = path.basename(String(filename || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (!name) name = `${slug || 'mod'}-${version || 'file'}`.replace(/[^\w.\-+]/g, '_');
  if (!/\.jar$/i.test(name)) name += '.jar';
  const modsDir = path.join(instDir(inst.id), 'mods');
  await fsp.mkdir(modsDir, { recursive: true });
  const how = await fetchModFile({ url, dest: path.join(modsDir, name), file: name, isDep: false, report });
  const all = loadInstances();
  const rec = all.find(i => i.id === inst.id);
  const prev = (rec.mods || []).filter(m => m.slug === slug && m.file !== name);
  for (const m of prev) await fsp.rm(path.join(modsDir, m.file), { force: true }).catch(() => {});
  rec.mods = (rec.mods || []).filter(m => m.slug !== slug && m.file !== name)
    .concat([{ projectId: slug || name, slug: slug || name, title: title || name, file: name, version: version || '', dependency: false }]);
  saveInstances(all);
  return [{ projectId: slug || name, slug, title, file: name, version, dependency: false, cached: how === 'cached' }];
}

/* ---------- ресурспаки и шейдеры: обычные .zip в resourcepacks / shaderpacks, загрузчик модов не нужен ---------- */
const RES_DIR = { resourcepack: 'resourcepacks', shader: 'shaderpacks', datapack: 'datapacks' };
const RES_GEN = { resourcepack: 'ресурспака', shader: 'шейдера', datapack: 'датапака' };
const RES_NOM = { resourcepack: 'Ресурспак', shader: 'Шейдер', datapack: 'Датапак' };
const resKind = k => { if (!RES_DIR[k]) throw new Error('Неизвестный тип: ожидался ресурспак, шейдер или датапак'); return k; };

function resFileName(filename, slug, version) {
  let name = path.basename(String(filename || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (!name) name = `${slug || 'pack'}-${version || 'file'}`.replace(/[^\w.\-+]/g, '_');
  if (!/\.zip$/i.test(name)) name += '.zip';
  return name;
}

/* запоминаем, что именно поставили (чтобы при обновлении убрать старую версию того же проекта) */
function rememberPack(instId, kind, rec) {
  const all = loadInstances();
  const inst = all.find(i => i.id === instId);
  if (!inst) return;
  inst.packs = (inst.packs || []).filter(x => !(x.kind === kind && (x.file === rec.file || x.projectId === rec.projectId || (rec.slug && x.slug === rec.slug))))
    .concat([{ kind, ...rec }]);
  saveInstances(all);
}
async function dropOldPack(instId, kind, dir, projectId, slug, keepFile) {
  // тот же проект могли поставить и автоподбором (по id), и из списка версий (по слагу), ищем по обоим признакам
  const prev = ((loadInstances().find(i => i.id === instId) || {}).packs || [])
    .filter(x => x.kind === kind && x.file !== keepFile && (x.projectId === projectId || (slug && x.slug === slug)));
  for (const x of prev) await fsp.rm(path.join(dir, x.file), { force: true }).catch(() => {});
}

/* Версия из списка версий карточки (прямая ссылка на файл) в папку выбранного экземпляра */
async function installResourceFile({ instanceId, kind, url, filename, title, slug, version }, report) {
  resKind(kind);
  const inst = getInstance(instanceId);
  if (!/^https:\/\//i.test(String(url || ''))) throw new Error('Для этой версии нет прямой ссылки на файл');
  const dir = path.join(instDir(inst.id), RES_DIR[kind]);
  await fsp.mkdir(dir, { recursive: true });
  const name = resFileName(filename, slug, version);
  const how = await fetchModFile({ url, dest: path.join(dir, name), file: name, isDep: false, report });
  const projectId = String(slug || name);
  await dropOldPack(inst.id, kind, dir, projectId, String(slug || ''), name);
  rememberPack(inst.id, kind, { projectId, slug: String(slug || ''), title: title || name, file: name, version: version || '' });
  return [{ projectId, slug, title, file: name, version, kind, cached: how === 'cached' }];
}

/* Лучшая версия проекта под Minecraft экземпляра (Modrinth или CurseForge) */
async function installResource({ instanceId, kind, source, slug, cfId }, report) {
  resKind(kind);
  const inst = getInstance(instanceId);
  const label = RES_GEN[kind];
  const dir = path.join(instDir(inst.id), RES_DIR[kind]);
  await fsp.mkdir(dir, { recursive: true });

  if (source === 'curseforge') {
    const id = String(cfId || slug);
    const mod = (await cfRequest(`/mods/${encodeURIComponent(id)}`)).data;
    const file = await cfPickFile(id, inst.mc, []);
    if (!file) throw new Error(`Для Minecraft ${inst.mc} у «${mod.name}» нет подходящей версии на CurseForge. Другие версии можно выбрать в списке версий на карточке.`);
    if (mod.allowModDistribution === false && !file.downloadUrl) {
      throw new Error(`Автор «${mod.name}» запретил скачивание сторонними программами, скачайте файл вручную: ${(mod.links && mod.links.websiteUrl) || 'страница на CurseForge'}`);
    }
    const url = cfFileUrl(file);
    if (!CF_HOST(new URL(url).hostname)) throw new Error('Файл размещён на неизвестном сервере');
    const name = resFileName(path.basename(file.fileName));
    const how = await fetchModFile({ url, dest: path.join(dir, name), sha1: cfSha1(file), size: file.fileLength, file: name, isDep: false, report });
    const projectId = 'cf:' + id;
    await dropOldPack(inst.id, kind, dir, projectId, id, name);
    const rec = { projectId, slug: id, title: mod.name, file: name, version: file.displayName || '', source: 'curseforge' };
    rememberPack(inst.id, kind, rec);
    return [{ ...rec, kind, cached: how === 'cached' }];
  }

  // Modrinth: у ресурспаков и шейдеров нет «загрузчика», подбираем только по версии игры
  const q = new URLSearchParams({ game_versions: JSON.stringify([inst.mc]) });
  const vs = await fetchJson(`${URLS.modrinth}/project/${encodeURIComponent(slug)}/version?${q}`);
  const ver = vs.find(v => v.version_type === 'release') || vs[0];
  if (!ver) throw new Error(`Для Minecraft ${inst.mc} у этого ${label} нет подходящей версии. Другие версии можно выбрать в списке версий на карточке.`);
  const f = ver.files.find(x => x.primary) || ver.files[0];
  if (!f) throw new Error('У версии нет файлов');
  const name = resFileName(f.filename, slug, ver.version_number);
  const how = await fetchModFile({ url: f.url, dest: path.join(dir, name), sha1: f.hashes && f.hashes.sha1, size: f.size, file: name, isDep: false, report });
  let title = slug;
  try { title = (await fetchJson(`${URLS.modrinth}/project/${ver.project_id}`)).title; } catch { /* название необязательно */ }
  const rec = { projectId: ver.project_id, slug: String(slug), title, file: name, version: ver.version_number, source: 'modrinth' };
  await dropOldPack(inst.id, kind, dir, ver.project_id, String(slug), name);
  rememberPack(inst.id, kind, rec);
  return [{ ...rec, kind, cached: how === 'cached' }];
}

/* Установленные ресурспаки или шейдеры экземпляра (zip и папки) */
function listResources(instanceId, kind) {
  resKind(kind);
  const inst = getInstance(instanceId);
  const dir = path.join(instDir(inst.id), RES_DIR[kind]);
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() || /\.zip$/i.test(d.name)).map(d => d.name); } catch { /* папки ещё нет */ }
  const known = new Map(((inst.packs || []).filter(x => x.kind === kind)).map(x => [x.file, x]));
  return names.map(f => { const k = known.get(f) || {}; return { file: f, title: k.title || f, slug: k.slug || '', version: k.version || '' }; });
}

/* Пакетная установка (избранное): ошибка одного мода не останавливает остальные */
async function installMods({ instanceId, slugs }, report) {
  const seen = new Set();
  const list = (slugs || []).map(x => (typeof x === 'string' ? { source: 'modrinth', slug: x } : { source: x.source === 'curseforge' ? 'curseforge' : 'modrinth', slug: String(x.slug || '') }))
    .filter(x => x.slug && !seen.has(x.source + ':' + x.slug) && seen.add(x.source + ':' + x.slug));
  if (!list.length) throw new Error('Нечего устанавливать');
  getInstance(instanceId);
  const results = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    report(`Мод ${i + 1} из ${list.length}: ${it.slug}`, i / list.length);
    try {
      const rp = (t, p, x) => report(null, null, x);
      const done = it.source === 'curseforge' ? await installCfMod({ instanceId, cfId: it.slug }, rp) : await installMod({ instanceId, slug: it.slug }, rp);
      results.push({ slug: it.slug, source: it.source, ok: true, titles: done.map(d => d.title) });
    } catch (e) {
      if (e && e.message === CANCELLED) throw e;   // отмена пользователем, останавливаем весь набор, а не идём к следующему моду
      checkCancel();
      results.push({ slug: it.slug, source: it.source, ok: false, error: e.message });
    }
  }
  report('Готово', 1);
  return results;
}

/* Выключенный мод = файл «имя.jar.disabled» (так делают Prism и Modrinth App): загрузчик его не видит, а лаунчер помнит.
   opts.all: вернуть и выключенные (для списка в настройках экземпляра). Остальным (проверка совместимости, поиск Iris и т. п.) нужны только включённые. */
const DIS = '.disabled';
function listMods(instanceId, opts = {}) {
  const inst = getInstance(instanceId);
  const dir = path.join(instDir(inst.id), 'mods');
  sweepParts(dir);   // *.part в mods быть не должно
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* папки ещё нет */ }
  const on = names.filter(f => f.endsWith('.jar'));
  const off = opts.all ? names.filter(f => f.endsWith('.jar' + DIS)).map(f => f.slice(0, -DIS.length)).filter(f => !on.includes(f)) : [];
  const known = new Map((inst.mods || []).map(m => [m.file, m]));
  // когда файл появился в папке (для фильтра «недавно добавленные»); только для полного списка в настройках
  const addedAt = (f, enabled) => {
    if (!opts.all) return 0;
    try { const st = fs.statSync(path.join(dir, enabled ? f : f + DIS)); return Math.round(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs); } catch { return 0; }
  };
  const row = (f, enabled) => { const k = known.get(f) || {}; return { file: f, enabled, title: k.title || f, dependency: !!k.dependency, slug: k.slug || '', projectId: k.projectId || '', version: k.version || '', added: addedAt(f, enabled) }; };
  return on.map(f => row(f, true)).concat(off.map(f => row(f, false))).sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}

/* file всегда в «включённом» виде (x.jar); на диске файл либо x.jar, либо x.jar.disabled */
async function toggleMod(instanceId, file, enabled) {
  const inst = getInstance(instanceId);
  if (path.basename(file) !== file || !/\.jar$/i.test(file)) throw new Error('Некорректное имя файла');
  if (running.has(inst.id)) throw new Error('Сначала закройте игру: файлы модов сейчас используются');
  const dir = path.join(instDir(inst.id), 'mods');
  const onP = path.join(dir, file), offP = onP + DIS;
  const [from, to] = enabled ? [offP, onP] : [onP, offP];
  if (!fs.existsSync(from)) {
    if (fs.existsSync(to)) return { file, enabled: !!enabled };   // уже в нужном состоянии
    throw new Error('Файл мода не найден в папке mods');
  }
  if (fs.existsSync(to)) throw new Error(`В папке mods уже есть «${path.basename(to)}». Удалите лишнюю копию, потом переключите мод.`);
  await fsp.rename(from, to);
  return { file, enabled: !!enabled };
}

async function removeMod(instanceId, file) {
  const inst = getInstance(instanceId);
  if (path.basename(file) !== file) throw new Error('Некорректное имя файла');
  await fsp.rm(path.join(instDir(inst.id), 'mods', file), { force: true });
  await fsp.rm(path.join(instDir(inst.id), 'mods', file + DIS), { force: true });   // если мод был выключен
  await fsp.rm(path.join(instDir(inst.id), 'mods', file + '.part'), { force: true }).catch(() => {});   // недокачанный остаток
  const all = loadInstances();
  const rec = all.find(i => i.id === inst.id);
  rec.mods = (rec.mods || []).filter(m => m.file !== file);
  saveInstances(all);
}


/* ---------- OptiFine ----------
   Список версий берём из зеркала BMCLAPI (JSON), запасной путь, страница optifine.net/downloads.
   Файл качаем с официального optifine.net (через страницу adloadx с одноразовой ссылкой), запасной, зеркало.
   Кладём в папку mods: так OptiFine работает вместе с Forge. */
const OF = { mirror: 'https://bmclapi2.bangbang93.com/optifine', site: 'https://optifine.net' };
const OF_FILE = /^(preview_)?OptiFine_[0-9A-Za-z.\-]+?_(HD[A-Z_]*?)_([A-Z]\d+(?:_pre\d+)?)\.jar$/;
const ofRank = p => { const m = /^([A-Z])(\d+)/.exec(String(p || '').toUpperCase()); return m ? m[1].charCodeAt(0) * 1000 + parseInt(m[2], 10) : 0; };

function ofItem(mc, file) {
  const m = OF_FILE.exec(file);
  if (!m) return null;
  return { file, mc, type: m[2], patch: m[3], preview: !!m[1] || /_pre\d+$/.test(m[3]) };
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('сервер не отвечает')), ms))]);

async function optifineList(mc) {
  mc = String(mc || '').trim();
  if (!/^[0-9A-Za-z.\-_ ]{3,30}$/.test(mc)) throw new Error('Неверная версия Minecraft');
  const res = await cached('optifine:' + mc, 10 * 60 * 1000, async () => {
    let items = [];
    try {
      const j = await withTimeout(fetchJson(`${OF.mirror}/${encodeURIComponent(mc)}`), 12000);
      items = (Array.isArray(j) ? j : []).map(x => x && x.filename ? ofItem(mc, String(x.filename)) : null).filter(Boolean);
    } catch { /* зеркало недоступно, пробуем официальный сайт */ }
    if (!items.length) {
      try {
        const html = await withTimeout(fetchText(`${OF.site}/downloads`), 15000);
        const seen = new Set();
        for (const m of html.matchAll(/(?:preview_)?OptiFine_[0-9A-Za-z.\-]+?_HD[A-Z_]*?_[A-Z]\d+(?:_pre\d+)?\.jar/g)) {
          if (seen.has(m[0])) continue; seen.add(m[0]);
          const it = ofItem(mc, m[0]);
          if (it && m[0].replace(/^preview_/, '').startsWith(`OptiFine_${mc}_`)) items.push(it);
        }
      } catch { /* список останется пустым */ }
    }
    // сначала стабильные, новее, выше
    items = items.filter(it => it.type.startsWith('HD')).sort((a, b) => (a.preview - b.preview) || (ofRank(b.patch) - ofRank(a.patch)) || (b.type === 'HD_U') - (a.type === 'HD_U'));
    const rec = items.find(x => !x.preview && x.type === 'HD_U') || items.find(x => !x.preview) || null;
    return { mc, versions: items, recommended: rec ? rec.file : null };
  });
  if (!res.versions.length) cache.delete('optifine:' + mc);     // пустой ответ (нет сети) не запоминаем
  return res;
}

function findOptifineFiles(instanceId) {
  const dir = path.join(instDir(instanceId), 'mods');
  try { return fs.readdirSync(dir).filter(f => /optifine/i.test(f) && f.toLowerCase().endsWith('.jar')); } catch { return []; }
}

async function optifineInfo(instanceId) {
  const inst = getInstance(instanceId);
  const info = await optifineList(inst.mc);
  return { ...info, loader: inst.loader, installed: findOptifineFiles(instanceId)[0] || null };
}

async function isZipFile(file) {
  try {
    const h = await fsp.open(file, 'r');
    try { const b = Buffer.alloc(2); await h.read(b, 0, 2, 0); return b[0] === 0x50 && b[1] === 0x4b; } finally { await h.close(); }
  } catch { return false; }
}

async function installOptifine({ instanceId, file }, report) {
  const inst = getInstance(instanceId);
  if (inst.loader === 'vanilla') throw new Error('OptiFine из папки mods работает только вместе с Forge. Сначала выберите загрузчик Forge в настройках экземпляра.');
  const info = await optifineList(inst.mc);
  const item = info.versions.find(v => v.file === file);
  if (!item) throw new Error(`Такой версии OptiFine для Minecraft ${inst.mc} нет`);
  const modsDir = path.join(instDir(inst.id), 'mods');
  await fsp.mkdir(modsDir, { recursive: true });
  const dest = path.join(modsDir, item.file.replace(/^preview_/, ''));

  const sources = [
    async () => {
      const page = await withTimeout(fetchText(`${OF.site}/adloadx?f=${encodeURIComponent(item.file)}`), 15000);
      const m = /href=['"]?(downloadx\?f=[^'" >]+)/i.exec(page);
      if (!m) throw new Error('официальный сайт не отдал ссылку');
      return `${OF.site}/${m[1].replace(/&amp;/g, '&')}`;
    },
    async () => `${OF.mirror}/${encodeURIComponent(item.mc)}/${encodeURIComponent(item.type)}/${encodeURIComponent(item.patch)}`
  ];
  const base = { file: path.basename(dest), dependency: false };
  let lastErr = null, ok = false;
  for (const getUrl of sources) {
    try {
      const url = await getUrl();
      await fsp.rm(dest, { force: true });
      await fetchModFile({ url, dest, file: base.file, report });
      if (!(await isZipFile(dest))) { await fsp.rm(dest, { force: true }); throw new Error('сервер вернул не jar-файл'); }
      ok = true; break;
    } catch (e) {
      if (String(e.message).includes(CANCELLED)) throw e;
      lastErr = e;
    }
  }
  if (!ok) throw new Error(`Не удалось скачать OptiFine: ${lastErr ? lastErr.message : 'нет источника'}`);

  // прежние файлы OptiFine убираем, две копии в папке mods ломают запуск
  for (const f of findOptifineFiles(inst.id)) if (f !== base.file) await fsp.rm(path.join(modsDir, f), { force: true }).catch(() => {});
  const all = loadInstances();
  const rec = all.find(i => i.id === inst.id);
  rec.mods = (rec.mods || []).filter(m => m.projectId !== 'optifine').concat([{
    projectId: 'optifine', slug: 'optifine', title: `OptiFine ${item.mc} ${item.type} ${item.patch}`,
    file: base.file, version: `${item.type}_${item.patch}`, dependency: false
  }]);
  saveInstances(all);
  return { file: base.file, title: `OptiFine ${item.mc} ${item.type} ${item.patch}`, loader: inst.loader };
}

/* ---------- проверка совместимости файлов в папке mods ----------
   Читаем метаданные из самих .jar (fabric.mod.json, quilt.mod.json, mods.toml, mcmod.info),
   поэтому проверка видит и те моды, что положены в папку вручную. Результат по файлу кэшируется. */
const Compat = require('../site/compat.js');
const jarCache = new Map();   // путь|размер|время → разобранные метаданные
const SYSTEM_IDS = new Set(['minecraft', 'java', 'forge', 'neoforge', 'fabricloader', 'fabric-loader', 'quilt_loader', 'quilt-loader', 'fabric-language-kotlin-placeholder']);

function parseToml(text) {
  const ids = [], deps = [];
  const blocks = text.split(/^\s*\[\[/m).slice(1);
  for (const b of blocks) {
    const head = b.slice(0, b.indexOf(']]')).trim();
    const get = k => { const m = b.match(new RegExp('^\\s*' + k + '\\s*=\\s*["\']([^"\']*)["\']', 'm')); return m ? m[1] : null; };
    if (head === 'mods') { const id = get('modId'); if (id) ids.push(id); }
    else if (head.startsWith('dependencies')) {
      const id = get('modId'); if (!id) continue;
      const mand = (b.match(/^\s*mandatory\s*=\s*(true|false)/m) || [])[1];
      const type = get('type');   // NeoForge: required | optional | incompatible | discouraged
      deps.push({ id, required: type ? type === 'required' : mand === 'true', incompatible: type === 'incompatible' });
    }
  }
  return { ids, deps };
}
const rangeAny = r => r == null || r === '*' || r === '' || (Array.isArray(r) && r.some(x => x === '*'));

/* Моды внутри моды (META-INF/jarjar у Forge/NeoForge, META-INF/jars у Fabric): «обёртки» вроде *-standalone.jar
   сами не описывают мод, а несут его внутри. Без этого лаунчер не видел такой мод и ругался на «недостающую» зависимость. */
function nestedInfo(AdmZip, zip, depth) {
  const out = { ids: [], loaders: [] };
  if (depth > 2) return out;
  let entries = [];
  try { entries = zip.getEntries(); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory || !/^META-INF\/(jarjar|jars)\/[^/]+\.jar$/i.test(e.entryName) || e.header.size > 64 * MB) continue;
    try {
      const z = new AdmZip(e.getData());
      const t = n => { const x = z.getEntry(n); return x ? z.readAsText(x).replace(/^\uFEFF/, '') : null; };
      let fab = null; try { fab = JSON.parse(t('fabric.mod.json') || 'null'); } catch { /* не JSON */ }
      if (fab && fab.id) { out.ids.push(fab.id, ...(Array.isArray(fab.provides) ? fab.provides : [])); out.loaders.push('fabric'); }
      for (const [n, ld] of [['META-INF/neoforge.mods.toml', 'neoforge'], ['META-INF/mods.toml', 'forge']]) {
        const x = t(n); if (!x) continue;
        const tm = parseToml(x);
        if (tm.ids.length) { out.ids.push(...tm.ids); out.loaders.push(ld); }
      }
      const deeper = nestedInfo(AdmZip, z, depth + 1);
      out.ids.push(...deeper.ids); out.loaders.push(...deeper.loaders);
    } catch { /* вложенный архив не читается, пропускаем */ }
  }
  return out;
}

function readJar(file, st) {
  const key = file + '|' + st.size + '|' + st.mtimeMs;
  if (jarCache.has(key)) return jarCache.get(key);
  const meta = { loaders: [], ids: [], nestedIds: [], title: '', version: '', depends: [], breaks: [], conflicts: [], nested: [] };
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(file);
    const text = n => { const e = zip.getEntry(n); return e ? zip.readAsText(e).replace(/^\uFEFF/, '') : null; };
    const json = n => { const t = text(n); if (t == null) return null; try { return JSON.parse(t); } catch { return null; } };
    const fab = json('fabric.mod.json');
    if (fab && fab.id) {
      meta.loaders.push('fabric'); meta.ids.push(fab.id, ...(Array.isArray(fab.provides) ? fab.provides : []));
      meta.title = fab.name || fab.id; meta.version = fab.version || '';
      Object.keys(fab.depends || {}).forEach(d => meta.depends.push(d));
      Object.entries(fab.breaks || {}).forEach(([d, r]) => meta.breaks.push({ id: d, any: rangeAny(r) }));
      Object.entries(fab.conflicts || {}).forEach(([d, r]) => meta.conflicts.push({ id: d, any: rangeAny(r) }));
      (fab.jars || []).forEach(j => j && j.file && meta.nested.push(path.basename(j.file)));
    }
    const q = json('quilt.mod.json');
    if (q && q.quilt_loader && q.quilt_loader.id) {
      const ql = q.quilt_loader;
      meta.loaders.push('quilt'); meta.ids.push(ql.id, ...((ql.provides || []).map(p => (typeof p === 'string' ? p : p.id))));
      if (!meta.title) meta.title = (q.quilt_loader.metadata && q.quilt_loader.metadata.name) || ql.id;
      meta.version = meta.version || ql.version || '';
      (ql.depends || []).forEach(d => { const id = typeof d === 'string' ? d : d.id; if (id && !(d && d.optional)) meta.depends.push(id); });
      (ql.jars || []).forEach(j => meta.nested.push(path.basename(String(j))));
    }
    for (const [n, ld] of [['META-INF/neoforge.mods.toml', 'neoforge'], ['META-INF/mods.toml', 'forge']]) {
      const t = text(n); if (!t) continue;
      const tm = parseToml(t);
      if (!tm.ids.length) continue;
      meta.loaders.push(ld); meta.ids.push(...tm.ids);
      tm.deps.forEach(d => { if (d.incompatible) meta.breaks.push({ id: d.id, any: false }); else if (d.required && !SYSTEM_IDS.has(d.id)) meta.depends.push(d.id); });
      if (!meta.title) { const m = t.match(/^\s*displayName\s*=\s*["']([^"']+)["']/m); meta.title = m ? m[1] : tm.ids[0]; }
      if (!meta.version) { const m = t.match(/^\s*version\s*=\s*["']([^"'$][^"']*)["']/m); if (m) meta.version = m[1]; }
    }
    if (!meta.loaders.length) {   // старые Forge-моды
      const mc = json('mcmod.info');
      const arr = Array.isArray(mc) ? mc : mc && Array.isArray(mc.modList) ? mc.modList : [];
      if (arr.length && arr[0].modid) { meta.loaders.push('forge'); meta.ids.push(...arr.map(x => x.modid).filter(Boolean)); meta.title = arr[0].name || arr[0].modid; meta.version = arr[0].version || ''; }
    }
    const inner = nestedInfo(AdmZip, zip, 0);
    if (inner.ids.length) meta.nestedIds = [...new Set(inner.ids)];
    if (!meta.loaders.length && inner.loaders.length) meta.loaders = [...new Set(inner.loaders)];   // «обёртка»: загрузчик берём у вложенного мода
    if (!meta.title && meta.nestedIds.length) meta.title = meta.nestedIds[0];
  } catch { meta.broken = true; }
  meta.ids = [...new Set(meta.ids)];
  if (jarCache.size > 3000) jarCache.clear();
  jarCache.set(key, meta);
  return meta;
}

async function checkMods(instanceId) {
  const inst = getInstance(instanceId);
  const dir = path.join(instDir(inst.id), 'mods');
  let names = [];
  try { names = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.jar')); } catch { /* папки ещё нет */ }
  const files = [];
  for (const f of names) {
    const full = path.join(dir, f);
    let st; try { st = fs.statSync(full); } catch { continue; }
    const meta = readJar(full, st);
    let sha1 = null; try { sha1 = await sha1File(full); } catch { /* файл мог исчезнуть */ }
    files.push({ file: f, sha1, ...meta });
  }
  const issues = [];
  const add = i => issues.push(i);
  const nm = f => files.find(x => x.file === f);
  const label = f => (f.title && f.title !== f.file ? `${f.title} (${f.file})` : f.file);

  // 1. побайтово одинаковые файлы под разными именами
  const bySha = new Map();
  files.forEach(f => { if (f.sha1) (bySha.get(f.sha1) || bySha.set(f.sha1, []).get(f.sha1)).push(f); });
  const identical = new Set();
  for (const g of bySha.values()) if (g.length > 1) {
    g.forEach(f => identical.add(f.file));
    add({ level: 'error', code: 'identical', title: 'Одинаковые файлы',
      text: `Это один и тот же файл под разными именами: ${g.map(f => f.file).join(', ')}. Игра увидит два одинаковых мода и не запустится, оставьте один.`, mods: g.map(f => f.file) });
  }

  // 2. один id мода в нескольких разных файлах (две версии одного мода)
  const byId = new Map();
  files.forEach(f => f.ids.forEach(id => (byId.get(id) || byId.set(id, []).get(id)).push(f)));
  const reported = new Set();
  for (const [id, g] of byId) {
    const uniq = g.filter(f => !identical.has(f.file));
    const key = uniq.map(f => f.file).sort().join('|');
    if (uniq.length < 2 || reported.has(key)) continue;
    // «provides» у разных модов может совпадать намеренно, считаем дублем, только если у обоих это основной id
    if (!uniq.every(f => f.ids[0] === id)) continue;
    reported.add(key);
    add({ level: 'error', code: 'dupid', title: 'Две копии одного мода',
      text: `В папке две версии мода «${id}»: ${uniq.map(f => f.file + (f.version ? ' (' + f.version + ')' : '')).join(' и ')}. Загрузчик остановит запуск, удалите лишнюю, обычно старую.`, mods: uniq.map(f => f.file) });
  }

  // 3. загрузчик установки и загрузчик мода
  if (inst.loader && inst.loader !== 'vanilla') {
    const bad = [], maybe = [];
    for (const f of files) {
      if (!f.loaders.length || f.broken) continue;
      if (f.loaders.includes(inst.loader) || (inst.loader === 'quilt' && f.loaders.includes('fabric'))) continue;
      if (inst.loader === 'neoforge' && f.loaders.includes('forge')) maybe.push(f); else bad.push(f);
    }
    if (bad.length) add({ level: 'error', code: 'loader', title: 'Мод для другого загрузчика',
      text: `Установка использует ${Compat.LD_NAME(inst.loader)}, а эти моды сделаны для другого загрузчика и не загрузятся: ${bad.map(f => `${f.file}, ${f.loaders.map(Compat.LD_NAME).join('/')}`).join('; ')}.`, mods: bad.map(f => f.file) });
    if (maybe.length) add({ level: 'warn', code: 'loader', title: 'Мод для Forge в NeoForge',
      text: `Новые версии NeoForge не читают моды старого Forge: ${maybe.map(f => f.file).join(', ')}. На Minecraft 1.20.1 такие моды ещё работают.`, mods: maybe.map(f => f.file) });
  }

  // 4. не хватает обязательных модов
  const provided = new Set(); files.forEach(f => { f.ids.forEach(id => provided.add(id)); (f.nestedIds || []).forEach(id => provided.add(id)); });
  const fileNorms = files.map(f => Compat.norm(String(f.file).replace(/\.jar$/i, '')));
  const nestedNorm = files.flatMap(f => f.nested.map(Compat.norm));
  const missing = new Map();
  for (const f of files) for (let d of f.depends) {
    if (d === 'fabric' || /^fabric-.*-v\d+$|^fabric-api-base$/.test(d)) d = 'fabric-api';   // модули Fabric API = сам Fabric API
    if (SYSTEM_IDS.has(d) || provided.has(d)) continue;
    if (/^quilted_fabric_api|^qsl|^quilt_/.test(d) && (provided.has('quilted_fabric_api') || provided.has('qsl'))) continue;
    if (nestedNorm.some(n => n.includes(Compat.norm(d)))) continue;                 // вложенный jar внутри самого мода
    { const dn = Compat.norm(d); if (dn.length >= 4 && fileNorms.some(n => n.includes(dn))) continue; }   // id совпадает с именем файла: мод на месте, даже если описание не прочиталось
    (missing.get(d) || missing.set(d, []).get(d)).push(f.file);
  }
  for (const [d, who] of missing) {
    const name = d === 'fabric-api' ? 'Fabric API' : d;
    add({ level: 'warn', code: 'missing', depId: d, title: `Не хватает «${name}»`,
      text: `Для работы ${who.length > 1 ? 'модов' : 'мода'} ${who.join(', ')} нужен «${name}», но его нет в папке. Установите его, иначе игра может не запуститься.`, mods: who });
  }

  // 5. моды, сами объявившие несовместимость
  for (const f of files) {
    for (const b of f.breaks) if (provided.has(b.id) && !f.ids.includes(b.id)) {
      const other = files.find(x => x !== f && x.ids.includes(b.id));
      add({ level: b.any ? 'error' : 'warn', code: 'breaks', title: 'Мод объявил несовместимость',
        text: `${f.file} заявляет, что не работает с «${b.id}»${other ? ' (' + other.file + ')' : ''}${b.any ? '' : ' определённых версий, проверьте версию'}.`, mods: [f.file, other && other.file].filter(Boolean) });
    }
    for (const c of f.conflicts) if (provided.has(c.id) && !f.ids.includes(c.id)) {
      const other = files.find(x => x !== f && x.ids.includes(c.id));
      add({ level: 'warn', code: 'conflict', title: 'Возможный конфликт',
        text: `${f.file} предупреждает о возможных проблемах вместе с «${c.id}»${other ? ' (' + other.file + ')' : ''}.`, mods: [f.file, other && other.file].filter(Boolean) });
    }
  }

  // 6. известные конфликты между разными модами
  const entries = files.map(f => ({ title: label(f), tokens: Compat.tokensOf({ ids: f.ids, title: f.title, slug: String(f.file).split(/[-_+0-9]/)[0] }) }));
  Compat.evaluateRules(entries).forEach(add);

  const broken = files.filter(f => f.broken);
  if (broken.length) add({ level: 'warn', code: 'broken', title: 'Файл не читается',
    text: `Не удалось прочитать как архив: ${broken.map(f => f.file).join(', ')}. Возможно, скачивание прервалось, удалите и скачайте заново.`, mods: broken.map(f => f.file) });
  const unknown = files.filter(f => !f.loaders.length && !f.broken);
  if (unknown.length) add({ level: 'info', code: 'unknown', title: 'Не удалось определить загрузчик',
    text: `В этих файлах нет описания мода, проверить их нельзя: ${unknown.map(f => f.file).join(', ')}.`, mods: unknown.map(f => f.file) });

  // игнорируемые проблемы: пользователь отметил их кнопкой «Игнорировать», они больше не показываются
  issues.forEach(i => { i.key = issueKey(i); });
  const ign = new Set(inst.ignoredIssues || []);
  const shown = issues.filter(i => !ign.has(i.key));
  return { scanned: files.length, issues: Compat.sortIssues(shown), ignored: issues.length - shown.length, loader: inst.loader, mc: inst.mc };
}

/* Устойчивый ключ проблемы: не зависит от порядка и текста. Для «не хватает» это сама зависимость, для остальных тип + файлы. */
function issueKey(i) {
  if (i.depId) return 'missing|' + i.depId;
  const mods = (i.mods || []).map(String).sort().join(',');
  return (i.code || 'issue') + '|' + (mods || crypto.createHash('sha1').update(String(i.title) + String(i.text)).digest('hex').slice(0, 12));
}
/* on=true добавляет ключи в список игнорируемых, on=false убирает их, reset=true очищает список целиком */
function setIgnoredIssues(instanceId, keys, on, reset) {
  const all = loadInstances();
  const rec = all.find(i => i.id === instanceId);
  if (!rec) throw new Error('Установка не найдена');
  let list = new Set(reset ? [] : (rec.ignoredIssues || []));
  for (const k of (Array.isArray(keys) ? keys : [])) { const key = String(k).slice(0, 300); if (on) list.add(key); else list.delete(key); }
  rec.ignoredIssues = [...list].slice(-500);
  saveInstances(all);
  return rec.ignoredIssues.length;
}

/* ---------- настройки экземпляра и скриншоты ---------- */
const ICON_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
function clearIconFiles(id, rec) {
  try { for (const f of fs.readdirSync(instDir(id))) if (/^icon\.(png|jpe?g|webp|gif)$/i.test(f)) fs.rmSync(path.join(instDir(id), f), { force: true }); } catch { /* нет папки */ }
  if (rec) rec.iconFile = null;
}
/* аватарка из файла: копируется в папку экземпляра */
function setIconFile(id, src) {
  const ext = path.extname(String(src || '')).toLowerCase();
  if (!ICON_EXT.includes(ext)) throw new Error('Нужно изображение PNG, JPG, WEBP или GIF');
  const st = fs.statSync(src);
  if (!st.isFile() || st.size > 3 * MB) throw new Error('Картинка должна быть не больше 3 МБ');
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  if (!rec) throw new Error('Установка не найдена');
  fs.mkdirSync(instDir(id), { recursive: true });
  clearIconFiles(id, rec);
  const name = 'icon' + ext;
  fs.copyFileSync(src, path.join(instDir(id), name));
  rec.iconFile = name; rec.iconPreset = null;
  saveInstances(all);
  return rec;
}
function clearIcon(id) {
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  if (!rec) throw new Error('Установка не найдена');
  clearIconFiles(id, rec); rec.iconPreset = null;
  saveInstances(all);
  return rec;
}

const BG_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
function clearBgFiles(id, rec) {
  try { for (const f of fs.readdirSync(instDir(id))) if (/^background\.(png|jpe?g|webp|gif)$/i.test(f)) fs.rmSync(path.join(instDir(id), f), { force: true }); } catch { /* нет папки */ }
  if (rec) rec.bgFile = null;
}
/* свой фон вместо скриншотов: копия картинки в папке экземпляра */
function setBgFile(id, src) {
  const ext = path.extname(String(src || '')).toLowerCase();
  if (!BG_EXT.includes(ext)) throw new Error('Нужно изображение PNG, JPG, WEBP или GIF');
  const st = fs.statSync(src);
  if (!st.isFile() || st.size > 15 * MB) throw new Error('Картинка должна быть не больше 15 МБ');
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  if (!rec) throw new Error('Установка не найдена');
  fs.mkdirSync(instDir(id), { recursive: true });
  clearBgFiles(id, rec);
  const name = 'background' + ext;
  fs.copyFileSync(src, path.join(instDir(id), name));
  rec.bgFile = name; rec.bgMode = 'custom';
  saveInstances(all);
  return rec;
}
function clearBg(id) {
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  if (!rec) throw new Error('Установка не найдена');
  clearBgFiles(id, rec); rec.bgMode = 'screens';
  saveInstances(all);
  return rec;
}
/* что показывать на фоне главной: адреса картинок только этого экземпляра */
function backgroundFor(id) {
  const inst = getInstance(id);
  const mode = inst.bgMode || (inst.showScreens === false ? 'none' : 'screens');
  if (mode === 'none') return [];
  if (mode === 'custom' && inst.bgFile) {
    const f = path.join(instDir(id), inst.bgFile);
    try { return [pathToFileURL(f).href + '?v=' + Math.floor(fs.statSync(f).mtimeMs)]; } catch { return []; }
  }
  return listScreenshots(id).map(f => pathToFileURL(f).href);
}

function updateInstance(id, patch) {
  const all = loadInstances();
  const rec = all.find(i => i.id === id);
  if (!rec) throw new Error('Установка не найдена');
  if (patch && typeof patch.name === 'string') {
    const n = patch.name.trim().slice(0, 40);
    if (n) rec.name = n;
  }
  if (patch && patch.ramAuto != null) rec.ramAuto = !!patch.ramAuto;
  if (patch) {
    if (patch.bgMode != null) {
      if (!['screens', 'custom', 'none'].includes(patch.bgMode)) throw new Error('Неизвестный режим фона');
      if (patch.bgMode === 'custom' && !rec.bgFile) throw new Error('Сначала добавьте изображение для фона');
      rec.bgMode = patch.bgMode;
    }
    if (patch.slideSeconds != null) rec.slideSeconds = Math.max(3, Math.min(60, parseInt(patch.slideSeconds, 10) || 7));
    if (typeof patch.iconPreset === 'string') { rec.iconPreset = patch.iconPreset.slice(0, 24) || null; if (rec.iconPreset) clearIconFiles(id, rec); }
  }
  if (patch && patch.ram != null) {
    const r = parseInt(patch.ram, 10);
    if (!Number.isFinite(r)) throw new Error('Некорректный объём памяти');
    rec.ram = clampRam(r);
  }
  saveInstances(all);
  return rec;
}

/* Новейшие скриншоты игры: одного экземпляра (id) или всех экземпляров */
function listScreenshots(id, limit = 14) {
  const insts = id ? [getInstance(id)] : listInstances();
  const found = [];
  for (const inst of insts) {
    const dir = path.join(instDir(inst.id), 'screenshots');
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!/\.(png|jpe?g)$/i.test(n)) continue;
      const file = path.join(dir, n);
      try { found.push({ file, t: fs.statSync(file).mtimeMs }); } catch { /* файл исчез */ }
    }
  }
  return found.sort((a, b) => b.t - a.t).slice(0, limit).map(x => x.file);
}

/* ---------- сборки Modrinth (.mrpack) ---------- */
const PACK_HOSTS = ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com'];
const PACK_LOADERS = { 'fabric-loader': 'fabric', 'quilt-loader': 'quilt', forge: 'forge', neoforge: 'neoforge' };

function readMrpack(file) {
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(file); } catch { throw new Error('Не удаётся открыть файл: это не .mrpack'); }
  const entry = zip.getEntry('modrinth.index.json');
  if (!entry) throw new Error('В архиве нет modrinth.index.json, это не сборка Modrinth (.mrpack)');
  let index;
  try { index = JSON.parse(entry.getData().toString('utf8')); } catch { throw new Error('Повреждён modrinth.index.json'); }
  if (index.game !== 'minecraft') throw new Error('Сборка не для Minecraft');
  if (index.formatVersion !== 1) throw new Error(`Неподдерживаемая версия формата сборки: ${index.formatVersion}`);
  const deps = index.dependencies || {};
  if (!deps.minecraft) throw new Error('В сборке не указана версия Minecraft');
  const key = Object.keys(PACK_LOADERS).find(k => deps[k]);
  return {
    zip, index, mc: deps.minecraft,
    loader: key ? PACK_LOADERS[key] : 'vanilla', loaderVersion: key ? deps[key] : null,
    name: String(index.name || 'Сборка').slice(0, 40)
  };
}

/* путь внутри папки экземпляра; выход за её пределы запрещён */
function packDest(base, rel) {
  const r = String(rel || '').replace(/\\/g, '/');
  if (!r || r.startsWith('/') || /^[a-zA-Z]:/.test(r) || r.split('/').includes('..')) throw new Error(`Небезопасный путь в сборке: ${rel}`);
  const full = path.resolve(base, r);
  if (!full.startsWith(path.resolve(base) + path.sep)) throw new Error(`Небезопасный путь в сборке: ${rel}`);
  return full;
}

/* файлы сборки, нужные клиенту, с проверкой путей и серверов до начала установки */
function mrpackFiles(pack) {
  const files = (pack.index.files || []).filter(f => !(f.env && f.env.client === 'unsupported'));
  for (const f of files) {
    packDest('/x', f.path);                                  // проверка пути до начала установки
    const urls = (f.downloads || []);
    if (!urls.length) throw new Error(`Нет адреса загрузки для ${f.path}`);
    if (!urls.some(u => { try { const h = new URL(u); return h.protocol === 'https:' && PACK_HOSTS.includes(h.hostname); } catch { return false; } })) {
      throw new Error(`Файл ${f.path} размещён на неразрешённом сервере`);
    }
  }
  return files;
}

async function packVersions(slug) {
  const proj = await fetchJson(`${URLS.modrinth}/project/${encodeURIComponent(slug)}`);
  if (proj.project_type !== 'modpack') throw new Error('Это не сборка');
  const vs = await fetchJson(`${URLS.modrinth}/project/${encodeURIComponent(slug)}/version`);
  return vs.filter(v => (v.files || []).some(f => /\.mrpack$/i.test(f.filename)))
    .map(v => ({ id: v.id, name: v.name, number: v.version_number, type: v.version_type, mc: v.game_versions || [], loaders: v.loaders || [], date: v.date_published }));
}


/* Скачивание файлов сборки .mrpack в папку экземпляра. added: сюда попадают пути новых файлов (для отката при ошибке). */
async function downloadMrpackFiles(files, dir, { report, onFile, from = 0.6, span = 0.35, added }) {
  let done = 0;
  await pool(files, 4, async f => {
    const dest = packDest(dir, f.path);
    const existed = fs.existsSync(dest);
    let lastErr;
    for (const url of f.downloads) {
      let h; try { h = new URL(url); } catch { continue; }
      if (h.protocol !== 'https:' || !PACK_HOSTS.includes(h.hostname)) continue;
      try {
        const name = path.basename(f.path);
        if (onFile) onFile({ file: name, received: 0, total: f.fileSize || 0 });
        await download(url, dest, {
          sha1: f.hashes && f.hashes.sha1,
          onProgress: (g, t) => onFile && onFile({ file: name, received: g, total: t || f.fileSize || 0 })
        });
        if (onFile) onFile({ file: name, received: 1, total: 1, done: true });
        lastErr = null; break;
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw new Error(`Не удалось скачать ${f.path}: ${lastErr.message}`);
    if (added && !existed) added.push(dest);
    done++; report(`Скачано файлов: ${done} из ${files.length}`, from + span * done / files.length);
  });
}

/* Файлы из overrides сборки. keepUser: при обновлении не трогать настройки игрока, серверы, миры и скриншоты. */
const USER_FILES = /^(options(of|shaders)?\.txt|servers\.dat(_old)?|saves\/|screenshots\/|logs\/|crash-reports\/)/i;
async function applyOverrides(zip, prefixes, dir, { keepUser = false } = {}) {
  for (const prefix of prefixes) {
    for (const e of zip.getEntries()) {
      if (e.isDirectory || !e.entryName.startsWith(prefix)) continue;
      const rel = e.entryName.slice(prefix.length);
      const dest = packDest(dir, rel);
      if (keepUser && USER_FILES.test(rel.replace(/\\/g, '/')) && fs.existsSync(dest)) continue;
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, e.getData());
    }
  }
}
const applyMrpackOverrides = (pack, dir, o) => applyOverrides(pack.zip, ['overrides/', 'client-overrides/'], dir, o);

/* скачанный файл сборки удаляется после установки вместе с пустой папкой packs */
function dropTempPack(file) { fsp.rm(file, { force: true }).then(() => fsp.rmdir(path.dirname(file))).catch(() => {}); }

async function fetchPackFile({ slug, versionId }, report) {
  const vs = await fetchJson(`${URLS.modrinth}/project/${encodeURIComponent(slug)}/version`);
  const ver = (versionId && vs.find(v => v.id === versionId)) || vs.find(v => v.version_type === 'release') || vs[0];
  if (!ver) throw new Error('У сборки нет версий');
  const f = (ver.files || []).find(x => /\.mrpack$/i.test(x.filename) && x.primary) || (ver.files || []).find(x => /\.mrpack$/i.test(x.filename));
  if (!f) throw new Error('У этой версии нет файла .mrpack');
  const dest = path.join(DIRS.root, 'packs', crypto.randomBytes(3).toString('hex') + '-' + path.basename(f.filename));
  report(`Скачиваю сборку ${f.filename}`, 0.01);
  await download(f.url, dest, { sha1: f.hashes && f.hashes.sha1 });
  return { dest, ver };
}

/* Установка сборки: новый экземпляр с нужной версией игры и загрузчиком, затем файлы сборки и overrides.
   opts: { file }, локальный .mrpack, или { slug, versionId }, сборка с Modrinth. */
async function installMrpack(opts, report, onLog, onFile) {
  let file = opts.file, temp = false, origin = null;
  if (!file) {
    if (!opts.slug) throw new Error('Не указана сборка');
    const got = await fetchPackFile(opts, report); file = got.dest; temp = true;
    origin = { source: 'modrinth', slug: String(opts.slug), projectId: got.ver.project_id, versionId: got.ver.id };
  }
  const pack = readMrpack(file);
  const files = mrpackFiles(pack);
  report(`Сборка «${pack.name}»: Minecraft ${pack.mc}, ${LOADER_NAMES[pack.loader] || 'Vanilla'}`, 0.02);
  let inst = null;
  try {
    inst = await module.exports.createInstance({ name: pack.name, mc: pack.mc, loader: pack.loader, loaderVersion: pack.loaderVersion, exactLoader: true, ramAuto: true },
      (t, p) => report(t, 0.02 + 0.58 * p), onLog);
    const dir = instDir(inst.id);
    await downloadMrpackFiles(files, dir, { report, onFile, from: 0.6, span: 0.35 });
    report('Копирую настройки и файлы сборки', 0.96);
    await applyMrpackOverrides(pack, dir);
    const all = loadInstances(); const rec = all.find(i => i.id === inst.id);
    rec.pack = { name: pack.name, version: String(pack.index.versionId || ''), files: files.length, ...(origin || {}), managed: files.map(f => f.path) };
    saveInstances(all);
    report('Сборка установлена', 1);
    return { ...rec, files: files.length };
  } catch (e) {
    if (inst) { try { await deleteInstance(inst.id); } catch { /* уже удалена */ } }
    throw e;
  } finally {
    if (temp) dropTempPack(file);
  }
}

/* ---------- CurseForge (API-ключ встроен: src/curseforge-key.js) ---------- */
const CF = { base: 'https://api.curseforge.com/v1', game: 432, classMods: 6, classPacks: 4471, classResPacks: 12, classShaders: 6552, classDataPacks: 6945 };
/* раздел CurseForge по виду карточки: моды, сборки, ресурспаки (Texture Packs), шейдеры */
const cfClass = kind => (kind === 'modpack' ? CF.classPacks : kind === 'resourcepack' ? CF.classResPacks : kind === 'shader' ? CF.classShaders : kind === 'datapack' ? CF.classDataPacks : CF.classMods);
const CF_PATH = { mod: 'mc-mods', modpack: 'modpacks', resourcepack: 'texture-packs', shader: 'shaders', datapack: 'data-packs' };
const CF_LOADER = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };
const CF_LOADER_NAME = { 1: 'forge', 4: 'fabric', 5: 'quilt', 6: 'neoforge' };
const CF_SORT = { relevance: 2, downloads: 6, follows: 12, updated: 3, newest: 11 };
let cfKeyProvider = () => null;
function setCurseKeyProvider(fn) { cfKeyProvider = fn; }
function hasCurseKey() { return !!cfKeyProvider(); }

async function cfRequest(pathname, { params, body } = {}) {
  const key = cfKeyProvider();
  if (!key) throw new Error('CurseForge недоступен: в приложение не встроен API-ключ');
  const url = CF.base + pathname + (params ? '?' + new URLSearchParams(params) : '');
  const r = await netFetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': key, Accept: 'application/json', 'User-Agent': UA, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (r.status === 401 || r.status === 403) throw new Error('CurseForge отклонил встроенный API-ключ (src/curseforge-key.js)');
  if (r.status === 429) throw new Error('CurseForge: слишком много запросов, подождите минуту');
  if (!r.ok) throw new Error(`CurseForge ответил ${r.status}`);
  return (await r.json());
}

/* У шейдеров CurseForge нет загрузчика (modLoader = 0): движки Iris, OptiFine, Oculus, Canvas указаны
   среди «версий игры» файлов, как метки. Достаём их оттуда, чтобы карточки были как у Modrinth. */
const CF_ENGINES = /^(iris|oculus|optifine|canvas)\b/i;
function cfShaderEngines(m) {
  const found = new Set();
  const add = v => { const x = String(v || '').trim().match(CF_ENGINES); if (x) found.add(x[1].toLowerCase()); };
  for (const f of m.latestFiles || []) (f.gameVersions || []).forEach(add);
  for (const f of m.latestFiles || []) (f.sortableGameVersions || []).forEach(v => { add(v.gameVersionName); add(v.gameVersion); });
  return ['iris', 'oculus', 'optifine', 'canvas'].filter(e => found.has(e));
}

/* карточка в общем формате сайта */
function cfCard(m, kind) {
  const idx = m.latestFilesIndexes || [];
  const loaders = kind === 'shader' ? cfShaderEngines(m) : [...new Set(idx.map(x => CF_LOADER_NAME[x.modLoader]).filter(Boolean))];
  const versions = [...new Set(idx.map(x => x.gameVersion).filter(v => /^\d+\.\d+/.test(v)))];
  return {
    id: `curseforge:${m.id}`, slug: m.slug, cfId: m.id, title: m.name,
    author: (m.authors && m.authors[0] && m.authors[0].name) || 'CurseForge',
    desc: m.summary || '', icon: (m.logo && (m.logo.thumbnailUrl || m.logo.url)) || null,
    cover: (m.screenshots && m.screenshots[0] && m.screenshots[0].url) || null,
    downloads: m.downloadCount || 0, follows: m.thumbsUpCount || 0,
    categories: (m.categories || []).map(c => c.name),
    loaders, versions, updated: m.dateModified || m.dateReleased || '',
    url: (m.links && m.links.websiteUrl) || `https://www.curseforge.com/minecraft/${CF_PATH[kind] || 'mc-mods'}/${m.slug}`,
    source: 'curseforge', kind, distributable: m.allowModDistribution !== false
  };
}

async function cfSearch({ query, kind, category, loader, gameVersion, sort, offset, limit }) {
  const p = {
    gameId: CF.game, classId: cfClass(kind),
    sortField: CF_SORT[sort] || 6, sortOrder: 'desc', index: Math.max(0, offset | 0), pageSize: Math.min(50, limit || 24)
  };
  query = String(query || '').trim();
  if (query) p.searchFilter = query;
  if (p.index + p.pageSize > 10000) return { total: 10000, items: [] };
  if (category) p.categoryId = category;
  if (gameVersion) p.gameVersion = gameVersion;
  /* загрузчик есть только у модов и сборок: у ресурспаков и шейдеров CurseForge с ним ничего не находит */
  if (CF_LOADER[loader] && (kind === 'mod' || kind === 'modpack' || !kind)) p.modLoaderType = CF_LOADER[loader];
  const j = await cfRequest('/mods/search', { params: p });
  const pg = j.pagination || {};
  return { total: Math.min(pg.totalCount != null ? pg.totalCount : (j.data || []).length, 10000), items: (j.data || []).map(m => cfCard(m, kind)) };
}

async function cfCategories(kind) {
  const j = await cfRequest('/categories', { params: { gameId: CF.game, classId: cfClass(kind) } });
  return (j.data || []).filter(c => !c.isClass).map(c => ({ id: c.id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name));
}

const cfVersionRow = f => ({
  name: f.displayName || f.fileName, date: f.fileDate, game: (f.gameVersions || []).join(', '),
  gameList: (f.gameVersions || []).filter(v => /^\d/.test(v)), loaderList: (f.gameVersions || []).map(v => v.toLowerCase()).filter(v => CF_LOADER[v]),
  file: f.downloadUrl || null
});
/* Быстрая часть: сведения о моде и первые 50 файлов. Остальные страницы файлов отдаёт cfFiles (грузятся в фоне) */
async function cfDetails(id) {
  const enc = encodeURIComponent(id);
  const [mod, first, desc] = await Promise.all([
    cfRequest(`/mods/${enc}`),
    cfRequest(`/mods/${enc}/files`, { params: { pageSize: 50, index: 0 } }),
    cfRequest(`/mods/${enc}/description`).catch(() => null)   // длинное описание: из него берём картинки и видео, которых нет в галерее
  ]);
  const list = first.data || [];
  const total = Math.min((first.pagination && first.pagination.totalCount) || list.length, 1000);
  const m = mod.data;
  return {
    license: '-', followers: m.thumbsUpCount || 0, downloads: m.downloadCount || 0,
    gameVersions: [...new Set((m.latestFilesIndexes || []).map(x => x.gameVersion))],
    loaders: [...new Set((m.latestFilesIndexes || []).map(x => CF_LOADER_NAME[x.modLoader]).filter(Boolean))],
    links: { source: m.links && m.links.sourceUrl, issues: m.links && m.links.issuesUrl, wiki: m.links && m.links.wikiUrl },
    gallery: (m.screenshots || []).map(x => ({ url: x.url, title: x.title || '', desc: x.description || '' })),
    body: desc && typeof desc.data === 'string' ? desc.data.slice(0, 400000) : '',
    distributable: m.allowModDistribution !== false,
    moreFiles: total > 50, totalFiles: total,
    versions: list.map(cfVersionRow)
  };
}
/* Файлы начиная с 51-го (старые версии игры), страницы грузятся параллельно */
async function cfFiles(id, totalFiles) {
  const enc = encodeURIComponent(id);
  const total = Math.min(Number(totalFiles) || 0, 1000);
  const idx = [];
  for (let i = 50; i < total; i += 50) idx.push(i);
  const pages = await Promise.all(idx.map(i => cfRequest(`/mods/${enc}/files`, { params: { pageSize: 50, index: i } }).catch(() => ({ data: [] }))));
  return pages.flatMap(pg => (pg.data || []).map(cfVersionRow));
}

const CF_HOST = h => h === 'forgecdn.net' || h.endsWith('.forgecdn.net') || h === 'curseforge.com' || h.endsWith('.curseforge.com');
/* адрес файла: из API, а если автор его не отдаёт, стандартный адрес CDN (для запрещённых вернётся ошибка) */
function cfFileUrl(f) {
  if (f.downloadUrl) return f.downloadUrl;
  const id = Number(f.id);
  return `https://edge.forgecdn.net/files/${Math.floor(id / 1000)}/${id % 1000}/${encodeURIComponent(f.fileName)}`;
}
function cfSha1(f) { const h = (f.hashes || []).find(x => x.algo === 1); return h ? h.value : undefined; }

/* лучший файл мода под версию игры и загрузчик */
async function cfPickFile(modId, mc, loaders) {
  const wanted = loaders.map(l => CF_LOADER[l]).filter(Boolean);
  let all = [];
  for (const lt of wanted.length ? wanted : [undefined]) {
    const params = { gameVersion: mc, pageSize: 50 }; if (lt) params.modLoaderType = lt;
    const j = await cfRequest(`/mods/${encodeURIComponent(modId)}/files`, { params });
    all = all.concat(j.data || []);
    if (all.length) break;
  }
  const rank = f => (f.releaseType === 1 ? 0 : f.releaseType === 2 ? 1 : 2);
  all.sort((a, b) => rank(a) - rank(b) || String(b.fileDate).localeCompare(String(a.fileDate)));
  return all[0] || null;
}

async function installCfMod({ instanceId, cfId }, report) {
  const inst = getInstance(instanceId);
  const loaders = loadersFor(inst.loader);
  if (!loaders.length) throw new Error('В этой установке нет загрузчика модов. Создайте установку с Fabric, Quilt, Forge или NeoForge.');
  const modsDir = path.join(instDir(inst.id), 'mods');
  await fsp.mkdir(modsDir, { recursive: true });
  const installed = [], visited = new Set();
  const known = (loadInstances().find(i => i.id === inst.id) || {}).mods || [];
  const onDisk = m => fs.existsSync(path.join(modsDir, m.file));

  async function one(id, depth, isDep) {
    id = String(id);
    if (visited.has(id) || depth > 4) return;
    visited.add(id);
    if (isDep && known.some(m => m.projectId === 'cf:' + id && onDisk(m))) return;   // зависимость уже установлена
    const mod = (await cfRequest(`/mods/${encodeURIComponent(id)}`)).data;
    const file = await cfPickFile(id, inst.mc, loaders);
    if (!file) {
      if (isDep) return;
      throw new Error(`Для Minecraft ${inst.mc} (${inst.loader}) у «${mod.name}» нет подходящей версии на CurseForge`);
    }
    if (mod.allowModDistribution === false && !file.downloadUrl) {
      throw new Error(`Автор «${mod.name}» запретил скачивание сторонними программами, скачайте мод вручную: ${(mod.links && mod.links.websiteUrl) || 'страница на CurseForge'}`);
    }
    const url = cfFileUrl(file);
    const host = new URL(url).hostname;
    if (!CF_HOST(host)) throw new Error('Файл размещён на неизвестном сервере');
    const how = await fetchModFile({ url, dest: path.join(modsDir, path.basename(file.fileName)), sha1: cfSha1(file), size: file.fileLength, file: file.fileName, isDep, report });
    const prev = known.find(m => m.projectId === 'cf:' + id && m.file !== path.basename(file.fileName));
    if (prev) await fsp.rm(path.join(modsDir, prev.file), { force: true }).catch(() => {});
    installed.push({ projectId: 'cf:' + id, slug: String(id), title: mod.name, file: path.basename(file.fileName), version: file.displayName || '', dependency: !!isDep, source: 'curseforge', fileId: String(file.id), cached: how === 'cached' });
    for (const d of file.dependencies || []) if (d.relationType === 3 && d.modId) await one(d.modId, depth + 1, true);
  }
  await one(cfId, 0, false);

  const all = loadInstances();
  const rec = all.find(i => i.id === inst.id);
  rec.mods = (rec.mods || []).filter(m => !installed.some(n => n.projectId === m.projectId)).concat(installed.map(({ cached, ...r }) => r));
  saveInstances(all);
  return installed;
}

/* версии сборки CurseForge: файлы с manifest.json внутри (zip) */
async function cfPackVersions(modId) {
  const j = await cfRequest(`/mods/${encodeURIComponent(modId)}/files`, { params: { pageSize: 30 } });
  return (j.data || []).filter(f => /\.zip$/i.test(f.fileName)).map(f => ({
    id: String(f.id), name: f.displayName || f.fileName, number: f.displayName || f.fileName,
    type: f.releaseType === 1 ? 'release' : f.releaseType === 2 ? 'beta' : 'alpha',
    mc: (f.gameVersions || []).filter(v => /^\d/.test(v)), loaders: (f.gameVersions || []).map(v => v.toLowerCase()).filter(v => CF_LOADER[v]), date: f.fileDate
  }));
}

function readCfPack(file) {
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(file); } catch { throw new Error('Не удаётся открыть файл: это не архив сборки'); }
  const entry = zip.getEntry('manifest.json');
  if (!entry) throw new Error('В архиве нет manifest.json, это не сборка CurseForge');
  let man;
  try { man = JSON.parse(entry.getData().toString('utf8')); } catch { throw new Error('Повреждён manifest.json'); }
  if (!man.minecraft || !man.minecraft.version) throw new Error('В сборке не указана версия Minecraft');
  const ml = (man.minecraft.modLoaders || []).find(x => x.primary) || (man.minecraft.modLoaders || [])[0];
  let loader = 'vanilla', loaderVersion = null;
  if (ml) {
    const m = /^(forge|fabric|quilt|neoforge)-(.+)$/i.exec(String(ml.id));
    if (!m) throw new Error(`Неизвестный загрузчик в сборке: ${ml.id}`);
    loader = m[1].toLowerCase(); loaderVersion = m[2];
  }
  return { zip, man, mc: man.minecraft.version, loader, loaderVersion, name: String(man.name || 'Сборка').slice(0, 40), overrides: String(man.overrides || 'overrides') };
}

async function fetchCfPackFile(opts, report) {
  const j = await cfRequest(`/mods/${encodeURIComponent(opts.modId)}/files/${encodeURIComponent(opts.fileId)}`);
  const f = j.data;
  if (!f || !/\.zip$/i.test(f.fileName)) throw new Error('У этой версии нет архива сборки');
  const url = cfFileUrl(f);
  if (!CF_HOST(new URL(url).hostname)) throw new Error('Файл размещён на неизвестном сервере');
  const file = path.join(DIRS.root, 'packs', crypto.randomBytes(3).toString('hex') + '-' + path.basename(f.fileName));
  report(`Скачиваю сборку ${f.fileName}`, 0.01);
  await download(url, file, { sha1: cfSha1(f) });
  return { file, origin: { cfId: String(opts.modId), fileId: String(f.id) } };
}

async function installCfPack(opts, report, onLog, onFile) {
  let file = opts.file, temp = false, origin = null;
  if (!file) {
    const got = await fetchCfPackFile(opts, report);
    file = got.file; temp = true; origin = got.origin;
  }
  const pack = readCfPack(file);
  const refs = (pack.man.files || []).filter(x => x.projectID && x.fileID && x.required !== false);
  report(`Сборка «${pack.name}»: Minecraft ${pack.mc}, ${LOADER_NAMES[pack.loader] || 'Vanilla'}, модов: ${refs.length}`, 0.02);
  let inst = null;
  try {
    inst = await module.exports.createInstance({ name: pack.name, mc: pack.mc, loader: pack.loader, loaderVersion: pack.loaderVersion, exactLoader: true, ramAuto: true },
      (t, p) => report(t, 0.02 + 0.5 * p), onLog);
    const dir = instDir(inst.id), modsDir = path.join(dir, 'mods');
    await fsp.mkdir(modsDir, { recursive: true });
    // сведения о файлах, пачками
    const infos = new Map();
    for (let i = 0; i < refs.length; i += 100) {
      const chunk = refs.slice(i, i + 100);
      const j = await cfRequest('/mods/files', { body: { fileIds: chunk.map(x => x.fileID) } });
      for (const f of j.data || []) infos.set(f.id, f);
    }
    const skipped = [];
    let done = 0;
    await pool(refs, 4, async ref => {
      const f = infos.get(ref.fileID);
      try {
        if (!f) throw new Error('файл не найден на CurseForge');
        const url = cfFileUrl(f);
        if (!CF_HOST(new URL(url).hostname)) throw new Error('неизвестный сервер');
        const name = path.basename(f.fileName);
        if (onFile) onFile({ file: name, received: 0, total: f.fileLength || 0 });
        await download(url, path.join(modsDir, name), { sha1: cfSha1(f), onProgress: (g, t) => onFile && onFile({ file: name, received: g, total: t || f.fileLength || 0 }) });
        if (onFile) onFile({ file: name, received: 1, total: 1, done: true });
      } catch (e) { skipped.push({ projectId: ref.projectID, fileId: ref.fileID, name: f ? f.fileName : null, error: e.message }); }
      done++; report(`Скачано модов: ${done} из ${refs.length}`, 0.52 + 0.43 * done / refs.length);
    });
    report('Копирую настройки и файлы сборки', 0.96);
    await applyOverrides(pack.zip, [pack.overrides.replace(/\/+$/, '') + '/'], dir);
    const all = loadInstances(); const rec = all.find(i => i.id === inst.id);
    rec.pack = { name: pack.name, version: String(pack.man.version || ''), files: refs.length - skipped.length, source: 'curseforge', ...(origin || {}),
      managed: refs.map(r => infos.get(r.fileID)).filter(f => f && !skipped.some(x => x.fileId === f.id)).map(f => 'mods/' + path.basename(f.fileName)) };
    saveInstances(all);
    report('Сборка установлена', 1);
    return { ...rec, files: refs.length - skipped.length, skipped };
  } catch (e) {
    if (inst) { try { await deleteInstance(inst.id); } catch { /* уже удалена */ } }
    throw e;
  } finally {
    if (temp) dropTempPack(file);
  }
}

/* какой формат у файла сборки: .mrpack (Modrinth) или zip с manifest.json (CurseForge) */
async function installPackAny(opts, report, onLog, onFile) {
  if (opts.file) {
    const AdmZip = require('adm-zip');
    let zip; try { zip = new AdmZip(opts.file); } catch { throw new Error('Не удаётся открыть файл: это не сборка'); }
    if (zip.getEntry('modrinth.index.json')) return installMrpack(opts, report, onLog, onFile);
    if (zip.getEntry('manifest.json')) return installCfPack(opts, report, onLog, onFile);
    throw new Error('Неизвестный формат сборки: нет ни modrinth.index.json, ни manifest.json');
  }
  if (opts.source === 'curseforge') return installCfPack(opts, report, onLog, onFile);
  return installMrpack(opts, report, onLog, onFile);
}

/* ============================================================
   Обновления: моды, сборки; копирование экземпляра
   ============================================================ */

async function modrinthPost(pathname, body) {
  const r = await netFetch(URLS.modrinth + pathname, {
    method: 'POST', headers: { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`Modrinth ответил ${r.status}`);
  return r.json();
}

/* Отпечаток файла для поиска на CurseForge: MurmurHash2 (seed 1) по байтам без пробельных 9, 10, 13, 32 */
function cfFingerprint(buf) {
  const f = Buffer.allocUnsafe(buf.length); let n = 0;
  for (let i = 0; i < buf.length; i++) { const b = buf[i]; if (b !== 9 && b !== 10 && b !== 13 && b !== 32) f[n++] = b; }
  const m = 0x5bd1e995;
  let h = (1 ^ n) >>> 0, i = 0, len = n;
  while (len >= 4) {
    let k = (f[i] | (f[i + 1] << 8) | (f[i + 2] << 16) | (f[i + 3] << 24)) >>> 0;
    k = Math.imul(k, m) >>> 0; k = (k ^ (k >>> 24)) >>> 0; k = Math.imul(k, m) >>> 0;
    h = Math.imul(h, m) >>> 0; h = (h ^ k) >>> 0;
    i += 4; len -= 4;
  }
  switch (len) {
    case 3: h ^= f[i + 2] << 16; // eslint-disable-line no-fallthrough
    case 2: h ^= f[i + 1] << 8;  // eslint-disable-line no-fallthrough
    case 1: h ^= f[i]; h = Math.imul(h, m) >>> 0;
  }
  h = (h ^ (h >>> 13)) >>> 0; h = Math.imul(h, m) >>> 0; h = (h ^ (h >>> 15)) >>> 0;
  return h >>> 0;
}

const safeJarName = (name, fallback) => {
  let n = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || fallback;
  if (!/\.jar$/i.test(n)) n += '.jar';
  return n;
};

/* ---------- обновление модов ----------
   Modrinth узнаёт мод по SHA-1 файла (подходят и моды из сборок, и положенные вручную);
   CurseForge: по отпечатку файла и по записям лаунчера. Версия подбирается под игру и загрузчик экземпляра. */
async function checkModUpdates(instanceId) {
  const inst = getInstance(instanceId);
  const loaders = loadersFor(inst.loader);
  const out = { scanned: 0, tracked: 0, updates: [], errors: [], mc: inst.mc, loader: inst.loader };
  if (!loaders.length) return out;
  const dir = path.join(instDir(inst.id), 'mods');
  let names = [];
  try { names = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.jar')); } catch { /* папки ещё нет */ }
  const files = [];
  for (const f of names) {
    const full = path.join(dir, f);
    let st; try { st = fs.statSync(full); } catch { continue; }
    let sha1 = null; try { sha1 = await sha1File(full); } catch { continue; }
    const meta = readJar(full, st);
    files.push({ file: f, full, sha1, title: meta.title || f });
  }
  out.scanned = files.length;
  const known = new Map((inst.mods || []).map(m => [m.file, m]));
  const matched = new Set();

  // --- Modrinth ---
  try {
    const hashes = files.map(f => f.sha1);
    if (hashes.length) {
      const cur = await modrinthPost('/version_files', { hashes, algorithm: 'sha1' });
      const rel = await modrinthPost('/version_files/update', { hashes, algorithm: 'sha1', loaders, game_versions: [inst.mc], version_types: ['release'] });
      const pre = hashes.filter(h => cur[h] && cur[h].version_type !== 'release');   // бета-версию обновляем до свежей беты
      const any = pre.length ? await modrinthPost('/version_files/update', { hashes: pre, algorithm: 'sha1', loaders, game_versions: [inst.mc] }) : {};
      for (const f of files) {
        const c = cur[f.sha1];
        if (!c) continue;
        matched.add(f.file);
        const latest = any[f.sha1] || rel[f.sha1];
        if (!latest || latest.id === c.id || !(new Date(latest.date_published) > new Date(c.date_published))) continue;
        const nf = (latest.files || []).find(x => x.primary) || (latest.files || [])[0];
        if (!nf || !/^https:\/\//i.test(nf.url)) continue;
        const k = known.get(f.file) || {};
        out.updates.push({
          file: f.file, title: k.title || f.title, source: 'modrinth', projectId: latest.project_id, slug: k.slug || latest.project_id,
          from: c.version_number, to: latest.version_number, channel: latest.version_type,
          url: nf.url, filename: nf.filename, sha1: nf.hashes && nf.hashes.sha1, size: nf.size
        });
      }
    }
  } catch (e) { out.errors.push('Modrinth: ' + e.message); }

  // --- CurseForge ---
  const rest = files.filter(f => !matched.has(f.file));
  if (rest.length && hasCurseKey()) {
    try {
      const byPrint = new Map();
      for (const f of rest) { try { byPrint.set(cfFingerprint(await fsp.readFile(f.full)), f); } catch { /* файл исчез */ } }
      const cfCur = new Map();   // имя файла -> { modId, file }
      if (byPrint.size) {
        const j = await cfRequest(`/fingerprints/${CF.game}`, { body: { fingerprints: [...byPrint.keys()] } });
        for (const m of (j.data && j.data.exactMatches) || []) {
          const f = byPrint.get(m.file && m.file.fileFingerprint);
          if (f) cfCur.set(f.file, { modId: String(m.file.modId || m.id), file: m.file });
        }
      }
      for (const f of rest) {      // моды, поставленные лаунчером с CurseForge, но не найденные по отпечатку
        const k = known.get(f.file);
        if (!cfCur.has(f.file) && k && String(k.projectId).startsWith('cf:')) cfCur.set(f.file, { modId: String(k.slug), file: null });
      }
      const list = rest.filter(f => cfCur.has(f.file));
      await pool(list, 4, async f => {
        const { modId, file: cf } = cfCur.get(f.file);
        matched.add(f.file);
        try {
          const best = await cfPickFile(modId, inst.mc, loaders);
          if (!best || best.fileName === f.file) return;
          if (cf ? !(String(best.fileDate) > String(cf.fileDate)) : false) return;
          if (cf && best.id === cf.id) return;
          const k = known.get(f.file) || {};
          out.updates.push({
            file: f.file, title: k.title || f.title, source: 'curseforge', projectId: 'cf:' + modId, slug: modId,
            from: (cf && (cf.displayName || cf.fileName)) || f.file, to: best.displayName || best.fileName,
            channel: best.releaseType === 1 ? 'release' : best.releaseType === 2 ? 'beta' : 'alpha',
            url: cfFileUrl(best), filename: path.basename(best.fileName), sha1: cfSha1(best), size: best.fileLength, fileId: String(best.id)
          });
        } catch (e) { out.errors.push(`${f.file}: ${e.message}`); }
      });
    } catch (e) { out.errors.push('CurseForge: ' + e.message); }
  }
  out.tracked = matched.size;
  out.updates.sort((a, b) => a.title.localeCompare(b.title));
  return out;
}

/* Обновить выбранные моды (files: имена файлов из проверки). Старый файл удаляется только после успешной загрузки нового. */
async function updateMods({ instanceId, files }, report) {
  const inst = getInstance(instanceId);
  if (running.has(inst.id)) throw new Error('Сначала закройте игру');
  const want = new Set(Array.isArray(files) ? files : []);
  report('Проверяю обновления', 0.01);
  const chk = await checkModUpdates(instanceId);
  checkCancel();
  const todo = chk.updates.filter(u => want.has(u.file));
  if (!todo.length) throw new Error('Нечего обновлять: выбранные моды уже актуальны');
  const modsDir = path.join(instDir(inst.id), 'mods');
  const done = [], failed = [];
  const saveRecords = () => {      // выполняется и при отмене: уже обновлённые моды должны попасть в записи
    const all = loadInstances();
    const rec = all.find(i => i.id === inst.id);
    if (!rec) return;
    for (const u of done) {
      const old = (rec.mods || []).find(m => m.file === u.file || m.projectId === u.projectId);
      rec.mods = (rec.mods || []).filter(m => m.file !== u.file && m.file !== u.newFile && m.projectId !== u.projectId)
        .concat([{ projectId: u.projectId, slug: u.slug, title: u.title, file: u.newFile, version: u.to, dependency: !!(old && old.dependency), ...(u.source === 'curseforge' ? { source: 'curseforge', fileId: u.fileId } : {}) }]);
    }
    saveInstances(all);
  };
  try {
    for (let i = 0; i < todo.length; i++) {
      const u = todo[i];
      checkCancel();
      report(`Обновляю ${i + 1} из ${todo.length}: ${u.title}`, i / todo.length);
      try {
        if (u.source === 'curseforge' && !CF_HOST(new URL(u.url).hostname)) throw new Error('Файл размещён на неизвестном сервере');
        const name = safeJarName(u.filename, `${u.slug}-${u.to}`);
        await fetchModFile({ url: u.url, dest: path.join(modsDir, name), sha1: u.sha1, size: u.size, file: name, isDep: false, report: (t, p, x) => report(null, null, x) });
        if (name !== u.file) await fsp.rm(path.join(modsDir, u.file), { force: true }).catch(() => {});
        done.push({ ...u, newFile: name });
      } catch (e) {
        if (e && e.message === CANCELLED) throw e;
        checkCancel();
        failed.push({ file: u.file, title: u.title, error: e.message });
      }
    }
  } finally { saveRecords(); }
  report('Готово', 1);
  return { updated: done.map(u => ({ file: u.newFile, title: u.title, from: u.from, to: u.to })), failed };
}

/* ---------- обновление сборки ---------- */
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/g, '');
const sameVersion = (v, cur) => !!cur && (v.id === cur.versionId || v.id === cur.fileId || v.number === cur.version || v.name === cur.version);

/* Откуда взята сборка. Для экземпляров, установленных старыми версиями лаунчера, источник ищется по названию,
   но принимается только точное совпадение названия и известной версии. */
async function resolvePackSource(inst) {
  const p = inst.pack;
  if (!p) return null;
  if (p.source === 'curseforge' && p.cfId) return { source: 'curseforge', cfId: String(p.cfId) };
  if (p.slug) return { source: 'modrinth', slug: p.slug };
  const tryModrinth = async () => {
    const q = new URLSearchParams({ query: p.name, facets: JSON.stringify([['project_type:modpack']]), limit: '8' });
    const j = await fetchJson(`${URLS.modrinth}/search?${q}`);
    for (const h of (j.hits || []).filter(x => normName(x.title) === normName(p.name))) {
      const vs = await packVersions(h.slug).catch(() => []);
      if (vs.some(v => sameVersion(v, p))) return { source: 'modrinth', slug: h.slug };
    }
    return null;
  };
  const tryCurse = async () => {
    if (!hasCurseKey()) return null;
    const r = await cfSearch({ query: p.name, kind: 'modpack', limit: 8 });
    for (const h of r.items.filter(x => normName(x.title) === normName(p.name))) {
      const vs = await cfPackVersions(h.cfId).catch(() => []);
      if (vs.some(v => sameVersion(v, p))) return { source: 'curseforge', cfId: String(h.cfId) };
    }
    return null;
  };
  const order = p.source === 'curseforge' ? [tryCurse, tryModrinth] : [tryModrinth, tryCurse];
  for (const t of order) { try { const r = await t(); if (r) return r; } catch { /* источник недоступен */ } }
  return null;
}

async function packVersionList(src) {
  const vs = src.source === 'curseforge' ? await cfPackVersions(src.cfId) : await packVersions(src.slug);
  return vs.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

/* Есть ли новая версия сборки у экземпляра. versions: версии на выбор (текущая отмечена). */
async function checkPackUpdate(instanceId) {
  const inst = getInstance(instanceId);
  if (!inst.pack) return { supported: false, reason: 'Этот экземпляр создан не из сборки.' };
  const src = await resolvePackSource(inst);
  if (!src) return { supported: false, reason: 'Не удалось определить, откуда установлена сборка (она поставлена из файла). Обновить её можно только установкой заново.' };
  const vs = await packVersionList(src);
  const cur = vs.find(v => sameVersion(v, inst.pack));
  const newer = vs.filter(v => !cur || String(v.date) > String(cur.date));
  const sameMc = newer.filter(v => !v.mc.length || v.mc.includes(inst.mc));
  const pickBest = list => list.find(v => v.type === 'release') || list[0] || null;
  const latest = pickBest(sameMc);
  const mark = v => ({ id: v.id, name: v.name, number: v.number, type: v.type, mc: v.mc, loaders: v.loaders, date: v.date, current: !!cur && v.id === cur.id, sameMc: !v.mc.length || v.mc.includes(inst.mc) });
  return {
    supported: true, source: src.source, name: inst.pack.name, mc: inst.mc,
    current: { version: inst.pack.version, found: !!cur },
    latest: latest ? mark(latest) : null, available: !!latest,
    otherMc: !latest && newer.length ? mark(pickBest(newer)) : null,        // есть только версии под другой Minecraft
    versions: vs.slice(0, 30).map(mark)
  };
}

/* удаляет файлы из списка и возвращает, сколько убрано */
async function removeManaged(dir, list) {
  let n = 0;
  for (const rel of list) {
    let full; try { full = packDest(dir, rel); } catch { continue; }
    if (fs.existsSync(full)) { await fsp.rm(full, { force: true }).catch(() => {}); n++; }
    else if (/\.jar$/i.test(full) && fs.existsSync(full + DIS)) { await fsp.rm(full + DIS, { force: true }).catch(() => {}); n++; }   // выключенный мод сборки
  }
  return n;
}

/* Две копии одного мода в mods = ошибка запуска: после обновления убираем старые версии модов, которые принесла новая сборка */
function dedupeMods(modsDir, keep) {
  const removed = [];
  let names = []; try { names = fs.readdirSync(modsDir).filter(f => /\.jar$/i.test(f)); } catch { return removed; }
  const idOf = f => { try { const full = path.join(modsDir, f); const m = readJar(full, fs.statSync(full)); return m.ids[0] || null; } catch { return null; } };
  const owner = new Map();
  for (const f of names) if (keep.has(f)) { const id = idOf(f); if (id) owner.set(id, f); }
  for (const f of names) {
    if (keep.has(f)) continue;
    const id = idOf(f);
    if (id && owner.has(id)) { try { fs.rmSync(path.join(modsDir, f), { force: true }); removed.push(f); } catch { /* занят */ } }
  }
  return removed;
}

/* Обновление сборки на месте: миры, скриншоты, options.txt и серверы остаются; моды и файлы сборки заменяются.
   opts: { instanceId, versionId, backup }. При ошибке или отмене новые файлы убираются, экземпляр остаётся прежним. */
async function updatePack({ instanceId, versionId, backup, backupSuffix }, report, onLog, onFile) {
  const inst = getInstance(instanceId);
  if (running.has(inst.id)) throw new Error('Сначала закройте игру');
  if (!inst.pack) throw new Error('Этот экземпляр создан не из сборки');
  report('Определяю источник сборки', 0.01);
  const src = await resolvePackSource(inst);
  if (!src) throw new Error('Не удалось определить, откуда установлена сборка');
  const vs = await packVersionList(src);
  const ver = versionId ? vs.find(v => v.id === String(versionId)) : null;
  if (!ver) throw new Error('Выбранной версии сборки больше нет в каталоге');
  checkCancel();

  let backupName = null;
  if (backup) {
    const b = await copyInstance(inst.id, (t, p) => report(t, 0.02 + 0.18 * (p || 0)), { suffix: backupSuffix || 'до обновления' });
    backupName = b.name;
  }

  const dir = instDir(inst.id), modsDir = path.join(dir, 'mods');
  const added = [];
  let file = null, pack, newManaged, skipped = [], newPack;
  try {
    // 1. файл новой версии
    if (src.source === 'curseforge') {
      const got = await fetchCfPackFile({ modId: src.cfId, fileId: ver.id }, (t, p) => report(t, 0.22));
      file = got.file; pack = readCfPack(file);
    } else {
      const got = await fetchPackFile({ slug: src.slug, versionId: ver.id }, (t, p) => report(t, 0.22));
      file = got.dest; pack = readMrpack(file);
    }
    const isCf = src.source === 'curseforge';
    const refs = isCf ? (pack.man.files || []).filter(x => x.projectID && x.fileID && x.required !== false) : null;
    const mrFiles = isCf ? null : mrpackFiles(pack);
    report(`Версия ${ver.number}: Minecraft ${pack.mc}, ${LOADER_NAMES[pack.loader] || 'Vanilla'}`, 0.24);

    // 2. игра и загрузчик, если новая версия сборки требует другие
    let target = null;
    if (pack.mc !== inst.mc || pack.loader !== inst.loader || (pack.loader !== 'vanilla' && pack.loaderVersion !== inst.loaderVersion)) {
      await installVanillaJson(pack.mc);
      const { versionId: vid, loaderVersion } = await installLoader(pack.mc, pack.loader, pack.loader === 'vanilla' ? null : pack.loaderVersion,
        (t, p) => report(t, 0.24 + 0.2 * (p || 0)), onLog, true);
      await ensureGame(vid, (t, p) => report(t, 0.24 + 0.2 * (p || 0)));
      target = { mc: pack.mc, loader: pack.loader, loaderVersion, versionId: vid };
    }
    checkCancel();

    // 3. файлы сборки
    await fsp.mkdir(modsDir, { recursive: true });
    if (isCf) {
      const infos = new Map();
      for (let i = 0; i < refs.length; i += 100) {
        const j = await cfRequest('/mods/files', { body: { fileIds: refs.slice(i, i + 100).map(x => x.fileID) } });
        for (const f of j.data || []) infos.set(f.id, f);
      }
      let n = 0;
      newManaged = [];
      await pool(refs, 4, async ref => {
        const f = infos.get(ref.fileID);
        try {
          if (!f) throw new Error('файл не найден на CurseForge');
          const url = cfFileUrl(f);
          if (!CF_HOST(new URL(url).hostname)) throw new Error('неизвестный сервер');
          const name = path.basename(f.fileName), dest = path.join(modsDir, name), existed = fs.existsSync(dest);
          if (onFile) onFile({ file: name, received: 0, total: f.fileLength || 0 });
          await download(url, dest, { sha1: cfSha1(f), onProgress: (g, t) => onFile && onFile({ file: name, received: g, total: t || f.fileLength || 0 }) });
          if (onFile) onFile({ file: name, received: 1, total: 1, done: true });
          if (!existed) added.push(dest);
          newManaged.push('mods/' + name);
        } catch (e) {
          if (e && e.message === CANCELLED) throw e;
          skipped.push({ projectId: ref.projectID, fileId: ref.fileID, name: f ? f.fileName : null, error: e.message });
        }
        n++; report(`Скачано модов: ${n} из ${refs.length}`, 0.45 + 0.45 * n / refs.length);
      });
    } else {
      await downloadMrpackFiles(mrFiles, dir, { report, onFile, from: 0.45, span: 0.45, added });
      newManaged = mrFiles.map(f => f.path);
    }
    checkCancel();

    // 4. всё скачано: убираем лишнее и применяем настройки сборки
    report('Применяю обновление', 0.92);
    const oldManaged = Array.isArray(inst.pack.managed) ? inst.pack.managed : [];
    const keepNew = new Set(newManaged.map(x => x.replace(/\\/g, '/')));
    const removed = await removeManaged(dir, oldManaged.filter(x => !keepNew.has(String(x).replace(/\\/g, '/'))));
    const keepMods = new Set(newManaged.filter(x => /^mods\/[^/]+$/i.test(x)).map(x => x.slice(5)));
    const dups = dedupeMods(modsDir, keepMods);
    if (isCf) await applyOverrides(pack.zip, [pack.overrides.replace(/\/+$/, '') + '/'], dir, { keepUser: true });
    else await applyMrpackOverrides(pack, dir, { keepUser: true });

    const all = loadInstances(); const rec = all.find(i => i.id === inst.id);
    if (target) Object.assign(rec, target);
    newPack = isCf
      ? { name: pack.name, version: String(pack.man.version || ver.number || ''), files: newManaged.length, source: 'curseforge', cfId: src.cfId, fileId: String(ver.id), managed: newManaged }
      : { name: pack.name, version: String(pack.index.versionId || ver.number || ''), files: newManaged.length, source: 'modrinth', slug: src.slug, versionId: String(ver.id), managed: newManaged };
    rec.pack = newPack;
    rec.mods = (rec.mods || []).filter(m => fs.existsSync(path.join(modsDir, m.file)) || fs.existsSync(path.join(modsDir, m.file + DIS)));
    saveInstances(all);
    report('Сборка обновлена', 1);
    return { id: inst.id, name: rec.name, from: inst.pack.version, to: newPack.version, files: newManaged.length, removed: removed + dups.length, skipped, backup: backupName, mcChanged: !!(target && target.mc !== inst.mc), oldTracking: !oldManaged.length };
  } catch (e) {
    for (const f of added) await fsp.rm(f, { force: true }).catch(() => {});
    throw e;
  } finally {
    if (file) dropTempPack(file);
  }
}

/* ---------- копия экземпляра ----------
   Копируется всё: моды, миры, настройки, скриншоты, сборка. Журналы и отчёты о падении не нужны. */
const COPY_SKIP = new Set(['logs', 'crash-reports']);
async function copyInstance(id, report, opts = {}) {
  const suffix = String(opts.suffix || 'копия').replace(/[()<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 20) || 'копия';
  const inst = getInstance(id);
  if (running.has(id)) throw new Error('Сначала закройте игру: файлы мира и настроек сейчас используются');
  const taken = new Set(loadInstances().map(i => i.name));
  const baseName = inst.name.replace(new RegExp(`\\s*\\(${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\d+)?\\)$`), '') || inst.name;   // копия копии: «Мир (копия)», а не «Мир (копия) (копия)»
  const mk = n => { const tail = ` (${suffix}${n > 1 ? ' ' + n : ''})`; return baseName.slice(0, Math.max(1, 40 - tail.length)).trimEnd() + tail; };
  let n = 1, title = mk(n);
  while (taken.has(title)) title = mk(++n);
  const newId = uniqueInstanceId(title);
  const src = instDir(id), dst = instDir(newId);

  const items = []; let total = 0;
  async function walk(rel) {
    for (const d of await fsp.readdir(path.join(src, rel), { withFileTypes: true })) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (!rel && COPY_SKIP.has(d.name)) continue;
      if (d.isDirectory()) { items.push({ dir: r }); await walk(r); }
      else if (d.isFile() && !/\.part$/i.test(d.name)) { const st = await fsp.stat(path.join(src, r)); items.push({ file: r, size: st.size, at: st.atime, mt: st.mtime }); total += st.size; }
    }
  }
  try {
    report('Считаю файлы', 0);
    await fsp.mkdir(dst, { recursive: true });
    await walk('');
    let done = 0;
    for (const it of items) {
      checkCancel();
      if (it.dir) { await fsp.mkdir(path.join(dst, it.dir), { recursive: true }); continue; }
      await fsp.copyFile(path.join(src, it.file), path.join(dst, it.file));
      await fsp.utimes(path.join(dst, it.file), it.at, it.mt).catch(() => {});   // дата файла сохраняется: по ней выбираются свежие скриншоты
      done += it.size;
      report(`Копирую: ${it.file.split('/').pop()}`, total ? done / total : 1);
    }
    const rec = JSON.parse(JSON.stringify(inst));
    Object.assign(rec, { id: newId, name: title, created: new Date().toISOString() });
    const all = loadInstances(); all.push(rec); saveInstances(all);
    syncWatchers();
    report('Готово', 1);
    return rec;
  } catch (e) {
    if (!loadInstances().some(i => i.id === newId)) await fsp.rm(dst, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/* ---------- экспорт экземпляра в .mrpack ----------
   Файлы, найденные на Modrinth (по SHA-1), попадают в сборку ссылками; всё остальное (моды с CurseForge, свои файлы,
   настройки) кладётся в overrides. Архив пишется потоком по одному файлу, поэтому большие сборки не съедают память. */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

class ZipWriter {
  constructor(handle) { this.h = handle; this.off = 0; this.cd = []; const d = new Date(); this.time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1); this.date = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(); }
  async add(name, data, store) {
    if (data.length > 0x7FFFFFFF) throw new Error(`Файл слишком большой для сборки: ${name}`);
    if (this.cd.length >= 65535) throw new Error('В сборке слишком много файлов (больше 65 535)');
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = store || data.length < 64 ? data : require('zlib').deflateRawSync(data);
    const method = packed === data ? 0 : 8;
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(method, 8);
    h.writeUInt16LE(this.time, 10); h.writeUInt16LE(this.date, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    if (this.off + 30 + nameBuf.length + packed.length > 0xFFFFFFFF) throw new Error('Сборка получилась больше 4 ГБ, это не поддерживается');
    await this.h.write(Buffer.concat([h, nameBuf]), 0, 30 + nameBuf.length, this.off);
    await this.h.write(packed, 0, packed.length, this.off + 30 + nameBuf.length);
    this.cd.push({ nameBuf, method, crc, csize: packed.length, size: data.length, off: this.off });
    this.off += 30 + nameBuf.length + packed.length;
  }
  async finish() {
    const parts = [];
    for (const e of this.cd) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(e.method, 10);
      c.writeUInt16LE(this.time, 12); c.writeUInt16LE(this.date, 14); c.writeUInt32LE(e.crc, 16); c.writeUInt32LE(e.csize, 20); c.writeUInt32LE(e.size, 24);
      c.writeUInt16LE(e.nameBuf.length, 28); c.writeUInt32LE(e.off, 42);
      parts.push(c, e.nameBuf);
    }
    const cd = Buffer.concat(parts);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(this.cd.length, 8); end.writeUInt16LE(this.cd.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(this.off, 16);
    await this.h.write(Buffer.concat([cd, end]), 0, cd.length + 22, this.off);
  }
}

const EXPORT_ROOT_FILES = /^(options|optionsof|optionsshaders)\.txt$/i;
const EXPORT_ROOT_DIRS = ['config', 'defaultconfigs', 'kubejs', 'scripts'];
const EXPORT_LOADER_KEY = { fabric: 'fabric-loader', quilt: 'quilt-loader', forge: 'forge', neoforge: 'neoforge' };

async function exportMrpack(id, dest, report, opts = {}) {
  const inst = getInstance(id);
  if (running.has(id)) throw new Error('Сначала закройте игру: файлы сейчас используются');
  if (!dest || !/\.mrpack$/i.test(dest)) throw new Error('Файл сборки должен иметь расширение .mrpack');
  const dir = instDir(id);
  const withConfigs = opts.configs !== false;

  // 1. содержимое: моды, ресурспаки, шейдеры (только файлы, выключенные моды пропускаются)
  const content = [];   // { rel, abs, sha1 }
  let disabled = 0;
  for (const sub of ['mods', 'resourcepacks', 'shaderpacks', 'datapacks']) {
    let names = []; try { names = await fsp.readdir(path.join(dir, sub), { withFileTypes: true }); } catch { continue; }
    for (const d of names) {
      if (!d.isFile()) continue;
      if (sub === 'mods' && d.name.endsWith('.jar' + DIS)) { disabled++; continue; }
      if (!/\.(jar|zip)$/i.test(d.name)) continue;
      content.push({ rel: `${sub}/${d.name}`, abs: path.join(dir, sub, d.name) });
    }
  }
  report('Считаю контрольные суммы', 0.02);
  let n = 0;
  await pool(content, 4, async c => { c.sha1 = await sha1File(c.abs); report(`Считаю контрольные суммы: ${++n} из ${content.length}`, 0.02 + 0.28 * n / content.length); });

  // 2. что из этого есть на Modrinth
  const found = new Map();
  let lookupFailed = false;
  report('Ищу файлы на Modrinth', 0.32);
  try {
    const hashes = [...new Set(content.map(c => c.sha1))];
    for (let i = 0; i < hashes.length; i += 200) {
      checkCancel();
      const res = await fetchJson(`${URLS.modrinth}/version_files`, {
        method: 'POST', headers: { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: hashes.slice(i, i + 200), algorithm: 'sha1' })
      });
      for (const [h, ver] of Object.entries(res || {})) {
        const f = (ver.files || []).find(x => x.hashes && x.hashes.sha1 === h);
        if (f && f.url && f.hashes.sha512) found.set(h, f);
      }
    }
  } catch (e) { if (e && e.message === CANCELLED) throw e; lookupFailed = true; }

  const files = [], bundled = [];
  for (const c of content) {
    const f = found.get(c.sha1);
    if (f) files.push({ path: c.rel, hashes: { sha1: f.hashes.sha1, sha512: f.hashes.sha512 }, downloads: [f.url], fileSize: f.size });
    else bundled.push(c);
  }

  // 3. настройки
  const extra = [];
  if (withConfigs) {
    async function walk(rel) {
      for (const d of await fsp.readdir(path.join(dir, rel), { withFileTypes: true })) {
        const r = rel + '/' + d.name;
        if (d.isDirectory()) await walk(r);
        else if (d.isFile() && !/\.part$/i.test(d.name)) extra.push({ rel: r, abs: path.join(dir, r) });
      }
    }
    for (const d of EXPORT_ROOT_DIRS) { try { await walk(d); } catch { /* папки нет */ } }
    try { for (const d of await fsp.readdir(dir, { withFileTypes: true })) if (d.isFile() && EXPORT_ROOT_FILES.test(d.name)) extra.push({ rel: d.name, abs: path.join(dir, d.name) }); } catch { /* пусто */ }
    try { for (const d of await fsp.readdir(path.join(dir, 'shaderpacks'), { withFileTypes: true })) if (d.isFile() && /\.txt$/i.test(d.name)) extra.push({ rel: 'shaderpacks/' + d.name, abs: path.join(dir, 'shaderpacks', d.name) }); } catch { /* пусто */ }
  }

  // 4. архив
  const deps = { minecraft: inst.mc };
  if (EXPORT_LOADER_KEY[inst.loader] && inst.loaderVersion) deps[EXPORT_LOADER_KEY[inst.loader]] = inst.loaderVersion;
  const index = {
    formatVersion: 1, game: 'minecraft', versionId: String(opts.version || '1.0.0').slice(0, 40), name: inst.name,
    ...(opts.summary ? { summary: String(opts.summary).slice(0, 255) } : {}), files, dependencies: deps
  };
  const tmp = dest + '.part';
  const fh = await fsp.open(tmp, 'w');
  try {
    const zip = new ZipWriter(fh);
    await zip.add('modrinth.index.json', Buffer.from(JSON.stringify(index, null, 2), 'utf8'));
    const all = [...bundled.map(c => ({ ...c, store: true })), ...extra];
    let k = 0;
    for (const it of all) {
      checkCancel();
      await zip.add('overrides/' + it.rel, await fsp.readFile(it.abs), it.store);
      report(`Пакую: ${it.rel.split('/').pop()}`, 0.4 + 0.58 * (++k) / all.length);
    }
    await zip.finish();
    await fh.close();
    await fsp.rm(dest, { force: true });
    await fsp.rename(tmp, dest);
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  const size = (await fsp.stat(dest)).size;
  report('Готово', 1);
  return { file: dest, size, linked: files.length, bundled: bundled.length, configs: extra.length, disabled, lookupFailed };
}

/* ---------- «Скачать всё» из избранного ----------
   items: [{ kind: mod | resourcepack | shader | datapack, source: modrinth | curseforge, slug (у CurseForge это id проекта), title }].
   Моды идут в mods (вместе с обязательными зависимостями), ресурспаки в resourcepacks, шейдеры в shaderpacks, датапаки в datapacks.
   Ошибка одной карточки не останавливает остальные: в ответе у каждой есть ok / error. */
const BATCH_KINDS = new Set(['mod', 'resourcepack', 'shader', 'datapack']);
function batchItems(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).map(x => ({
    kind: String(x && x.kind || ''), source: x && x.source === 'curseforge' ? 'curseforge' : 'modrinth',
    slug: String(x && x.slug || ''), title: String(x && x.title || x && x.slug || '')
  })).filter(x => BATCH_KINDS.has(x.kind) && x.slug && !seen.has(x.kind + x.source + x.slug) && seen.add(x.kind + x.source + x.slug));
}

async function installBatch({ instanceId, items }, report) {
  getInstance(instanceId);
  const list = batchItems(items);
  if (!list.length) throw new Error('Нечего скачивать');
  const mods = list.filter(x => x.kind === 'mod'), res = list.filter(x => x.kind !== 'mod');
  const total = list.length, out = [];
  if (mods.length) {
    const r = await installMods({ instanceId, slugs: mods.map(m => ({ source: m.source, slug: m.slug })) },
      (t, p, x) => (t ? report(t, (p || 0) * mods.length / total) : report(null, null, x)));
    for (const m of mods) {
      const hit = r.find(y => y.slug === m.slug && y.source === m.source);
      out.push({ kind: 'mod', title: m.title, ok: !!(hit && hit.ok), error: hit && !hit.ok ? hit.error : (hit ? '' : 'Не обработано') });
    }
  }
  for (let i = 0; i < res.length; i++) {
    const it = res[i];
    report(`${RES_NOM[it.kind] || 'Файл'} ${i + 1} из ${res.length}: ${it.title}`, (mods.length + i) / total);
    try {
      checkCancel();
      await installResource({ instanceId, kind: it.kind, source: it.source, slug: it.slug, cfId: it.source === 'curseforge' ? it.slug : undefined },
        (t, p, x) => (x ? report(null, null, x) : null));
      out.push({ kind: it.kind, title: it.title, ok: true, error: '' });
    } catch (e) {
      if (e && e.message === CANCELLED) throw e;
      checkCancel();
      out.push({ kind: it.kind, title: it.title, ok: false, error: e.message });
    }
  }
  report('Готово', 1);
  return out;
}

/* ZIP без «каши»: в корне архива только mods / resourcepacks / shaderpacks (их можно сразу бросить в папку .minecraft)
   и README.txt с версией игры, загрузчиком и списком того, что не скачалось. Файлы подбираются под mc и loader,
   для этого создаётся скрытый временный экземпляр (без установки игры), который удаляется после упаковки. */
async function downloadAllZip({ items, mc, loader, dest }, report) {
  if (!dest || !/\.zip$/i.test(dest)) throw new Error('Архив должен иметь расширение .zip');
  if (!mc) throw new Error('Выберите версию Minecraft');
  const ld = LOADERS.includes(loader) ? loader : 'vanilla';
  const list = batchItems(items);
  if (!list.length) throw new Error('Нечего скачивать');
  if (ld === 'vanilla' && list.some(x => x.kind === 'mod')) throw new Error('Для модов выберите загрузчик: Fabric, Quilt, Forge или NeoForge');

  const id = `.dlall-${Date.now()}`, dir = instDir(id);
  const all = loadInstances();
  all.push({ id, name: 'tmp', mc, loader: ld, loaderVersion: null, tmp: true, created: new Date().toISOString(), mods: [], packs: [] });
  saveInstances(all);
  const tmpZip = dest + '.part';
  try {
    await fsp.mkdir(dir, { recursive: true });
    const results = await installBatch({ instanceId: id, items: list }, (t, p, x) => report(t, p == null ? null : p * 0.9, x));
    checkCancel();

    const files = [];
    for (const sub of ['mods', 'resourcepacks', 'shaderpacks', 'datapacks']) {
      let names = []; try { names = await fsp.readdir(path.join(dir, sub), { withFileTypes: true }); } catch { continue; }
      for (const d of names) if (d.isFile() && /\.(jar|zip)$/i.test(d.name)) files.push({ rel: `${sub}/${d.name}`, abs: path.join(dir, sub, d.name) });
    }
    if (!files.length) { const f = results.find(r => !r.ok && r.error); throw new Error('Ничего не скачалось: ' + (f ? f.error : 'нет подходящих версий')); }

    report('Собираю архив', 0.92);
    const bad = results.filter(r => !r.ok);
    const readme = [
      'Собрано в MatrixL из избранного.',
      `Minecraft: ${mc}`, `Загрузчик: ${ld === 'vanilla' ? 'без модов' : ld}`, '',
      'mods — моды (вместе с обязательными зависимостями), resourcepacks — ресурспаки, shaderpacks — шейдеры, datapacks — датапаки.',
      'Содержимое папок можно скопировать в папку .minecraft, в одноимённые папки.',
      ...(bad.length ? ['', `Не скачалось (${bad.length}):`, ...bad.map(b => `- ${b.title}: ${b.error}`)] : [])
    ].join('\r\n') + '\r\n';
    const h = await fsp.open(tmpZip, 'w');
    try {
      const zw = new ZipWriter(h);
      for (let i = 0; i < files.length; i++) {
        checkCancel();
        await zw.add(files[i].rel, await fsp.readFile(files[i].abs), true);   // jar и zip уже сжаты, храним как есть
        report(`Собираю архив: ${i + 1} из ${files.length}`, 0.92 + 0.07 * (i + 1) / files.length);
      }
      await zw.add('README.txt', Buffer.from(readme, 'utf8'));
      await zw.finish();
    } finally { await h.close(); }
    await fsp.rm(dest, { force: true });
    await fsp.rename(tmpZip, dest);
    const size = (await fsp.stat(dest)).size;
    report('Готово', 1);
    return { file: dest, size, files: files.length, results };
  } finally {
    await fsp.rm(tmpZip, { force: true }).catch(() => {});
    saveInstances(loadInstances().filter(i => i.id !== id));
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  installBatch, downloadAllZip, exportMrpack, checkModUpdates, updateMods, checkPackUpdate, updatePack, copyInstance,
  installModFile, installResource, installResourceFile, listResources,
  init, DIRS, OS, ARCH, LOADERS, startJob, cancelJob, CANCELLED, setIgnoredIssues, optifineList, optifineInfo, installOptifine,
  listVersions, listInstances, listInstancesLive, getInstance, createInstance, deleteInstance,
  loaderOptions, prewarm, changeLoader, sysInfo, recommendRam, effectiveRam, maxRam, watchInstances, ensureAuthlib,
  launch, isRunning, anyRunning, installMod, listMods, toggleMod, removeMod, instDir, updateInstance, listScreenshots, setIconFile, clearIcon, setBgFile, clearBg, backgroundFor, installMrpack, packVersions, installMods, checkMods, setCurseKeyProvider, hasCurseKey, javaStatus, javaUpdate, javaCatalog, javaInstall, javaRemove, cfSearch, cfCategories, cfDetails, cfFiles, cfPackVersions, installCfMod, installCfPack, installPackAny,
  // для тестов
  _t: { cfFingerprint, dedupeMods, resolvePackSource, uniqueInstanceId, readCfPack, cfCard, cfFileUrl, cfPickFile, readMrpack, packDest, download, compareVer, forgeFor, neoforgeFor, fabricLikeFor, clampRam, countMods, lineFeeder, decodeBytes, ruleOk, mavenPath, resolveLibs, readVersion, buildCommand, expandArgs, sub, loadersFor, slugify, installFabricLike, resolveForgeLike }
};
