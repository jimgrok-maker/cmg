(function () {
  const STORE = "cmg.v1";
  const TRACK_STORE = "cmg.track.v1";
  const STALE_FIELD_HOURS = 4;
  // Hourly refresh interval; a route wind field this old is rebuilt too.
  const FIELD_REFRESH_HOURS = 1;
  const STOP_RESET_MS = 5 * 60 * 1000;
  const WIND_REUSE_MS = 5 * 60 * 1000;
  const VALID_SOURCES = { hrrr: true, gfs: true, ecmwf: true, manual: true };
  const state = {
    lakeId: "erie", windSource: "hrrr", boatId: "mac26x", genericLwl: 23,
    magnetic: false, hybrid: false, offset: false, motorKn: 4, plan: "sail", tws: 10, twd: 270,
    windPack: null, windField: null, departMs: Date.now(), waypoints: [], lakeRing: null, islands: [], route: null, outline: null
  };
  let map, routeLayer, offsetLayer, wpLayer, islandLayer, windLayer, poiLayer;
  let lastFix = null, boatMark = null, gpsWatch = null, trackLine = null;
  let gpsTrack = [];
  let trackUnsaved = 0;
  let fieldBusy = false, fieldPending = false, refreshTimer = null, movingSince = null, stoppedSince = null, lastSogKn = null;
  let windGap = false;
  let fieldStale = false; // set after a good fetch when the route field is due for a rebuild
  let windOffline = false;
  let windFetchFailed = false;
  let windFetchSeq = 0;
  let lastWindRefreshMs = 0;
  let fieldNote = "";
  let appliedLakeId = null;

  function buildStamp() {
    const v = (window.CMGWind && window.CMGWind.BUILD) || "?";
    return "build " + v;
  }
  function lake() {
    if (typeof CMGLakeById === "function") return CMGLakeById(state.lakeId);
    return { id: state.lakeId || "erie", name: "Lake Erie", center: [41.66, -82.82], zoom: 9, variationW: 7.6, tz: "America/New_York", ring: [] };
  }
  function poisHere() { return (window.CMG_POIS || []).filter(function (p) { return p.lake === state.lakeId; }); }
  function islandsHere() {
    // Every water has OpenStreetMap islands: Erie's in data/islands.js, the
    // others in data/shore-<id>.js (lake.islands).
    const L = lake();
    if (Array.isArray(L.islands)) return L.islands;
    return L.id === "erie" ? (window.CMG_ISLANDS || []) : [];
  }
  function boat() {
    if (state.boatId === "generic") return CMGPolars.genericClass(state.genericLwl);
    // A saved boat id that no longer exists (renamed/removed class) must not
    // break startup: fall back to the default class.
    return CMGPolars.CLASSES[state.boatId] || CMGPolars.CLASSES.mac26x || CMGPolars.genericClass(state.genericLwl);
  }
  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        lakeId: state.lakeId, boatId: state.boatId, genericLwl: state.genericLwl,
        windSource: state.windSource, magnetic: state.magnetic, motorKn: state.motorKn, plan: state.plan,
        waypoints: state.waypoints.map(function (w) { return { lat: w.lat, lon: w.lon, name: w.name }; })
      }));
    } catch (e) {}
  }
  function loadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem(STORE) || "{}");
      if (p.lakeId) state.lakeId = (typeof CMGLakeById === "function") ? CMGLakeById(p.lakeId).id : p.lakeId;
      if (p.boatId) state.boatId = p.boatId;
      if (p.genericLwl != null) state.genericLwl = CMGPolars.genericClass(p.genericLwl).lwl;
      if (p.windSource && VALID_SOURCES[p.windSource]) state.windSource = p.windSource;
      if (typeof p.magnetic === "boolean") state.magnetic = p.magnetic;
      if (p.motorKn >= 2 && p.motorKn <= 8) state.motorKn = p.motorKn;
      if (p.plan === "fast" || p.plan === "sail") state.plan = p.plan;
      if (p.boatId && p.boatId !== "generic" && !CMGPolars.CLASSES[p.boatId]) state.boatId = "mac26x";
      if (Array.isArray(p.waypoints)) {
        state.waypoints = p.waypoints.filter(function (w) {
          return w && isFinite(w.lat) && isFinite(w.lon) && Math.abs(w.lat) <= 90 && Math.abs(w.lon) <= 180;
        }).slice(0, 100).map(function (w, i) {
          return { lat: Number(w.lat), lon: Number(w.lon), name: typeof w.name === "string" ? w.name.slice(0, 60) : "Mark " + (i + 1) };
        });
      }
    } catch (e) {}
  }
  function loadTrack() {
    try {
      const raw = JSON.parse(localStorage.getItem(TRACK_STORE) || "[]");
      if (Array.isArray(raw)) {
        gpsTrack = raw.filter(function (p) {
          return Array.isArray(p) && p.length === 2 &&
            typeof p[0] === "number" && typeof p[1] === "number" &&
            isFinite(p[0]) && isFinite(p[1]) &&
            Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;
        }).slice(-4000);
      }
    } catch (e) { gpsTrack = []; }
  }
  function saveTrack() {
    try {
      localStorage.setItem(TRACK_STORE, JSON.stringify(gpsTrack.slice(-4000)));
      trackUnsaved = 0;
    } catch (e) {}
  }
  function flushTrack() {
    if (trackUnsaved > 0) saveTrack();
  }
  function fmtHrs(h) {
    if (!isFinite(h)) return "\u2014";
    const m = Math.round(h * 60);
    return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
  }
  function fmtDeg(deg) {
    const n = isFinite(deg) ? deg : 0;
    const w = CMGGeo.wrap360(Math.round(CMGGeo.wrap360(n)));
    return String(w).padStart(3, "0");
  }
  function fmtCrs(trueDeg) {
    const varW = (isFinite(lake().variationW) && lake().variationW > 0) ? lake().variationW : 0;
    const d = state.magnetic ? CMGGeo.wrap360(trueDeg + varW) : trueDeg;
    return fmtDeg(d) + "\u00b0" + (state.magnetic ? "M" : "T");
  }
  function clockMs() { return state.departMs || Date.now(); }
  function toLocalInput(ms) {
    const d = new Date(ms);
    const pad = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function setDepart(ms) {
    state.departMs = ms;
    const el = document.getElementById("depart");
    if (el) el.value = toLocalInput(ms);
  }
  function windAgeText() {
    const bits = [];
    if (state.windField && state.windField.length) {
      const age = CMGWind.fieldAgeHours(state.windField);
      if (age != null) bits.push(state.windField.length + " cells");
      if (age != null) bits.push(age < 1.1 ? "fresh" : age.toFixed(1) + "h stale" + (age > STALE_FIELD_HOURS ? " \u00b7 STALE route wind" : ""));
    }
    return bits.length ? bits.join(" \u00b7 ") : "";
  }
  function setHud(spd, ttd) {
    const s = document.getElementById("hudSpd");
    const t = document.getElementById("hudTtd");
    if (s) s.textContent = spd;
    if (t) t.textContent = ttd;
  }
  function setSog(txt) {
    const el = document.getElementById("hudSog");
    if (el) el.textContent = txt;
  }
  function ensureTrackLine() {
    if (!map) return;
    if (!trackLine) trackLine = L.polyline(gpsTrack, { color: "#f0d060", weight: 3.5, opacity: 0.95 }).addTo(map);
    else trackLine.setLatLngs(gpsTrack);
  }
  function appendTrack(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return;
    const pt = [lat, lon];
    if (gpsTrack.length) {
      const last = gpsTrack[gpsTrack.length - 1];
      if (CMGGeo.haversineNm({ lat: last[0], lon: last[1] }, { lat: lat, lon: lon }) < 0.008) return;
    }
    gpsTrack.push(pt);
    if (gpsTrack.length > 4000) gpsTrack = gpsTrack.slice(-4000);
    ensureTrackLine();
    trackUnsaved++;
    if (trackUnsaved >= 8) saveTrack();
  }
  function clearTrack() {
    gpsTrack = []; trackUnsaved = 0; movingSince = null; stoppedSince = null;
    saveTrack();
    if (trackLine) trackLine.setLatLngs([]);
    updatePolarDelta();
  }
  function startGps() {
    if (!navigator.geolocation) { setSog("n/a"); return; }
    if (gpsWatch != null) return;
    setSog("\u2026");
    let denied = false;
    const id = navigator.geolocation.watchPosition(onFix, function (err) {
      setSog("off");
      if (err && err.code === 1) {
        denied = true;
        const wId = gpsWatch != null ? gpsWatch : id;
        if (wId != null && navigator.geolocation.clearWatch) {
          try { navigator.geolocation.clearWatch(wId); } catch (e) {}
        }
        gpsWatch = null;
      }
    }, {
      enableHighAccuracy: true, maximumAge: 1000, timeout: 20000
    });
    if (denied) {
      if (id != null && navigator.geolocation.clearWatch) {
        try { navigator.geolocation.clearWatch(id); } catch (e) {}
      }
      gpsWatch = null;
    } else {
      gpsWatch = id;
    }
  }
  function onFix(pos) {
    if (!pos || !pos.coords || !isFinite(pos.coords.latitude) || !isFinite(pos.coords.longitude)) return;
    const lat = pos.coords.latitude, lon = pos.coords.longitude;
    const ts = isFinite(pos.timestamp) ? pos.timestamp : Date.now();
    let kn = null;
    if (pos.coords.speed != null && isFinite(pos.coords.speed) && pos.coords.speed >= 0) kn = pos.coords.speed * 1.943844;
    else if (lastFix) {
      const hours = (ts - lastFix.t) / 3600000;
      if (hours > 0.00008) kn = CMGGeo.haversineNm({ lat: lastFix.lat, lon: lastFix.lon }, { lat: lat, lon: lon }) / hours;
    }
    lastFix = { lat: lat, lon: lon, t: ts };
    lastSogKn = kn;
    if (kn != null && kn >= 0.4) {
      stoppedSince = null;
      if (!movingSince) movingSince = ts;
    } else if (kn != null && kn < 0.4) {
      if (!stoppedSince) stoppedSince = ts;
      else if (ts - stoppedSince >= STOP_RESET_MS) movingSince = null;
    }
    setSog(kn == null ? "\u2026" : kn.toFixed(1));
    updatePolarDelta();
    appendTrack(lat, lon);
    if (map) {
      if (!boatMark) boatMark = L.circleMarker([lat, lon], { radius: 8, color: "#fff", weight: 2, fillColor: "#3d9a6a", fillOpacity: 1 }).addTo(map).bindTooltip("You");
      else boatMark.setLatLng([lat, lon]);
    }
  }
  function showSetup(on) {
    document.getElementById("setup").classList.toggle("hidden", !on);
    document.getElementById("planner").classList.toggle("hidden", on);
  }
  function showFaq(on) {
    document.getElementById("setupPane").classList.toggle("hidden", on);
    document.getElementById("faqPane").classList.toggle("hidden", !on);
    document.getElementById("tabSetup").classList.toggle("on", !on);
    document.getElementById("tabFaq").classList.toggle("on", on);
  }
  function fillLakes() {
    const sel = document.getElementById("lake");
    if (!sel.options.length && window.CMG_LAKES) {
      window.CMG_LAKES.forEach(function (l) {
        const o = document.createElement("option"); o.value = l.id; o.textContent = l.name; sel.appendChild(o);
      });
    }
    sel.value = state.lakeId || "erie";
    if (!sel.value) sel.selectedIndex = 0;
  }
  function fillPois() {
    const s = document.getElementById("poi");
    s.innerHTML = '<option value="">Add a listed mark\u2026</option>';
    poisHere().forEach(function (p) {
      const o = document.createElement("option"); o.value = p.id; o.textContent = p.name; s.appendChild(o);
    });
  }
  function bindSetup() {
    document.getElementById("lake").value = state.lakeId || "erie";
    document.getElementById("windSource").value = state.windSource;
    document.getElementById("boat").value = state.boatId;
    document.getElementById("genericLwl").value = state.genericLwl;
    document.getElementById("genericWrap").classList.toggle("hidden", state.boatId !== "generic");
    document.getElementById("mag").checked = state.magnetic;
    const mk = document.getElementById("motorKn"); if (mk) mk.value = String(state.motorKn || 4);
    const pl = document.getElementById("plan"); if (pl) pl.value = state.plan || "sail";
    const v = lake().variationW;
    document.getElementById("varLabel").textContent = (isFinite(v) && v > 0) ? "Var " + v.toFixed(1) + "\u00b0W" : "Var unknown";
    document.getElementById("setupTitle").textContent = lake().name;
    document.getElementById("headerSub").textContent = lake().name;
    const b = boat();
    document.getElementById("boatMeta").textContent = b.name + " \u00b7 LWL " + b.lwl.toFixed(1) + " ft \u00b7 hull " + CMGPolars.hullSpeed(b.lwl).toFixed(2) + " kn \u00b7 " + (b.notes || "");
    fillPois();
  }
  function renderBoatOptions() {
    const sel = document.getElementById("boat");
    sel.innerHTML = "";
    Object.values(CMGPolars.CLASSES).forEach(function (c) {
      const o = document.createElement("option"); o.value = c.id; o.textContent = c.name; sel.appendChild(o);
    });
    const g = document.createElement("option"); g.value = "generic"; g.textContent = "Generic (LWL formula)"; sel.appendChild(g);
    sel.value = state.boatId;
  }
  function resizeMap() { if (map) map.invalidateSize({ animate: false }); }
  function windRefPoint() {
    if (map) {
      const c = map.getCenter();
      return { lat: c.lat, lon: c.lng };
    }
    const c = lake().center;
    return { lat: c[0], lon: c[1] };
  }
  function applyLake() {
    const Ldef = lake();
    appliedLakeId = state.lakeId;
    state.lakeRing = Ldef.ring || null;
    state.islands = islandsHere();
    if (CMGGeo.setDocks) CMGGeo.setDocks(poisHere());
    if (state.outline) map.removeLayer(state.outline);
    if (Ldef.ring && Ldef.ring.length) {
      state.outline = L.polygon(Ldef.ring.map(function (c) { return [c[1], c[0]]; }), {
        color: "#6aa0a8", weight: 1.2, dashArray: "6 8", opacity: 0.85, fill: false
      }).addTo(map);
    }
    islandLayer.clearLayers();
    state.islands.forEach(function (isl) {
      L.polygon(isl.ring.map(function (c) { return [c[1], c[0]]; }), {
        fill: false, fillOpacity: 0, color: "#8aa58a", weight: 1.4, dashArray: "4 5"
      }).addTo(islandLayer).bindTooltip(isl.name, { sticky: true });
    });
    if (poiLayer) poiLayer.clearLayers();
    poisHere().forEach(function (p) {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className:"poi-div", html: p.short || p.name }) })
        .addTo(poiLayer).on("click", function () { addWp({ lat:p.lat, lon:p.lon, name:p.name }); });
    });
    map.setView(Ldef.center, Ldef.zoom);
    ensureTrackLine();
  }
  function invalidateRouteField() {
    state.windField = null;
    fieldNote = "";
    if (CMGWind.clearField) CMGWind.clearField();
  }
  function addWp(pt) {
    state.waypoints.push({ lat: pt.lat, lon: pt.lon, name: pt.name || ("Mark " + (state.waypoints.length + 1)) });
    invalidateRouteField();
    save();
    drawWaypoints(); renderWpList(); compute();
  }
  function drawWaypoints() {
    if (!wpLayer) return;
    wpLayer.clearLayers();
    state.waypoints.forEach(function (w, i) {
      L.circleMarker([w.lat, w.lon], { radius:7, color:"#e7efe8", fillColor:"#3d9a6a", fillOpacity:1, weight:2 }).addTo(wpLayer).bindTooltip((i+1) + " \u00b7 " + w.name);
    });
  }
  function renderWpList() {
    const box = document.getElementById("wps"); box.innerHTML = "";
    state.waypoints.forEach(function (w, i) {
      const d = document.createElement("div"); d.className = "wp";
      const sp = document.createElement("span"); sp.textContent = (i+1) + " \u00b7 " + w.name; d.appendChild(sp);
      const rm = document.createElement("button"); rm.className = "ghost"; rm.textContent = "remove";
      rm.onclick = function () { state.waypoints.splice(i, 1); invalidateRouteField(); save(); drawWaypoints(); renderWpList(); updateWindLabel(); compute(); };
      d.appendChild(rm); box.appendChild(d);
    });
  }
  function drawRoute(rt) {
    if (!routeLayer) return;
    routeLayer.clearLayers();
    if (!rt) return;
    rt.segs.forEach(function (s) {
      const isMotored = s.mode === "motor" || (state.plan === "fast" && s.mode === "nogo");
      L.polyline([[s.from.lat, s.from.lon], [s.to.lat, s.to.lon]], { color:s.color, weight:(s.land||s.mode==="nogo")?3:5, dashArray:(s.land||s.mode==="nogo")?"8 7":null, opacity:0.95 })
        .addTo(routeLayer).bindTooltip(
          fmtCrs(s.course) + " \u00b7 " + s.dist.toFixed(2) + " nm \u00b7 TWA " + Math.round(s.twa) + "\u00b0 \u00b7 " +
          (isMotored ? "motor " + (s.motorKn || CMGRoute.MOTOR_KN) + " kn" : s.bsp.toFixed(1)+" kn") +
          (s.twd != null ? " \u00b7 wind FROM " + fmtDeg(s.twd) + "\u00b0" : "")
        );
    });
  }
  function windAtHours(hFromNow, pt) {
    if (state.windSource === "manual") {
      return { tws: state.tws, twd: state.twd, gust: null, clock: null };
    }
    const when = clockMs() + hFromNow * 3600000;
    const matchOpts = { source: state.windSource, lakeId: state.lakeId };
    if (state.windField && state.windField.length && pt) {
      const w = CMGWind.atPlace(state.windField, pt.lat, pt.lon, when, matchOpts);
      if (w && w.twd != null) return { tws: w.tws, twd: w.twd, gust: w.gust, clock: w.time };
    }
    if (state.windPack && CMGWind.packMatches(state.windPack, {
      source: state.windSource, lakeId: state.lakeId,
      lat: pt ? pt.lat : null, lon: pt ? pt.lon : null
    })) {
      const w = CMGWind.atTime(state.windPack, when);
      if (w && w.twd != null) return { tws: w.tws, twd: w.twd, gust: w.gust, clock: w.time };
    }
    // A live source with no forecast hour near this time (beyond the model
    // horizon, or only null hours): fall back to the TWS/TWD fields, and say so.
    windGap = true;
    return { tws: state.tws, twd: state.twd, gust: null, clock: null };
  }
  function sampleRoutePoints(rt) {
    const pts = [];
    if (!rt || !rt.segs.length) return pts;
    const total = rt.totalNm || rt.segs.reduce(function (n, s) { return n + (s.dist || 0); }, 0);
    const n = Math.max(2, Math.min(12, Math.round(total / 8) + 1));
    const step = total / Math.max(1, n - 1);
    let acc = 0, next = step;
    pts.push({ lat: rt.segs[0].from.lat, lon: rt.segs[0].from.lon });
    rt.segs.forEach(function (s) {
      const d = s.dist || 0;
      while (next + 1e-6 < acc + d && pts.length < n) {
        const f = d > 0 ? (next - acc) / d : 1;
        const ff = Math.max(0, Math.min(1, f));
        pts.push({ lat: s.from.lat + (s.to.lat - s.from.lat) * ff, lon: s.from.lon + (s.to.lon - s.from.lon) * ff });
        next += step;
      }
      acc += d;
    });
    const last = rt.segs[rt.segs.length - 1].to;
    const tail = pts[pts.length - 1];
    if (!tail || CMGGeo.haversineNm(tail, last) > 1) pts.push({ lat: last.lat, lon: last.lon });
    return pts.slice(0, 12);
  }
  function updatePolarDelta() {
    const el = document.getElementById("polarDelta");
    if (!el) return;
    const rt = state.route;
    const polar = rt && isFinite(rt.tHours) && rt.tHours > 0 ? rt.totalNm / rt.tHours : null;
    if (lastSogKn == null || lastSogKn < 0.3 || polar == null || !movingSince) { el.textContent = ""; return; }
    const mins = (Date.now() - movingSince) / 60000;
    if (mins < 20) { el.textContent = "SOG vs polar after 20 min underway (" + Math.round(20 - mins) + " min left)"; return; }
    const d = lastSogKn - polar;
    el.textContent = "SOG " + lastSogKn.toFixed(1) + " vs polar " + polar.toFixed(1) + " \u00b7 " + (d >= 0 ? "+" : "") + d.toFixed(1) + " kn";
  }
  function fieldKey() {
    return state.windSource + "|" + state.lakeId + "|" + state.waypoints.map(function (w) { return w.lat.toFixed(5) + "," + w.lon.toFixed(5); }).join(";");
  }
  async function refineWindField(rt) {
    if (state.windSource === "manual" || !rt) return;
    if (fieldBusy) { fieldPending = true; return; }
    const pts = sampleRoutePoints(rt);
    if (pts.length < 2) return;
    fieldBusy = true; fieldPending = false; fieldStale = false;
    const key = fieldKey();
    fieldNote = "sampling " + pts.length + " cells\u2026";
    updateWindLabel();
    try {
      const field = await CMGWind.fetchMany(pts, state.windSource, lake().tz, state.lakeId, key);
      // Marks, lake or source changed while this was in flight: the field
      // belongs to an old route, so drop it.
      if (key !== fieldKey()) {
        fieldPending = true;
      } else if (field && field.length && (field.length >= pts.length || !state.windField || !state.windField.length)) {
        state.windField = field;
        fieldNote = field.length + " cells along track";
        compute(true);
        updateWindLabel();
      } else {
        // Fetch failed or came back short: keep the saved field and show its age.
        const age = CMGWind.fieldAgeHours(state.windField);
        fieldNote = age != null
          ? "kept saved route wind (" + age.toFixed(1) + "h old" + (age > STALE_FIELD_HOURS ? ", STALE" : "") + ")"
          : "no forecast cells along track";
        updateWindLabel();
      }
    } catch (e) {}
    fieldBusy = false;
    if (fieldPending) { fieldPending = false; compute(); }
  }
  function windBarbSvg(rotDeg) {
    return '<div class="wind-vec"><svg viewBox="0 0 32 32" style="transform:rotate(' + rotDeg + 'deg)">' +
      '<circle cx="16" cy="16" r="14" fill="#111814" fill-opacity="0.35"/>' +
      '<polygon points="16,3 24,16 16,12 8,16" fill="#1a1f18" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>' +
      '<rect x="14.2" y="12" width="3.6" height="14" rx="1" fill="#1a1f18" stroke="#fff" stroke-width="1.6"/>' +
      '<line x1="16" y1="26" x2="24" y2="30" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>' +
      '<line x1="16" y1="26" x2="23" y2="26.8" stroke="#f0d060" stroke-width="2" stroke-linecap="round"/>' +
      '</svg></div>';
  }
  function placeWindArrow(lat, lon, hours, w) {
    const from = CMGGeo.wrap360(w.twd);
    const to = CMGGeo.wrap360(from + 180);
    const when = hours < 0.05 ? (Math.abs(clockMs() - Date.now()) < 120000 ? "now" : "dep") : "+" + Math.round(hours) + "h";
    const gust = (w.gust != null && isFinite(w.gust)) ? " G" + Math.round(w.gust) : "";
    const lab = when + " FROM " + fmtDeg(from) + "\u00b0" + gust;
    const tip = lab + (w.tws != null ? " \u00b7 " + Number(w.tws).toFixed(0) + " kn" : "") +
      " \u00b7 blowing toward " + fmtDeg(to) + "\u00b0" +
      (w.clock ? " \u00b7 " + String(w.clock).slice(11,16) : "");
    const html = '<div class="wind-stack">' + windBarbSvg(to) + '<div class="wind-lab">' + lab + "</div></div>";
    L.marker([lat, lon], {
      icon: L.divIcon({ className: "wind-mark", html: html, iconSize: [92, 58], iconAnchor: [46, 18] }),
      interactive: true, keyboard: false, zIndexOffset: 400
    }).addTo(windLayer).bindTooltip(tip);
  }
  function drawWindArrows(rt) {
    if (!windLayer) return;
    windLayer.clearLayers();
    if (!rt || !rt.segs.length) return;
    const total = isFinite(rt.tHours) ? rt.tHours : 0;
    const step = total > 10 ? 2 : 1;
    const marks = [];
    function addMark(h, lat, lon) {
      const hh = Math.round(h * 10) / 10;
      if (marks.some(function (m) { return Math.abs(m.h - hh) < 0.6; })) return;
      marks.push({ h: hh, lat: lat, lon: lon });
    }
    addMark(0, rt.segs[0].from.lat, rt.segs[0].from.lon);
    let acc = 0;
    rt.segs.forEach(function (s) {
      const h = isFinite(s.hours) ? s.hours : 0;
      const start = (s.startH != null) ? s.startH : acc;
      const end = start + h;
      for (let t = step; t < end + 1e-6; t += step) {
        if (t + 1e-6 < start) continue;
        const frac = h > 0 ? (t - start) / h : 1;
        const f = Math.max(0, Math.min(1, frac));
        addMark(t, s.from.lat + (s.to.lat - s.from.lat) * f, s.from.lon + (s.to.lon - s.from.lon) * f);
      }
      acc = end;
    });
    rt.segs.forEach(function (s) {
      if (s.mode !== "nogo" && s.mode !== "motor") return;
      var start = (s.startH != null) ? s.startH : 0;
      var midH = start + ((isFinite(s.hours) && s.hours > 0) ? s.hours / 2 : 0);
      if (marks.some(function (m) { return Math.abs(m.h - midH) < 0.6; })) return;
      addMark(midH, (s.from.lat + s.to.lat) / 2, (s.from.lon + s.to.lon) / 2);
    });
    marks.sort(function (a, b) { return a.h - b.h; });
    marks.forEach(function (m) {
      var seg = null, best = 1e9;
      rt.segs.forEach(function (s) {
        var lat = (s.from.lat + s.to.lat) / 2, lon = (s.from.lon + s.to.lon) / 2;
        var d = Math.abs(m.lat - lat) + Math.abs(m.lon - lon);
        if (d < best) { best = d; seg = s; }
      });
      var live = windAtHours(m.h, m);
      var w = (seg && seg.twd != null) ? { twd: seg.twd, tws: seg.tws, gust: live.gust, clock: live.clock } : live;
      placeWindArrow(m.lat, m.lon, m.h, w);
    });
  }
  function publishRoute(rt) {
    window.CMGGetRoute = function () {
      if (!rt || !rt.points || !rt.points.length) return null;
      const points = rt.points.map(function (p) {
        if (p.name) return { lat: p.lat, lon: p.lon, name: p.name };
        const hit = state.waypoints.find(function (w) {
          return Math.abs(w.lat - p.lat) < 1e-5 && Math.abs(w.lon - p.lon) < 1e-5;
        });
        return { lat: p.lat, lon: p.lon, name: hit ? hit.name : "" };
      });
      return { points: points, wps: state.waypoints.slice() };
    };
  }

  function fmtPlan(rt) {
    if (!rt || !isFinite(rt.tHours)) return "\u2014";
    return fmtHrs(rt.tHours);
  }
  function drawOffset(main) {
    const line = document.getElementById("offsetLine");
    if (offsetLayer) offsetLayer.clearLayers();
    if (!state.offset || !main || state.waypoints.length < 2) {
      if (line) line.textContent = "";
      return;
    }
    const w0 = windAtHours(0, state.waypoints[0]);
    const marks = CMGRoute.offsetMarks(state.waypoints, w0.twd, CMGRoute.OFFSET_NM);
    if (!marks) { if (line) line.textContent = ""; return; }
    const start = state.waypoints[0], end = state.waypoints[state.waypoints.length - 1];
    function alt(mark) {
      return CMGRoute.buildRoute([start, mark, end], boat(), state.tws, state.twd, state.lakeRing, state.islands, state.hybrid, windAtHours, state.motorKn, state.plan);
    }
    const wind = alt(marks.windward), lee = alt(marks.leeward);
    function paint(rt, color, name) {
      if (!rt) return;
      rt.segs.forEach(function (s) {
        L.polyline([[s.from.lat, s.from.lon], [s.to.lat, s.to.lon]], { color: color, weight: 2, dashArray: "2 6", opacity: 0.8 })
          .addTo(offsetLayer);
      });
      const mid = rt.segs[Math.floor(rt.segs.length / 2)];
      if (mid) {
        L.marker([(mid.from.lat + mid.to.lat) / 2, (mid.from.lon + mid.to.lon) / 2], {
          icon: L.divIcon({ className: "wind-mark", html: '<div class="wind-lab">' + name + " " + fmtPlan(rt) + "</div>", iconSize: [92, 22], iconAnchor: [46, 11] }),
          interactive: false, keyboard: false
        }).addTo(offsetLayer);
      }
    }
    paint(wind, "#7eb6d9", "windward");
    paint(lee, "#d98a7e", "leeward");
    L.circleMarker([marks.windward.lat, marks.windward.lon], { radius: 5, color: "#7eb6d9", weight: 2, fillOpacity: 0.3 }).addTo(offsetLayer);
    L.circleMarker([marks.leeward.lat, marks.leeward.lon], { radius: 5, color: "#d98a7e", weight: 2, fillOpacity: 0.3 }).addTo(offsetLayer);
    if (line) {
      const best = [ { n: "rhumb", h: main.tHours }, { n: "windward", h: wind.tHours }, { n: "leeward", h: lee.tHours } ]
        .filter(function (x) { return isFinite(x.h); })
        .sort(function (p, q) { return p.h - q.h; })[0];
      line.textContent = "Rhumb " + fmtPlan(main) + " \u00b7 windward " + fmtPlan(wind) + " \u00b7 leeward " + fmtPlan(lee) +
        (best ? " \u00b7 shorter is " + best.n : "");
    }
  }
  function clearRouteUi() {
    state.route = null;
    window.CMGGetRoute = function () { return null; };
    if (routeLayer) routeLayer.clearLayers();
    if (windLayer) windLayer.clearLayers();
    if (offsetLayer) offsetLayer.clearLayers();
    const out = document.getElementById("stats");
    if (out) out.innerHTML = "";
    const ol = document.getElementById("offsetLine");
    if (ol) ol.textContent = "";
    const rw = document.getElementById("routeWarn");
    if (rw) { rw.textContent = ""; rw.classList.add("hidden"); }
    const pd = document.getElementById("polarDelta");
    if (pd) pd.textContent = "";
    setHud("\u2014", "\u2014");
  }
  function compute(skipRefine) {
    const out = document.getElementById("stats");
    if (!map || state.waypoints.length < 2) {
      clearRouteUi();
      return;
    }
    windGap = false;
    const rt = CMGRoute.buildRoute(state.waypoints, boat(), state.tws, state.twd, state.lakeRing, state.islands, state.hybrid, windAtHours, state.motorKn, state.plan);
    const routeWindGap = windGap;
    state.route = rt; publishRoute(rt); drawRoute(rt); drawWindArrows(rt);
    drawOffset(rt);
    windGap = routeWindGap;
    const avg = (isFinite(rt.tHours) && rt.tHours > 0) ? (rt.totalNm / rt.tHours) : 0;
    setHud(avg ? avg.toFixed(1) : "\u2014", fmtHrs(rt.tHours));
    out.innerHTML =
      '<div class="stat"><b>' + rt.totalNm.toFixed(1) + '</b><span>nm total</span></div>' +
      '<div class="stat"><b>' + fmtHrs(rt.tHours) + '</b><span>P50 ETA</span></div>' +
      '<div class="stat"><b>' + fmtHrs(rt.tHours * 1.22) + '</b><span>P90 ETA</span></div>' +
      '<div class="stat"><b>' + Math.round(rt.pctVmg2) + '%</b><span>speed \u2265 2 kn</span></div>' +
      '<div class="stat"><b>' + Math.round(rt.pctVmg4) + '%</b><span>speed \u2265 4 kn</span></div>' +
      '<div class="stat"><b>' + (rt.motorUsed ? "yes" : "no") + '</b><span>motor used</span></div>';
    const warn = [];
    if (rt.landHit) warn.push("A leg crosses land or an island \u2014 add a waypoint.");
    const nogoShown = rt.nogoHit && (rt.nogoNm || 0) >= 0.2;
    if (nogoShown) {
      if (state.plan === "fast") warn.push("No-go on " + rt.nogoNm.toFixed(1) + " nm \u2014 dashed, cannot sail. " + fmtHrs(rt.nogoNm / state.motorKn) + " motor at " + state.motorKn + " kn is included in the P50.");
      else warn.push("No-go on " + rt.nogoNm.toFixed(1) + " nm \u2014 dashed (no clear tacks found). Timed in the P50 as if tacked at the best upwind angle; add marks to plan the tacks.");
    }
    if (!isFinite(rt.tHours)) warn.push("No ETA: wind under 2 kn on a leg (drifting). Turn on hybrid or the fastest plan to motor it.");
    if (windGap) warn.push("No " + state.windSource.toUpperCase() + " forecast for part of this trip (beyond the model horizon or missing hours) \u2014 those legs use the TWS/TWD fields.");
    if (rt.motorUsed) {
      if (state.plan === "fast") {
        const extraMotorNm = Math.max(0, (rt.motorNm || 0) - (nogoShown ? (rt.nogoNm || 0) : 0));
        if (extraMotorNm >= 0.05 || !nogoShown) {
          warn.push("Fastest plan: motor at " + state.motorKn + " kn used on " + (rt.motorNm || 0).toFixed(1) + " nm where motoring is faster.");
        }
      } else if (state.hybrid) {
        warn.push("Boat speed < 2 kn or no-go on a leg; motor at " + state.motorKn + " kn used in hybrid compare.");
      }
    }
    const rw = document.getElementById("routeWarn");
    rw.textContent = warn.join(" "); rw.classList.toggle("hidden", warn.length === 0);
    updatePolarDelta();
    const needField = fieldStale || !state.windField || (rt.totalNm > 20 && state.windField.length < 4);
    if (!skipRefine && needField) refineWindField(rt);
  }
  function updateWindLabel() {
    const el = document.getElementById("windLabel");
    if (!el) return;
    const src = state.windSource;
    if (src === "manual") {
      el.textContent = "Manual " + state.tws + " kn FROM " + fmtDeg(state.twd) + "\u00b0 \u00b7 " + buildStamp();
      return;
    }
    const pack = state.windPack;
    if (!pack) {
      if (windFetchFailed) {
        const parts = ["Wind fetch failed \u2014 using manual"];
        if (fieldNote) parts.push(fieldNote);
        parts.push(buildStamp());
        el.textContent = parts.join(" \u00b7 ");
      }
      return;
    }
    const sample = CMGWind.atTime(pack, clockMs());
    if (sample && sample.tws != null) {
      state.tws = sample.tws; state.twd = sample.twd;
      const twsEl = document.getElementById("tws");
      const twdEl = document.getElementById("twd");
      if (twsEl) twsEl.value = Math.round(state.tws * 10) / 10;
      if (twdEl) twdEl.value = Math.round(state.twd);
    }
    if (windOffline) {
      const ageH = pack.fetchedAt ? (Date.now() - pack.fetchedAt) / 3600000 : null;
      const age = ageH != null ? ageH.toFixed(1) + "h stale" : "cached";
      const parts = ["Offline " + state.tws.toFixed(0) + " kn FROM " + fmtDeg(state.twd) + "\u00b0", age];
      if (ageH != null && ageH > STALE_FIELD_HOURS) {
        parts.push("STALE \u2014 too old to trust, refresh when a connection is back");
      }
      const extra = fieldNote || windAgeText();
      if (extra) parts.push(extra);
      parts.push(buildStamp());
      el.textContent = parts.join(" \u00b7 ");
      return;
    }
    const parts = [];
    if (sample && sample.tws != null) {
      const leave = Math.abs(clockMs() - Date.now()) < 120000 ? "now" : "at leave";
      parts.push(src.toUpperCase() + " " + sample.tws.toFixed(0) + " kn FROM " +
        fmtDeg(sample.twd) + "\u00b0 " + leave + " @ " + (sample.time || "").slice(11, 16));
    } else {
      parts.push(src.toUpperCase() + " has no forecast near the departure time \u2014 using TWS/TWD fields");
    }
    if (fieldNote) parts.push(fieldNote);
    parts.push(buildStamp());
    el.textContent = parts.join(" \u00b7 ");
  }
  function filterSavedField(saved, opts) {
    if (!saved || !Array.isArray(saved.field) || !saved.field.length) return null;
    if (saved.source && opts.source && saved.source !== opts.source) return null;
    if (saved.lakeId && opts.lakeId && saved.lakeId !== opts.lakeId) return null;
    if (saved.routeKey && opts.routeKey && saved.routeKey !== opts.routeKey) return null;
    const valid = saved.field.filter(function (p) { return CMGWind.packMatches(p, opts); });
    return valid.length ? valid : null;
  }
  async function refreshWind() {
    const reqId = ++windFetchSeq;
    const src = state.windSource;
    const lid = state.lakeId;
    const el = document.getElementById("windLabel");
    fieldNote = "";
    windFetchFailed = false;
    if (src === "manual") {
      windOffline = false;
      updateWindLabel();
      compute();
      return;
    }
    const ctr = windRefPoint();
    if (el) el.textContent = "Fetching " + src + "\u2026";
    try {
      const pack = await CMGWind.fetchForecast(ctr.lat, ctr.lon, src, lake().tz, lid);
      if (reqId !== windFetchSeq || state.windSource !== src || state.lakeId !== lid) return;
      windOffline = false;
      windFetchFailed = false;
      lastWindRefreshMs = Date.now();
      state.windPack = pack;
      fieldStale = CMGWind.fieldNeedsRefresh(state.windField, FIELD_REFRESH_HOURS * 0.9);
      updateWindLabel();
    } catch (e) {
      if (reqId !== windFetchSeq || state.windSource !== src || state.lakeId !== lid) return;
      lastWindRefreshMs = 0;
      const opts = { source: src, lakeId: lid, lat: ctr.lat, lon: ctr.lon, routeKey: fieldKey() };
      const cached = CMGWind.loadCache();
      const validField = filterSavedField(CMGWind.loadField && CMGWind.loadField(), opts);
      state.windField = validField;
      if (cached && CMGWind.packMatches(cached, opts)) {
        windOffline = true;
        windFetchFailed = false;
        state.windPack = cached;
        updateWindLabel();
      } else {
        windOffline = false;
        windFetchFailed = true;
        state.windPack = null;
        updateWindLabel();
      }
    }
    compute();
  }
  function initMap() {
    if (map) return;
    const Ldef = lake();
    map = L.map("map", { zoomControl: true, fadeAnimation: false }).setView(Ldef.center, Ldef.zoom);
    window.CMGMap = map;
    // OSMF tile policy: the single tile.openstreetmap.org host (no a/b/c
    // subdomains), visible "© OpenStreetMap contributors" attribution.
    const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 16, updateWhenIdle: false, keepBuffer: 2,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · Wind: <a href="https://open-meteo.com/">Open-Meteo</a> (CC BY 4.0)'
    }).addTo(map);
    tiles.on("tileerror", function () {
      if (document.getElementById("tileNote")) return;
      const n = document.createElement("div");
      n.id = "tileNote";
      n.className = "chip";
      n.style.cssText = "position:absolute;z-index:600;left:54px;right:8px;top:10px;margin:0";
      n.textContent = "Map tiles need a connection. Marks and the fence still work.";
      document.getElementById("mapWrap").appendChild(n);
    });
    islandLayer = L.layerGroup().addTo(map);
    poiLayer = L.layerGroup().addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    offsetLayer = L.layerGroup().addTo(map);
    wpLayer = L.layerGroup().addTo(map);
    windLayer = L.layerGroup().addTo(map);
    ensureTrackLine();
    map.on("click", function (e) { addWp({ lat:e.latlng.lat, lon:e.latlng.lng, name:"Tap " + (state.waypoints.length + 1) }); });
    window.addEventListener("resize", resizeMap);
  }
  function changeLake(id) {
    if (!id) return;
    windFetchSeq++;
    state.lakeId = (typeof CMGLakeById === "function") ? CMGLakeById(id).id : id;
    state.waypoints = []; state.windPack = null; windOffline = false; windFetchFailed = false; lastWindRefreshMs = 0;
    invalidateRouteField();
    movingSince = null; stoppedSince = null;
    save();
    clearRouteUi();
    drawWaypoints(); renderWpList(); bindSetup();
    if (map) applyLake();
  }
  function restoreField() {
    if (state.windSource === "manual") {
      state.windField = null;
      state.windPack = null;
      windOffline = false;
      windFetchFailed = false;
      return;
    }
    const ctr = windRefPoint();
    const opts = { source: state.windSource, lakeId: state.lakeId, lat: ctr.lat, lon: ctr.lon, routeKey: fieldKey() };
    const saved = CMGWind.loadField && CMGWind.loadField();
    state.windField = filterSavedField(saved, opts);
    // The saved field is only a starting point. openChart() calls
    // refreshWind() next: on a good fetch that re-requests the centre
    // forecast and, if this field is older than FIELD_REFRESH_HOURS, rebuilds
    // it for the current route (see fieldStale). If the fetch fails the saved
    // field is kept and its age / STALE flag are shown.
    const cached = CMGWind.loadCache();
    state.windPack = (cached && CMGWind.packMatches(cached, opts)) ? cached : null;
  }
  function stopRefreshTimer() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  }
  function startRefreshTimer() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(function () {
      if (state.windSource !== "manual") refreshWind();
    }, 60 * 60 * 1000);
  }
  function openChart() {
    save();
    showSetup(false);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        initMap();
        if (appliedLakeId !== state.lakeId) applyLake();
        resizeMap(); drawWaypoints(); renderWpList(); startGps();
        if (state.windSource === "manual") {
          stopRefreshTimer();
          restoreField();
          refreshWind();
          return;
        }
        startRefreshTimer();
        const needRefresh = windOffline || !state.windPack || (Date.now() - lastWindRefreshMs) >= WIND_REUSE_MS;
        if (needRefresh) {
          restoreField();
          refreshWind();
        } else {
          updateWindLabel();
          compute(true);
        }
      });
    });
  }
  // First-launch safety notice: must be acknowledged once (remembered in
  // localStorage); the FAQ can show it again.
  const SAFETY_KEY = "cmg.safety.ack.v1";
  function safetyAcked() {
    try { return localStorage.getItem(SAFETY_KEY) === "1"; } catch (e) { return false; }
  }
  function showSafety(on) {
    const el = document.getElementById("safetyNotice");
    if (el) el.classList.toggle("hidden", !on);
    if (on) { const b = document.getElementById("safetyAck"); if (b && b.focus) b.focus(); }
  }
  function bindSafety() {
    const ack = document.getElementById("safetyAck");
    if (ack) ack.onclick = function () {
      try { localStorage.setItem(SAFETY_KEY, "1"); } catch (e) {}
      showSafety(false);
    };
    const again = document.getElementById("showSafety");
    if (again) again.onclick = function () { showSafety(true); };
    showSafety(!safetyAcked());
  }
  window.CMGOnBack = function () {
    const notice = document.getElementById("safetyNotice");
    if (notice && !notice.classList.contains("hidden")) {
      // Not yet accepted: Back leaves the app rather than skipping the notice.
      if (!safetyAcked()) return false;
      showSafety(false);
      return true;
    }
    const planner = document.getElementById("planner");
    if (planner && !planner.classList.contains("hidden")) { showSetup(true); return true; }
    const faq = document.getElementById("faqPane");
    if (faq && !faq.classList.contains("hidden")) { showFaq(false); return true; }
    return false;
  };
  document.addEventListener("DOMContentLoaded", function () {
    bindSafety();
    loadPrefs(); loadTrack(); fillLakes(); renderBoatOptions(); bindSetup(); startGps();
    window.addEventListener("pagehide", flushTrack);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") flushTrack();
    });
    document.getElementById("poi").onchange = function () {
      const p = (window.CMG_POIS || []).find(function (x) { return x.id === document.getElementById("poi").value; });
      if (p) addWp({ lat:p.lat, lon:p.lon, name:p.name });
      document.getElementById("poi").value = "";
    };
    document.getElementById("openChart").onclick = openChart;
    document.getElementById("editSetup").onclick = function () { showSetup(true); };
    document.getElementById("tabSetup").onclick = function () { showFaq(false); };
    document.getElementById("tabFaq").onclick = function () { showFaq(true); };
    document.getElementById("lake").onchange = function (e) { changeLake(e.target.value); };
    document.getElementById("boat").onchange = function (e) {
      state.boatId = e.target.value;
      document.getElementById("genericWrap").classList.toggle("hidden", state.boatId !== "generic");
      save();
      bindSetup();
      compute(true);
    };
    document.getElementById("genericLwl").onchange = function (e) {
      state.genericLwl = CMGPolars.genericClass(e.target.value).lwl;
      save();
      bindSetup();
      compute(true);
    };
    document.getElementById("windSource").onchange = function (e) {
      windFetchSeq++;
      state.windSource = VALID_SOURCES[e.target.value] ? e.target.value : "hrrr";
      state.windField = null;
      state.windPack = null;
      windOffline = false;
      windFetchFailed = false;
      lastWindRefreshMs = 0;
      fieldNote = "";
      save();
      if (state.windSource === "manual") {
        stopRefreshTimer();
        refreshWind();
      } else if (map) {
        startRefreshTimer();
        refreshWind();
      }
    };
    document.getElementById("mag").onchange = function (e) { state.magnetic = e.target.checked; save(); compute(true); };
    document.getElementById("motorKn").onchange = function (e) { state.motorKn = Number(e.target.value) || 4; save(); compute(); };
    document.getElementById("plan").onchange = function (e) { state.plan = e.target.value === "fast" ? "fast" : "sail"; save(); compute(); };
    document.getElementById("tws").oninput = function (e) {
      if (e.target.value !== "" && isFinite(Number(e.target.value))) state.tws = Number(e.target.value);
      if (state.windSource === "manual") updateWindLabel();
      compute(true);
    };
    document.getElementById("twd").oninput = function (e) {
      if (e.target.value !== "" && isFinite(Number(e.target.value))) state.twd = Number(e.target.value);
      if (state.windSource === "manual") updateWindLabel();
      compute(true);
    };
    document.getElementById("hybrid").onchange = function (e) { state.hybrid = e.target.checked; compute(true); };
    document.getElementById("offset").onchange = function (e) { state.offset = e.target.checked; compute(true); };
    document.getElementById("clearWp").onclick = function () { state.waypoints = []; invalidateRouteField(); save(); drawWaypoints(); renderWpList(); updateWindLabel(); compute(); };
    document.getElementById("clearTrack").onclick = clearTrack;
    document.getElementById("tws").value = state.tws;
    document.getElementById("twd").value = state.twd;
    setDepart(Date.now());
    document.getElementById("depart").onchange = function (e) {
      const ms = Date.parse(e.target.value);
      if (isFinite(ms)) { state.departMs = ms; updateWindLabel(); compute(); }
    };
    document.getElementById("departNow").onclick = function () { setDepart(Date.now()); updateWindLabel(); compute(); };
  });
})();
