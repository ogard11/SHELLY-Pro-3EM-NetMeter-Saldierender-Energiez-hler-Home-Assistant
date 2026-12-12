/**
 * ============================================================================
 * NetMeter Pro 3EM - Phase-Netted Energy Meter & Smart Home Bridge
 * ============================================================================
 * Version: 2.0.0
 *
 * DESCRIPTION:
 * Calculates phase-netted (saldierende) energy counters for grid import
 * (Netzbezug) and grid export (Einspeisung) directly on the Shelly Pro 3EM.
 * Provides both lifetime counters and daily counters (resetting at midnight).
 *
 * FEATURES:
 * - Integer Wh + remainder Ws accumulation (prevents floating-point drift).
 * - 3-tier persistence (Script.storage, KVS, and date-stamped retained MQTT)
 *   to survive reboots, OTA updates, and power outages cleanly.
 * - Automatic Home Assistant MQTT Discovery (4 energy sensors).
 * - Optional native Shelly App integration via Virtual Components (FW 1.4+).
 * - Flash wear protection (writes only on change at configurable intervals).
 *
 * SETUP INSTRUCTIONS:
 * 1. MQTT & Home Assistant:
 *    - Enable MQTT in the Shelly Web UI (Settings -> MQTT) and connect to your broker.
 *    - In Home Assistant, the device will appear automatically under MQTT with
 *      4 energy sensors:
 *        * Saldierend Import (kWh)       -> HA Energy Dashboard (Grid consumption)
 *        * Saldierend Export (kWh)       -> HA Energy Dashboard (Return to grid)
 *        * Täglicher Netzbezug (kWh)     -> Daily import (resets at 00:00)
 *        * Tägliche Einspeisung (kWh)    -> Daily export (resets at 00:00)
 *
 * 2. Shelly App (Virtual Components - Optional):
 *    - Requires Shelly Firmware 1.4.0 or newer.
 *    - In the Shelly Web UI, go to "Components" -> "Virtual Components" and create
 *      up to 4 "Number" components (Unit: kWh, View: Label):
 *        * number:200 -> Saldierend Import
 *        * number:201 -> Saldierend Export
 *        * number:202 -> Täglicher Netzbezug
 *        * number:203 -> Tägliche Einspeisung
 *    - Set `enableAppWidgets: true` in SETTINGS below. (Missing IDs are
 *      safely ignored if you only want to create some of them).
 *
 * 3. Diagnostics:
 *    - Call `inspectSystemStatus()` in the script console or via RPC to inspect
 *      internal states, readings, cycle times, and flash write counts.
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
    flashSyncMinutes: 60,          // KVS backup interval in minutes (only changed values are written)
    publishThrottleMs: 5000,       // Minimum time between two MQTT/Virtual updates in ms
    mqttSyncTimeoutMs: 5000,       // Max wait time for retained MQTT values at startup in ms
    haDiscoveryPrefix: "homeassistant",
    enableAppWidgets: true,        // Update Shelly Virtual Components (number:200..203) for Shelly App
    appWidgetMap: {
        gridImportTotal: "number:200",
        gridExportTotal: "number:201",
        gridImportDaily: "number:202",
        gridExportDaily: "number:203"
    }
};

const APP_META = {
    title: "NetMeter Pro 3EM",
    release: "2.0.0",
    powerCeilingW: 500000
};

// Encapsulated runtime state
const STATE = {
    deviceId: null,
    deviceName: "Shelly Pro 3EM",
    tag: SETTINGS.sandboxMode ? "_dev" : "",
    activeDate: "",
    isInitialized: false,
    lastLoopTs: null,
    lastTxTs: 0,

    // Meter instances (stored in whole Wh + remainder Ws)
    meters: {
        totalImport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1 },
        totalExport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1 },
        dailyImport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1 },
        dailyExport: { baseWh: 0, deltaWh: 0, remWs: 0.0, lastPublishedWh: -1 }
    },

    // Synchronization and storage state
    sync: {
        kvsPendingCalls: 0,
        kvsReady: false,
        kvsReadOnly: false,
        mqttStarted: false,
        mqttReady: false,
        mqttTimer: null,
        receivedFlags: { ti: false, te: false, di: false, de: false },
        lastSavedSnapshot: { totalImport: null, totalExport: null, dailyBundle: null }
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

function formatKwh(wh) {
    return (wh / 1000).toFixed(3);
}

function parseKwhToWh(val) {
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
        readingsKwh: {
            totalImport: formatKwh(getMeterTotalWh(STATE.meters.totalImport)),
            totalExport: formatKwh(getMeterTotalWh(STATE.meters.totalExport)),
            dailyImport: formatKwh(getMeterTotalWh(STATE.meters.dailyImport)),
            dailyExport: formatKwh(getMeterTotalWh(STATE.meters.dailyExport))
        },
        telemetry: TELEMETRY,
        kvsReadOnly: STATE.sync.kvsReadOnly
    });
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
        let totals = [
            getMeterTotalWh(STATE.meters.totalImport),
            getMeterTotalWh(STATE.meters.totalExport)
        ];
        Script.storage.setItem(STATE.storageKeys.ramTotal, JSON.stringify(totals));

        if (STATE.activeDate) {
            let daily = {
                date: STATE.activeDate,
                imp: getMeterTotalWh(STATE.meters.dailyImport),
                exp: getMeterTotalWh(STATE.meters.dailyExport)
            };
            Script.storage.setItem(STATE.storageKeys.ramDaily, JSON.stringify(daily));
        }
        TELEMETRY.ramStorageWriteCount++;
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
        }
    } catch (err) {
        print("[" + APP_META.title + "] Warning: Invalid total data in Script.storage.");
    }

    try {
        let rawDaily = Script.storage.getItem(STATE.storageKeys.ramDaily);
        if (rawDaily) {
            let parsed = JSON.parse(rawDaily);
            if (parsed && typeof parsed.date === "string") {
                if (!STATE.activeDate || parsed.date === STATE.activeDate) {
                    applyHighestBase(STATE.meters.dailyImport, sanitizeWh(parsed.imp));
                    applyHighestBase(STATE.meters.dailyExport, sanitizeWh(parsed.exp));
                }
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
    if (kvsKey === STATE.storageKeys.kvsDaily) STATE.sync.lastSavedSnapshot.dailyBundle = null;
}

function persistToKvs(triggerSource) {
    if (!SETTINGS.useFlashBackup || !STATE.sync.kvsReady || STATE.sync.kvsReadOnly) return;

    let impStr = formatKwh(getMeterTotalWh(STATE.meters.totalImport));
    let expStr = formatKwh(getMeterTotalWh(STATE.meters.totalExport));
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
                if (parsed && typeof parsed.date === "string" && (!STATE.activeDate || parsed.date === STATE.activeDate)) {
                    applyHighestBase(STATE.meters.dailyImport, sanitizeWh(parsed.imp));
                    applyHighestBase(STATE.meters.dailyExport, sanitizeWh(parsed.exp));
                    STATE.sync.lastSavedSnapshot.dailyBundle = res.value;
                }
            } catch (err) {
                print("[" + APP_META.title + "] Warning: Corrupted JSON in KVS daily counter.");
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
            return (STATE.activeDate && data.d === STATE.activeDate) ? parseKwhToWh(data.v) : null;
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
    } else if (slot === "di") {
        applyHighestBase(STATE.meters.dailyImport, parseRetainedDailyPayload(payload));
        STATE.sync.receivedFlags.di = true;
    } else if (slot === "de") {
        applyHighestBase(STATE.meters.dailyExport, parseRetainedDailyPayload(payload));
        STATE.sync.receivedFlags.de = true;
    }

    let f = STATE.sync.receivedFlags;
    if (f.ti && f.te && f.di && f.de) {
        finalizeMqttRestore();
    }
}

function beginMqttRestore() {
    if (STATE.sync.mqttStarted || STATE.sync.mqttReady) return;
    STATE.sync.mqttStarted = true;

    try {
        MQTT.subscribe(STATE.endpoints.totalImport, onMqttRestoreMessage, "ti");
        MQTT.subscribe(STATE.endpoints.totalExport, onMqttRestoreMessage, "te");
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
        print("[" + APP_META.title + "] Home Assistant Auto-Discovery sent (4 sensors).");
    }
}

// ============================================================================
// Data Output (Virtual Components & MQTT)
// ============================================================================

function pushToAppWidget(componentId, kwhStr) {
    if (!SETTINGS.enableAppWidgets || SETTINGS.sandboxMode || !componentId) return;
    if (typeof Virtual === "undefined" || typeof Virtual.getHandle !== "function") return;
    try {
        let widget = Virtual.getHandle(componentId);
        if (widget) widget.setValue(Number(kwhStr));
    } catch (err) {}
}

function broadcastReadings(bypassThrottle) {
    if (!STATE.isInitialized) return;

    let m = STATE.meters;
    let whTI = getMeterTotalWh(m.totalImport);
    let whTE = getMeterTotalWh(m.totalExport);
    let whDI = getMeterTotalWh(m.dailyImport);
    let whDE = getMeterTotalWh(m.dailyExport);

    let hasChanges = (
        whTI !== m.totalImport.lastPublishedWh ||
        whTE !== m.totalExport.lastPublishedWh ||
        whDI !== m.dailyImport.lastPublishedWh ||
        whDE !== m.dailyExport.lastPublishedWh
    );

    if (!bypassThrottle && !hasChanges) return;

    let now = getMonotonicMs();
    if (!bypassThrottle && (now - STATE.lastTxTs < SETTINGS.publishThrottleMs)) return;
    STATE.lastTxTs = now;

    let strTI = formatKwh(whTI);
    let strTE = formatKwh(whTE);
    let strDI = formatKwh(whDI);
    let strDE = formatKwh(whDE);

    // 1. Update Shelly App Widgets
    if (bypassThrottle || whTI !== m.totalImport.lastPublishedWh) pushToAppWidget(SETTINGS.appWidgetMap.gridImportTotal, strTI);
    if (bypassThrottle || whTE !== m.totalExport.lastPublishedWh) pushToAppWidget(SETTINGS.appWidgetMap.gridExportTotal, strTE);
    if (bypassThrottle || whDI !== m.dailyImport.lastPublishedWh) pushToAppWidget(SETTINGS.appWidgetMap.gridImportDaily, strDI);
    if (bypassThrottle || whDE !== m.dailyExport.lastPublishedWh) pushToAppWidget(SETTINGS.appWidgetMap.gridExportDaily, strDE);

    // 2. Publish to MQTT Broker
    if (!MQTT.isConnected()) return;

    if ((bypassThrottle || whTI !== m.totalImport.lastPublishedWh) && MQTT.publish(STATE.endpoints.totalImport, strTI, 0, true)) {
        m.totalImport.lastPublishedWh = whTI;
    }
    if ((bypassThrottle || whTE !== m.totalExport.lastPublishedWh) && MQTT.publish(STATE.endpoints.totalExport, strTE, 0, true)) {
        m.totalExport.lastPublishedWh = whTE;
    }

    let dailyPayloadImp = JSON.stringify({ v: Number(strDI), d: STATE.activeDate });
    let dailyPayloadExp = JSON.stringify({ v: Number(strDE), d: STATE.activeDate });

    if ((bypassThrottle || whDI !== m.dailyImport.lastPublishedWh) && MQTT.publish(STATE.endpoints.dailyImport, dailyPayloadImp, 0, true)) {
        m.dailyImport.lastPublishedWh = whDI;
    }
    if ((bypassThrottle || whDE !== m.dailyExport.lastPublishedWh) && MQTT.publish(STATE.endpoints.dailyExport, dailyPayloadExp, 0, true)) {
        m.dailyExport.lastPublishedWh = whDE;
    }
}

// ============================================================================
// Measurement Loop & Midnight Rollover
// ============================================================================

function verifyMidnightTransition() {
    let todayStr = getIsoDateString();
    if (!todayStr) return;

    if (!STATE.activeDate) {
        STATE.activeDate = todayStr;
        return;
    }

    if (todayStr !== STATE.activeDate) {
        print("[" + APP_META.title + "] Midnight rollover (" + STATE.activeDate + " -> " + todayStr + "). Daily counters reset.");
        STATE.activeDate = todayStr;
        resetMeter(STATE.meters.dailyImport);
        resetMeter(STATE.meters.dailyExport);
        TELEMETRY.midnightResets++;

        persistToRamStorage();
        persistToKvs("midnight_reset");
        broadcastReadings(true);
    }
}

function executeMeasurementCycle() {
    verifyMidnightTransition();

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
        accumulateEnergy(STATE.meters.dailyImport, energyWs);
    } else {
        let exportWs = Math.abs(energyWs);
        accumulateEnergy(STATE.meters.totalExport, exportWs);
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

    let m = STATE.meters;
    print("[" + APP_META.title + "] Active start values | Total: " +
        formatKwh(m.totalImport.baseWh) + " / " + formatKwh(m.totalExport.baseWh) +
        " kWh | Daily (" + (STATE.activeDate || "unsynced") + "): " +
        formatKwh(m.dailyImport.baseWh) + " / " + formatKwh(m.dailyExport.baseWh) + " kWh");

    broadcastReadings(true);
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
        dailyImport: prefix + "/daily_import",
        dailyExport: prefix + "/daily_export"
    };

    let kvsPrefix = SETTINGS.sandboxMode ? "Dev_" : "";
    STATE.storageKeys = {
        ramTotal: "nm_total" + STATE.tag,
        ramDaily: "nm_daily" + STATE.tag,
        kvsImport: kvsPrefix + "EnergyConsumedKWh",
        kvsExport: kvsPrefix + "EnergyReturnedKWh",
        kvsDaily: kvsPrefix + "DailyEnergyState"
    };

    STATE.activeDate = getIsoDateString();
    print("[" + APP_META.title + " v" + APP_META.release + "] Starting on " + STATE.deviceName + " (" + STATE.deviceId + ")");

    if (!Shelly.getComponentStatus("em", 0)) {
        print("[" + APP_META.title + "] WARNING: Component em:0 not active (check triphase profile).");
    }

    // 1. Restore local storage values
    if (SETTINGS.useFlashBackup) {
        restoreFromRamStorage();
        STATE.sync.kvsPendingCalls = 3;
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsImport }, handleKvsReadCallback, STATE.storageKeys.kvsImport);
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsExport }, handleKvsReadCallback, STATE.storageKeys.kvsExport);
        Shelly.call("KVS.Get", { key: STATE.storageKeys.kvsDaily }, handleKvsReadCallback, STATE.storageKeys.kvsDaily);
    } else {
        STATE.sync.kvsReady = true;
    }

    // 2. Start MQTT integration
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

    // 3. Register timers & system event listeners
    Shelly.addEventHandler(handleSystemEvent);
    Timer.set(SETTINGS.loopCycleMs, true, executeMeasurementCycle);

    if (SETTINGS.useFlashBackup && SETTINGS.flashSyncMinutes > 0) {
        Timer.set(SETTINGS.flashSyncMinutes * 60000, true, function() {
            persistToKvs("periodic_sync");
        });
    }

    evaluateStartupCompletion();
}

bootstrap();
