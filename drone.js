// drone.js — Full processing logic from original inline script
window.addEventListener('DOMContentLoaded', () => {
  if (!('showDirectoryPicker' in window)) {
    log('This browser lacks File System Access API. Ask to enable zip fallback.');
  }
});

const TIMESTAMP_RE = /(?:^|_)D(20\d{10})(?=\.txt(?:\.txt)?$)/i;
const RAW_D_STEM_RE = /^D20\d{10}$/i;

let rootHandle = null;

const logEl = document.getElementById('log');
function log(s) {
  logEl.textContent += s + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

document.getElementById('pick').addEventListener('click', async () => {
  try {
    if (!('showDirectoryPicker' in window)) {
      throw new Error('This browser does not support the File System Access API');
    }
    rootHandle = await window.showDirectoryPicker();
    document.getElementById('picked').hidden = false;
    document.getElementById('picked').textContent = await rootHandle.name;
    document.getElementById('sortByDate').disabled = false;
    document.getElementById('process').disabled = false;
    log('Folder picked: ' + rootHandle.name);
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    log('Error picking folder: ' + (e && (e.name + ': ' + e.message)));
  }
});

async function* listFiles(dirHandle) {
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind === 'file') yield [name, handle];
  }
}

function extractDstamp(name) {
  const m = name.match(TIMESTAMP_RE);
  return m ? m[1] : null;
}

function isRawD(stem) {
  return RAW_D_STEM_RE.test(stem);
}

function stemWithoutDoubleTxt(stem) {
  return stem.toLowerCase().endsWith('.txt') ? stem.slice(0, -4) : stem;
}

async function ensureSubdir(dirHandle, name) {
  return await dirHandle.getDirectoryHandle(name, { create: true });
}

async function moveFile(srcDir, srcName, dstDir, dstName) {
  const srcHandle = await srcDir.getFileHandle(srcName);
  const file = await srcHandle.getFile();
  const dstHandle = await dstDir.getFileHandle(dstName, { create: true });
  const writable = await dstHandle.createWritable();
  await writable.write(await file.arrayBuffer());
  await writable.close();
  await srcDir.removeEntry(srcName);
}

document.getElementById('sortByDate').addEventListener('click', async () => {
  if (!rootHandle) return;
  try {
    const pairs = [];
    for await (const [name, handle] of listFiles(rootHandle)) {
      if (!name.toLowerCase().endsWith('.txt') && !name.toLowerCase().endsWith('.txt.txt')) continue;
      const ds = extractDstamp(name);
      if (ds) pairs.push([name, ds]);
    }
    if (pairs.length === 0) { log('No matching files found.'); return; }
    for (const [name, ds] of pairs) {
      const y = ds.slice(0, 4), m = ds.slice(4, 6), d = ds.slice(8 - 2);
      const folder = `${y}-${m}-${d}`;
      const sub = await ensureSubdir(rootHandle, folder);
      await moveFile(rootHandle, name, sub, name);
      log(`Moved ${name} to ${folder}/`);
    }
    log('Files sorted successfully.');
  } catch (e) {
    log('Error in sort: ' + e.message);
  }
});

function parseNumberSmart(s) {
  const n = Number(String(s).trim());
  if (!Number.isFinite(n)) return null;
  return n;
}

function normalizeLatLon(latRaw, lonRaw) {
  let lat = parseNumberSmart(latRaw);
  let lon = parseNumberSmart(lonRaw);
  if (lat === null || lon === null) return null;

  if (Math.abs(lat) >= 1e6 || Math.abs(lon) >= 1e6) {
    lat = lat / 1e7;
    lon = lon / 1e7;
  }

  if (lat === 0 && lon === 0) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

function looksLikeIdString(s) {
  return /^[A-Z0-9_-]{8,}$/.test(String(s).trim());
}

// ---- Header detection and site inference logic (unchanged) ----
function rowLooksLikeHeader(line) {
  if (!line || !line.includes(",")) return false;
  const mustHave = ["D_time_orig","D_lat","D_lon"];
  return mustHave.every(t => line.includes(t));
}
function rowAfterHeaderLooksLikeData(lines, headerIdx) {
  const header = lines[headerIdx]?.split(",") ?? [];
  const latIdx = header.findIndex(h => h.trim() === "D_lat");
  const lonIdx = header.findIndex(h => h.trim() === "D_lon");
  if (latIdx < 0 || lonIdx < 0) return false;
  for (let i = headerIdx + 1; i < Math.min(lines.length, headerIdx + 6); i++) {
    const r = lines[i]?.trim();
    if (!r || r.startsWith("#")) continue;
    const parts = r.split(",");
    if (parts.length <= Math.max(latIdx, lonIdx)) continue;
    const lat = Number(parts[latIdx]);
    const lon = Number(parts[lonIdx]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return true;
  }
  return false;
}

function findHeaderIndexStrict(lines, maxMetaRows = 7) {
  for (let i = 0; i < Math.min(lines.length, 3); i++) {
    const t = lines[i]?.trim();
    if (!t) continue;
    if (/^\d+$/.test(t)) {
      const n = parseInt(t, 10);
      if (n >= 0 && n <= 100 && n < lines.length) {
        if (rowLooksLikeHeader(lines[n]) && rowAfterHeaderLooksLikeData(lines, n)) return n;
      }
      break;
    }
    break;
  }

  const scanLimit = Math.min(50, lines.length);
  let candidate = null;
  for (let i = 0; i < scanLimit; i++) {
    const L = lines[i]?.trim();
    if (!L || L.startsWith("#")) continue;
    if (rowLooksLikeHeader(L) && rowAfterHeaderLooksLikeData(lines, i)) {
      if (i <= maxMetaRows) return i;
      if (candidate === null) candidate = i;
    }
  }
  if (candidate !== null) return candidate;
  for (let i = Math.min(maxMetaRows, lines.length - 1); i >= 0; i--) {
    if (rowAfterHeaderLooksLikeData(lines, i)) return i;
  }
  return Math.min(4, lines.length - 1);
}

// -------------------- PROCESS DATA HANDLER --------------------
document.getElementById('process').addEventListener('click', async () => {
  if (!rootHandle) return;
  const includeUp = document.getElementById('includeUpwind').checked;
  const allInOne = document.getElementById('allInOne').checked;

  try {
    // Collect files with a valid D timestamp
    const files = [];
    for await (const [name, handle] of listFiles(rootHandle)) {
      if (!name.toLowerCase().endsWith('.txt') && !name.toLowerCase().endsWith('.txt.txt')) continue;
      const ds = extractDstamp(name);
      if (ds) files.push([name, handle, ds]);
    }
    files.sort((a, b) => a[2].localeCompare(b[2]));
    log('Found and sorted files: ' + files.map(f => f[0]).join(', '));

    const siteNames = [];
    const combinedDir = allInOne ? await ensureSubdir(rootHandle, 'Combined_Sites') : null;
    const templateCombined = { sites: [], labels: [], radius: [], siteplot: [], bins: [], method: [] };

    for (const [name, handle] of files) {
      log('Processing file: ' + name);
      const text = await handle.getFile().then(f => f.text());
      const lines = text.split(/\r?\n/);
      if (lines.length < 2) { log(`Skipping ${name}: not enough lines`); continue; }

      const site = getSiteName(name, lines);
      siteNames.push(site);

      const latlon = parseLatLonFromCSV(text);
      if (!latlon) { log(`Skipping ${name}: could not parse a valid lat/lon`); continue; }
      log(`Parsed latitude: ${latlon.lat}, parsed longitude: ${latlon.lon}`);

      if (allInOne) {
        if (includeUp) {
          templateCombined.sites.push([latlon.lat, latlon.lon], [latlon.lat, latlon.lon]);
          templateCombined.labels.push(`'${site} dw'`, `'${site} uw'`);
          templateCombined.radius.push(1300, 1300);
          templateCombined.siteplot.push(1, 1);
          templateCombined.bins.push(5, 5);
          templateCombined.method.push(1, 1);
        } else {
          templateCombined.sites.push([latlon.lat, latlon.lon]);
          templateCombined.labels.push(`'${site}'`);
          templateCombined.radius.push(1300);
          templateCombined.siteplot.push(1);
          templateCombined.bins.push(5);
          templateCombined.method.push(1);
        }
        await moveFile(rootHandle, name, combinedDir, name);
        log(`Moved ${name} to Combined_Sites/`);
      } else {
        const siteDir = await ensureSubdir(rootHandle, site);
        const template = includeUp
          ? { sites: [[latlon.lat, latlon.lon], [latlon.lat, latlon.lon]], labels: [`'${site} dw'`, `'${site} uw'`], radius: [1300, 1300], siteplot: [1, 1], bins: [5, 5], method: [1, 1] }
          : { sites: [[latlon.lat, latlon.lon]], labels: [`'${site}'`], radius: [1300], siteplot: [1], bins: [5], method: [1] };
        await writeTextFile(siteDir, 'sitedetail.py', buildSiteDetailPy(template));
        await moveFile(rootHandle, name, siteDir, name);
        log(`Moved ${name} to ${site}/`);
      }
    }

    if (allInOne && templateCombined.sites.length > 0) {
      await writeTextFile(combinedDir, 'sitedetail.py', buildSiteDetailPy(templateCombined));
      log('Updated template file exported to Combined_Sites/sitedetail.py');
    }

    if (document.getElementById('createPpt').checked) {
      try {
        await createPowerPoint(siteNames);
        log('PowerPoint created.');
      } catch (e) {
        log('Failed to create PowerPoint: ' + e.message);
      }
    }

    log('Done.');
  } catch (e) {
    log('Error in processing: ' + e.message);
  }
});

// -------------------- HELPER FUNCTIONS FOR SITE DETECTION & PARSING --------------------

// Smart numeric parsing
function parseNumberSmart(s) {
  const n = Number(String(s).trim());
  if (!Number.isFinite(n)) return null;
  return n;
}

// Normalize lat/lon values from CSVs
function normalizeLatLon(latRaw, lonRaw) {
  let lat = parseNumberSmart(latRaw);
  let lon = parseNumberSmart(lonRaw);
  if (lat === null || lon === null) return null;

  if (Math.abs(lat) >= 1e6 || Math.abs(lon) >= 1e6) {
    lat = lat / 1e7;
    lon = lon / 1e7;
  }

  if (lat === 0 && lon === 0) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

// Detect where the data header starts
function rowLooksLikeHeader(line) {
  if (!line || !line.includes(",")) return false;
  const mustHave = ["D_time_orig","D_lat","D_lon"];
  return mustHave.every(t => line.includes(t));
}

function rowAfterHeaderLooksLikeData(lines, headerIdx) {
  const header = lines[headerIdx]?.split(",") ?? [];
  const latIdx = header.findIndex(h => h.trim() === "D_lat");
  const lonIdx = header.findIndex(h => h.trim() === "D_lon");
  if (latIdx < 0 || lonIdx < 0) return false;
  for (let i = headerIdx + 1; i < Math.min(lines.length, headerIdx + 6); i++) {
    const r = lines[i]?.trim();
    if (!r || r.startsWith("#")) continue;
    const parts = r.split(",");
    if (parts.length <= Math.max(latIdx, lonIdx)) continue;
    const lat = Number(parts[latIdx]);
    const lon = Number(parts[lonIdx]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return true;
  }
  return false;
}

function findHeaderIndexStrict(lines, maxMetaRows = 7) {
  for (let i = 0; i < Math.min(lines.length, 3); i++) {
    const t = lines[i]?.trim();
    if (!t) continue;
    if (/^\d+$/.test(t)) {
      const n = parseInt(t, 10);
      if (n >= 0 && n <= 100 && n < lines.length) {
        if (rowLooksLikeHeader(lines[n]) && rowAfterHeaderLooksLikeData(lines, n)) return n;
      }
      break;
    }
    break;
  }

  const scanLimit = Math.min(50, lines.length);
  let candidate = null;
  for (let i = 0; i < scanLimit; i++) {
    const L = lines[i]?.trim();
    if (!L || L.startsWith("#")) continue;
    if (rowLooksLikeHeader(L) && rowAfterHeaderLooksLikeData(lines, i)) {
      if (i <= maxMetaRows) return i;
      if (candidate === null) candidate = i;
    }
  }
  if (candidate !== null) return candidate;
  for (let i = Math.min(maxMetaRows, lines.length - 1); i >= 0; i--) {
    if (rowAfterHeaderLooksLikeData(lines, i)) return i;
  }
  return Math.min(4, lines.length - 1);
}

// Parse lat/lon columns
function parseLatLonFromCSV(csvText) {
  const lines = csvText.split(/\r?\n/);
  const headerIdx = findHeaderIndexStrict(lines, 7);
  if (headerIdx >= lines.length) return null;

  const header = lines[headerIdx].split(",");
  const latCol = header.findIndex(h => h.trim() === "D_lat");
  const lonCol = header.findIndex(h => h.trim() === "D_lon");
  if (latCol < 0 || lonCol < 0) return null;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const row = lines[i];
    if (!row || !row.trim()) continue;
    const cols = row.split(",");
    if (cols.length <= Math.max(latCol, lonCol)) continue;
    const pair = normalizeLatLon(cols[latCol], cols[lonCol]);
    if (pair) return pair;
  }
  return null;
}

// Heuristic site-name inference (metadata scanning)
function getSiteName(fileName, allLines) {
  const stemRaw = fileName.replace(/\.(?:txt)(?:\.txt)?$/i, "");
  const stem = stemRaw.toLowerCase().endsWith(".txt") ? stemRaw.slice(0, -4) : stemRaw;
  const headerIdx = findHeaderIndexStrict(allLines, 7);
  const metaSlice = allLines.slice(0, Math.max(0, headerIdx));
  const clean = s => String(s || '').trim();

  // Exclusion patterns: things we do NOT want as site names
  const exclude = /\b(matrice|dji|rtk|ipadpro|slb|oxy|chevron|shell|copak|jonah|cdphe|testflight|pilot|operator|drone|op-)\b/i;

  // Helper to check if a token looks like an ID or serial
  function looksLikeSerialOrId(t) {
    return /^[A-Z0-9_-]{6,}$/.test(t) && !/[a-z]/.test(t);
  }

  // Score potential candidates (higher = better)
  function scoreCandidate(line, idx) {
    const t = clean(line);
    if (!t) return -Infinity;
    if (exclude.test(t)) return -Infinity;
    if (looksLikeSerialOrId(t)) return -Infinity;

    let score = 0;

    // Slight preference for shorter, lowercase words
    if (/^[a-z][a-z0-9]{2,6}$/i.test(t)) score += 4;

    // Boost if it contains digits but still short (like pad7 or gdf3)
    if (/^[a-z]{2,}\d{1,2}$/i.test(t)) score += 3;

    // Penalize all-caps words
    if (/^[A-Z]+$/.test(t)) score -= 2;

    // Bonus for lines further down (since ipadpro often comes early)
    score += idx * 0.5;

    return score;
  }

  let bestLine = null;
  let bestScore = -Infinity;

  metaSlice.forEach((line, idx) => {
    const s = clean(line);
    const sc = scoreCandidate(s, idx);
    if (sc > bestScore) {
      bestScore = sc;
      bestLine = s;
    }
  });

  // Fallback to stem if no good candidate
  if (!bestLine || bestScore === -Infinity) return clean(stem);
  return clean(bestLine);
}


// Write sitedetail.py template text
function buildSiteDetailPy(template) {
  const lines = [];
  for (const [key, arr] of Object.entries(template)) {
    if (Array.isArray(arr)) {
      const body = arr.map(v => Array.isArray(v) ? `(${v[0]}, ${v[1]})` : String(v)).join(',\n    ');
      lines.push(`${key} = [\n    ${body}\n]\n`);
    } else {
      lines.push(`${key} = ${String(arr)}\n`);
    }
  }
  lines.push('all_times = radius\n');
  return lines.join('\n');
}

// Write a text file to a directory
async function writeTextFile(dirHandle, name, text) {
  const fh = await dirHandle.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
}

// Create PowerPoint summary (optional)
async function createPowerPoint(siteNames) {
  const uniq = Array.from(new Set(siteNames.filter(Boolean)));
  if (uniq.length === 0) { log('No site names to include in PPT.'); return; }
  if (!window.PptxGenJS) {
    //log('pptxgen not loaded');
    return;
  }
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: 'WIDESCREEN', width: 13.33, height: 7.5 });
  pptx.layout = 'WIDESCREEN';
  const folderName = rootHandle?.name || 'DroneData';
  const client = (document.getElementById('clientName')?.value || '').trim();
  const titleText = client ? `Drone Data: ${client}` : 'Drone Data';

  let s0 = pptx.addSlide();
  s0.addText(titleText, { x:0.5, y:1.4, w:9, h:1, fontSize:40, bold:true });
  s0.addText(folderName, { x:0.5, y:2.2, w:9, h:0.6, fontSize:18 });

  for (const site of uniq) {
    const s = pptx.addSlide();
    s.addText('site:', { x:0.5, y:0.6, w:1.5, h:0.6, fontSize:22, color:'666666' });
    s.addText(site, { x:1.2, y:0.6, w:8, h:0.6, fontSize:28, bold:true });
  }

  const blob = await pptx.write('blob');
  const fileName = `PPT_${folderName}.pptx`;
  const fh = await rootHandle.getFileHandle(fileName, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
  log('PowerPoint written: ' + fileName);
}
