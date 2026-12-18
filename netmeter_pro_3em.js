/**
 * ============================================================================
 * NetMeter Pro 3EM - Phase-Netted Energy Meter & Smart Home Bridge
 * ============================================================================
 * Version: 2.1.0
 *
 * HISTORY:
 * - v2.1.0 (2026-12-18):
 *   * Added monthly phase-netted counters (monthlyImport / monthlyExport)
 *     resetting automatically on the 1st of each month (YYYY-MM), with full
 *     3-tier persistence, NTP-deferred validation, Home Assistant MQTT
 *     Auto-Discovery (6 sensors), and optional Virtual Components (204..205).
 *   * Added setMeterValues(valuesObj) console/RPC helper and
 *     HTTPServer.registerEndpoint ("netmeter", or "netmeter_dev" in
 *     sandboxMode) supporting GET status queries, GET query-parameter updates,
 *     and POST JSON calibration in kWh (compatible with Home Assistant
 *     rest_command), with optional token protection.
 *   * Added startup fallback timer when MQTT is enabled but broker is offline
 *     or KVS callbacks stall, preventing indefinite startup block.
 *   * Deferred daily and monthly date validation until NTP time (>= 2024) is
 *     valid, preventing stale counters from carrying over after power outage.
 *   * Added change-only periodic Script.storage backup (ramSyncMinutes: 5) and
 *     independent lastWidgetWh tracking for Virtual Components.
 * - v2.0.0:
 *   * Initial release with integer Wh + remainder Ws accumulation, 3-tier
 *     persistence, Home Assistant MQTT Auto-Discovery, and Virtual Components.
 *
 * DESCRIPTION:
 * Calculates phase-netted (saldierende) energy counters for grid import
 * (Netzbezug) and grid export (Einspeisung) directly on the Shelly Pro 3EM.
 * Provides lifetime counters (since first start / last manual reset),
 * monthly counters (resetting on the 1st of each month), and daily counters
 * (resetting at midnight).
 *
 * FEATURES:
 * - Integer Wh + remainder Ws accumulation (prevents floating-point drift).
 * - 3-tier persistence (Script.storage, KVS, and date/month-stamped retained MQTT)
 *   to survive reboots, OTA updates, and power outages cleanly.
 * - Automatic Home Assistant MQTT Discovery (6 energy sensors).
 * - Optional native Shelly App integration via Virtual Components (FW 1.4+).
 * - Flash wear protection (writes only on change at configurable intervals).
 * - Built-in HTTP endpoint (/script/<id>/netmeter) for browser/curl/HA calibration.
 *
 * SETUP INSTRUCTIONS:
 * 1. MQTT & Home Assistant:
 *    - Enable MQTT in the Shelly Web UI (Settings -> MQTT) and connect to your broker.
 *    - In Home Assistant, the device will appear automatically under MQTT with
 *      6 energy sensors:
 *        * Saldierend Import (kWh)       -> Lifetime total -> HA Energy Dashboard (Grid consumption)
 *        * Saldierend Export (kWh)       -> Lifetime total -> HA Energy Dashboard (Return to grid)
 *        * Monatlicher Netzbezug (kWh)   -> Monthly import (resets on 1st of month at 00:00)
 *        * Monatliche Einspeisung (kWh)  -> Monthly export (resets on 1st of month at 00:00)
 *        * Täglicher Netzbezug (kWh)     -> Daily import (resets daily at 00:00)
 *        * Tägliche Einspeisung (kWh)    -> Daily export (resets daily at 00:00)
 *
 * 2. Shelly App (Virtual Components - Optional):
 *    - Requires Shelly Firmware 1.4.0 or newer.
 *    - In the Shelly Web UI, go to "Components" -> "Virtual Components" and create
 *      up to 6 "Number" components (Unit: kWh, View: Label):
 *        * number:200 -> Saldierend Import
 *        * number:201 -> Saldierend Export
 *        * number:202 -> Täglicher Netzbezug
 *        * number:203 -> Tägliche Einspeisung
 *        * number:204 -> Monatlicher Netzbezug
 *        * number:205 -> Monatliche Einspeisung
 *    - Set `enableAppWidgets: true` in SETTINGS below. (Missing IDs are
 *      safely ignored if you only want to create some of them).
 *
 * 3. Diagnostics & Manual Calibration (Console or HTTP / HA rest_command):
 *    - Console: `inspectSystemStatus()` or `setMeterValues({ totalImport: 1234.567 })`
 *    - HTTP GET status: `http://<shelly-ip>/script/<id>/netmeter`
 *    - HTTP GET set:    `http://<shelly-ip>/script/<id>/netmeter?totalImport=1234.567`
 *    - HTTP POST JSON:  `{"totalImport": 1234.567, "monthlyImport": 142.3}`
 *
 * DISCLAIMER:
 * Use this script entirely at your own risk! No liability is assumed for any
 * direct, indirect, or consequential damages, hardware issues, or data loss.
 * ============================================================================
 */

const SETTINGS = {
    sandboxMode: false,            // true = run alongside production script (own topics/keys)
    loopCycleMs: 500,              // Measurement sampling cycle in ms
    maxCycleDeltaMs: 5000,         // Max integration time window per cycle in ms
    useFlashBackup: true,          // Persist counter states in flash memory (KVS, Script.storage)
    ramSyncMinutes: 5,             // Script.storage backup interval in minutes (only on change)
    flashSyncMinutes: 60,          // KVS backup interval in minutes (only changed values are written)
    publishThrottleMs: 5000,       // Minimum time between two MQTT/Virtual updates in ms
    mqttSyncTimeoutMs: 5000,       // Max wait time for retained MQTT/KVS values at startup in ms
    haDiscoveryPrefix: "homeassistant",
    enableHttpEndpoint: true,      // Register /script/<id>/netmeter HTTP endpoint
    httpEndpointName: "netmeter",  // Suffix "_dev" is appended automatically in sandboxMode
    httpApiToken: "",              // Optional shared token for HTTP writes ("" = disabled)
    enableAppWidgets: true,        // Update Shelly Virtual Components (number:200..205) for Shelly App
    appWidgetMap: {
        gridImportTotal: "number:200",
        gridExportTotal: "number:201",
        gridImportDaily: "number:202",
        gridExportDaily: "number:203",
        gridImportMonthly: "number:204",
        gridExportMonthly: "number:205"
    }
};

const APP_META = {
    title: "NetMeter Pro 3EM",
    release: "2.1.0",
    powerCeilingW: 500000
};

const METER_KEYS = [
    "totalImport",
    "totalExport",
    "monthlyImport",
    "monthlyExport",
    "dailyImport",
    "dailyExport"
];

// Encapsulated runtime state
const STATE = {
    deviceId: null,
    deviceName: "Shelly Pro 3EM",
    tag: SETTINGS.sandboxMode ? "_dev" : "",
    activeDate: "",
    activeMonth: "",
    isInitialized: false,
    lastLoopTs: null,
    lastTxTs: 0,

    // Meter instances (stored in whole Wh + remainder Ws)
    meters: {
        totalImport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 },
        totalExport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 },
        monthlyImport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 },
        monthlyExport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 },
        dailyImport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 },
        dailyExport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1, lastWidgetWh: -1 }
    },

    // Synchronization and storage state
    sync: {
        kvsPendingCalls: 0,
        kvsReady: false,
        kvsReadOnly: false,
        mqttStarted: false,
        mqttReady: false,
        mqttTimer: null,
        startupGuardTimer: null,
        receivedFlags: { ti: false, te: false, mi: false, me: false, di: false, de: false },
        pendingDaily: [],
        pendingMonthly: [],
        lastRamSnapshot: { totals: null, monthly: null, daily: null },
        lastSavedSnapshot: { totalImport: null, totalExport: null, monthlyBundle: null, dailyBundle: null }
    },

    // Topics & storage keys (populated at bootstrap)
    endpoints: {},
    storageKeys: {}
};

const TELEMETRY = {
    cycles: 0,
    totalDeltaMs: 0,
    peakDeltaMs: 0,
    clampedCycles: 0,
    rejectedSamples: 0,
    midnightResets: 0,
    monthlyResets: 0,
    kvsWriteCount: 0,
    ramStorageWriteCount: 0
};

// ============================================================================
// Helper Functions & Math
// ============================================================================

function getMonotonicMs() {
    return (typeof Shelly.getUptimeMs === "function") ? Shelly.getUptimeMs() : Date.now();
}

function getIsoDateString() {
    let dt = new Date();
    if (dt.getFullYear() < 2024) return "";
    let m = dt.getMonth() + 1;
    let d = dt.getDate();
    return dt.getFullYear() + "-" + (m < 10 ? "0" + m : m) + "-" + (d < 10 ? "0" + d : d);
}

function getIsoMonthString(dateStr) {
    if (typeof dateStr === "string" && dateStr.length >= 7) {
        return dateStr.slice(0, 7);
    }
    let dt = new Date();
    if (dt.getFullYear() < 2024) return "";
    let m = dt.getMonth() + 1;
    return dt.getFullYear() + "-" + (m < 10 ? "0" + m : m);
}

function formatKwh(wh) {
    return (wh / 1000).toFixed(3);
}

function parseKwhToWh(val) {
    if (val === "" || val === null || val === undefined || typeof val === "boolean") return null;
    let num = Number(val);
    if (typeof num !== "number" || num !== num || num < 0) return null;
    return Math.round(num * 1000);
}

function sanitizeWh(val) {
    if (typeof val !== "number" || val !== val || val < 0) return null;
    return Math.round(val);
}

function getMeterTotalWh(meter) {
    return meter.baseWh + meter.deltaWh;
}

function applyHighestBase(meter, candidateWh) {
    if (candidateWh !== null && candidateWh > meter.baseWh) {
        meter.baseWh = candidateWh;
    }
}

function ingestDailyCandidate(dateStr, impWh, expWh) {
    if (typeof dateStr !== "string" || !dateStr) return;
    if (STATE.activeDate) {
        if (dateStr === STATE.activeDate) {
            applyHighestBase(STATE.meters.dailyImport, impWh);
            applyHighestBase(STATE.meters.dailyExport, expWh);
        }
    } else {
        STATE.sync.pendingDaily.push({ date: dateStr, imp: impWh, exp: expWh });
    }
}

function reconcilePendingDaily(todayStr) {
    let list = STATE.sync.pendingDaily;
    if (!list.length) return;
    for (let i = 0; i < list.length; i++) {
        let entry = list[i];
        if (entry.date === todayStr) {
            applyHighestBase(STATE.meters.dailyImport, entry.imp);
            applyHighestBase(STATE.meters.dailyExport, entry.exp);
        }
    }
    STATE.sync.pendingDaily = [];
}

function ingestMonthlyCandidate(monthStr, impWh, expWh) {
    if (typeof monthStr !== "string" || !monthStr) return;
    if (STATE.activeMonth) {
        if (monthStr === STATE.activeMonth) {
            applyHighestBase(STATE.meters.monthlyImport, impWh);
            applyHighestBase(STATE.meters.monthlyExport, expWh);
        }
    } else {
        STATE.sync.pendingMonthly.push({ month: monthStr, imp: impWh, exp: expWh });
    }
}

function reconcilePendingMonthly(monthStr) {
    let list = STATE.sync.pendingMonthly;
    if (!list.length) return;
    for (let i = 0; i < list.length; i++) {
        let entry = list[i];
        if (entry.month === monthStr) {
            applyHighestBase(STATE.meters.monthlyImport, entry.imp);
            applyHighestBase(STATE.meters.monthlyExport, entry.exp);
        }
    }
    STATE.sync.pendingMonthly = [];
}

function accumulateEnergy(meter, wattSeconds) {
    meter.remWs += wattSeconds;
    if (meter.remWs >= 3600) {
        let wholeWh = Math.floor(meter.remWs / 3600);
        meter.deltaWh += wholeWh;
        meter.remWs -= wholeWh * 3600;
    }
}

function resetMeter(meter) {
    meter.baseWh = 0;
    meter.deltaWh = 0;
    meter.remWs = 0.0;
}

// Diagnostics interface for RPC / console
function inspectSystemStatus() {
    return JSON.stringify({
        app: APP_META,
        sandbox: SETTINGS.sandboxMode,
        ready: STATE.isInitialized,
        date: STATE.activeDate,
        month: STATE.activeMonth,
        readingsKwh: {
            totalImport: formatKwh(getMeterTotalWh(STATE.meters.totalImport)),
            totalExport: formatKwh(getMeterTotalWh(STATE.meters.totalExport)),
            monthlyImport: formatKwh(getMeterTotalWh(STATE.meters.monthlyImport)),
            monthlyExport: formatKwh(getMeterTotalWh(STATE.meters.monthlyExport)),
            dailyImport: formatKwh(getMeterTotalWh(STATE.meters.dailyImport)),
            dailyExport: formatKwh(getMeterTotalWh(STATE.meters.dailyExport))
        },
        telemetry: TELEMETRY,
        kvsReadOnly: STATE.sync.kvsReadOnly
    });
}

// Manual calibration interface for console / RPC / HTTP (values in kWh)
function setMeterValues(valuesObj) {
    if (!valuesObj || typeof valuesObj !== "object") {
        return JSON.stringify({ ok: false, error: "Expected object with meter keys in kWh." });
    }

    let pendingWh = {};
    let updated = [];

    for (let i = 0; i < METER_KEYS.length; i++) {
        let key = METER_KEYS[i];
        if (valuesObj[key] !== undefined && valuesObj[key] !== null) {
            let targetWh = parseKwhToWh(valuesObj[key]);
            if (targetWh === null) {
                return JSON.stringify({ ok: false, error: "Invalid kWh value for " + key });
            }
            pendingWh[key] = targetWh;
            updated.push(key);
        }
    }

    if (!updated.length) {
        return JSON.stringify({ ok: false, error: "No valid meter keys supplied." });
    }

    for (let j = 0; j < updated.length; j++) {
        let meterKey = updated[j];
        let meter = STATE.meters[meterKey];
        meter.baseWh = pendingWh[meterKey];
        meter.deltaWh = 0;
        meter.remWs = 0.0;
        meter.lastPublishedWh = -1;
        meter.lastWidgetWh = -1;
    }

    let todayStr = getIsoDateString();
    if (todayStr && !STATE.activeDate) {
        STATE.activeDate = todayStr;
        STATE.activeMonth = getIsoMonthString(todayStr);
    }

    STATE.sync.lastRamSnapshot = { totals: null, monthly: null, daily: null };
    STATE.sync.lastSavedSnapshot = { totalImport: null, totalExport: null, monthlyBundle: null, dailyBundle: null };

    persistToRamStorage();
    persistToKvs("manual_override");
    broadcastReadings(true);

    print("[" + APP_META.title + "] Manual meter update applied: " + updated.join(", "));
    return JSON.stringify({ ok: true, updated: updated, status: JSON.parse(inspectSystemStatus()) });
}

// ============================================================================
// HTTP Endpoint (/script/<id>/netmeter)
// ============================================================================

function parseQueryString(qs) {
    let params = {};
    if (typeof qs !== "string" || !qs.length) return params;
    let pairs = qs.split("&");
    for (let i = 0; i < pairs.length; i++) {
        let pair = pairs[i];
        if (!pair) continue;
        let eqIdx = pair.indexOf("=");
        let rawKey = (eqIdx >= 0) ? pair.slice(0, eqIdx) : pair;
        let rawVal = (eqIdx >= 0) ? pair.slice(eqIdx + 1) : "";
        let key = rawKey.replace(/\+/g, " ");
        let val = rawVal.replace(/\+/g, " ");
        if (typeof decodeURIComponent === "function") {
            try { key = decodeURIComponent(key); } catch (err) {}
            try { val = decodeURIComponent(val); } catch (err) {}
        }
        params[key] = val;
    }
    return params;
}

function getHeaderValue(headers, targetLower) {
    if (!headers) return "";
    if (Array.isArray(headers)) {
        for (let i = 0; i < headers.length; i++) {
            let entry = headers[i];
            if (Array.isArray(entry) && typeof entry[0] === "string" && entry[0].toLowerCase() === targetLower) {
                return String(entry[1]);
            }
        }
    } else if (typeof headers === "object") {
        for (let k in headers) {
            if (k.toLowerCase() === targetLower) {
                return String(headers[k]);
            }
        }
    }
    return "";
}

function sendJsonResponse(response, statusCode, jsonText) {
    response.code = statusCode;
    response.headers = [["Content-Type", "application/json"]];
    response.body = jsonText;
    response.send();
}

function handleHttpRequest(request, response) {
    let method = (request && request.method) ? request.method.toUpperCase() : "GET";
    if (method !== "GET" && method !== "POST") {
        sendJsonResponse(response, 405, JSON.stringify({ ok: false, error: "Only GET and POST allowed." }));
        return;
    }

    let queryParams = parseQueryString(request ? request.query : "");
    let payload = null;

    if (method === "POST") {
        let bodyText = (request && typeof request.body === "string") ? request.body.trim() : "";
        if (!bodyText) {
            sendJsonResponse(response, 400, JSON.stringify({ ok: false, error: "Empty JSON body." }));
            return;
        }
        try {
            payload = JSON.parse(bodyText);
        } catch (err) {
            sendJsonResponse(response, 400, JSON.stringify({ ok: false, error: "Invalid JSON body." }));
            return;
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            sendJsonResponse(response, 400, JSON.stringify({ ok: false, error: "Expected JSON object." }));
            return;
        }
    } else {
        let hasMeterParam = false;
        for (let i = 0; i < METER_KEYS.length; i++) {
            if (queryParams[METER_KEYS[i]] !== undefined) {
                hasMeterParam = true;
                break;
            }
        }
        if (!hasMeterParam) {
            sendJsonResponse(response, 200, inspectSystemStatus());
            return;
        }
        payload = queryParams;
    }

    if (SETTINGS.httpApiToken) {
        let suppliedToken = (payload.token !== undefined)
            ? String(payload.token)
            : ((queryParams.token !== undefined)
                ? String(queryParams.token)
                : getHeaderValue(request ? request.headers : null, "x-api-key"));
        if (suppliedToken !== SETTINGS.httpApiToken) {
            sendJsonResponse(response, 401, JSON.stringify({ ok: false, error: "Invalid or missing token." }));
            return;
        }
    }

    let resultJson = setMeterValues(payload);
    let parsedRes = JSON.parse(resultJson);
    sendJsonResponse(response, parsedRes.ok ? 200 : 400, resultJson);
}

// ============================================================================
// Persistence (Script.storage & KVS)
// ============================================================================

function isScriptStorageAvailable() {
    return SETTINGS.useFlashBackup && typeof Script !== "undefined" && !!Script.storage;
}

function persistToRamStorage() {
    if (!isScriptStorageAvailable()) return false;
    try {
        let wrote = false;
        let totalsJson = JSON.stringify([
            getMeterTotalWh(STATE.meters.totalImport),
            getMeterTotalWh(STATE.meters.totalExport)
        ]);
        if (totalsJson !== STATE.sync.lastRamSnapshot.totals) {
            Script.storage.setItem(STATE.storageKeys.ramTotal, totalsJson);
            STATE.sync.lastRamSnapshot.totals = totalsJson;
            wrote = true;
        }

        if (STATE.activeMonth) {
            let monthlyJson = JSON.stringify({
                month: STATE.activeMonth,
                imp: getMeterTotalWh(STATE.meters.monthlyImport),
                exp: getMeterTotalWh(STATE.meters.monthlyExport)
            });
            if (monthlyJson !== STATE.sync.lastRamSnapshot.monthly) {
                Script.storage.setItem(STATE.storageKeys.ramMonthly, monthlyJson);
                STATE.sync.lastRamSnapshot.monthly = monthlyJson;
                wrote = true;
            }
        }

        if (STATE.activeDate) {
            let dailyJson = JSON.stringify({
                date: STATE.activeDate,
                imp: getMeterTotalWh(STATE.meters.dailyImport),
                exp: getMeterTotalWh(STATE.meters.dailyExport)
            });
            if (dailyJson !== STATE.sync.lastRamSnapshot.daily) {
                Script.storage.setItem(STATE.storageKeys.ramDaily, dailyJson);
                STATE.sync.lastRamSnapshot.daily = dailyJson;
                wrote = true;
            }
        }
        if (wrote) TELEMETRY.ramStorageWriteCount++;
        return true;
    } catch (err) {
        print("[" + APP_META.title + "] Error writing to Script.storage.");
        return false;
    }
}

function restoreFromRamStorage() {
    if (!isScriptStorageAvailable()) return;
    try {
        let rawTotal = Script.storage.getItem(STATE.storageKeys.ramTotal);
        if (rawTotal) {
            let parsed = JSON.parse(rawTotal);
            applyHighestBase(STATE.meters.totalImport, sanitizeWh(parsed[0]));
            applyHighestBase(STATE.meters.totalExport, sanitizeWh(parsed[1]));
            STATE.sync.lastRamSnapshot.totals = rawTotal;
        }
    } catch (err) {
        print("[" + APP_META.title + "] Warning: Invalid total data in Script.storage.");
    }

    try {
        let rawMonthly = Script.storage.getItem(STATE.storageKeys.ramMonthly);
        if (rawMonthly) {
            let parsed = JSON.parse(rawMonthly);
            if (parsed && typeof parsed.month === "string") {
                ingestMonthlyCandidate(parsed.month, sanitizeWh(parsed.imp), sanitizeWh(parsed.exp));
                STATE.sync.lastRamSnapshot.monthly = rawMonthly;
            }
        }
    } catch (err) {
        print("[" + APP_META.title + "] Warning: Invalid monthly data in Script.storage.");
    }

    try {
        let rawDaily = Script.storage.getItem(STATE.storageKeys.ramDaily);
        if (rawDaily) {
            let parsed = JSON.parse(rawDaily);
            if (parsed && typeof parsed.date === "string") {
                ingestDailyCandidate(parsed.date, sanitizeWh(parsed.imp), sanitizeWh(parsed.exp));
                STATE.sync.lastRamSnapshot.daily = rawDaily;
            }
        }
    } catch (err) {
        print("[" + APP_META.title + "] Warning: Invalid daily data in Script.storage.");
    }
}

function handleKvsWriteCallback(res, errCode, errMsg, kvsKey) {
    if (errCode === 0) return;
    print("[" + APP_META.title + "] KVS write error for " + kvsKey + " (" + errCode + "): " + errMsg);
    if (kvsKey === STATE.storageKeys.kvsImport) STATE.sync.lastSavedSnapshot.totalImport = null;
    if (kvsKey === STATE.storageKeys.kvsExport) STATE.sync.lastSavedSnapshot.totalExport = null;
    if (kvsKey === STATE.storageKeys.kvsMonthly) STATE.sync.lastSavedSnapshot.monthlyBundle = null;
    if (kvsKey === STATE.storageKeys.kvsDaily) STATE.sync.lastSavedSnapshot.dailyBundle = null;
}

function persistToKvs(triggerSource) {
    if (!SETTINGS.useFlashBackup || !STATE.sync.kvsReady || STATE.sync.kvsReadOnly) return;

    let impStr = formatKwh(getMeterTotalWh(STATE.meters.totalImport));
    let expStr = formatKwh(getMeterTotalWh(STATE.meters.totalExport));
    let monthlyJson = JSON.stringify({
        month: STATE.activeMonth,
        imp: getMeterTotalWh(STATE.meters.monthlyImport),
        exp: getMeterTotalWh(STATE.meters.monthlyExport)
    });
    let dailyJson = JSON.stringify({
        date: STATE.activeDate,
        imp: getMeterTotalWh(STATE.meters.dailyImport),
        exp: getMeterTotalWh(STATE.meters.dailyExport)
    });

    let writeOps = 0;

    if (impStr !== STATE.sync.lastSavedSnapshot.totalImport) {
        STATE.sync.lastSavedSnapshot.totalImport = impStr;
        Shelly.call("KVS.Set", { key: STATE.storageKeys.kvsImport, value: impStr }, handleKvsWriteCallback, STATE.storageKeys.kvsImport);
        writeOps++;
    }

    if (expStr !== STATE.sync.lastSavedSnapshot.totalExport) {
        STATE.sync.lastSavedSnapshot.totalExport = expStr;
        Shelly.call("KVS.Set", { key: STATE.storageKeys.kvsExport, value: expStr }, handleKvsWriteCallback, STATE.storageKeys.kvsExport);
        writeOps++;
    }

    if (STATE.activeMonth && monthlyJson !== STATE.sync.lastSavedSnapshot.monthlyBundle) {
        STATE.sync.lastSavedSnapshot.monthlyBundle = monthlyJson;
        Shelly.call("KVS.Set", { key: STATE.storageKeys.kvsMonthly, value: monthlyJson }, handleKvsWriteCallback, STATE.storageKeys.kvsMonthly);
        writeOps++;
    }

    if (STATE.activeDate && dailyJson !== STATE.sync.lastSavedSnapshot.dailyBundle) {
        STATE.sync.lastSavedSnapshot.dailyBundle = dailyJson;
        Shelly.call("KVS.Set", { key: STATE.storageKeys.kvsDaily, value: dailyJson }, handleKvsWriteCallback, STATE.storageKeys.kvsDaily);
        writeOps++;
    }

    if (writeOps > 0) {
        TELEMETRY.kvsWriteCount += writeOps;
        print("[" + APP_META.title + "] KVS backup (" + triggerSource + "): " + impStr + " / " + expStr + " kWh");
    }
}

function handleKvsReadCallback(res, errCode, errMsg, kvsKey) {
    if (errCode !== 0 && errCode !== -105) {
        STATE.sync.kvsReadOnly = true;
        print("[" + APP_META.title + "] KVS read error (" + errCode + "): Read-only protection enabled.");
    } else if (errCode === 0 && res && res.value !== undefined && res.value !== null) {
        if (kvsKey === STATE.storageKeys.kvsDaily) {
            try {
                let parsed = JSON.parse(res.value);
                if (parsed && typeof parsed.date === "string") {
                    ingestDailyCandidate(parsed.date, sanitizeWh(parsed.imp), sanitizeWh(parsed.exp));
                    STATE.sync.lastSavedSnapshot.dailyBundle = res.value;
                }
            } catch (err) {
                print("[" + APP_META.title + "] Warning: Corrupted JSON in KVS daily counter.");
            }
        } else if (kvsKey === STATE.storageKeys.kvsMonthly) {
            try {
                let parsed = JSON.parse(res.value);
                if (parsed && typeof parsed.month === "string") {
                    ingestMonthlyCandidate(parsed.month, sanitizeWh(parsed.imp), sanitizeWh(parsed.exp));
                    STATE.sync.lastSavedSnapshot.monthlyBundle = res.value;
                }
            } catch (err) {
                print("[" + APP_META.title + "] Warning: Corrupted JSON in KVS monthly counter.");
            }
        } else {
            let parsedWh = parseKwhToWh(res.value);
            if (parsedWh !== null) {
                if (kvsKey === STATE.storageKeys.kvsImport) {
                    applyHighestBase(STATE.meters.totalImport, parsedWh);
                    STATE.sync.lastSavedSnapshot.totalImport = formatKwh(parsedWh);
                } else if (kvsKey === STATE.storageKeys.kvsExport) {
                    applyHighestBase(STATE.meters.totalExport, parsedWh);
                    STATE.sync.lastSavedSnapshot.totalExport = formatKwh(parsedWh);
                }
            }
        }
    }

    STATE.sync.kvsPendingCalls--;
    if (STATE.sync.kvsPendingCalls <= 0) {
        STATE.sync.kvsReady = true;
        evaluateStartupCompletion();
    }
}

// ============================================================================
// MQTT & Home Assistant Auto-Discovery
// ============================================================================

function parseRetainedDailyPayload(rawMsg) {
    try {
        let data = JSON.parse(rawMsg);
        if (data && typeof data.v === "number" && typeof data.d === "string") {
            return { date: data.d, wh: parseKwhToWh(data.v) };
        }
    } catch (err) {
        // Ignore outdated or invalid formats
    }
    return null;
}

function parseRetainedMonthlyPayload(rawMsg) {
    try {
        let data = JSON.parse(rawMsg);
        if (data && typeof data.v === "number" && typeof data.m === "string") {
            return { month: data.m, wh: parseKwhToWh(data.v) };
        }
    } catch (err) {
        // Ignore outdated or invalid formats
    }
    return null;
}

function finalizeMqttRestore() {
    if (STATE.sync.mqttReady) return;
    STATE.sync.mqttReady = true;

    if (STATE.sync.mqttTimer !== null) {
        Timer.clear(STATE.sync.mqttTimer);
        STATE.sync.mqttTimer = null;
    }

    try {
        MQTT.unsubscribe(STATE.endpoints.totalImport);
        MQTT.unsubscribe(STATE.endpoints.totalExport);
        MQTT.unsubscribe(STATE.endpoints.monthlyImport);
        MQTT.unsubscribe(STATE.endpoints.monthlyExport);
        MQTT.unsubscribe(STATE.endpoints.dailyImport);
        MQTT.unsubscribe(STATE.endpoints.dailyExport);
    } catch (err) {}

    evaluateStartupCompletion();
}

function onMqttRestoreMessage(topic, payload, slot) {
    if (STATE.sync.mqttReady) return;

    if (slot === "ti") {
        applyHighestBase(STATE.meters.totalImport, parseKwhToWh(payload));
        STATE.sync.receivedFlags.ti = true;
    } else if (slot === "te") {
        applyHighestBase(STATE.meters.totalExport, parseKwhToWh(payload));
        STATE.sync.receivedFlags.te = true;
    } else if (slot === "mi") {
        let parsedImpM = parseRetainedMonthlyPayload(payload);
        if (parsedImpM) ingestMonthlyCandidate(parsedImpM.month, parsedImpM.wh, null);
        STATE.sync.receivedFlags.mi = true;
    } else if (slot === "me") {
        let parsedExpM = parseRetainedMonthlyPayload(payload);
        if (parsedExpM) ingestMonthlyCandidate(parsedExpM.month, null, parsedExpM.wh);
        STATE.sync.receivedFlags.me = true;
    } else if (slot === "di") {
        let parsedImp = parseRetainedDailyPayload(payload);
        if (parsedImp) ingestDailyCandidate(parsedImp.date, parsedImp.wh, null);
        STATE.sync.receivedFlags.di = true;
    } else if (slot === "de") {
        let parsedExp = parseRetainedDailyPayload(payload);
        if (parsedExp) ingestDailyCandidate(parsedExp.date, null, parsedExp.wh);
        STATE.sync.receivedFlags.de = true;
    }

    let f = STATE.sync.receivedFlags;
    if (f.ti && f.te && f.mi && f.me && f.di && f.de) {
        finalizeMqttRestore();
    }
}

function beginMqttRestore() {
    if (STATE.sync.mqttStarted || STATE.sync.mqttReady) return;
    STATE.sync.mqttStarted = true;

    try {
        MQTT.subscribe(STATE.endpoints.totalImport, onMqttRestoreMessage, "ti");
        MQTT.subscribe(STATE.endpoints.totalExport, onMqttRestoreMessage, "te");
        MQTT.subscribe(STATE.endpoints.monthlyImport, onMqttRestoreMessage, "mi");
        MQTT.subscribe(STATE.endpoints.monthlyExport, onMqttRestoreMessage, "me");
        MQTT.subscribe(STATE.endpoints.dailyImport, onMqttRestoreMessage, "di");
        MQTT.subscribe(STATE.endpoints.dailyExport, onMqttRestoreMessage, "de");
    } catch (err) {
        finalizeMqttRestore();
        return;
    }

    STATE.sync.mqttTimer = Timer.set(SETTINGS.mqttSyncTimeoutMs, false, finalizeMqttRestore);
}

function registerHomeAssistantEntities() {
    let baseDiscovery = SETTINGS.haDiscoveryPrefix + "/sensor/" + STATE.deviceId + STATE.tag;
    let lwtTopic = STATE.deviceId + "/online";

    let deviceBlock = {
        ids: [STATE.deviceId + STATE.tag],
        name: STATE.deviceName,
        mf: "Shelly",
        mdl: "Pro 3EM",
        sw: APP_META.title + " v" + APP_META.release
    };

    let sensors = [
        {
            suffix: "-import/config",
            name: "Saldierend Import",
            uid: STATE.deviceId + "_sald_import" + STATE.tag,
            topic: STATE.endpoints.totalImport,
            tpl: null
        },
        {
            suffix: "-export/config",
            name: "Saldierend Export",
            uid: STATE.deviceId + "_sald_export" + STATE.tag,
            topic: STATE.endpoints.totalExport,
            tpl: null
        },
        {
            suffix: "-monthly-import/config",
            name: "Monatlicher Netzbezug",
            uid: STATE.deviceId + "_monatlicher_netzbezug" + STATE.tag,
            topic: STATE.endpoints.monthlyImport,
            tpl: "{{ value_json.v }}"
        },
        {
            suffix: "-monthly-export/config",
            name: "Monatliche Einspeisung",
            uid: STATE.deviceId + "_monatliche_einspeisung" + STATE.tag,
            topic: STATE.endpoints.monthlyExport,
            tpl: "{{ value_json.v }}"
        },
        {
            suffix: "-daily-import/config",
            name: "Täglicher Netzbezug",
            uid: STATE.deviceId + "_taeglicher_netzbezug" + STATE.tag,
            topic: STATE.endpoints.dailyImport,
            tpl: "{{ value_json.v }}"
        },
        {
            suffix: "-daily-export/config",
            name: "Tägliche Einspeisung",
            uid: STATE.deviceId + "_taegliche_einspeisung" + STATE.tag,
            topic: STATE.endpoints.dailyExport,
            tpl: "{{ value_json.v }}"
        }
    ];

    let allOk = true;
    for (let i = 0; i < sensors.length; i++) {
        let s = sensors[i];
        let cfg = {
            name: s.name,
            uniq_id: s.uid,
            stat_t: s.topic,
            unit_of_meas: "kWh",
            dev_cla: "energy",
            stat_cla: "total_increasing",
            avty_t: lwtTopic,
            pl_avail: "true",
            pl_not_avail: "false",
            dev: deviceBlock
        };
        if (s.tpl) cfg.val_tpl = s.tpl;

        if (!MQTT.publish(baseDiscovery + s.suffix, JSON.stringify(cfg), 0, true)) {
            allOk = false;
        }
    }

    if (allOk) {
        print("[" + APP_META.title + "] Home Assistant Auto-Discovery sent (6 sensors).");
    }
}

// ============================================================================
// Data Output (Virtual Components & MQTT)
// ============================================================================

function pushToAppWidget(componentId, kwhStr) {
    if (!SETTINGS.enableAppWidgets || SETTINGS.sandboxMode || !componentId) return false;
    if (typeof Virtual === "undefined" || typeof Virtual.getHandle !== "function") return false;
    try {
        let widget = Virtual.getHandle(componentId);
        if (widget) {
            widget.setValue(Number(kwhStr));
            return true;
        }
    } catch (err) {}
    return false;
}

function broadcastReadings(bypassThrottle) {
    if (!STATE.isInitialized) return;

    let m = STATE.meters;
    let whTI = getMeterTotalWh(m.totalImport);
    let whTE = getMeterTotalWh(m.totalExport);
    let whMI = getMeterTotalWh(m.monthlyImport);
    let whME = getMeterTotalWh(m.monthlyExport);
    let whDI = getMeterTotalWh(m.dailyImport);
    let whDE = getMeterTotalWh(m.dailyExport);

    let mqttConnected = MQTT.isConnected();
    let widgetChanged = (
        whTI !== m.totalImport.lastWidgetWh ||
        whTE !== m.totalExport.lastWidgetWh ||
        whMI !== m.monthlyImport.lastWidgetWh ||
        whME !== m.monthlyExport.lastWidgetWh ||
        whDI !== m.dailyImport.lastWidgetWh ||
        whDE !== m.dailyExport.lastWidgetWh
    );
    let mqttChanged = mqttConnected && (
        whTI !== m.totalImport.lastPublishedWh ||
        whTE !== m.totalExport.lastPublishedWh ||
        whMI !== m.monthlyImport.lastPublishedWh ||
        whME !== m.monthlyExport.lastPublishedWh ||
        whDI !== m.dailyImport.lastPublishedWh ||
        whDE !== m.dailyExport.lastPublishedWh
    );

    if (!bypassThrottle && !widgetChanged && !mqttChanged) return;

    let now = getMonotonicMs();
    if (!bypassThrottle && (now - STATE.lastTxTs < SETTINGS.publishThrottleMs)) return;
    STATE.lastTxTs = now;

    let strTI = formatKwh(whTI);
    let strTE = formatKwh(whTE);
    let strMI = formatKwh(whMI);
    let strME = formatKwh(whME);
    let strDI = formatKwh(whDI);
    let strDE = formatKwh(whDE);

    // 1. Update Shelly App Widgets (tracked independently of MQTT status)
    if (bypassThrottle || whTI !== m.totalImport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridImportTotal, strTI)) m.totalImport.lastWidgetWh = whTI;
    }
    if (bypassThrottle || whTE !== m.totalExport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridExportTotal, strTE)) m.totalExport.lastWidgetWh = whTE;
    }
    if (bypassThrottle || whMI !== m.monthlyImport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridImportMonthly, strMI)) m.monthlyImport.lastWidgetWh = whMI;
    }
    if (bypassThrottle || whME !== m.monthlyExport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridExportMonthly, strME)) m.monthlyExport.lastWidgetWh = whME;
    }
    if (bypassThrottle || whDI !== m.dailyImport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridImportDaily, strDI)) m.dailyImport.lastWidgetWh = whDI;
    }
    if (bypassThrottle || whDE !== m.dailyExport.lastWidgetWh) {
        if (pushToAppWidget(SETTINGS.appWidgetMap.gridExportDaily, strDE)) m.dailyExport.lastWidgetWh = whDE;
    }

    // 2. Publish to MQTT Broker
    if (!mqttConnected) return;

    if ((bypassThrottle || whTI !== m.totalImport.lastPublishedWh) && MQTT.publish(STATE.endpoints.totalImport, strTI, 0, true)) {
        m.totalImport.lastPublishedWh = whTI;
    }
    if ((bypassThrottle || whTE !== m.totalExport.lastPublishedWh) && MQTT.publish(STATE.endpoints.totalExport, strTE, 0, true)) {
        m.totalExport.lastPublishedWh = whTE;
    }

    if (STATE.activeMonth) {
        let monthlyPayloadImp = JSON.stringify({ v: Number(strMI), m: STATE.activeMonth });
        let monthlyPayloadExp = JSON.stringify({ v: Number(strME), m: STATE.activeMonth });

        if ((bypassThrottle || whMI !== m.monthlyImport.lastPublishedWh) && MQTT.publish(STATE.endpoints.monthlyImport, monthlyPayloadImp, 0, true)) {
            m.monthlyImport.lastPublishedWh = whMI;
        }
        if ((bypassThrottle || whME !== m.monthlyExport.lastPublishedWh) && MQTT.publish(STATE.endpoints.monthlyExport, monthlyPayloadExp, 0, true)) {
            m.monthlyExport.lastPublishedWh = whME;
        }
    }

    if (STATE.activeDate) {
        let dailyPayloadImp = JSON.stringify({ v: Number(strDI), d: STATE.activeDate });
        let dailyPayloadExp = JSON.stringify({ v: Number(strDE), d: STATE.activeDate });

        if ((bypassThrottle || whDI !== m.dailyImport.lastPublishedWh) && MQTT.publish(STATE.endpoints.dailyImport, dailyPayloadImp, 0, true)) {
            m.dailyImport.lastPublishedWh = whDI;
        }
        if ((bypassThrottle || whDE !== m.dailyExport.lastPublishedWh) && MQTT.publish(STATE.endpoints.dailyExport, dailyPayloadExp, 0, true)) {
            m.dailyExport.lastPublishedWh = whDE;
        }
    }
}

// ============================================================================
// Measurement Loop & Midnight / Monthly Rollover
// ============================================================================

function verifyCalendarTransitions() {
    let todayStr = getIsoDateString();
    if (!todayStr) return;
    let monthStr = getIsoMonthString(todayStr);

    if (!STATE.activeDate || !STATE.activeMonth) {
        STATE.activeDate = todayStr;
        STATE.activeMonth = monthStr;
        reconcilePendingMonthly(monthStr);
        reconcilePendingDaily(todayStr);
        broadcastReadings(true);
        return;
    }

    let rolled = false;
    let reason = "midnight_reset";

    if (monthStr !== STATE.activeMonth) {
        print("[" + APP_META.title + "] Monthly rollover (" + STATE.activeMonth + " -> " + monthStr + "). Monthly counters reset.");
        STATE.activeMonth = monthStr;
        resetMeter(STATE.meters.monthlyImport);
        resetMeter(STATE.meters.monthlyExport);
        TELEMETRY.monthlyResets++;
        rolled = true;
        reason = "monthly_and_midnight_reset";
    }

    if (todayStr !== STATE.activeDate) {
        print("[" + APP_META.title + "] Midnight rollover (" + STATE.activeDate + " -> " + todayStr + "). Daily counters reset.");
        STATE.activeDate = todayStr;
        resetMeter(STATE.meters.dailyImport);
        resetMeter(STATE.meters.dailyExport);
        TELEMETRY.midnightResets++;
        rolled = true;
    }

    if (rolled) {
        persistToRamStorage();
        persistToKvs(reason);
        broadcastReadings(true);
    }
}

function executeMeasurementCycle() {
    verifyCalendarTransitions();

    let now = getMonotonicMs();
    if (STATE.lastLoopTs === null) {
        STATE.lastLoopTs = now;
        return;
    }

    let deltaMs = now - STATE.lastLoopTs;
    STATE.lastLoopTs = now;
    if (deltaMs <= 0) return;

    TELEMETRY.cycles++;
    TELEMETRY.totalDeltaMs += deltaMs;
    if (deltaMs > TELEMETRY.peakDeltaMs) TELEMETRY.peakDeltaMs = deltaMs;

    if (deltaMs > SETTINGS.maxCycleDeltaMs) {
        TELEMETRY.clampedCycles++;
        deltaMs = SETTINGS.maxCycleDeltaMs;
    }

    let emData = Shelly.getComponentStatus("em", 0);
    if (!emData) return;

    let activePowerW = emData.total_act_power;
    if (typeof activePowerW !== "number" || activePowerW !== activePowerW || Math.abs(activePowerW) > APP_META.powerCeilingW) {
        TELEMETRY.rejectedSamples++;
        return;
    }

    let energyWs = (activePowerW * deltaMs) / 1000.0;
    if (energyWs >= 0) {
        accumulateEnergy(STATE.meters.totalImport, energyWs);
        accumulateEnergy(STATE.meters.monthlyImport, energyWs);
        accumulateEnergy(STATE.meters.dailyImport, energyWs);
    } else {
        let exportWs = Math.abs(energyWs);
        accumulateEnergy(STATE.meters.totalExport, exportWs);
        accumulateEnergy(STATE.meters.monthlyExport, exportWs);
        accumulateEnergy(STATE.meters.dailyExport, exportWs);
    }

    broadcastReadings(false);
}

// ============================================================================
// System Events & Initialization
// ============================================================================

function evaluateStartupCompletion() {
    if (STATE.isInitialized || !STATE.sync.kvsReady || !STATE.sync.mqttReady) return;
    STATE.isInitialized = true;

    if (STATE.sync.startupGuardTimer !== null) {
        Timer.clear(STATE.sync.startupGuardTimer);
        STATE.sync.startupGuardTimer = null;
    }

    let m = STATE.meters;
    print("[" + APP_META.title + "] Active start values | Total: " +
        formatKwh(m.totalImport.baseWh) + " / " + formatKwh(m.totalExport.baseWh) +
        " kWh | Monthly (" + (STATE.activeMonth || "unsynced") + "): " +
        formatKwh(m.monthlyImport.baseWh) + " / " + formatKwh(m.monthlyExport.baseWh) +
        " kWh | Daily (" + (STATE.activeDate || "unsynced") + "): " +
        formatKwh(m.dailyImport.baseWh) + " / " + formatKwh(m.dailyExport.baseWh) + " kWh");

    broadcastReadings(true);
}

function handleStartupGuardTimeout() {
    STATE.sync.startupGuardTimer = null;
    if (!STATE.sync.kvsReady) {
        STATE.sync.kvsReady = true;
        print("[" + APP_META.title + "] Notice: KVS sync timed out at startup, proceeding.");
    }
    if (!STATE.sync.mqttReady) {
        print("[" + APP_META.title + "] Notice: MQTT broker offline at startup, proceeding locally.");
        finalizeMqttRestore();
        return;
    }
    evaluateStartupCompletion();
}

function handleMqttConnected() {
    print("[" + APP_META.title + "] MQTT connected.");
    registerHomeAssistantEntities();

    if (!STATE.sync.mqttReady) {
        beginMqttRestore();
    } else {
        broadcastReadings(true);
    }
}

function handleSystemEvent(eventObj) {
    if (!eventObj || eventObj.component !== "sys" || !eventObj.info) return;
    let evt = eventObj.info.event;
    if (evt === "scheduled_restart" || evt === "ota_begin" || evt === "ota_success") {
        persistToRamStorage();
        broadcastReadings(true);
        persistToKvs(evt);
        print("[" + APP_META.title + "] System event '" + evt + "': counters saved.");
    }
}

function bootstrap() {
    let devInfo = Shelly.getDeviceInfo();
    let mqttConfig = Shelly.getComponentConfig("mqtt");
    let sysConfig = Shelly.getComponentConfig("sys");

    STATE.deviceId = (mqttConfig && mqttConfig.topic_prefix) ? mqttConfig.topic_prefix : (devInfo ? devInfo.id : null);
    if (!STATE.deviceId) {
        print("[" + APP_META.title + "] ABORT: No device ID available.");
        return;
    }

    if (sysConfig && sysConfig.device && sysConfig.device.name) {
        STATE.deviceName = sysConfig.device.name;
    }
    if (SETTINGS.sandboxMode) {
        STATE.deviceName += " (Sandbox)";
    }

    // Initialize endpoints & storage keys
    let prefix = STATE.deviceId + "/energy_counter" + STATE.tag;
    STATE.endpoints = {
        totalImport: prefix + "/consumed",
        totalExport: prefix + "/returned",
        monthlyImport: prefix + "/monthly_import",
        monthlyExport: prefix + "/monthly_export",
        dailyImport: prefix + "/daily_import",
        dailyExport: prefix + "/daily_export"
    };

    let kvsPrefix = SETTINGS.sandboxMode ? "Dev_" : "";
    STATE.storageKeys = {
        ramTotal: "nm_total" + STATE.tag,
        ramMonthly: "nm_monthly" + STATE.tag,
        ramDaily: "nm_daily" + STATE.tag,
        kvsImport: kvsPrefix + "EnergyConsumedKWh",
        kvsExport: kvsPrefix + "EnergyReturnedKWh",
        kvsMonthly: kvsPrefix + "MonthlyEnergyState",
        kvsDaily: kvsPrefix + "DailyEnergyState"
    };

    STATE.activeDate = getIsoDateString();
    STATE.activeMonth = getIsoMonthString(STATE.activeDate);
    print("[" + APP_META.title + " v" + APP_META.release + "] Starting on " + STATE.deviceName + " (" + STATE.deviceId + ")");

    if (!Shelly.getComponentStatus("em", 0)) {
        print("[" + APP_META.title + "] WARNING: Component em:0 not active (check triphase profile).");
    }

    // 1. Register optional HTTP endpoint (/script/<id>/netmeter)
    if (SETTINGS.enableHttpEndpoint && typeof HTTPServer !== "undefined" && typeof HTTPServer.registerEndpoint === "function") {
        let epName = SETTINGS.httpEndpointName + STATE.tag;
        HTTPServer.registerEndpoint(epName, handleHttpRequest);
        print("[" + APP_META.title + "] HTTP endpoint registered: /script/<id>/" + epName);
    }

    // 2. Restore local storage values
    if (SETTINGS.useFlashBackup) {
        restoreFromRamStorage();
        STATE.sync.kvsPendingCalls = 4;
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsImport }, handleKvsReadCallback, STATE.storageKeys.kvsImport);
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsExport }, handleKvsReadCallback, STATE.storageKeys.kvsExport);
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsMonthly }, handleKvsReadCallback, STATE.storageKeys.kvsMonthly);
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsDaily }, handleKvsReadCallback, STATE.storageKeys.kvsDaily);
    } else {
        STATE.sync.kvsReady = true;
    }

    // 3. Start MQTT integration
    if (mqttConfig && mqttConfig.enable) {
        MQTT.setConnectHandler(handleMqttConnected);
        MQTT.setDisconnectHandler(function() {
            print("[" + APP_META.title + "] MQTT disconnected.");
        });
        if (MQTT.isConnected()) handleMqttConnected();
    } else {
        STATE.sync.mqttReady = true;
        print("[" + APP_META.title + "] Notice: MQTT is disabled.");
    }

    // 4. Startup guard so offline broker or stalled KVS never blocks startup
    if (!STATE.sync.kvsReady || !STATE.sync.mqttReady) {
        STATE.sync.startupGuardTimer = Timer.set(SETTINGS.mqttSyncTimeoutMs, false, handleStartupGuardTimeout);
    }

    // 5. Register timers & system event listeners
    Shelly.addEventHandler(handleSystemEvent);
    Timer.set(SETTINGS.loopCycleMs, true, executeMeasurementCycle);

    if (SETTINGS.useFlashBackup && SETTINGS.ramSyncMinutes > 0) {
        Timer.set(SETTINGS.ramSyncMinutes * 60000, true, persistToRamStorage);
    }

    if (SETTINGS.useFlashBackup && SETTINGS.flashSyncMinutes > 0) {
        Timer.set(SETTINGS.flashSyncMinutes * 60000, true, function() {
            persistToKvs("periodic_sync");
        });
    }

    evaluateStartupCompletion();
}

bootstrap();
