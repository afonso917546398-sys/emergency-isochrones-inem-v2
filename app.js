/* =========================================
   INEM Centro — Tempos de Resposta
   Main Application Logic — v2
   ========================================= */

'use strict';

// ===================== CONFIG =====================
const ORS_API_KEY = 'eyJvcmciOiI1YjNjZTM1OTc4NTExMTAwMDFjZjYyNDgiLCJpZCI6IjllZWUxY2ZjM2IzYTQwY2RhZTRjMDA0MTA0MzZkODE3IiwiaCI6Im11cm11cjY0In0=';
const ORS_BASE    = 'https://api.openrouteservice.org/v2';
const MAP_CENTER  = [40.15, -8.15];
const MAP_ZOOM    = 8;

// Flat speed factors for Matrix/grid ETAs (civilian driving = 1.0)
// These are weighted averages of the per-road-type profiles for typical PT road mix.
// Segment-level profiles (SPEED_FACTORS) are used when a route is drawn.
const SPEED_FACTOR_BY_TYPE = {
  vmer:      1.30,  // light car, lights+sirens — avg of vmer profile on PT roads
  siv:       1.07,  // SIV van, lights+sirens
  aem:       1.07,  // AEM van, lights+sirens
  hosp:      0.85,  // transport to hospital — cautious, no sirens
  estimate:  1.10   // fallback when subGroup unknown
};
// Keep legacy name for grid/estimate callers that don't know subGroup
const EMERGENCY_SPEED_FACTOR = 1.30;
const HOSPITAL_SPEED_FACTOR  = 0.85;

// Route palette: ATC phosphor green (units) + ATC amber (hospitals)
const UNIT_ROUTE_COLORS = ['#00e676', '#1de9b6', '#69f0ae', '#00bfa5', '#b9f6ca'];
const HOSP_ROUTE_COLORS = ['#ffc400', '#ff9100', '#ffab00'];

// ===================== SPEED TABLES =====================
// ORS waycategory values → index mapping
// 1=motorway, 2=trunk, 4=primary, 8=secondary, 16=tertiary, 32=residential, 64=track/path
const WAY_CAT_INDEX = { 1:0, 2:1, 4:2, 8:3, 16:4, 32:5, 64:6 };

// Speed factors per road type × vehicle profile
// VMER = light car, lights+sirens  |  VAN = AEM/SIV ambulance van, lights+sirens
// TRANSPORT = ambulance with patient — no sirens, smooth cautious driving
const SPEED_FACTORS = {
  vmer: {
    way:   [1.50, 1.35, 1.25, 1.18, 1.12, 1.10, 1.00], // motorway→track
    steep: [1.00, 0.95, 0.88, 0.80, 0.75]               // flat→very_steep
  },
  van: {
    way:   [1.20, 1.12, 1.08, 1.05, 1.02, 1.00, 0.90],
    steep: [1.00, 0.94, 0.82, 0.72, 0.68]
  },
  transport: {
    // < 1.0 → longer than ORS civilian time (patient comfort, no urgency)
    way:   [0.95, 0.88, 0.82, 0.77, 0.73, 0.70, 0.62], // smooth highway → rough track
    steep: [1.00, 0.93, 0.84, 0.74, 0.66]               // careful braking on gradients
  }
};

// ORS steepness values → index (0=flat, 1=slight, 2=moderate, 3=steep, 4=very_steep)
// ORS encodes steepness as signed integers: negative = downhill, positive = uphill
// We use absolute value and clamp to 0–4
function steepIdx(v) { return Math.min(4, Math.abs(v)); }

// Urban congestion multiplier applied to residential/tertiary segments
// Index = hour of day (0–23)
const CONGESTION_BY_HOUR = [
  1.00,1.00,1.00,1.00,1.00,1.00, // 0–5
  0.95,0.85,0.80,0.90,0.95,0.97, // 6–11 (morning peak at 7–8)
  0.95,0.93,0.95,0.97,0.85,0.82, // 12–17 (afternoon peak at 17)
  0.88,0.93,0.97,1.00,1.00,1.00  // 18–23
];

// ===================== STATE =====================
const state = {
  timeFilter:  60,                        // active time cap (30 | 60 | 90)
  typeFilters: new Set(['siv','vmer']),
  timeOfDay:   new Date().getHours(),     // 0–23, controls congestion factor
  lastSearch:  null,                      // { lat, lon, label, allUnitETAs, allHospETAs }
  searchMarker: null,
  unitRoutes:  [],                        // [{ name, layer, color }]  max 5
  hospRoutes:  [],                        // [{ name, layer, color }]  max 3
  isRefining:  false,                     // true while ORS refinement is in progress
};

const _orsCache   = new Map(); // session cache: "lat4,lon4" → {allUnitETAs, allHospETAs}
const _routeCache = new Map(); // session cache: "fromLat4,fromLon4→toLat4,toLon4:sg" → GeoJSON feature

// ===================== DATA =====================
function parseUnits() {
  const units = [];
  (ISOCHRONE_DATA.aem_codu_centro || []).forEach(b => {
    if (b.name.startsWith('AE'))
      units.push({ name: b.name, lat: b.lat, lon: b.lon, subGroup: 'aem',  typeLabel: 'AEM',  color: '#69f0ae' });
    else if (b.name.startsWith('SI'))
      units.push({ name: b.name, lat: b.lat, lon: b.lon, subGroup: 'siv',  typeLabel: 'SIV',  color: '#1de9b6' });
  });
  (ISOCHRONE_DATA.vmer_drc || []).forEach(b => {
    units.push({ name: b.name, lat: b.lat, lon: b.lon, subGroup: 'vmer', typeLabel: 'VMER', color: '#00e676' });
  });
  return units;
}

function parseHospitals() {
  return (ISOCHRONE_DATA.hospitais || []).map(h => ({
    name: h.name, lat: h.lat, lon: h.lon,
    subGroup: 'hosp', typeLabel: h.type || 'SUB', color: '#ffc400'
  }));
}

const allUnits     = typeof ISOCHRONE_DATA !== 'undefined' ? parseUnits()     : [];
const allHospitals = typeof ISOCHRONE_DATA !== 'undefined' ? parseHospitals() : [];

let _postalLines = null; // cached split of POSTAL_DATA (lazy, one-time)

// Dynamically load a script once; concurrent or repeated calls share the same Promise.
const _scriptPromises = new Map();
function loadScript(src) {
  if (_scriptPromises.has(src)) return _scriptPromises.get(src);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload  = resolve;
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
  _scriptPromises.set(src, p);
  return p;
}

// ===================== MAP =====================
const map = L.map('map', { center: MAP_CENTER, zoom: MAP_ZOOM, zoomControl: false });

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  maxZoom: 19
}).addTo(map);

L.control.zoom({ position: 'bottomright' }).addTo(map);

// ===================== SEARCH PIN =====================
function makeSearchIcon(highlighted = false) {
  return L.divIcon({
    html: `<div class="pulse-icon${highlighted ? ' pulse-icon--hl' : ''}"></div>`,
    className: '', iconSize: [22,22], iconAnchor: [11,11]
  });
}

function makeOriginIcon(color) {
  return L.divIcon({
    html: `<div class="origin-icon" style="--oc:${color}"></div>`,
    className: '', iconSize: [14,14], iconAnchor: [7,7]
  });
}

function updateSearchPin() {
  if (!state.searchMarker) return;
  const hasRoutes = state.unitRoutes.length + state.hospRoutes.length > 0;
  state.searchMarker.setIcon(makeSearchIcon(hasRoutes));
}

// ===================== FILTER CONTROLS =====================
document.querySelectorAll('.filter-time').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-time').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.timeFilter = parseInt(btn.dataset.time);
    if (state.lastSearch) { cleanRoutesOutsideFilter(); renderResults(); }
  });
});

document.querySelectorAll('.filter-type').forEach(btn => {
  btn.addEventListener('click', () => {
    const type = btn.dataset.type;
    if (state.typeFilters.has(type)) {
      state.typeFilters.delete(type);
      btn.classList.remove('active');
    } else {
      state.typeFilters.add(type);
      btn.classList.add('active');
    }
    if (state.lastSearch) { cleanRoutesOutsideFilter(); renderResults(); }
  });
});

// Remove routes for units no longer visible after filter change
function cleanRoutesOutsideFilter() {
  const visibleNames = new Set(getFilteredUnits().map(u => u.name));
  state.unitRoutes = state.unitRoutes.filter(r => {
    if (!visibleNames.has(r.name)) { map.removeLayer(r.layer); return false; }
    return true;
  });
}

// ===================== FILTER HELPERS =====================
function getFilteredUnits() {
  if (!state.lastSearch) return [];
  const activeNames = new Set(state.unitRoutes.map(r => r.name));
  return state.lastSearch.allUnitETAs.filter(u =>
    activeNames.has(u.name) || (state.typeFilters.has(u.subGroup) && u.etaMin <= state.timeFilter)
  );
}

// ===================== STATUS CHIP =====================
function showStatus(text) {
  const chip = document.getElementById('status-chip');
  document.getElementById('status-text').textContent = text;
  chip.classList.remove('hidden');
}
function hideStatus() {
  document.getElementById('status-chip').classList.add('hidden');
}

// ===================== RESULTS PANEL =====================
function renderResults() {
  const panel = document.getElementById('results-panel');

  if (!state.lastSearch) {
    panel.innerHTML = `<div class="results-placeholder">
      <svg viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="8" stroke="currentColor" stroke-width="1.5"/>
      <path d="M21 21l-4.35-4.35" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
      <p>Pesquise uma morada ou código postal para ver os meios de emergência mais próximos</p>
    </div>`;
    return;
  }

  const filtered = getFilteredUnits();
  const hospitals = state.lastSearch.allHospETAs;

  // Source summary across all results
  const allResults  = [...state.lastSearch.allUnitETAs, ...hospitals];
  const nORS        = allResults.filter(r => r.source === 'ors' || r.source === 'ors-refined').length;
  const nGrid       = allResults.filter(r => r.source === 'grid').length;
  const nEstimate   = allResults.filter(r => r.source === 'estimate').length;
  const total       = allResults.length;

  let sourceSummary = '';
  if (nORS === total)        sourceSummary = `<span style="color:#6b7280">ORS · rede viária</span>`;
  else if (nORS > 0)         sourceSummary = `<span style="color:#6b7280">${nORS} ORS</span> <span style="color:#9ca3af">+ ${total - nORS} aprox.</span>`;
  else if (nEstimate === total) sourceSummary = `<span style="color:#888">GRID/EST · a refinar…</span>`;
  else if (nGrid > 0)        sourceSummary = `<span style="color:#9ca3af">GRID · a refinar…</span>`;

  let html = '';

  // ---- Recalculate bar ----
  html += `<div class="recalc-bar">
    <span class="recalc-bar-label">
      ${sourceSummary || '<strong>ORS</strong> · rede viária real'}
    </span>
    <button class="recalc-btn" id="recalc-btn" ${state.isRefining ? 'disabled' : ''}>
      <svg viewBox="0 0 24 24" fill="none">
        <path d="M23 4v6h-6M1 20v-6h6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      Recalcular
    </button>
  </div>`;

  // ---- Units section ----
  html += `<div class="results-section">
    <div class="results-section-header">
      <span class="results-section-title">Meios de Emergência</span>
      <span class="results-section-count">${filtered.length}</span>
    </div>`;

  if (filtered.length === 0) {
    html += `<div class="results-empty">Nenhum meio em ≤${state.timeFilter}' com os filtros activos</div>`;
  } else {
    filtered.forEach(u => {
      const mins = Math.round(u.etaMin);
      const km   = u.distKm ? u.distKm.toFixed(1) : '—';
      const activeRoute = state.unitRoutes.find(r => r.name === u.name);
      const routeColor  = activeRoute ? activeRoute.color : '';
      html += resultRowHTML(u.name, u.typeLabel, u.color, mins, km, 'unit', !!activeRoute, routeColor, u.lat, u.lon, false, u.source, u.avgFactor ?? null);
    });
  }
  html += '</div>';

  // ---- Hospitals section ----
  html += `<div class="results-section">
    <div class="results-section-header">
      <span class="results-section-title">Hospitais</span>
      <span class="results-section-count">${hospitals.length}</span>
    </div>`;

  hospitals.forEach(h => {
    const mins = Math.round(h.etaMin);
    const km   = h.distKm ? h.distKm.toFixed(1) : '—';
    const typeColors = { SUP: '#ffc400', SUMC: '#ffab00', SUB: '#ff9100' };
    const col = typeColors[h.typeLabel] || '#686a70';
    const activeRoute = state.hospRoutes.find(r => r.name === h.name);
    const routeColor  = activeRoute ? activeRoute.color : '';
    html += resultRowHTML(h.name, h.typeLabel, col, mins, km, 'hosp', !!activeRoute, routeColor, h.lat, h.lon, true, h.source, h.avgFactor ?? null);
  });
  html += '</div>';

  panel.innerHTML = html;
}

function resultRowHTML(name, typeLabel, color, mins, km, rtype, isActive, routeColor, lat, lon, isHosp = false, source = 'ors', avgFactor = null) {
  const activeStyle  = isActive ? `style="--route-color:${routeColor}"` : '';
  const activeClass  = isActive ? 'route-active' : '';
  const hospClass    = isHosp   ? ' hosp-row'    : '';
  const sourceClass  = (source === 'estimate' || source === 'grid') ? ` source-${source}` : '';

  const sourceBadge = source === 'estimate'
    ? `<span class="source-badge source-badge--estimate" title="ETA estimado (ORS indisponível)">EST</span>`
    : source === 'grid'
    ? `<span class="source-badge source-badge--grid" title="ETA por grelha OSRM (aproximado)">~</span>`
    : source === 'ors-refined'
    ? `<span class="source-badge source-badge--refined" title="ETA refinado por análise de segmentos${avgFactor ? ' · fator médio ×'+avgFactor : ''}">↺</span>`
    : '';

  const distLabel = source === 'estimate' ? `~${km} km` : `${km} km`;

  const tooltip = avgFactor
    ? `title="Fator emergência médio: ×${avgFactor} · ${typeLabel}"`
    : '';

  return `<div class="result-row${hospClass}${sourceClass} ${activeClass}" ${activeStyle} ${tooltip}>
    <div class="result-dot" style="background:${color}"></div>
    <div class="result-info">
      <span class="result-name">${name}</span>
      <span class="result-type-badge" style="color:${color}">${typeLabel}</span>
      ${sourceBadge}
    </div>
    <div class="result-meta">
      <span class="result-eta">${mins}'</span>
      <span class="result-dist">${distLabel}</span>
    </div>
    <button class="result-route-btn ${isActive ? 'active' : ''}"
            data-name="${name}" data-rtype="${rtype}" data-lat="${lat}" data-lon="${lon}"
            title="${isActive ? 'Remover rota' : 'Ver rota no mapa'}">
      <svg viewBox="0 0 24 24" fill="none">
        ${isActive
          ? '<path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
          : '<path d="M3 12h18M13 5l7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'}
      </svg>
    </button>
  </div>`;
}

// ===================== ROUTE MANAGEMENT =====================
async function handleRouteToggle(name, rtype, toLat, toLon) {
  const isHosp   = rtype === 'hosp';
  const routes   = isHosp ? state.hospRoutes : state.unitRoutes;
  const colors   = isHosp ? HOSP_ROUTE_COLORS : UNIT_ROUTE_COLORS;
  const maxCount = isHosp ? 3 : 5;

  // Toggle off if already active
  const existIdx = routes.findIndex(r => r.name === name);
  if (existIdx >= 0) {
    map.removeLayer(routes[existIdx].layer);
    if (routes[existIdx].originMarker) map.removeLayer(routes[existIdx].originMarker);
    routes.splice(existIdx, 1);
    updateSearchPin();
    return;
  }

  // At capacity: remove oldest
  while (routes.length >= maxCount) {
    const oldest = routes.shift();
    map.removeLayer(oldest.layer);
    if (oldest.originMarker) map.removeLayer(oldest.originMarker);
  }

  // Assign color by current queue length
  const color = colors[routes.length % colors.length];

  // Determine vehicle subGroup for speed table
  const etaEntry = isHosp
    ? state.lastSearch?.allHospETAs?.find(h => h.name === name)
    : state.lastSearch?.allUnitETAs?.find(u => u.name === name);
  const subGroup = etaEntry?.subGroup ?? (isHosp ? 'hosp' : 'aem');

  if (!state.lastSearch) return;
  showStatus('A traçar rota…');
  const result = await fetchRoute(state.lastSearch.lat, state.lastSearch.lon, toLat, toLon, color, subGroup);
  hideStatus();

  const originMarker = L.marker([toLat, toLon], { icon: makeOriginIcon(color), zIndexOffset: 900 })
    .bindTooltip(name, { permanent: true, direction: 'top', offset: [0, -8], className: 'pin-tooltip pin-tooltip--origin' })
    .addTo(map);
  // Apply route color to tooltip after DOM is ready
  requestAnimationFrame(() => {
    const el = originMarker.getTooltip()?.getElement();
    if (el) { el.style.color = color; el.style.borderColor = color + '66'; }
  });
  routes.push({ name, layer: result.layer, color, originMarker });
  updateSearchPin();

  // Refine ETA in sidebar if segment analysis differs meaningfully from Matrix estimate
  if (result.etaMin != null) {
    const etaStore = isHosp ? state.lastSearch.allHospETAs : state.lastSearch.allUnitETAs;
    const entry = etaStore.find(e => e.name === name);
    if (entry) {
      const delta = Math.abs(result.etaMin - entry.etaMin) / entry.etaMin;
      if (delta > 0.04) {  // >4% difference → update
        entry.etaMin    = result.etaMin;
        entry.distKm    = result.distKm ?? entry.distKm;
        entry.avgFactor = result.avgFactor;
        entry.source    = 'ors-refined';
        renderResults();
      }
    }
  }
}

// ===================== SEGMENT ETA =====================
/**
 * Recalculate ETA using per-segment road type and steepness from ORS extras.
 * @param {object} feature   - GeoJSON Feature from ORS Directions response
 * @param {string} subGroup  - 'vmer' | 'aem' | 'siv' | 'hosp'
 * @param {number} hour      - hour of day (0–23) for congestion factor
 * @returns {{ etaMin, avgFactor, summary }}
 */
function computeSegmentETA(feature, subGroup, hour) {
  const props    = feature?.properties;
  const segments = props?.segments;
  const extras   = props?.extras;

  if (!segments || !extras?.waycategory?.values) return null;

  const profile = subGroup === 'hosp'  ? SPEED_FACTORS.transport
               : subGroup === 'vmer'  ? SPEED_FACTORS.vmer
               : SPEED_FACTORS.van;
  const congestionFactor = CONGESTION_BY_HOUR[hour] ?? 1.0;

  // Build per-point arrays from interval encoding [startIdx, endIdx, value]
  const numPoints = feature.geometry?.coordinates?.length ?? 0;
  if (numPoints < 2) return null;

  const wayArr   = new Float32Array(numPoints).fill(8); // default: secondary
  const steepArr = new Int8Array(numPoints).fill(0);

  (extras.waycategory?.values  || []).forEach(([s, e, v]) => { for (let i=s;i<e;i++) wayArr[i]   = v; });
  (extras.steepness?.values    || []).forEach(([s, e, v]) => { for (let i=s;i<e;i++) steepArr[i] = v; });

  // Aggregate duration from segments steps
  let totalNormalSec = 0;
  let totalRefinedSec = 0;
  let weightedFactor = 0;
  let totalDist = 0;

  segments.forEach(seg => {
    (seg.steps || []).forEach(step => {
      const dur  = step.duration ?? 0;      // normal driving seconds
      const dist = step.distance ?? 0;
      const wi   = step.way_points?.[0] ?? 0;  // start point index

      // Road category factor
      const wCat    = wayArr[wi];
      const wIdx    = WAY_CAT_INDEX[wCat] ?? WAY_CAT_INDEX[8]; // fallback secondary
      const wayF    = profile.way[wIdx]   ?? 1.0;

      // Steepness factor
      const sVal    = steepArr[wi];
      const sIdx    = steepIdx(sVal);
      const steepF  = profile.steep[sIdx] ?? 1.0;

      // Congestion only on low-speed roads (residential=32, tertiary=16)
      const congF   = (wCat >= 16) ? congestionFactor : 1.0;

      // Combined: divide normal time by the combined factor
      const combinedFactor = wayF * steepF * congF;
      const refinedDur = dur / combinedFactor;

      totalNormalSec  += dur;
      totalRefinedSec += refinedDur;
      weightedFactor  += combinedFactor * dist;
      totalDist       += dist;
    });
  });

  if (totalNormalSec === 0) return null;

  const avgFactor = totalDist > 0 ? weightedFactor / totalDist : 1.3;

  return {
    etaMin:    totalRefinedSec / 60,
    avgFactor: Math.round(avgFactor * 100) / 100,
    distKm:    totalDist / 1000
  };
}

async function fetchRoute(fromLat, fromLon, toLat, toLon, color, subGroup = 'aem') {
  const cacheKey = `${fromLat.toFixed(4)},${fromLon.toFixed(4)}→${toLat.toFixed(4)},${toLon.toFixed(4)}:${subGroup}`;
  let cached = _routeCache.get(cacheKey);

  try {
    if (!cached) {
      const body = {
        coordinates: [[fromLon, fromLat], [toLon, toLat]],
        preference:  'fastest',
        extra_info:  ['steepness', 'waycategory']
      };

      const resp = await fetch(`${ORS_BASE}/directions/driving-car/geojson`, {
        method: 'POST',
        headers: { 'Authorization': ORS_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (!resp.ok) throw new Error('ORS directions ' + resp.status);
      const gj = await resp.json();
      const features = gj.features || [];
      if (features.length === 0) throw new Error('No features');

      cached = { feature: features[0], segResult: computeSegmentETA(features[0], subGroup, state.timeOfDay) };
      _routeCache.set(cacheKey, cached);
    }

    const layer = L.geoJSON(cached.feature, {
      style: { color, weight: 4, opacity: 0.92, lineJoin: 'round' }
    }).addTo(map);
    try { map.fitBounds(layer.getBounds(), { padding: [50, 50], maxZoom: 14 }); } catch(_) {}

    return {
      layer,
      etaMin:    cached.segResult?.etaMin    ?? null,
      distKm:    cached.segResult?.distKm    ?? null,
      avgFactor: cached.segResult?.avgFactor ?? null
    };

  } catch (_) {
    const layer = L.polyline([[fromLat, fromLon],[toLat, toLon]], {
      color, weight: 3, opacity: 0.6, dashArray: '8 5'
    }).addTo(map);
    try { map.fitBounds(layer.getBounds(), { padding: [50, 50] }); } catch(_) {}
    return { layer, etaMin: null, distKm: null, avgFactor: null };
  }
}

function clearAllRoutes() {
  [...state.unitRoutes, ...state.hospRoutes].forEach(r => {
    map.removeLayer(r.layer);
    if (r.originMarker) map.removeLayer(r.originMarker);
  });
  state.unitRoutes = [];
  state.hospRoutes = [];
  updateSearchPin();
}

// ===================== ETA COMPUTATION =====================

/** Fetch with a hard timeout (ms). Throws on timeout or network error. */
async function fetchWithTimeout(url, options, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: ctrl.signal });
    clearTimeout(timer);
    return resp;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

function computeInstantETAs(destLat, destLon) {
  // Grid ETAs — synchronous, no network, instant
  let unitETAs = [];
  if (typeof GRID_ETAS !== 'undefined') {
    unitETAs = computeGridETAs(destLat, destLon, allUnits);
  }
  // Seed any units missing from grid with straight-line estimate
  allUnits.forEach(u => {
    if (!unitETAs.find(e => e.name === u.name)) {
      unitETAs.push({
        ...u,
        etaMin: estimateETA(destLat, destLon, u),
        distKm: haversineKm(destLat, destLon, u.lat, u.lon) * 1.45,
        source: 'estimate'
      });
    }
  });
  unitETAs.sort((a, b) => a.etaMin - b.etaMin);

  // Hospital estimates (haversine) — cautious transport speed
  const allHospETAs = allHospitals
    .map(h => ({
      ...h,
      etaMin: estimateETA(destLat, destLon, h, HOSPITAL_SPEED_FACTOR),
      distKm: haversineKm(destLat, destLon, h.lat, h.lon) * 1.45,
      source: 'estimate'
    }))
    .sort((a, b) => a.etaMin - b.etaMin);

  // Pick 3 main + 2 SUB hospitals
  const hospChosen = [];
  let mp = 0, sp = 0;
  for (const h of allHospETAs) {
    if (h.typeLabel !== 'SUB' && mp < 3) { hospChosen.push(h); mp++; }
    else if (h.typeLabel === 'SUB' && sp < 2) { hospChosen.push(h); sp++; }
    if (mp >= 3 && sp >= 2) break;
  }
  hospChosen.sort((a, b) => a.etaMin - b.etaMin);

  return { allUnitETAs: unitETAs, allHospETAs: hospChosen };
}

function refineWithORS(destLat, destLon) {
  const cacheKey  = `${destLat.toFixed(4)},${destLon.toFixed(4)}`;
  const cached    = _orsCache.get(cacheKey);
  if (cached) {
    state.lastSearch.allUnitETAs = cached.allUnitETAs.map(e => ({ ...e }));
    state.lastSearch.allHospETAs = cached.allHospETAs.map(e => ({ ...e }));
    state.lastSearch.allUnitETAs.sort((a, b) => a.etaMin - b.etaMin);
    renderResults();
    return Promise.resolve();
  }

  // Stage 1: VMER + SIV in background
  const searchId    = state.lastSearch;
  const stage1Units = allUnits.filter(u => u.subGroup !== 'aem');
  const stage2Units = allUnits.filter(u => u.subGroup === 'aem');

  return Promise.all([
    computeORSETAs(destLat, destLon, stage1Units).catch(() => null),
    computeHospitalETAs(destLat, destLon).catch(() => null)
  ]).then(([ors1, orsHosps]) => {
    if (state.lastSearch !== searchId) return;
    if (ors1) {
      ors1.forEach(r => {
        const idx = state.lastSearch.allUnitETAs.findIndex(e => e.name === r.name);
        if (idx >= 0) state.lastSearch.allUnitETAs[idx] = r; else state.lastSearch.allUnitETAs.push(r);
      });
      state.lastSearch.allUnitETAs.sort((a, b) => a.etaMin - b.etaMin);
    }
    if (orsHosps) state.lastSearch.allHospETAs = orsHosps;
    showStatus('VMER+SIV · ORS ✓ — AEM a carregar…');
    renderResults();

    // Stage 2: AEM
    return computeORSETAs(destLat, destLon, stage2Units).then(ors2 => {
      if (state.lastSearch !== searchId || !ors2) { hideStatus(); return; }
      ors2.forEach(r => {
        const idx = state.lastSearch.allUnitETAs.findIndex(e => e.name === r.name);
        if (idx >= 0) state.lastSearch.allUnitETAs[idx] = r; else state.lastSearch.allUnitETAs.push(r);
      });
      state.lastSearch.allUnitETAs.sort((a, b) => a.etaMin - b.etaMin);
      // Store in session cache (cap at 20 entries)
      if (_orsCache.size >= 20) _orsCache.delete(_orsCache.keys().next().value);
      _orsCache.set(cacheKey, {
        allUnitETAs: state.lastSearch.allUnitETAs.map(e => ({ ...e })),
        allHospETAs: state.lastSearch.allHospETAs.map(e => ({ ...e }))
      });
      renderResults();
      hideStatus();
    }).catch(() => { hideStatus(); });
  }).catch(() => { if (state.lastSearch === searchId) hideStatus(); });
}

function computeGridETAs(destLat, destLon, units) {
  if (!GRID_ETAS?.destinations || !GRID_ETAS?.origins) return [];
  const dests   = GRID_ETAS.destinations;
  const origins = GRID_ETAS.origins;
  const matrix  = GRID_ETAS.durations;

  // 3 nearest grid destination points
  const sorted = dests
    .map((d, i) => ({ i, d: Math.hypot(d[0] - destLat, d[1] - destLon) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3);

  const results = [];
  units.forEach(unit => {
    const oIdx = origins.findIndex(o => o.name === unit.name);
    if (oIdx < 0) return;

    let sumW = 0, sumETA = 0;
    sorted.forEach(n => {
      const w = 1 / Math.max(n.d, 0.0001);
      const sec = matrix[n.i]?.[oIdx];
      if (sec == null) return;
      sumW += w; sumETA += w * sec;
    });
    if (sumW === 0) return;

    const sf     = SPEED_FACTOR_BY_TYPE[unit.subGroup] ?? SPEED_FACTOR_BY_TYPE.estimate;
    const etaMin = (sumETA / sumW) / sf / 60;
    const distKm = haversineKm(destLat, destLon, unit.lat, unit.lon) * 1.45;
    results.push({ ...unit, etaMin, distKm, source: 'grid' });
  });
  return results;
}

async function computeORSETAs(destLat, destLon, units) {
  if (units.length === 0) return [];
  try {
    // Index 0 = search point; 1..N = units
    // sources = units, destination = search point → time FROM unit TO incident
    const locations    = [[destLon, destLat], ...units.map(u => [u.lon, u.lat])];
    const unitIndices  = units.map((_, i) => i + 1);
    const resp = await fetchWithTimeout(`${ORS_BASE}/matrix/driving-car`, {
      method: 'POST',
      headers: { 'Authorization': ORS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        locations,
        sources:      unitIndices,   // each unit is a source
        destinations: [0],           // search point is the destination
        metrics: ['duration', 'distance']
      })
    }, 10000);
    if (!resp.ok) throw new Error('ORS matrix ' + resp.status);
    const data = await resp.json();
    // Response: durations[i][0] = duration from unit i to search point
    return units.map((u, i) => {
      const sec  = data.durations?.[i]?.[0]  ?? null;
      const dist = data.distances?.[i]?.[0]  ?? null;
      const sf   = SPEED_FACTOR_BY_TYPE[u.subGroup] ?? SPEED_FACTOR_BY_TYPE.estimate;
      const etaMin = sec  != null ? sec  / sf / 60 : estimateETA(destLat, destLon, u, sf);
      const distKm = dist != null ? dist / 1000    : haversineKm(destLat, destLon, u.lat, u.lon) * 1.45;
      return { ...u, etaMin, distKm, source: sec != null ? 'ors' : 'estimate' };
    });
  } catch (_) {
    return units.map(u => ({
      ...u,
      etaMin: estimateETA(destLat, destLon, u),
      distKm: haversineKm(destLat, destLon, u.lat, u.lon) * 1.45,
      source: 'estimate'
    }));
  }
}

async function computeHospitalETAs(destLat, destLon) {
  const main = allHospitals.filter(h => h.typeLabel !== 'SUB');
  const subs = allHospitals.filter(h => h.typeLabel === 'SUB');

  // Pre-select candidates by straight-line distance before calling ORS
  const candidates = [
    ...main.map(h => ({ ...h, distKm: haversineKm(destLat, destLon, h.lat, h.lon) })).sort((a,b) => a.distKm - b.distKm).slice(0, 6),
    ...subs.map(h => ({ ...h, distKm: haversineKm(destLat, destLon, h.lat, h.lon) })).sort((a,b) => a.distKm - b.distKm).slice(0, 4),
  ];

  try {
    // sources = hospitals → destination = search point (time from hospital to incident)
    const locations    = [[destLon, destLat], ...candidates.map(h => [h.lon, h.lat])];
    const hospIndices  = candidates.map((_, i) => i + 1);
    const resp = await fetchWithTimeout(`${ORS_BASE}/matrix/driving-car`, {
      method: 'POST',
      headers: { 'Authorization': ORS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        locations,
        sources:      hospIndices,
        destinations: [0],
        metrics: ['duration', 'distance']
      })
    }, 10000);
    if (resp.ok) {
      const data = await resp.json();
      candidates.forEach((h, i) => {
        const sec  = data.durations?.[i]?.[0] ?? null;
        const dist = data.distances?.[i]?.[0] ?? null;
        h.etaMin = sec  != null ? sec  / HOSPITAL_SPEED_FACTOR  / 60 : estimateETA(destLat, destLon, h, HOSPITAL_SPEED_FACTOR);
        h.distKm = dist != null ? dist / 1000                         : h.distKm * 1.45;
        h.source = sec != null ? 'ors' : 'estimate';
      });
    } else {
      candidates.forEach(h => {
        h.etaMin = estimateETA(destLat, destLon, h, HOSPITAL_SPEED_FACTOR);
        h.distKm = h.distKm * 1.45;
        h.source = 'estimate';
      });
    }
  } catch (_) {
    candidates.forEach(h => {
      h.etaMin = estimateETA(destLat, destLon, h, HOSPITAL_SPEED_FACTOR);
      h.distKm = h.distKm * 1.45;
      h.source = 'estimate';
    });
  }

  candidates.sort((a, b) => a.etaMin - b.etaMin);

  // Pick 3 main (SUP/SUMC) + 2 SUB, sorted by ETA
  const chosen = [];
  let mainPicked = 0, subPicked = 0;
  for (const h of candidates) {
    if (h.typeLabel !== 'SUB' && mainPicked < 3) { chosen.push(h); mainPicked++; }
    else if (h.typeLabel === 'SUB' && subPicked < 2) { chosen.push(h); subPicked++; }
    if (mainPicked >= 3 && subPicked >= 2) break;
  }
  chosen.sort((a, b) => a.etaMin - b.etaMin);
  return chosen;
}

function estimateETA(destLat, destLon, unit, speedFactor = EMERGENCY_SPEED_FACTOR) {
  const dist = haversineKm(destLat, destLon, unit.lat, unit.lon);
  return (dist * 1.6) / (80 * speedFactor) * 60;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

// ===================== SEARCH =====================
const searchInput   = document.getElementById('search-input');
const searchResults = document.getElementById('search-results');
const searchClear   = document.getElementById('search-clear');
let searchDebounce  = null;
let searchFocusIdx  = -1;
let searchResultsCache = [];

searchInput.addEventListener('input', () => {
  const val = searchInput.value.trim();
  searchClear.classList.toggle('visible', val.length > 0);
  clearTimeout(searchDebounce);
  searchFocusIdx = -1;
  if (val.length < 2) { hideSearchResults(); return; }
  searchDebounce = setTimeout(() => doSearch(val), 220);
});

searchInput.addEventListener('keydown', e => {
  if (e.key === 'Escape') { clearSearch(); return; }
  const items = searchResults.querySelectorAll('.search-result-item');
  if (!items.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    searchFocusIdx = Math.min(searchFocusIdx + 1, items.length - 1);
    updateSearchFocus(items);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    searchFocusIdx = Math.max(searchFocusIdx - 1, 0);
    updateSearchFocus(items);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const idx = searchFocusIdx >= 0 ? searchFocusIdx : 0;
    if (searchResultsCache[idx]) selectResult(searchResultsCache[idx]);
  }
});

function updateSearchFocus(items) {
  items.forEach((el, i) => el.classList.toggle('keyboard-focus', i === searchFocusIdx));
  if (searchFocusIdx >= 0) items[searchFocusIdx].scrollIntoView({ block: 'nearest' });
}

/// Normalise accents so "serta" matches "Sertã", "proenca" matches "Proença", etc.
function normalise(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Fuzzy scorer: exact prefix > word boundary > contains > character sequence
function fuzzyScore(query, text) {
  const q = normalise(query), t = normalise(text);
  if (t === q) return 5;
  if (t.startsWith(q)) return 4;
  // word-boundary prefix: each token of query starts a word in text
  const words = t.split(/[\s,\-]+/);
  if (words.some(w => w.startsWith(q))) return 3;
  if (t.includes(q)) return 2;
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) { if (t[i] === q[qi]) qi++; }
  return qi === q.length ? 1 : 0;
}

searchClear.addEventListener('click', clearSearch);

function clearSearch() {
  searchInput.value = '';
  searchClear.classList.remove('visible');
  hideSearchResults();
  if (state.searchMarker) { map.removeLayer(state.searchMarker); state.searchMarker = null; }
  clearAllRoutes();
  state.lastSearch = null;
  renderResults();
  hideStatus();
}

function hideSearchResults() {
  searchResults.classList.remove('visible');
  searchResults.innerHTML = '';
}

// Portugal continental bbox (minLon, minLat, maxLon, maxLat)
const PT_BBOX = { minLat: 36.8, maxLat: 42.2, minLon: -9.6, maxLon: -6.1 };
// Photon bbox string: minLon,minLat,maxLon,maxLat
const PT_BBOX_STR = `${PT_BBOX.minLon},${PT_BBOX.minLat},${PT_BBOX.maxLon},${PT_BBOX.maxLat}`;
// Nominatim viewbox string: minLon,maxLat,maxLon,minLat  (note: different order)
const PT_VIEWBOX  = `${PT_BBOX.minLon},${PT_BBOX.maxLat},${PT_BBOX.maxLon},${PT_BBOX.minLat}`;

function inPortugalBox(lat, lon) {
  return lat >= PT_BBOX.minLat && lat <= PT_BBOX.maxLat &&
         lon >= PT_BBOX.minLon && lon <= PT_BBOX.maxLon;
}

// Build label from Photon feature properties (deduplicates repeated name parts)
function photonLabel(p) {
  const place = p.city || p.town || p.village || p.hamlet || '';
  const geo   = p.county || p.state || '';
  const parts = [p.name, p.street, place, geo].filter(Boolean);
  return [...new Set(parts)].join(', ');
}

async function doSearch(query) {
  const results   = [];
  const seen      = new Set();
  const SKIP      = new Set(['state','country','continent','region','province']);

  // Returns a sanitised list of result objects from a Photon features array
  function fromPhoton(features, q) {
    const out = [];
    (features || []).forEach(f => {
      const p = f.properties || {};
      if (SKIP.has(p.type)) return;
      if (p.countrycode && p.countrycode !== 'PT') return;
      const lat = f.geometry.coordinates[1];
      const lon = f.geometry.coordinates[0];
      if (!inPortugalBox(lat, lon)) return;
      const label = photonLabel(p);
      if (!label || seen.has(label)) return;
      seen.add(label);
      const sub   = [p.postcode, p.county || p.state].filter(Boolean).join(' · ') || 'Portugal';
      out.push({ label, sub, lat, lon, score: fuzzyScore(q, label) });
    });
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  // 1. GPS coordinates (instant)
  const gpsMatch = query.match(/^(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)$/);
  if (gpsMatch) {
    const lat = parseFloat(gpsMatch[1]), lon = parseFloat(gpsMatch[2]);
    if (inPortugalBox(lat, lon))
      results.push({ label: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, sub: 'Coordenadas GPS', lat, lon, score: 99 });
  }

  // 2. Postal code — CTT local lookup (instant after first load)
  const cpMatch = query.replace(/\s/g, '').match(/^(\d{4})-?(\d{3})?$/);
  if (cpMatch) {
    const cp4 = cpMatch[1], cp3 = cpMatch[2] || '';
    const fullCp = cp3 ? `${cp4}-${cp3}` : cp4;
    if (typeof POSTAL_DATA === 'undefined') {
      await loadScript('postal.js').catch(() => {});
    }
    if (typeof POSTAL_DATA !== 'undefined') {
      // Always search full POSTAL_DATA, whether cp3 is present or not
      // For CP4-only (e.g. "3050"), fullCp="3050" matches all "3050-xxx" entries
      if (!_postalLines) _postalLines = POSTAL_DATA.split('\n');
      let count = 0;
      for (const line of _postalLines) {
        if (!line.trim()) continue;
        const [cp, loc, lat, lon] = line.split('|');
        if (cp && cp.startsWith(fullCp)) {
          const parsedLat = parseFloat(lat), parsedLon = parseFloat(lon);
          if (isNaN(parsedLat) || isNaN(parsedLon)) continue;
          results.push({ label: `${cp} — ${loc}`, sub: 'Código Postal CTT', lat: parsedLat, lon: parsedLon, score: 99 });
          if (++count >= 8) break;
        }
      }
    }
    return renderSearchResults(results);   // postal codes → done immediately
  }

  if (gpsMatch) return renderSearchResults(results);  // GPS → done immediately

  // 3. Photon geocoder (fast path, ~300–600 ms)
  //    bbox restricts results to Portugal mainland at the API level
  //    lang=pt is NOT supported by Photon (only default/de/en/fr)
  try {
    const url  = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=10&bbox=${PT_BBOX_STR}`;
    const resp = await fetch(url);
    if (resp.ok) {
      const data = await resp.json();
      results.push(...fromPhoton(data.features, query).slice(0, 5));
    }
  } catch(_) {}

  // 3b. Street+city zero-result retry: strip everything after the first comma
  if (results.length === 0 && query.includes(',')) {
    try {
      const streetOnly = query.split(',')[0].trim();
      const url  = `https://photon.komoot.io/api/?q=${encodeURIComponent(streetOnly)}&limit=8&bbox=${PT_BBOX_STR}`;
      const resp = await fetch(url);
      if (resp.ok) {
        const data = await resp.json();
        results.push(...fromPhoton(data.features, streetOnly).slice(0, 4));
      }
    } catch(_) {}
  }

  // 4. Nominatim fallback — only when Photon returned nothing
  //    countrycodes=pt + bounded viewbox = hard-restricted to Portugal
  if (results.length === 0) {
    try {
      const SKIP_NOM = new Set(['country','state','continent','region','province']);
      const url  = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&countrycodes=pt&limit=8&addressdetails=1&bounded=1&viewbox=${PT_VIEWBOX}`;
      const resp = await fetch(url, { headers: { 'Accept-Language': 'pt' } });
      if (resp.ok) {
        const data = await resp.json();
        (Array.isArray(data) ? data : []).forEach(r => {
          if (SKIP_NOM.has(r.type)) return;
          const lat = parseFloat(r.lat), lon = parseFloat(r.lon);
          if (!inPortugalBox(lat, lon)) return;
          const parts = r.display_name.split(',').map(s => s.trim());
          const label = parts.slice(0, 3).join(', ');
          if (!label || seen.has(label)) return;
          seen.add(label);
          const sub = parts.slice(3, 5).join(', ') || 'Portugal';
          results.push({ label, sub, lat, lon, score: fuzzyScore(query, label) });
        });
      }
    } catch(_) {}
  }

  results.sort((a, b) => (b.score || 0) - (a.score || 0));
  results.splice(6);
  renderSearchResults(results);
}

function renderSearchResults(results) {
  searchFocusIdx = -1;
  searchResultsCache = results;
  searchResults.innerHTML = '';
  if (results.length === 0) {
    searchResults.innerHTML = '<div class="search-no-results">Sem resultados</div>';
    searchResults.classList.add('visible');
    return;
  }
  results.forEach((r, i) => {
    const item = document.createElement('div');
    item.className = 'search-result-item';
    item.dataset.idx = i;
    item.innerHTML = `<div class="search-result-main">${r.label}</div>${r.sub ? `<div class="search-result-sub">${r.sub}</div>` : ''}`;
    item.addEventListener('click', () => selectResult(r));
    item.addEventListener('mouseenter', () => {
      searchFocusIdx = i;
      updateSearchFocus(searchResults.querySelectorAll('.search-result-item'));
    });
    searchResults.appendChild(item);
  });
  searchResults.classList.add('visible');
}

function selectResult(r) {
  hideSearchResults();
  searchInput.value = r.label;

  // Clear previous
  if (state.searchMarker) map.removeLayer(state.searchMarker);
  clearAllRoutes();

  // Place pin with tooltip
  state.searchMarker = L.marker([r.lat, r.lon], { icon: makeSearchIcon(), zIndexOffset: 1000 })
    .bindTooltip(r.label, { permanent: true, direction: 'top', offset: [0, -10], className: 'pin-tooltip pin-tooltip--dest' })
    .addTo(map);
  map.flyTo([r.lat, r.lon], 12, { animate: true, duration: 0.6 });

  closeSidebarMobile();

  // Instant results — grid/estimate, no network, synchronous
  const { allUnitETAs, allHospETAs } = computeInstantETAs(r.lat, r.lon);
  state.lastSearch = { lat: r.lat, lon: r.lon, label: r.label, allUnitETAs, allHospETAs };

  const filtered = getFilteredUnits();
  showStatus(`${filtered.length} meios · ${allHospETAs.length} hospitais — a refinar…`);
  state.isRefining = true;
  renderResults();

  // ORS refinement fires in background — never blocks render
  refineWithORS(r.lat, r.lon).finally(() => {
    state.isRefining = false;
    renderResults();
  });
}

// ===================== MOBILE SIDEBAR =====================
const sidebar = document.getElementById('sidebar');
const overlay = document.getElementById('sidebar-overlay');

document.getElementById('hamburger').addEventListener('click', () => {
  sidebar.classList.add('open');
  overlay.classList.add('visible');
});
document.getElementById('hamburger-close').addEventListener('click', closeSidebarMobile);
overlay.addEventListener('click', closeSidebarMobile);

function closeSidebarMobile() {
  sidebar.classList.remove('open');
  overlay.classList.remove('visible');
}

// ===================== TIME-OF-DAY (auto) =====================
function initTimeOfDay() {
  state.timeOfDay = new Date().getHours();
  // Update every 5 minutes in case the hour rolls over during use
  setInterval(() => { state.timeOfDay = new Date().getHours(); }, 5 * 60 * 1000);
}

// ===================== ABOUT MODAL =====================
function initAbout() {
  const overlay  = document.getElementById('about-overlay');
  const openBtn  = document.getElementById('about-btn');
  const closeBtn = document.getElementById('about-close');
  if (!overlay) return;
  openBtn.addEventListener('click',  () => overlay.classList.remove('hidden'));
  closeBtn.addEventListener('click', () => overlay.classList.add('hidden'));
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.add('hidden'); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') overlay.classList.add('hidden'); });
}

// ===================== BOOT =====================
window.addEventListener('DOMContentLoaded', () => {
  if (typeof ISOCHRONE_DATA === 'undefined') {
    window.ISOCHRONE_DATA = { aem_codu_centro: [], vmer_drc: [], hospitais: [] };
  }
  initTimeOfDay();
  initAbout();
  renderResults(); // show placeholder

  // Delegated click handler for the results panel — set up once, survives innerHTML rebuilds
  const panel = document.getElementById('results-panel');
  panel.addEventListener('click', async e => {
    // Route button (arrow icon)
    const routeBtn = e.target.closest('.result-route-btn');
    if (routeBtn) {
      e.stopPropagation();
      await handleRouteToggle(routeBtn.dataset.name, routeBtn.dataset.rtype,
        parseFloat(routeBtn.dataset.lat), parseFloat(routeBtn.dataset.lon));
      renderResults();
      return;
    }
    // Row click (anywhere except route button)
    const row = e.target.closest('.result-row');
    if (row) {
      const btn = row.querySelector('.result-route-btn');
      if (btn) {
        await handleRouteToggle(btn.dataset.name, btn.dataset.rtype,
          parseFloat(btn.dataset.lat), parseFloat(btn.dataset.lon));
        renderResults();
      }
      return;
    }
    // Recalculate button
    if (e.target.closest('#recalc-btn') && !state.isRefining && state.lastSearch) {
      state.isRefining = true;
      clearAllRoutes();
      _orsCache.delete(`${state.lastSearch.lat.toFixed(4)},${state.lastSearch.lon.toFixed(4)}`);
      showStatus('A recalcular via ORS…');
      const { allUnitETAs, allHospETAs } = computeInstantETAs(state.lastSearch.lat, state.lastSearch.lon);
      state.lastSearch.allUnitETAs = allUnitETAs;
      state.lastSearch.allHospETAs = allHospETAs;
      renderResults();
      refineWithORS(state.lastSearch.lat, state.lastSearch.lon).finally(() => {
        state.isRefining = false;
        renderResults();
      });
    }
  });

  // Preload grid_etas.js in background — used on first search, not needed at startup
  if (typeof GRID_ETAS === 'undefined') loadScript('grid_etas.js').catch(() => {});
});
