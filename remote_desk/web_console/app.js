/* Asistencia Remota Antonio Ortega — Consola PWA para iPhone (iOS) */
(function () {
  "use strict";

  const DEFAULT_PASSWORD = "AntonioOrtega@";
  const PEERS_KEY = "ao_remote_peers_v1";
  const DELETED_KEY = "ao_remote_deleted_v1";
  const CUSTOM_GROUPS_KEY = "ao_custom_groups_v1";
  const DELETED_GROUPS_KEY = "ao_deleted_groups_v1";
  const RELAY_KEY = "ao_remote_relay_url_v1";
  const COLLAPSED_GROUPS_KEY = "ao_collapsed_groups_v1";

  // Tipos de mensaje binarios (idénticos a remote_desk/protocol.py)
  const MSG_HELLO = 0x01;
  const MSG_FRAME = 0x02;
  const MSG_FRAME_ACK = 0x03;
  const MSG_INPUT = 0x04;
  const MSG_SETTINGS = 0x05;
  const MSG_PING = 0x06;
  const MSG_PONG = 0x07;
  const MSG_CONTROL_STATUS = 0x08;
  const MSG_TILES = 0x09;
  const MSG_FILE_START = 0x10;
  const MSG_FILE_CHUNK = 0x11;
  const MSG_FILE_END = 0x12;
  const MSG_FILE_STATUS = 0x13;
  const FILE_CHUNK_SIZE = 64 * 1024;

  const QUALITY_PRESETS = {
    slow: { quality: 34, scale: 0.50, fps: 10 },
    low: { quality: 46, scale: 0.60, fps: 30 },
    mid: { quality: 60, scale: 0.72, fps: 30 },
    high: { quality: 80, scale: 0.90, fps: 30 },
  };

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const $ = (id) => document.getElementById(id);

  // =========================================================================
  // Utilidades de protocolo y agenda local (localStorage)
  // =========================================================================
  function normalizeSessionId(raw) {
    const cleaned = (raw || "").trim().replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    if (cleaned.length === 9 && /^\d+$/.test(cleaned)) {
      return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6)}`;
    }
    return cleaned;
  }

  function defaultRelayUrl() {
    const saved = localStorage.getItem(RELAY_KEY);
    if (saved) return saved;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}`;
  }

  function loadPeers() {
    try {
      const raw = JSON.parse(localStorage.getItem(PEERS_KEY) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw.map((p) => {
        const mode = p.mode === "direct" ? "direct" : "relay";
        const cleanId = mode === "relay" ? normalizeSessionId(p.id || p.target || "") : String(p.id || p.target || "").trim();
        const grp = String(p.group || "").trim();
        const upd = Number(p.updated_at || 0);
        let grpUpd = Number(p.group_updated_at || 0);
        if (grp && grpUpd <= 0) grpUpd = upd || 1;
        return {
          ...p,
          mode,
          id: cleanId,
          key: makePeerKey(mode, cleanId),
          group: grp,
          group_updated_at: grpUpd,
          updated_at: upd,
        };
      });
    } catch {
      return [];
    }
  }

  function savePeers(list) {
    localStorage.setItem(PEERS_KEY, JSON.stringify(list));
  }

  function loadDeleted() {
    try {
      const raw = JSON.parse(localStorage.getItem(DELETED_KEY) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  function saveDeleted(obj) {
    localStorage.setItem(DELETED_KEY, JSON.stringify(obj));
  }

  let lastServerTs = 0;

  function noteServerTs(tsMs) {
    const n = Number(tsMs || 0);
    if (isFinite(n) && n > lastServerTs) lastServerTs = n;
  }

  function nextTs() {
    const t = Math.max(Date.now(), lastServerTs + 1);
    lastServerTs = t;
    return t;
  }

  function loadCustomGroups() {
    try {
      const raw = JSON.parse(localStorage.getItem(CUSTOM_GROUPS_KEY) || "{}");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const clean = String(k || "").trim();
        if (clean) out[clean] = Number(v || 0) || 1;
      }
      return out;
    } catch {
      return {};
    }
  }

  function saveCustomGroups(obj) {
    localStorage.setItem(CUSTOM_GROUPS_KEY, JSON.stringify(obj || {}));
  }

  function loadDeletedGroups() {
    try {
      const raw = JSON.parse(localStorage.getItem(DELETED_GROUPS_KEY) || "{}");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const clean = String(k || "").trim();
        if (clean) out[clean] = Number(v || 0) || 1;
      }
      return out;
    } catch {
      return {};
    }
  }

  function saveDeletedGroups(obj) {
    localStorage.setItem(DELETED_GROUPS_KEY, JSON.stringify(obj || {}));
  }

  function registerGroupName(name, tsMs) {
    const clean = String(name || "").trim();
    if (!clean) return;
    const ts = Number(tsMs || 0) || nextTs();
    const groups = loadCustomGroups();
    const delGroups = loadDeletedGroups();
    groups[clean] = Math.max(Number(groups[clean] || 0) + 1, ts);
    delete delGroups[clean];
    saveCustomGroups(groups);
    saveDeletedGroups(delGroups);
  }

  function createGroup(name) {
    const clean = String(name || "").trim();
    if (!clean) return false;
    registerGroupName(clean, nextTs());
    renderPeerList();
    triggerCloudSync();
    return true;
  }

  function renameGroup(oldName, newName) {
    const oldClean = String(oldName || "").trim();
    const oldLow = oldClean.toLowerCase();
    const newClean = String(newName || "").trim();
    if (!oldLow) return;
    const nowMs = nextTs();
    const groups = loadCustomGroups();
    const delGroups = loadDeletedGroups();
    let removedCustom = false;
    for (const k of Object.keys(groups)) {
      if (k.trim().toLowerCase() === oldLow) {
        delete groups[k];
        delGroups[k] = nowMs;
        removedCustom = true;
      }
    }
    if (!removedCustom) delGroups[oldClean] = nowMs;
    if (newClean) {
      groups[newClean] = Math.max(Number(groups[newClean] || 0) + 1, nowMs);
      delete delGroups[newClean];
    }
    saveCustomGroups(groups);
    saveDeletedGroups(delGroups);

    const peers = loadPeers();
    peers.forEach((p) => {
      if (String(p.group || "").trim().toLowerCase() === oldLow) {
        p.group = newClean;
        p.group_updated_at = Math.max(Number(p.group_updated_at || 0) + 1, nowMs);
        p.updated_at = Math.max(Number(p.updated_at || 0), p.group_updated_at);
      }
    });
    savePeers(peers);
    renderPeerList();
    triggerCloudSync();
  }

  function makePeerKey(mode, target) {
    const m = mode === "direct" ? "direct" : "relay";
    const t = m === "relay" ? normalizeSessionId(target) : String(target || "").trim().toLowerCase();
    return `${m}:${t}`;
  }

  function upsertPeer({ id, alias, hostname, relayUrl, password, remember }) {
    const normId = normalizeSessionId(id);
    const key = makePeerKey("relay", normId);
    const list = loadPeers();
    const deleted = loadDeleted();
    delete deleted[key];
    saveDeleted(deleted);

    const now = new Date().toISOString().slice(0, 16).replace("T", " ");
    const nowMs = nextTs();
    let rec = list.find((p) => p.id === normId || p.key === key);
    if (!rec) {
      rec = {
        key,
        mode: "relay",
        id: normId,
        alias: (alias || hostname || normId).trim(),
        hostname: hostname || "",
        relayUrl: relayUrl || defaultRelayUrl(),
        password: remember ? password : "",
        favorite: false,
        group: "",
        group_updated_at: 0,
        notes: "",
        lastConnected: now,
        updated_at: nowMs,
      };
      list.unshift(rec);
    } else {
      rec.key = key;
      if (alias && alias.trim()) rec.alias = alias.trim();
      else if (hostname && (!rec.alias || rec.alias === rec.id)) rec.alias = hostname;
      if (hostname) rec.hostname = hostname;
      if (relayUrl) rec.relayUrl = relayUrl;
      if (remember && password) rec.password = password;
      rec.lastConnected = now;
      rec.updated_at = Math.max(Number(rec.updated_at || 0), nowMs);
    }
    savePeers(list);
    renderPeerList();
    triggerCloudSync();
  }

  // =========================================================================
  // Sincronización en la nube cifrada E2E (PC Windows <-> iPhone)
  // =========================================================================
  let cachedVaultKeys = null;
  let syncInProgress = false;
  let syncPending = false;
  let presenceInProgress = false;
  const peerPresence = {}; // { "915-520-915": "online" | "busy" | "offline" }
  const peerOnlineSince = {}; // { "915-520-915": epochSeconds }

  function formatDuration(seconds) {
    if (seconds == null || !isFinite(seconds)) return "";
    const total = Math.max(0, Math.floor(seconds));
    if (total < 60) return `${total}s`;
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    if (mins < 60) return mins < 5 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) return `${hrs}h ${String(remM).padStart(2, "0")}m`;
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    return `${days}d ${remH}h`;
  }

  function loadCollapsedGroups() {
    try {
      const raw = JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  function saveCollapsedGroups(map) {
    try {
      localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(map));
    } catch {}
  }

  async function refreshPresence() {
    if (presenceInProgress || connected) return;
    const peers = loadPeers();
    if (!peers.length) return;
    const byRelay = new Map();
    const defUrl = ($("inp-relay").value || "").trim() || defaultRelayUrl();
    for (const p of peers) {
      if (p.mode === "direct") continue;
      const url = (p.relayUrl || defUrl || "").trim();
      if (!/^wss?:\/\//i.test(url)) continue;
      if (!byRelay.has(url)) byRelay.set(url, []);
      byRelay.get(url).push(p.id);
    }
    if (!byRelay.size) return;

    presenceInProgress = true;
    try {
      await Promise.all(
        Array.from(byRelay.entries()).map(([url, ids]) =>
          new Promise((resolve) => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            const sock = new WebSocket(url);
            const timer = setTimeout(() => { try { sock.close(); } catch {} finish(); }, 12000);
            sock.onopen = () => {
              sock.send(JSON.stringify({ type: "check_presence", session_ids: ids }));
            };
            sock.onerror = () => { clearTimeout(timer); finish(); };
            sock.onclose = () => { clearTimeout(timer); finish(); };
            sock.onmessage = (ev) => {
              try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "presence_status" && msg.statuses) {
                  const nowSec = Date.now() / 1000;
                  const upMap = (msg.uptime_seconds && typeof msg.uptime_seconds === "object") ? msg.uptime_seconds : {};
                  for (const id of ids) {
                    const st = msg.statuses[id] || "offline";
                    peerPresence[id] = st;
                    if (st === "online" || st === "busy") {
                      if (typeof upMap[id] === "number" && isFinite(upMap[id])) {
                        peerOnlineSince[id] = nowSec - Math.max(0, upMap[id]);
                      } else if (peerOnlineSince[id] == null) {
                        peerOnlineSince[id] = nowSec;
                      }
                    } else {
                      delete peerOnlineSince[id];
                    }
                  }
                }
              } catch {}
              clearTimeout(timer);
              try { sock.close(); } catch {}
              finish();
            };
          })
        )
      );
      renderPeerList();
    } finally {
      presenceInProgress = false;
    }
  }

  function setSyncLabel(text, color) {
    const el = $("sync-status");
    if (!el) return;
    el.textContent = text;
    el.style.color = color || "var(--muted)";
  }

  function exportSyncPayload() {
    const peers = loadPeers().map((p) => {
      const grp = String(p.group || "").trim();
      const upd = Number(p.updated_at || 0) || Date.now();
      const grpUpd = Number(p.group_updated_at || 0) || (grp ? upd : 0);
      return {
        key: makePeerKey(p.mode || "relay", p.id),
        mode: p.mode === "direct" ? "direct" : "relay",
        target: p.id,
        alias: p.alias || "",
        hostname: p.hostname || "",
        relay_url: p.relayUrl || defaultRelayUrl(),
        password: p.password || "",
        favorite: !!p.favorite,
        group: grp,
        group_updated_at: grpUpd,
        notes: p.notes || "",
        last_connected: p.lastConnected || "",
        connect_count: Number(p.connectCount || 1),
        updated_at: upd,
      };
    });
    return {
      version: 3,
      peers,
      deleted: loadDeleted(),
      groups: loadCustomGroups(),
      deleted_groups: loadDeletedGroups(),
    };
  }

  function mergeSyncPayload(remote) {
    const localList = loadPeers();
    const localMap = new Map(localList.map((p) => [makePeerKey(p.mode || "relay", p.id), p]));
    const localDeleted = loadDeleted();
    const localGroups = loadCustomGroups();
    const localDelGroups = loadDeletedGroups();
    const remoteDeleted = (remote && typeof remote.deleted === "object" && remote.deleted) ? remote.deleted : {};
    const remoteGroups = (remote && typeof remote.groups === "object" && remote.groups && !Array.isArray(remote.groups)) ? remote.groups : {};
    const remoteDelGroups = (remote && typeof remote.deleted_groups === "object" && remote.deleted_groups && !Array.isArray(remote.deleted_groups)) ? remote.deleted_groups : {};
    const remoteMap = new Map();

    let localChanged = false;
    let remoteNeedsPush = false;

    // Fusiona registro explícito de grupos (creados, renombrados o eliminados en cualquier Maestro o iPhone)
    const allGroupNames = new Set([
      ...Object.keys(localGroups),
      ...Object.keys(localDelGroups),
      ...Object.keys(remoteGroups).map((g) => String(g || "").trim()).filter(Boolean),
      ...Object.keys(remoteDelGroups).map((g) => String(g || "").trim()).filter(Boolean),
    ]);
    for (const gname of allGroupNames) {
      const lG = Number(localGroups[gname] || 0);
      const rG = Number(remoteGroups[gname] || 0);
      const lDg = Number(localDelGroups[gname] || 0);
      const rDg = Number(remoteDelGroups[gname] || 0);
      const winAlive = Math.max(lG, rG);
      const winDel = Math.max(lDg, rDg);
      if (winDel > winAlive) {
        if (gname in localGroups) { delete localGroups[gname]; localChanged = true; }
        if (localDelGroups[gname] !== winDel) { localDelGroups[gname] = winDel; localChanged = true; }
        if (rG > 0 || rDg !== winDel) remoteNeedsPush = true;
      } else if (winAlive > 0) {
        if (localGroups[gname] !== winAlive) { localGroups[gname] = winAlive; localChanged = true; }
        if (gname in localDelGroups) { delete localDelGroups[gname]; localChanged = true; }
        if (rG !== winAlive || rDg > 0) remoteNeedsPush = true;
      }
    }

    for (const item of (remote && Array.isArray(remote.peers) ? remote.peers : [])) {
      if (!item || typeof item !== "object") continue;
      const mode = item.mode === "direct" ? "direct" : "relay";
      const target = String(item.target || item.id || "").trim();
      if (!target) continue;
      const cleanTarget = mode === "relay" ? normalizeSessionId(target) : target;
      const key = makePeerKey(mode, cleanTarget);
      const rGrp = String(item.group || "").trim();
      const rUpd = Number(item.updated_at || 0);
      let rGrpUpd = Number(item.group_updated_at || 0);
      if (rGrp && rGrpUpd <= 0) rGrpUpd = rUpd || 1;
      remoteMap.set(key, {
        key,
        mode,
        id: cleanTarget,
        alias: String(item.alias || ""),
        hostname: String(item.hostname || ""),
        relayUrl: String(item.relay_url || defaultRelayUrl()),
        password: String(item.password || ""),
        favorite: !!item.favorite,
        group: rGrp,
        group_updated_at: rGrpUpd,
        notes: String(item.notes || ""),
        lastConnected: String(item.last_connected || ""),
        connectCount: Number(item.connect_count || 0),
        updated_at: rUpd || Date.now(),
        _raw_group_updated_at: Number(item.group_updated_at || 0),
      });
    }

    const allKeys = new Set([
      ...localMap.keys(),
      ...remoteMap.keys(),
      ...Object.keys(localDeleted),
      ...Object.keys(remoteDeleted),
    ]);

    for (const key of allKeys) {
      const lRec = localMap.get(key);
      const rRec = remoteMap.get(key);
      const lDel = Number(localDeleted[key] || 0);
      const rDel = Number(remoteDeleted[key] || 0);
      const lUpd = lRec ? Number(lRec.updated_at || 0) : 0;
      const rUpd = rRec ? Number(rRec.updated_at || 0) : 0;
      const lTs = Math.max(lUpd, lDel);
      const rTs = Math.max(rUpd, rDel);

      // Caso 1: Borrado remoto más reciente
      if (rDel > lTs && rDel >= rUpd) {
        if (localMap.has(key)) { localMap.delete(key); localChanged = true; }
        if (localDeleted[key] !== rDel) { localDeleted[key] = rDel; localChanged = true; }
        continue;
      }

      // Caso 2: Borrado local más reciente
      if (lDel > rTs && lDel >= lUpd) {
        remoteNeedsPush = true;
        continue;
      }

      // Caso 3: Solo existe en remoto
      if (!lRec && rRec) {
        const cleanRemote = { ...rRec };
        delete cleanRemote._raw_group_updated_at;
        localMap.set(key, cleanRemote);
        delete localDeleted[key];
        localChanged = true;
        continue;
      }

      // Caso 4: Solo existe en local
      if (lRec && !rRec) {
        remoteNeedsPush = true;
        continue;
      }

      // Caso 5: Existe en ambos -> fusiona grupo por su propia marca temporal (group_updated_at)
      // para que nunca se pierdan grupos aunque updated_at sea igual o un dispositivo conecte más tarde.
      if (lRec && rRec) {
        const lGrp = String(lRec.group || "").trim();
        const rGrp = String(rRec.group || "").trim();
        const lGrpTs = Number(lRec.group_updated_at || 0) || (lGrp ? (lUpd || 1) : 0);
        const rGrpTs = Number(rRec.group_updated_at || 0) || (rGrp ? (rUpd || 1) : 0);

        let winGrp = lGrp;
        let winGrpTs = Math.max(lGrpTs, rGrpTs);
        if (rGrpTs > lGrpTs) {
          winGrp = rGrp;
          winGrpTs = rGrpTs;
        } else if (lGrpTs > rGrpTs) {
          winGrp = lGrp;
          winGrpTs = lGrpTs;
        } else if (rGrp && !lGrp) {
          winGrp = rGrp;
          winGrpTs = Math.max(lGrpTs, rGrpTs, 1);
        }

        if (rUpd > lUpd) {
          const mergedRec = {
            ...rRec,
            password: rRec.password || lRec.password || "",
            group: winGrp,
            group_updated_at: winGrpTs,
            updated_at: Math.max(rUpd, winGrpTs),
          };
          delete mergedRec._raw_group_updated_at;
          localMap.set(key, mergedRec);
          delete localDeleted[key];
          localChanged = true;
          if (rGrp !== winGrp || rRec._raw_group_updated_at !== winGrpTs) {
            remoteNeedsPush = true;
          }
        } else {
          if (lGrp !== winGrp || Number(lRec.group_updated_at || 0) !== winGrpTs) {
            lRec.group = winGrp;
            lRec.group_updated_at = winGrpTs;
            lRec.updated_at = Math.max(lUpd, winGrpTs);
            localChanged = true;
          }
          if (lUpd > rUpd || rGrp !== winGrp || rRec._raw_group_updated_at !== winGrpTs) {
            remoteNeedsPush = true;
          }
        }
      }
    }

    if (localChanged) {
      savePeers(Array.from(localMap.values()));
      saveDeleted(localDeleted);
      saveCustomGroups(localGroups);
      saveDeletedGroups(localDelGroups);
    }
    return { localChanged, remoteNeedsPush };
  }

  async function triggerCloudSync() {
    const relayUrl = ($("inp-relay").value || "").trim() || defaultRelayUrl();
    if (!/^wss?:\/\//i.test(relayUrl)) return;
    if (syncInProgress) { syncPending = true; return; }

    syncInProgress = true;
    syncPending = false;
    setSyncLabel("☁️ Sincronizando...", "var(--warn)");

    try {
      if (!cachedVaultKeys) {
        cachedVaultKeys = await AOCrypto.deriveVaultKeys(DEFAULT_PASSWORD);
      }
      const keys = cachedVaultKeys;

      const result = await new Promise((resolve, reject) => {
        const sock = new WebSocket(relayUrl);
        let stage = "pull";
        let mergedLocalChanged = false;
        let baseServerTs = 0;
        let pushAttempts = 0;
        const timer = setTimeout(() => {
          try { sock.close(); } catch {}
          reject(new Error("Tiempo de espera agotado"));
        }, 45000);

        const sendPush = async () => {
          pushAttempts += 1;
          stage = "push";
          const payload = exportSyncPayload();
          const enc = await AOCrypto.encryptVaultPayload(keys.encKey, payload);
          const pushTs = Math.max(Date.now(), baseServerTs + 1);
          sock.send(JSON.stringify({
            type: "vault_push",
            vault_id: keys.vaultId,
            auth_token: keys.authToken,
            base_updated_at: baseServerTs,
            updated_at: pushTs,
            nonce_b64: enc.nonceB64,
            ciphertext_b64: enc.ciphertextB64,
          }));
        };

        sock.onopen = () => {
          sock.send(JSON.stringify({
            type: "vault_pull",
            vault_id: keys.vaultId,
            auth_token: keys.authToken,
          }));
        };
        sock.onerror = () => {
          clearTimeout(timer);
          reject(new Error("No se pudo conectar al servidor"));
        };
        sock.onmessage = async (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "error") {
              clearTimeout(timer);
              sock.close();
              reject(new Error(msg.message || "Error de sincronización"));
              return;
            }
            if (msg.server_time) noteServerTs(msg.server_time);

            if (stage === "pull" && msg.type === "vault_data") {
              let needsPush = false;
              if (msg.exists && msg.nonce_b64 && msg.ciphertext_b64) {
                baseServerTs = Number(msg.updated_at || 0);
                if (baseServerTs) noteServerTs(baseServerTs);
                const remoteObj = await AOCrypto.decryptVaultPayload(keys.encKey, msg.nonce_b64, msg.ciphertext_b64);
                const merged = mergeSyncPayload(remoteObj);
                mergedLocalChanged = merged.localChanged;
                needsPush = merged.remoteNeedsPush;
              } else {
                needsPush = loadPeers().length > 0 || Object.keys(loadCustomGroups()).length > 0;
              }

              if (needsPush) {
                await sendPush();
              } else {
                clearTimeout(timer);
                sock.close();
                resolve({ localChanged: mergedLocalChanged });
              }
            } else if (stage === "push" && msg.type === "vault_conflict" && msg.nonce_b64 && msg.ciphertext_b64) {
              baseServerTs = Number(msg.updated_at || 0);
              if (baseServerTs) noteServerTs(baseServerTs);
              const conflictObj = await AOCrypto.decryptVaultPayload(keys.encKey, msg.nonce_b64, msg.ciphertext_b64);
              const merged = mergeSyncPayload(conflictObj);
              mergedLocalChanged = mergedLocalChanged || merged.localChanged;
              if (merged.remoteNeedsPush && pushAttempts < 3) {
                await sendPush();
              } else {
                clearTimeout(timer);
                sock.close();
                resolve({ localChanged: mergedLocalChanged });
              }
            } else if (stage === "push" && msg.type === "vault_saved") {
              if (msg.updated_at) noteServerTs(msg.updated_at);
              clearTimeout(timer);
              sock.close();
              resolve({ localChanged: mergedLocalChanged });
            }
          } catch (err) {
            clearTimeout(timer);
            try { sock.close(); } catch {}
            reject(err);
          }
        };
      });

      if (result.localChanged) renderPeerList();
      setSyncLabel("☁️ Sincronizado (Maestros + iPhone)", "var(--success)");
      refreshPresence();
    } catch {
      setSyncLabel("☁️ Sin conexión al servidor", "var(--muted)");
    } finally {
      syncInProgress = false;
      if (syncPending) {
        syncPending = false;
        setTimeout(triggerCloudSync, 300);
      }
    }
  }

  function packJson(msgType, obj) {
    const body = encoder.encode(JSON.stringify(obj));
    const out = new Uint8Array(1 + body.length);
    out[0] = msgType;
    out.set(body, 1);
    return out;
  }

  function packFrameAck(tsMs) {
    const out = new Uint8Array(5);
    out[0] = MSG_FRAME_ACK;
    new DataView(out.buffer).setUint32(1, tsMs >>> 0, false);
    return out;
  }

  function packPing(tsMs) {
    const out = new Uint8Array(9);
    out[0] = MSG_PING;
    const dv = new DataView(out.buffer);
    dv.setUint32(1, Math.floor(tsMs / 0x100000000), false);
    dv.setUint32(5, tsMs >>> 0, false);
    return out;
  }

  function packFileChunk(tid, chunkBytes) {
    const tidBytes = encoder.encode(tid);
    const out = new Uint8Array(2 + tidBytes.length + chunkBytes.length);
    out[0] = MSG_FILE_CHUNK;
    out[1] = tidBytes.length;
    out.set(tidBytes, 2);
    out.set(chunkBytes, 2 + tidBytes.length);
    return out;
  }

  // =========================================================================
  // Estado global de sesión remota
  // =========================================================================
  let ws = null;
  let cipher = null;
  let sendChain = Promise.resolve();
  let recvChain = Promise.resolve();
  let connected = false;
  let pingTimer = null;
  let activeSessionMeta = null;

  // Framebuffer persistente offscreen para composición instantánea de bloques (dirty tiles)
  const fbCanvas = document.createElement("canvas");
  const fbCtx = fbCanvas.getContext("2d", { alpha: false });
  let hasFrame = false;
  let baseRect = { x: 0, y: 0, w: 1, h: 1 };
  let drawRect = { x: 0, y: 0, w: 1, h: 1 };
  let zoomScale = 1.0;
  let panX = 0;
  let panY = 0;
  const MIN_ZOOM = 1.0;
  const MAX_ZOOM = 4.5;
  let cursorNorm = { x: 0.5, y: 0.5 };
  let trackpadMode = true; // Trackpad por defecto: ideal para iPhone!
  let forceRotate90 = false; // Permite horizontal incluso con el bloqueo de giro del iPhone activado
  let fillHorizontalFull = true; // En horizontal ocupa 100% de ancho y 100% de alto sin franjas negras
  let immersiveMode = false;
  let lastMoveSent = 0;
  let pendingMoveEv = null;
  let moveFlushTimer = null;
  let decodeQueue = [];
  let decodingActive = false;
  let helloReceived = false;
  let startupRescueTimer = null;
  let startupFailTimer = null;
  let autoSlowTier = 0;
  let highLatCount = 0;

  async function decodeJpegBitmap(jpegUint8) {
    const blob = new Blob([jpegUint8], { type: "image/jpeg" });
    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(blob);
      } catch {}
    }
    return await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  // Telemetría
  let frameCount = 0;
  let bytesCount = 0;
  let statsStart = performance.now();
  let lastFps = 0;
  let lastLatency = 0;
  let lastKbps = 0;
  let fileBannerTimer = null;

  function queueEncryptedSend(plaintextBytes) {
    if (!ws || !cipher || !connected) return Promise.resolve();
    const activeWs = ws;
    const activeCipher = cipher;
    sendChain = sendChain
      .then(async () => {
        if (!connected || ws !== activeWs || cipher !== activeCipher) return;
        const pkt = await activeCipher.encrypt(plaintextBytes);
        if (activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(pkt);
        }
      })
      .catch(() => {});
    return sendChain;
  }

  function sendInput(ev) {
    if (!connected) return;
    if (ev.kind === "mouse_move") {
      const now = performance.now();
      if (now - lastMoveSent < 25) {
        pendingMoveEv = ev;
        if (!moveFlushTimer) {
          moveFlushTimer = setTimeout(() => {
            moveFlushTimer = null;
            const nextEv = pendingMoveEv;
            pendingMoveEv = null;
            if (nextEv && connected) {
              lastMoveSent = performance.now();
              queueEncryptedSend(packJson(MSG_INPUT, nextEv));
            }
          }, 25);
        }
        return;
      }
      pendingMoveEv = null;
      lastMoveSent = now;
    } else if (ev.kind === "mouse_down" || ev.kind === "mouse_up" || ev.kind === "mouse_wheel") {
      // Clics/rueda llevan coordenadas exactas: descarta mouse_move atrasado para cero lag
      pendingMoveEv = null;
    }
    queueEncryptedSend(packJson(MSG_INPUT, ev));
  }

  // =========================================================================
  // Renderizado Canvas + Zoom 2 dedos + Pan + Cursor Trackpad
  // =========================================================================
  const canvas = $("remote-canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  let rafRenderPending = false;

  function updateZoomUi() {
    const zoomed = zoomScale > 1.03;
    const label = `🔍 ${zoomScale.toFixed(1)}x`;
    const topBtn = $("btn-zoom-reset");
    const floatBtn = $("floating-zoom-btn");
    if (topBtn) {
      topBtn.textContent = label;
      topBtn.classList.toggle("hidden", !zoomed);
    }
    if (floatBtn) {
      floatBtn.textContent = `${label} ✕`;
      floatBtn.classList.toggle("hidden", !(zoomed && immersiveMode));
    }
  }

  function resetZoom() {
    zoomScale = 1.0;
    panX = 0;
    panY = 0;
    updateZoomUi();
    scheduleRenderCanvas();
  }

  function computeBaseRect(cw, ch, iw, ih) {
    if (forceRotate90) {
      if (fillHorizontalFull) {
        return { x: 0, y: 0, w: cw, h: ch };
      }
      const scale = Math.min(cw / ih, ch / iw);
      const dw = Math.max(1, Math.round(ih * scale));
      const dh = Math.max(1, Math.round(iw * scale));
      return { x: Math.floor((cw - dw) / 2), y: Math.floor((ch - dh) / 2), w: dw, h: dh };
    }
    const isLandscape = cw > ch;
    if (isLandscape && fillHorizontalFull) {
      return { x: 0, y: 0, w: cw, h: ch };
    }
    const scale = Math.min(cw / iw, ch / ih);
    const dw = Math.max(1, Math.round(iw * scale));
    const dh = Math.max(1, Math.round(ih * scale));
    return { x: Math.floor((cw - dw) / 2), y: Math.floor((ch - dh) / 2), w: dw, h: dh };
  }

  function computeZoomedDrawRect(cw, ch, bRect) {
    const zw = Math.max(1, bRect.w * zoomScale);
    const zh = Math.max(1, bRect.h * zoomScale);

    if (zoomScale <= 1.01) {
      panX = 0;
      panY = 0;
      return { x: bRect.x, y: bRect.y, w: bRect.w, h: bRect.h };
    }

    let x = bRect.x + panX;
    let y = bRect.y + panY;

    if (zw <= cw) {
      x = Math.floor((cw - zw) / 2);
      panX = x - bRect.x;
    } else {
      const minX = cw - zw;
      const maxX = 0;
      if (x < minX) x = minX;
      if (x > maxX) x = maxX;
      panX = x - bRect.x;
    }

    if (zh <= ch) {
      y = Math.floor((ch - zh) / 2);
      panY = y - bRect.y;
    } else {
      const minY = ch - zh;
      const maxY = 0;
      if (y < minY) y = minY;
      if (y > maxY) y = maxY;
      panY = y - bRect.y;
    }

    return { x, y, w: zw, h: zh };
  }

  function ensureCursorVisibleWhenZoomed() {
    if (zoomScale <= 1.03 || !hasFrame) return;
    const cw = canvas.width;
    const ch = canvas.height;
    const u = forceRotate90 ? (1 - cursorNorm.y) : cursorNorm.x;
    const v = forceRotate90 ? cursorNorm.x : cursorNorm.y;
    const px = drawRect.x + u * drawRect.w;
    const py = drawRect.y + v * drawRect.h;
    const margin = Math.min(cw, ch) * 0.14;
    if (px < margin) panX += (margin - px);
    else if (px > cw - margin) panX -= (px - (cw - margin));
    if (py < margin) panY += (margin - py);
    else if (py > ch - margin) panY -= (py - (ch - margin));
  }

  function scheduleRenderCanvas() {
    if (rafRenderPending) return;
    rafRenderPending = true;
    requestAnimationFrame(() => {
      rafRenderPending = false;
      renderCanvas();
    });
  }

  function resizeCanvas() {
    const wrap = $("canvas-wrap");
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    const w = wrap.clientWidth || window.innerWidth;
    const h = wrap.clientHeight || window.innerHeight;
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    renderCanvas();
  }

  function renderCanvas() {
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.fillStyle = "#020617";
    ctx.fillRect(0, 0, cw, ch);
    if (!hasFrame || fbCanvas.width <= 0 || fbCanvas.height <= 0) return;

    const iw = fbCanvas.width;
    const ih = fbCanvas.height;
    baseRect = computeBaseRect(cw, ch, iw, ih);
    drawRect = computeZoomedDrawRect(cw, ch, baseRect);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = zoomScale > 1.2 ? "high" : "medium";

    if (forceRotate90) {
      // Rota el escritorio 90° horarios manteniendo soporte completo de zoom y pan
      ctx.save();
      ctx.translate(drawRect.x + drawRect.w / 2, drawRect.y + drawRect.h / 2);
      ctx.rotate(Math.PI / 2);
      const rotW = drawRect.h;
      const rotH = drawRect.w;
      ctx.drawImage(fbCanvas, -rotW / 2, -rotH / 2, rotW, rotH);
      if (trackpadMode) {
        const px = -rotW / 2 + cursorNorm.x * rotW;
        const py = -rotH / 2 + cursorNorm.y * rotH;
        ctx.beginPath();
        ctx.arc(px, py, 9, 0, Math.PI * 2);
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    ctx.drawImage(fbCanvas, drawRect.x, drawRect.y, drawRect.w, drawRect.h);

    // En modo Trackpad dibuja un aro guía sutil para ver la posición exacta del puntero
    if (trackpadMode) {
      const px = drawRect.x + cursorNorm.x * drawRect.w;
      const py = drawRect.y + cursorNorm.y * drawRect.h;
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }
  }

  function clientPointToNorm(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const dprX = canvas.width / Math.max(1, rect.width);
    const dprY = canvas.height / Math.max(1, rect.height);
    const cx = (clientX - rect.left) * dprX;
    const cy = (clientY - rect.top) * dprY;
    if (cx < drawRect.x || cx > drawRect.x + drawRect.w || cy < drawRect.y || cy > drawRect.y + drawRect.h) {
      return null;
    }
    const u = Math.max(0, Math.min(1, (cx - drawRect.x) / drawRect.w));
    const v = Math.max(0, Math.min(1, (cy - drawRect.y) / drawRect.h));
    if (forceRotate90) {
      // Mapeo inverso de rotación 90° horaria: x_remoto = v, y_remoto = 1 - u
      return { x: v, y: 1 - u };
    }
    return { x: u, y: v };
  }

  function setImmersive(enabled) {
    immersiveMode = !!enabled;
    $("viewer-view").classList.toggle("immersive", immersiveMode);
    $("floating-controls-btn").classList.toggle("hidden", !immersiveMode);
    updateZoomUi();
    setTimeout(resizeCanvas, 40);
    setTimeout(resizeCanvas, 220);
  }

  function requestNativeFullscreenIfSupported() {
    const el = $("viewer-view");
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) {
      try { req.call(el); } catch {}
    }
  }

  function exitNativeFullscreenIfActive() {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit && (document.fullscreenElement || document.webkitFullscreenElement)) {
      try { exit.call(document); } catch {}
    }
  }

  // =========================================================================
  // Conexión WebSocket + Autenticación HMAC + AES-256-GCM
  // =========================================================================
  function setViewerStatus(state, text) {
    const dot = $("v-dot");
    dot.className = "dot" + (state === "ok" ? " ok" : state === "err" ? " err" : "");
    $("v-status").textContent = text;
    if (state === "err") {
      $("viewer-overlay-msg").textContent = text;
      $("viewer-overlay-msg").classList.remove("hidden");
    }
  }

  function openSession({ relayUrl, sessionId, pin, alias, remember }) {
    const normId = normalizeSessionId(sessionId);
    if (!relayUrl || !/^wss?:\/\//i.test(relayUrl)) {
      alert("La URL del servidor Relay debe empezar por ws:// o wss://");
      return;
    }
    if (!normId) {
      alert("Introduce el ID del PC remoto.");
      return;
    }
    if (!pin) {
      alert("Introduce la contraseña del equipo remoto.");
      return;
    }

    localStorage.setItem(RELAY_KEY, relayUrl);
    activeSessionMeta = { id: normId, alias: alias || "", relayUrl, pin, remember };

    $("console-view").classList.add("hidden");
    $("viewer-view").classList.remove("hidden");
    $("viewer-overlay-msg").textContent = "Conectando y negociando cifrado AES-256-GCM...";
    $("viewer-overlay-msg").classList.remove("hidden");
    $("v-stats").textContent = "";
    hasFrame = false;
    resizeCanvas();
    setViewerStatus("warn", `Conectando a ${alias || normId}...`);

    try {
      ws = new WebSocket(relayUrl);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      setViewerStatus("err", `Error abriendo WebSocket: ${err.message}`);
      return;
    }

    let derivedKeys = null;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "request_challenge", session_id: normId }));
    };

    ws.onerror = () => {
      if (!connected) {
        setViewerStatus("err", `No se pudo conectar al Relay (${relayUrl}).`);
      }
    };

    ws.onclose = () => {
      if (connected) {
        setViewerStatus("err", "Sesión finalizada.");
      }
      cleanupSocketOnly();
    };

    ws.onmessage = async (event) => {
      if (typeof event.data === "string") {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }

        if (msg.type === "error") {
          setViewerStatus("err", msg.message || "Error del servidor.");
          return;
        }
        if (msg.type === "challenge") {
          setViewerStatus("warn", "Verificando contraseña...");
          try {
            const salt = AOCrypto.base64ToBytes(msg.salt_b64);
            const nonce = AOCrypto.base64ToBytes(msg.nonce_b64);
            derivedKeys = await AOCrypto.deriveSessionKeys(pin, salt);
            const proof = await AOCrypto.computeAuthProof(derivedKeys.authKey, nonce);
            ws.send(JSON.stringify({
              type: "authenticate",
              session_id: normId,
              proof_b64: proof,
            }));
          } catch (err) {
            setViewerStatus("err", `Error criptográfico: ${err.message}`);
          }
          return;
        }
        if (msg.type === "paired") {
          cipher = new AOCrypto.E2ECipher(derivedKeys.encKey);
          sendChain = Promise.resolve();
          recvChain = Promise.resolve();
          decodeQueue = [];
          decodingActive = false;
          helloReceived = false;
          autoSlowTier = 0;
          highLatCount = 0;
          connected = true;
          statsStart = performance.now();
          frameCount = 0;
          bytesCount = 0;
          setViewerStatus("ok", alias || normId);
          $("viewer-overlay-msg").textContent = "Túnel cifrado listo. Esperando imagen del PC remoto...";
          // Si ya está el iPhone en horizontal al conectar, entra directo en pantalla completa full
          if (window.innerWidth > window.innerHeight) {
            setImmersive(true);
          }
          pingTimer = setInterval(() => {
            if (connected) queueEncryptedSend(packPing(Math.round(performance.now())));
          }, 2500);
          // Watchdog de arranque para redes 4G/ADSL lentas o equipos colgados
          if (startupRescueTimer) clearTimeout(startupRescueTimer);
          if (startupFailTimer) clearTimeout(startupFailTimer);
          startupRescueTimer = setTimeout(() => {
            if (connected && !hasFrame) {
              $("viewer-overlay-msg").textContent = "Conexión lenta detectada — pidiendo imagen ligera...";
              queueEncryptedSend(packJson(MSG_SETTINGS, QUALITY_PRESETS.slow));
            }
          }, 3800);
          startupFailTimer = setTimeout(() => {
            if (connected && !hasFrame) {
              setViewerStatus(
                "err",
                helloReceived
                  ? "Conectado al PC remoto pero no llega vídeo (red muy saturada o PC bloqueado). Pulsa Salir y reintenta."
                  : "El equipo remoto no respondió al saludo (conexión zombi o sin red). Reintenta en unos segundos."
              );
              cleanupSocketOnly();
            }
          }, 14500);
          return;
        }
        if (msg.type === "peer_disconnected") {
          setViewerStatus("err", msg.reason || "El equipo remoto se desconectó.");
          cleanupSocketOnly();
          return;
        }
      } else {
        const rawPkt = new Uint8Array(event.data);
        recvChain = recvChain
          .then(() => handleBinaryPacket(rawPkt))
          .catch(() => {});
      }
    };
  }

  function enqueueDecodeJob(job) {
    if (job.kind === "full") {
      // Si llega un keyframe completo más nuevo, descarta frames anteriores aún sin decodificar (cero lag)
      while (decodeQueue.length > 0) {
        const old = decodeQueue.shift();
        if (old && old.tsMs != null && !old.acked) {
          queueEncryptedSend(packFrameAck(old.tsMs));
        }
      }
      // ACK inmediato para mantener el pipelining fluido sobre Relay con RTT alto
      queueEncryptedSend(packFrameAck(job.tsMs));
      job.acked = true;
    } else if (decodeQueue.length < 2) {
      queueEncryptedSend(packFrameAck(job.tsMs));
      job.acked = true;
    }
    decodeQueue.push(job);
    if (!decodingActive) {
      drainDecodeQueue();
    }
  }

  async function drainDecodeQueue() {
    if (decodingActive) return;
    decodingActive = true;
    try {
      while (decodeQueue.length > 0 && connected) {
        const job = decodeQueue.shift();
        if (!job) continue;
        if (job.kind === "full") {
          try {
            const bmp = await decodeJpegBitmap(job.jpeg);
            const bw = bmp.width || bmp.naturalWidth;
            const bh = bmp.height || bmp.naturalHeight;
            if (fbCanvas.width !== bw || fbCanvas.height !== bh) {
              fbCanvas.width = bw;
              fbCanvas.height = bh;
            }
            fbCtx.drawImage(bmp, 0, 0);
            if (typeof bmp.close === "function") bmp.close();
            hasFrame = true;
            $("viewer-overlay-msg").classList.add("hidden");
            scheduleRenderCanvas();
          } catch {}
          if (!job.acked) queueEncryptedSend(packFrameAck(job.tsMs));
          recordFrameStats(job.pktLen);
        } else if (job.kind === "tiles") {
          if (fbCanvas.width !== job.fullW || fbCanvas.height !== job.fullH) {
            fbCanvas.width = Math.max(1, job.fullW);
            fbCanvas.height = Math.max(1, job.fullH);
          }
          const jobs = job.tiles.map((t) =>
            decodeJpegBitmap(t.slice)
              .then((bmp) => ({ tx: t.tx, ty: t.ty, tw: t.tw, th: t.th, bmp }))
              .catch(() => null)
          );
          const decoded = await Promise.all(jobs);
          for (const item of decoded) {
            if (!item) continue;
            fbCtx.drawImage(item.bmp, item.tx, item.ty, item.tw, item.th);
            if (typeof item.bmp.close === "function") item.bmp.close();
          }
          hasFrame = true;
          $("viewer-overlay-msg").classList.add("hidden");
          scheduleRenderCanvas();
          if (!job.acked) queueEncryptedSend(packFrameAck(job.tsMs));
          recordFrameStats(job.pktLen);
        }
      }
    } finally {
      decodingActive = false;
    }
  }

  async function handleBinaryPacket(packet) {
    if (!cipher || !connected) return;
    let plain;
    try {
      plain = await cipher.decrypt(packet);
    } catch {
      return;
    }
    if (!plain.length) return;
    const msgType = plain[0];
    const body = plain.subarray(1);

    if (msgType === MSG_HELLO) {
      helloReceived = true;
      const info = JSON.parse(decoder.decode(body));
      const hostName = info.hostname || activeSessionMeta.id;
      setViewerStatus("ok", activeSessionMeta.alias || hostName);
      if (!hasFrame) {
        $("viewer-overlay-msg").textContent = `Conectado a ${activeSessionMeta.alias || hostName}. Recibiendo imagen...`;
      }

      // Aplica automáticamente el perfil rápido optimizado para pantalla de iPhone al conectar
      const qSel = $("v-quality");
      const preset = QUALITY_PRESETS[(qSel && qSel.value) || "mid"] || QUALITY_PRESETS.mid;
      queueEncryptedSend(packJson(MSG_SETTINGS, preset));

      // Guarda / actualiza en la agenda del iPhone automáticamente
      upsertPeer({
        id: activeSessionMeta.id,
        alias: activeSessionMeta.alias,
        hostname: hostName,
        relayUrl: activeSessionMeta.relayUrl,
        password: activeSessionMeta.pin,
        remember: activeSessionMeta.remember,
      });

      // Rellena selector de monitores
      const sel = $("v-monitor");
      sel.innerHTML = "";
      (info.monitors || []).forEach((m) => {
        const opt = document.createElement("option");
        opt.value = String(m.index);
        opt.textContent = m.index === 0 ? "Todos" : `Mon ${m.index}`;
        if (m.index === info.active_monitor) opt.selected = true;
        sel.appendChild(opt);
      });
    } else if (msgType === MSG_PONG) {
      const dv = new DataView(body.buffer, body.byteOffset, 8);
      const sentMs = dv.getUint32(0, false) * 0x100000000 + dv.getUint32(4, false);
      lastLatency = Math.max(0, Math.round(performance.now() - sentMs));
      if (hasFrame && lastLatency >= 650) {
        highLatCount++;
        if (highLatCount >= 2 && autoSlowTier === 0) {
          autoSlowTier = 1;
          queueEncryptedSend(packJson(MSG_SETTINGS, QUALITY_PRESETS.slow));
        }
      } else {
        highLatCount = 0;
      }
    } else if (msgType === MSG_FRAME) {
      if (body.length < 9) return;
      const dv = new DataView(body.buffer, body.byteOffset, 9);
      const tsMs = dv.getUint32(5, false);
      const jpeg = body.subarray(9);
      enqueueDecodeJob({ kind: "full", tsMs, jpeg, pktLen: packet.length });
    } else if (msgType === MSG_TILES) {
      if (body.length < 11) return;
      const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const fullW = dv.getUint16(0, false);
      const fullH = dv.getUint16(2, false);
      const tsMs = dv.getUint32(5, false);
      const count = dv.getUint16(9, false);

      let off = 11;
      const tiles = [];
      for (let i = 0; i < count; i++) {
        if (off + 12 > body.length) break;
        const tx = dv.getUint16(off, false);
        const ty = dv.getUint16(off + 2, false);
        const tw = dv.getUint16(off + 4, false);
        const th = dv.getUint16(off + 6, false);
        const dlen = dv.getUint32(off + 8, false);
        off += 12;
        if (off + dlen > body.length) break;
        tiles.push({ tx, ty, tw, th, slice: body.subarray(off, off + dlen) });
        off += dlen;
      }
      enqueueDecodeJob({ kind: "tiles", fullW, fullH, tsMs, tiles, pktLen: packet.length });
    } else if (msgType === MSG_FILE_STATUS) {
      const info = JSON.parse(decoder.decode(body));
      if (info.status === "ok") {
        showFileBanner(`✔ Enviado '${info.filename}' → ${info.saved_path}`, "ok", 7000);
      } else if (info.status === "error") {
        showFileBanner(`✖ Error: ${info.message || "Transferencia fallida"}`, "err", 7000);
      }
    }
  }

  function recordFrameStats(byteLen) {
    frameCount++;
    bytesCount += byteLen;
    const now = performance.now();
    const dt = (now - statsStart) / 1000;
    if (dt >= 1.0) {
      lastFps = frameCount / dt;
      lastKbps = (bytesCount / 1024) / dt;
      frameCount = 0;
      bytesCount = 0;
      statsStart = now;
      $("v-stats").textContent = `${lastFps.toFixed(0)} FPS • ${lastLatency}ms • ${lastKbps.toFixed(0)} KB/s`;
    }
  }

  function cleanupSocketOnly() {
    connected = false;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (startupRescueTimer) { clearTimeout(startupRescueTimer); startupRescueTimer = null; }
    if (startupFailTimer) { clearTimeout(startupFailTimer); startupFailTimer = null; }
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('{"type":"client_disconnect"}');
        }
      } catch {}
      try { ws.close(); } catch {}
      ws = null;
    }
    cipher = null;
  }

  function closeViewer() {
    const prevId = activeSessionMeta && activeSessionMeta.id;
    cleanupSocketOnly();
    exitNativeFullscreenIfActive();
    forceRotate90 = false;
    zoomScale = 1.0;
    panX = 0;
    panY = 0;
    decodeQueue = [];
    updateZoomUi();
    setImmersive(false);
    $("viewer-view").classList.add("hidden");
    $("console-view").classList.remove("hidden");
    $("ios-kb-input").blur();
    if (prevId && peerPresence[prevId] === "busy") {
      peerPresence[prevId] = "online";
      renderPeerList();
    }
    setTimeout(refreshPresence, 600);
  }

  window.addEventListener("pagehide", () => {
    if (connected) cleanupSocketOnly();
  });

  // =========================================================================
  // Transferencia de archivos desde iPhone al PC Windows
  // =========================================================================
  function showFileBanner(text, cls, autoHideMs) {
    const b = $("file-banner");
    b.textContent = text;
    b.className = cls || "";
    b.classList.remove("hidden");
    if (fileBannerTimer) clearTimeout(fileBannerTimer);
    if (autoHideMs) {
      fileBannerTimer = setTimeout(() => b.classList.add("hidden"), autoHideMs);
    }
  }

  async function sendFileToRemote(file) {
    if (!connected) return;
    const tid = Math.random().toString(16).slice(2, 14);
    const total = file.size;
    showFileBanner(`📤 Leyendo '${file.name}'...`, "", 0);

    const fullBuf = new Uint8Array(await file.arrayBuffer());
    const shaHex = await AOCrypto.sha256Hex(fullBuf);

    await queueEncryptedSend(packJson(MSG_FILE_START, {
      transfer_id: tid,
      filename: file.name,
      size: total,
    }));

    let sent = 0;
    for (let off = 0; off < fullBuf.length; off += FILE_CHUNK_SIZE) {
      if (!connected) return;
      const slice = fullBuf.subarray(off, Math.min(fullBuf.length, off + FILE_CHUNK_SIZE));
      await queueEncryptedSend(packFileChunk(tid, slice));
      sent += slice.length;
      const pct = Math.min(100, Math.round((sent * 100) / Math.max(1, total)));
      showFileBanner(`📤 Enviando '${file.name}' cifrado E2E... ${pct}%`, "", 0);
      await new Promise((r) => setTimeout(r, 4));
    }

    await queueEncryptedSend(packJson(MSG_FILE_END, {
      transfer_id: tid,
      sha256: shaHex,
    }));
  }

  // =========================================================================
  // Control Táctil iPhone (Zoom 2 dedos + Pan + Trackpad + Toque directo + Scroll)
  // =========================================================================
  let touchState = {
    active: false,
    count: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    longPressTimer: null,
    directDragging: false,
    pinchUsed: false,
    twoFingerMode: "", // "" | "pending" | "zoom" | "scroll"
    pinchStartDist: 0,
    pinchStartZoom: 1.0,
    pinchAnchorU: 0.5,
    pinchAnchorV: 0.5,
    twoLastMidY: 0,
  };

  function getTouchCanvasMidpoint(t0, t1) {
    const rect = canvas.getBoundingClientRect();
    const dprX = canvas.width / Math.max(1, rect.width);
    const dprY = canvas.height / Math.max(1, rect.height);
    const mx = ((t0.clientX + t1.clientX) * 0.5 - rect.left) * dprX;
    const my = ((t0.clientY + t1.clientY) * 0.5 - rect.top) * dprY;
    return { x: mx, y: my };
  }

  function beginTwoFingerGesture(t0, t1) {
    clearTimeout(touchState.longPressTimer);
    if (touchState.directDragging) {
      sendInput({ kind: "mouse_up", button: "left", x: cursorNorm.x, y: cursorNorm.y });
      touchState.directDragging = false;
    }
    const dist = Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
    const mid = getTouchCanvasMidpoint(t0, t1);
    touchState.pinchStartDist = dist;
    touchState.pinchStartZoom = zoomScale;
    touchState.pinchAnchorU = (mid.x - drawRect.x) / Math.max(1, drawRect.w);
    touchState.pinchAnchorV = (mid.y - drawRect.y) / Math.max(1, drawRect.h);
    touchState.twoLastMidY = (t0.clientY + t1.clientY) * 0.5;
    touchState.twoFingerMode = zoomScale > 1.03 ? "zoom" : "pending";
    touchState.pinchUsed = false;
  }

  canvas.addEventListener("touchstart", (e) => {
    e.preventDefault();
    if (!connected) return;
    const t = e.touches;
    touchState.active = true;
    touchState.count = Math.max(touchState.count, t.length);
    touchState.moved = false;
    touchState.startX = t[0].clientX;
    touchState.startY = t[0].clientY;
    touchState.lastX = t[0].clientX;
    touchState.lastY = t[0].clientY;
    clearTimeout(touchState.longPressTimer);

    if (t.length === 2) {
      beginTwoFingerGesture(t[0], t[1]);
      return;
    }

    if (t.length === 1) {
      touchState.count = 1;
      touchState.pinchUsed = false;
      touchState.twoFingerMode = "";
      if (!trackpadMode) {
        const norm = clientPointToNorm(t[0].clientX, t[0].clientY);
        if (norm) {
          cursorNorm = norm;
          sendInput({ kind: "mouse_move", x: norm.x, y: norm.y });
          touchState.longPressTimer = setTimeout(() => {
            if (!touchState.moved && touchState.active && !touchState.pinchUsed) {
              sendInput({ kind: "mouse_down", button: "right", x: cursorNorm.x, y: cursorNorm.y });
              sendInput({ kind: "mouse_up", button: "right", x: cursorNorm.x, y: cursorNorm.y });
              touchState.moved = true;
            }
          }, 450);
        }
      }
    }
  }, { passive: false });

  canvas.addEventListener("touchmove", (e) => {
    e.preventDefault();
    if (!connected || !touchState.active) return;
    const t = e.touches;

    if (t.length === 2) {
      if (!touchState.twoFingerMode) {
        beginTwoFingerGesture(t[0], t[1]);
      }
      const dist = Math.max(1, Math.hypot(t[1].clientX - t[0].clientX, t[1].clientY - t[0].clientY));
      const mid = getTouchCanvasMidpoint(t[0], t[1]);
      const midYClient = (t[0].clientY + t[1].clientY) * 0.5;
      const distDelta = Math.abs(dist - touchState.pinchStartDist);
      const dyMid = midYClient - touchState.twoLastMidY;

      if (touchState.twoFingerMode === "pending") {
        if (distDelta >= 10 || zoomScale > 1.03) {
          touchState.twoFingerMode = "zoom";
        } else if (Math.abs(dyMid) >= 12) {
          touchState.twoFingerMode = "scroll";
        }
      }

      if (touchState.twoFingerMode === "zoom") {
        touchState.moved = true;
        touchState.pinchUsed = true;
        const ratio = dist / Math.max(1, touchState.pinchStartDist);
        let nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, touchState.pinchStartZoom * ratio));
        if (nextZoom <= 1.03) {
          nextZoom = 1.0;
          zoomScale = 1.0;
          panX = 0;
          panY = 0;
        } else {
          zoomScale = nextZoom;
          const newW = baseRect.w * zoomScale;
          const newH = baseRect.h * zoomScale;
          // Ancla exactamente el punto bajo los dos dedos al nuevo punto medio (zoom + pan simultáneo)
          const targetX = mid.x - touchState.pinchAnchorU * newW;
          const targetY = mid.y - touchState.pinchAnchorV * newH;
          panX = targetX - baseRect.x;
          panY = targetY - baseRect.y;
        }
        updateZoomUi();
        scheduleRenderCanvas();
      } else if (touchState.twoFingerMode === "scroll") {
        touchState.moved = true;
        touchState.pinchUsed = true;
        if (Math.abs(dyMid) > 2) {
          sendInput({ kind: "mouse_wheel", delta: Math.round(dyMid * 5), horizontal: false, x: cursorNorm.x, y: cursorNorm.y });
        }
      }
      touchState.twoLastMidY = midYClient;
      touchState.lastX = t[0].clientX;
      touchState.lastY = t[0].clientY;
      return;
    }

    // Tras un gesto con 2 dedos, ignora el dedo residual hasta que se suelten ambos
    if (touchState.pinchUsed) {
      touchState.lastX = t[0].clientX;
      touchState.lastY = t[0].clientY;
      return;
    }

    const dx = t[0].clientX - touchState.lastX;
    const dy = t[0].clientY - touchState.lastY;
    if (Math.hypot(t[0].clientX - touchState.startX, t[0].clientY - touchState.startY) > 7) {
      touchState.moved = true;
      clearTimeout(touchState.longPressTimer);
    }

    if (t.length === 1) {
      if (trackpadMode) {
        const rect = canvas.getBoundingClientRect();
        // Al hacer zoom reduce ligeramente la sensibilidad para apuntar con máxima precisión
        const sens = 1.45 / Math.sqrt(Math.max(1, zoomScale));
        if (forceRotate90) {
          cursorNorm.x = Math.max(0, Math.min(1, cursorNorm.x + (dy * sens) / Math.max(1, rect.height)));
          cursorNorm.y = Math.max(0, Math.min(1, cursorNorm.y - (dx * sens) / Math.max(1, rect.width)));
        } else {
          cursorNorm.x = Math.max(0, Math.min(1, cursorNorm.x + (dx * sens) / Math.max(1, rect.width)));
          cursorNorm.y = Math.max(0, Math.min(1, cursorNorm.y + (dy * sens) / Math.max(1, rect.height)));
        }
        ensureCursorVisibleWhenZoomed();
        sendInput({ kind: "mouse_move", x: cursorNorm.x, y: cursorNorm.y });
        scheduleRenderCanvas();
      } else {
        const norm = clientPointToNorm(t[0].clientX, t[0].clientY);
        if (norm) {
          if (!touchState.directDragging) {
            touchState.directDragging = true;
            sendInput({ kind: "mouse_down", button: "left", x: cursorNorm.x, y: cursorNorm.y });
          }
          cursorNorm = norm;
          sendInput({ kind: "mouse_move", x: norm.x, y: norm.y });
        }
      }
    }

    touchState.lastX = t[0].clientX;
    touchState.lastY = t[0].clientY;
  }, { passive: false });

  canvas.addEventListener("touchend", (e) => {
    e.preventDefault();
    clearTimeout(touchState.longPressTimer);
    if (!connected || !touchState.active) return;

    if (e.touches.length === 0) {
      if (touchState.directDragging) {
        sendInput({ kind: "mouse_up", button: "left", x: cursorNorm.x, y: cursorNorm.y });
        touchState.directDragging = false;
      } else if (!touchState.moved && !touchState.pinchUsed) {
        const btn = touchState.count >= 2 ? "right" : "left";
        sendInput({ kind: "mouse_down", button: btn, x: cursorNorm.x, y: cursorNorm.y });
        sendInput({ kind: "mouse_up", button: btn, x: cursorNorm.x, y: cursorNorm.y });
      }
      touchState.active = false;
      touchState.count = 0;
      touchState.pinchUsed = false;
      touchState.twoFingerMode = "";
    } else if (e.touches.length === 1) {
      touchState.lastX = e.touches[0].clientX;
      touchState.lastY = e.touches[0].clientY;
    }
  }, { passive: false });

  canvas.addEventListener("touchcancel", () => {
    clearTimeout(touchState.longPressTimer);
    if (touchState.directDragging) {
      sendInput({ kind: "mouse_up", button: "left", x: cursorNorm.x, y: cursorNorm.y });
      touchState.directDragging = false;
    }
    touchState.active = false;
    touchState.count = 0;
    touchState.pinchUsed = false;
    touchState.twoFingerMode = "";
  });

  // Soporte ratón si se abre también desde navegador de escritorio/iPad con ratón
  canvas.addEventListener("mousedown", (e) => {
    const norm = clientPointToNorm(e.clientX, e.clientY);
    if (!norm) return;
    cursorNorm = norm;
    const btn = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    sendInput({ kind: "mouse_down", button: btn, x: norm.x, y: norm.y });
  });
  canvas.addEventListener("mouseup", (e) => {
    const norm = clientPointToNorm(e.clientX, e.clientY);
    if (!norm) return;
    cursorNorm = norm;
    const btn = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    sendInput({ kind: "mouse_up", button: btn, x: norm.x, y: norm.y });
  });
  canvas.addEventListener("mousemove", (e) => {
    const norm = clientPointToNorm(e.clientX, e.clientY);
    if (!norm) return;
    cursorNorm = norm;
    sendInput({ kind: "mouse_move", x: norm.x, y: norm.y });
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  // =========================================================================
  // Teclado nativo de iPhone (soporta español: ñ, tildes, Backspace, Enter)
  // =========================================================================
  const kbInput = $("ios-kb-input");
  kbInput.addEventListener("input", () => {
    const val = kbInput.value;
    kbInput.value = "";
    if (!val || !connected) return;
    for (const ch of val) {
      sendInput({ kind: "key_down", keysym: ch, char: ch, keycode: 0, platform: "ios" });
      sendInput({ kind: "key_up", keysym: ch, char: "", keycode: 0, platform: "ios" });
    }
  });
  kbInput.addEventListener("keydown", (e) => {
    if (!connected) return;
    const specialMap = {
      Backspace: "BackSpace",
      Enter: "Return",
      Tab: "Tab",
      Escape: "Escape",
      ArrowLeft: "Left",
      ArrowRight: "Right",
      ArrowUp: "Up",
      ArrowDown: "Down",
      Delete: "Delete",
    };
    const ks = specialMap[e.key];
    if (ks) {
      e.preventDefault();
      sendInput({ kind: "key_down", keysym: ks, char: "", keycode: 0, platform: "ios" });
      sendInput({ kind: "key_up", keysym: ks, char: "", keycode: 0, platform: "ios" });
    }
  });

  // =========================================================================
  // Render de la Lista de PCs agrupados + Modal Editar / Renombrar / Grupo
  // =========================================================================
  let editingPeerId = null;

  function listUniqueGroups(allPeers) {
    const byLow = new Map();
    Object.keys(loadCustomGroups()).forEach((g) => {
      const gc = String(g || "").trim();
      if (gc && !byLow.has(gc.toLowerCase())) byLow.set(gc.toLowerCase(), gc);
    });
    allPeers.forEach((p) => {
      const g = String(p.group || "").trim();
      if (g) byLow.set(g.toLowerCase(), g);
    });
    return Array.from(byLow.values()).sort((a, b) => a.localeCompare(b, "es", { sensitivity: "base" }));
  }

  function refreshGroupFilterSelect(groups) {
    const sel = $("sel-group-filter");
    if (!sel) return;
    const prev = sel.value || "__all__";
    sel.innerHTML = "";
    const addOpt = (val, text) => {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      sel.appendChild(o);
    };
    addOpt("__all__", "Todos los grupos");
    groups.forEach((g) => addOpt(g, `📁 ${g}`));
    if (groups.length) addOpt("__ungrouped__", "📂 Sin grupo");
    const valid = Array.from(sel.options).some((o) => o.value === prev);
    sel.value = valid ? prev : "__all__";
  }

  function buildPeerCard(p, nowSec) {
    const div = document.createElement("div");
    div.className = "peer-item";
    const favStar = p.favorite ? "★ " : "";
    const pwdBadge = p.password ? "🔒 Clave" : "Pedir clave";
    const st = peerPresence[p.id] || "unknown";
    const isOnline = st === "online" || st === "busy";
    const ledClass = isOnline ? "led led-online" : (st === "offline" ? "led led-offline" : "led");
    const pillClass = isOnline ? "status-pill online" : (st === "offline" ? "status-pill offline" : "status-pill unknown");
    const uptimeTxt = (isOnline && peerOnlineSince[p.id] != null)
      ? ` • ⏱ ${formatDuration(nowSec - peerOnlineSince[p.id])}`
      : "";
    const pillText = st === "online"
      ? `En línea${uptimeTxt}`
      : (st === "busy" ? `En sesión${uptimeTxt}` : (st === "offline" ? "Desconectado" : "..."));
    div.innerHTML = `
      <div class="peer-top">
        <div style="min-width:0;">
          <div class="peer-name">
            <span class="${ledClass}"></span>
            <span style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(favStar + (p.alias || p.id))}</span>
            <span class="${pillClass}">${escapeHtml(pillText)}</span>
          </div>
          <div class="peer-meta">ID: ${escapeHtml(p.id)} • ${pwdBadge}${p.lastConnected ? " • " + escapeHtml(p.lastConnected) : ""}</div>
        </div>
        <button class="btn btn-accent btn-sm shrink" data-act="connect">Conectar</button>
      </div>
      <div class="peer-actions">
        <button class="btn btn-sm" data-act="group">📁 ${escapeHtml((p.group || "").trim() || "Agrupar")}</button>
        <button class="btn btn-sm" data-act="rename">🏷 Nombre</button>
        <button class="btn btn-sm" data-act="fav">${p.favorite ? "★ Fav" : "☆ Fav"}</button>
        <button class="btn btn-sm" data-act="edit">✏️ Editar</button>
        <button class="btn btn-danger btn-sm" data-act="delete">🗑</button>
      </div>
    `;

    div.querySelector('[data-act="connect"]').onclick = () => {
      let pwd = p.password;
      if (!pwd) {
        pwd = prompt(`Contraseña para ${p.alias || p.id}:`, DEFAULT_PASSWORD) || "";
        if (!pwd) return;
      }
      openSession({
        relayUrl: p.relayUrl || $("inp-relay").value.trim(),
        sessionId: p.id,
        pin: pwd,
        alias: p.alias,
        remember: true,
      });
    };

    div.querySelector('[data-act="group"]').onclick = () => {
      const next = prompt(
        `Grupo para '${p.alias || p.id}' (deja vacío para dejarlo sin grupo):`,
        (p.group || "").trim()
      );
      if (next !== null) {
        const peers = loadPeers();
        const item = peers.find((x) => x.id === p.id);
        if (item) {
          const nowMs = nextTs();
          const cleanG = next.trim();
          item.group = cleanG;
          item.group_updated_at = Math.max(Number(item.group_updated_at || 0) + 1, nowMs);
          item.updated_at = Math.max(Number(item.updated_at || 0), item.group_updated_at);
          if (cleanG) registerGroupName(cleanG, nowMs);
          savePeers(peers);
          renderPeerList();
          triggerCloudSync();
        }
      }
    };

    div.querySelector('[data-act="rename"]').onclick = () => {
      const next = prompt(`Nuevo nombre para ${p.id}:`, p.alias || p.id);
      if (next && next.trim()) {
        const peers = loadPeers();
        const item = peers.find((x) => x.id === p.id);
        if (item) {
          item.alias = next.trim();
          item.updated_at = nextTs();
          savePeers(peers);
          renderPeerList();
          triggerCloudSync();
        }
      }
    };

    div.querySelector('[data-act="fav"]').onclick = () => {
      const peers = loadPeers();
      const item = peers.find((x) => x.id === p.id);
      if (item) {
        item.favorite = !item.favorite;
        item.updated_at = nextTs();
        savePeers(peers);
        renderPeerList();
        triggerCloudSync();
      }
    };

    div.querySelector('[data-act="edit"]').onclick = () => openEditModal(p);

    div.querySelector('[data-act="delete"]').onclick = () => {
      if (confirm(`¿Eliminar '${p.alias || p.id}' de tu lista?`)) {
        const deleted = loadDeleted();
        deleted[p.key || makePeerKey(p.mode || "relay", p.id)] = nextTs();
        saveDeleted(deleted);
        savePeers(loadPeers().filter((x) => x.id !== p.id));
        renderPeerList();
        triggerCloudSync();
      }
    };

    return div;
  }

  function renderPeerList() {
    const allPeers = loadPeers();
    const allGroups = listUniqueGroups(allPeers);
    refreshGroupFilterSelect(allGroups);

    const selGroup = $("sel-group-filter") ? $("sel-group-filter").value : "__all__";
    const q = ($("inp-search").value || "").trim().toLowerCase();
    const total = allPeers.length;
    let list = allPeers.slice();

    if (selGroup === "__ungrouped__") {
      list = list.filter((p) => !String(p.group || "").trim());
    } else if (selGroup && selGroup !== "__all__") {
      const targetG = selGroup.toLowerCase();
      list = list.filter((p) => String(p.group || "").trim().toLowerCase() === targetG);
    }

    if (q) {
      list = list.filter((p) =>
        (p.alias || "").toLowerCase().includes(q) ||
        (p.hostname || "").toLowerCase().includes(q) ||
        (p.id || "").toLowerCase().includes(q) ||
        (p.group || "").toLowerCase().includes(q)
      );
    }

    list.sort((a, b) => {
      const favDiff = (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0);
      if (favDiff !== 0) return favDiff;
      return String(b.lastConnected || "").localeCompare(String(a.lastConnected || "")) ||
        String(a.alias || a.id).localeCompare(String(b.alias || b.id), "es", { sensitivity: "base" });
    });

    const onlineCount = list.filter((p) => {
      const s = peerPresence[p.id];
      return s === "online" || s === "busy";
    }).length;
    $("peer-count").textContent = `🟢 ${onlineCount} • ${list.length}/${total}`;
    const container = $("peer-list");
    container.innerHTML = "";

    const nowSec = Date.now() / 1000;

    // Si existen grupos y está seleccionado "Todos los grupos", muestra carpetas plegables igual que en Windows
    if (allGroups.length > 0 && selGroup === "__all__") {
      const grouped = new Map();
      const ungrouped = [];
      list.forEach((p) => {
        const g = String(p.group || "").trim();
        if (g) {
          if (!grouped.has(g)) grouped.set(g, []);
          grouped.get(g).push(p);
        } else {
          ungrouped.push(p);
        }
      });

      allGroups.forEach((g) => {
        if (!grouped.has(g) && (!q || g.toLowerCase().includes(q))) {
          grouped.set(g, []);
        }
      });

      const collapsedMap = loadCollapsedGroups();
      const orderedNames = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b, "es", { sensitivity: "base" }));

      if (!orderedNames.length && !ungrouped.length) {
        container.innerHTML = `<div class="empty-state">No hay equipos que coincidan. Conéctate arriba o pulsa Sincronizar.</div>`;
        return;
      }

      const appendGroupSection = (groupKey, icon, title, items, editable) => {
        const sec = document.createElement("div");
        sec.className = "group-section";

        const gOnline = items.filter((p) => {
          const s = peerPresence[p.id];
          return s === "online" || s === "busy";
        }).length;

        // Si el usuario está buscando texto, despliega automáticamente las coincidencias
        const isCollapsed = q ? false : !!collapsedMap[groupKey];

        const hdr = document.createElement("button");
        hdr.type = "button";
        hdr.className = "group-header";
        hdr.innerHTML = `
          <span class="group-header-left">
            <span class="group-arrow">${isCollapsed ? "▸" : "▾"}</span>
            <span class="group-title">${icon} ${escapeHtml(title)}</span>
          </span>
          <span class="group-header-right">
            ${editable ? `<span class="group-edit-btn" role="button" title="Renombrar o quitar grupo">✏️</span>` : ""}
            <span class="group-count${gOnline === 0 ? " none-online" : ""}">🟢 ${gOnline}/${items.length}</span>
          </span>
        `;

        if (editable) {
          const editBtn = hdr.querySelector(".group-edit-btn");
          if (editBtn) {
            editBtn.onclick = (ev) => {
              ev.stopPropagation();
              const next = prompt(
                `Renombrar grupo '${title}' (deja vacío para quitar el grupo y mover equipos a 'Sin grupo'):`,
                title
              );
              if (next !== null && next.trim() !== title) {
                renameGroup(title, next.trim());
              }
            };
          }
        }

        const body = document.createElement("div");
        body.className = "group-body" + (isCollapsed ? " collapsed" : "");
        if (items.length) {
          items.forEach((p) => body.appendChild(buildPeerCard(p, nowSec)));
        } else {
          const empty = document.createElement("div");
          empty.className = "empty-state";
          empty.style.padding = "10px";
          empty.textContent = "Grupo vacío (asigna equipos pulsando 📁 Agrupar)";
          body.appendChild(empty);
        }

        hdr.onclick = () => {
          const nowCollapsed = body.classList.toggle("collapsed");
          hdr.querySelector(".group-arrow").textContent = nowCollapsed ? "▸" : "▾";
          const cur = loadCollapsedGroups();
          if (nowCollapsed) cur[groupKey] = true;
          else delete cur[groupKey];
          saveCollapsedGroups(cur);
        };

        sec.appendChild(hdr);
        sec.appendChild(body);
        container.appendChild(sec);
      };

      orderedNames.forEach((gname) => appendGroupSection(gname, "📁", gname, grouped.get(gname), true));
      if (ungrouped.length) {
        appendGroupSection("__ungrouped__", "📂", "Sin grupo", ungrouped, false);
      }
      return;
    }

    if (!list.length) {
      container.innerHTML = `<div class="empty-state">No hay equipos que coincidan. Conéctate arriba o pulsa Sincronizar.</div>`;
      return;
    }

    list.forEach((p) => container.appendChild(buildPeerCard(p, nowSec)));
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function openEditModal(peer) {
    editingPeerId = peer.id;
    $("modal-title").textContent = `Editar equipo — ${peer.id}`;
    $("m-alias").value = peer.alias || "";
    if ($("m-group")) {
      $("m-group").value = peer.group || "";
      const dl = $("m-group-list");
      if (dl) {
        dl.innerHTML = "";
        listUniqueGroups(loadPeers()).forEach((g) => {
          const opt = document.createElement("option");
          opt.value = g;
          dl.appendChild(opt);
        });
      }
    }
    $("m-relay").value = peer.relayUrl || defaultRelayUrl();
    $("m-pwd").value = "";
    $("modal-backdrop").classList.remove("hidden");
  }

  // =========================================================================
  // Eventos de UI e inicialización
  // =========================================================================
  $("inp-relay").value = defaultRelayUrl();
  renderPeerList();

  $("btn-toggle-pwd").onclick = () => {
    const inp = $("inp-pwd");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    $("btn-toggle-pwd").textContent = show ? "Ocultar" : "Ver";
  };

  $("btn-connect").onclick = () => {
    openSession({
      relayUrl: $("inp-relay").value.trim(),
      sessionId: $("inp-id").value.trim(),
      pin: $("inp-pwd").value.trim(),
      alias: $("inp-alias").value.trim(),
      remember: $("chk-remember").checked,
    });
  };

  $("inp-search").addEventListener("input", renderPeerList);
  if ($("sel-group-filter")) $("sel-group-filter").addEventListener("change", renderPeerList);
  $("btn-disconnect").onclick = closeViewer;
  if ($("btn-zoom-reset")) $("btn-zoom-reset").onclick = resetZoom;
  if ($("floating-zoom-btn")) $("floating-zoom-btn").onclick = resetZoom;

  $("btn-fit").onclick = () => {
    fillHorizontalFull = !fillHorizontalFull;
    $("btn-fit").textContent = fillHorizontalFull ? "↔ Full" : "↔ Prop.";
    $("btn-fit").classList.toggle("btn-accent", fillHorizontalFull);
    renderCanvas();
  };

  $("btn-fullscreen").onclick = () => {
    setImmersive(!immersiveMode);
    if (immersiveMode) requestNativeFullscreenIfSupported();
    else exitNativeFullscreenIfActive();
  };

  $("floating-controls-btn").onclick = () => {
    setImmersive(false);
    exitNativeFullscreenIfActive();
  };

  $("btn-rotate").onclick = () => {
    forceRotate90 = !forceRotate90;
    $("btn-rotate").classList.toggle("btn-accent", forceRotate90);
    if (forceRotate90) {
      // Al girar a horizontal forzado, pasa a pantalla completa inmersiva automáticamente
      setImmersive(true);
    } else {
      resizeCanvas();
    }
  };

  function handleViewportChange() {
    if ($("viewer-view").classList.contains("hidden")) return;
    window.scrollTo(0, 0);
    const isLandscape = window.innerWidth > window.innerHeight;
    if (isLandscape && forceRotate90) {
      // Si el usuario giró físicamente el iPhone a horizontal, desactiva la rotación manual
      forceRotate90 = false;
      $("btn-rotate").classList.remove("btn-accent");
    }
    // Al girar el iPhone a horizontal, entra automáticamente en pantalla completa sin barras
    if (isLandscape && !immersiveMode) {
      setImmersive(true);
    }
    setTimeout(resizeCanvas, 50);
    setTimeout(resizeCanvas, 200);
    setTimeout(resizeCanvas, 450);
  }

  window.addEventListener("resize", handleViewportChange);
  window.addEventListener("orientationchange", handleViewportChange);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", handleViewportChange);
  }

  $("v-monitor").onchange = (e) => {
    queueEncryptedSend(packJson(MSG_SETTINGS, { monitor: parseInt(e.target.value, 10) }));
  };
  $("v-quality").onchange = (e) => {
    const p = QUALITY_PRESETS[e.target.value];
    if (p) queueEncryptedSend(packJson(MSG_SETTINGS, p));
  };

  $("dock-mode").onclick = () => {
    trackpadMode = !trackpadMode;
    $("dock-mode-lbl").textContent = trackpadMode ? "Trackpad" : "Toque";
    $("dock-mode").classList.toggle("active", trackpadMode);
    renderCanvas();
  };

  $("dock-rclick").onclick = () => {
    sendInput({ kind: "mouse_down", button: "right", x: cursorNorm.x, y: cursorNorm.y });
    sendInput({ kind: "mouse_up", button: "right", x: cursorNorm.x, y: cursorNorm.y });
  };

  $("dock-kb").onclick = () => {
    kbInput.focus();
  };

  $("dock-shortcuts").onclick = () => {
    const bar = $("shortcuts-bar");
    bar.classList.toggle("hidden");
    $("dock-shortcuts").classList.toggle("active", !bar.classList.contains("hidden"));
    resizeCanvas();
  };

  $("dock-file").onclick = () => {
    $("file-picker").value = "";
    $("file-picker").click();
  };

  $("file-picker").onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    for (const f of files) {
      await sendFileToRemote(f);
    }
  };

  $("shortcuts-bar").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn || !connected) return;
    if (btn.dataset.combo) {
      sendInput({ kind: "special_combo", combo: btn.dataset.combo });
    } else if (btn.dataset.key) {
      sendInput({ kind: "key_down", keysym: btn.dataset.key, char: "", keycode: 0, platform: "ios" });
      sendInput({ kind: "key_up", keysym: btn.dataset.key, char: "", keycode: 0, platform: "ios" });
    } else if (btn.dataset.ctrl) {
      const k = btn.dataset.ctrl;
      sendInput({ kind: "key_down", keysym: "Control_L", char: "", keycode: 0, platform: "ios" });
      sendInput({ kind: "key_down", keysym: k, char: "", keycode: 0, platform: "ios" });
      sendInput({ kind: "key_up", keysym: k, char: "", keycode: 0, platform: "ios" });
      sendInput({ kind: "key_up", keysym: "Control_L", char: "", keycode: 0, platform: "ios" });
    } else if (btn.dataset.scroll) {
      sendInput({ kind: "mouse_wheel", delta: parseInt(btn.dataset.scroll, 10), horizontal: false, x: cursorNorm.x, y: cursorNorm.y });
    }
  });

  $("m-cancel").onclick = () => $("modal-backdrop").classList.add("hidden");
  $("m-save").onclick = () => {
    const peers = loadPeers();
    const item = peers.find((x) => x.id === editingPeerId);
    if (item) {
      const nowMs = nextTs();
      item.alias = $("m-alias").value.trim() || item.id;
      if ($("m-group")) {
        const nextGroup = $("m-group").value.trim();
        if (nextGroup !== String(item.group || "").trim()) {
          item.group = nextGroup;
          item.group_updated_at = Math.max(Number(item.group_updated_at || 0) + 1, nowMs);
          if (nextGroup) registerGroupName(nextGroup, nowMs);
        }
      }
      item.relayUrl = $("m-relay").value.trim() || defaultRelayUrl();
      const newPwd = $("m-pwd").value.trim();
      if (newPwd) item.password = newPwd;
      item.updated_at = Math.max(Number(item.updated_at || 0), nowMs, Number(item.group_updated_at || 0));
      savePeers(peers);
      renderPeerList();
      triggerCloudSync();
    }
    $("modal-backdrop").classList.add("hidden");
  };

  if ($("btn-new-group")) {
    $("btn-new-group").onclick = () => {
      const name = prompt("Nombre del nuevo grupo (se sincronizará en todos los Maestros y iPhone):");
      if (name && name.trim()) {
        createGroup(name.trim());
      }
    };
  }

  $("btn-sync").onclick = () => { triggerCloudSync(); refreshPresence(); };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !connected) {
      triggerCloudSync();
      refreshPresence();
    }
  });
  window.addEventListener("focus", () => {
    if (!connected) triggerCloudSync();
  });
  window.addEventListener("pageshow", () => {
    if (!connected) {
      triggerCloudSync();
      refreshPresence();
    }
  });
  setTimeout(triggerCloudSync, 400);
  setTimeout(refreshPresence, 900);
  setInterval(() => {
    if (!connected) refreshPresence();
  }, 8000);
  setInterval(() => {
    if (!connected) triggerCloudSync();
  }, 10000);

  // Banner de instalación PWA solo en iOS Safari cuando aún no está instalada
  const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isStandalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
  if (isIos && !isStandalone && !localStorage.getItem("ao_hide_ios_tip")) {
    $("ios-install-tip").classList.remove("hidden");
  }
  $("btn-dismiss-tip").onclick = () => {
    localStorage.setItem("ao_hide_ios_tip", "1");
    $("ios-install-tip").classList.add("hidden");
  };

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
})();
