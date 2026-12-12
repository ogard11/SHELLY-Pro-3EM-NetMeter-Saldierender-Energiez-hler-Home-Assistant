# SHELLY-Pro-3EM-NetMeter-Saldierender-Energiez-hler-Home-Assistant
Phasensaldierender Energiezähler für Shelly Pro 3EM mit Home Assistant Auto-Discovery | Phase-netted energy meter script for Shelly Pro 3EM with HA MQTT Discovery &amp; App widgets.
# NetMeter Pro 3EM – Saldierender Energiezähler & Home Assistant Auto-Discovery

Dieses Skript berechnet **phasensaldierende Energiezähler (kWh)** direkt auf einem **Shelly Pro 3EM** (einschließlich *Shelly Pro 3EM-3CT63* und *Pro 3EM-400* auf der Gen2/Gen3 Scripting Engine). Es stellt sowohl **Gesamtzähler** als auch **Tageszähler** (mit automatischem Reset um Mitternacht) für Netzbezug und Netzeinspeisung bereit.

---

## Warum dieses Skript?

Offizielle Haushaltsstromzähler (z. B. in Deutschland, Österreich und der Schweiz) arbeiten **phasensaldierend**: Speist eine PV-Anlage oder ein Balkonkraftwerk auf Phase A 500 W ein, während auf Phase B gleichzeitig 500 W verbraucht werden, beträgt der Saldo 0 W – der Zähler steht still.

Der Shelly Pro 3EM erfasst zwar die Momentanleistung (`total_act_power`) saldiert, summiert seine internen Energiezähler (`Total Active Energy` / `Total Returned Energy`) jedoch **phasengetrennt** auf. Dadurch werden in der Shelly App und in Home Assistant zu hohe Werte für Bezug und Einspeisung angezeigt. **NetMeter Pro 3EM** löst dieses Problem direkt auf dem Gerät, ohne dass externe Helfer-Sensoren in Home Assistant benötigt werden.

---

## Hauptfunktionen

* **Exakte Berechnung ohne Rundungsdrift:** Integriert die saldierte Wirkleistung über die exakt gemessene Zykluszeit (`500 ms` Standardintervall) und speichert Zählerstände intern in ganzzahligen Wattstunden (`Wh`) plus Rest-Wattsekunden (`Ws`).
* **Gesamt- und Tageszähler:**
  * *Saldierend Import* (Gesamter Netzbezug in kWh)
  * *Saldierend Export* (Gesamte Netzeinspeisung in kWh)
  * *Täglicher Netzbezug* (kWh, automatischer Reset um 00:00 Uhr)
  * *Tägliche Einspeisung* (kWh, automatischer Reset um 00:00 Uhr)
* **Home Assistant MQTT Auto-Discovery:** Legt alle vier Sensoren inklusive Geräteinformationen, Verfügbarkeitsstatus und Langzeitstatistik-Unterstützung (`total_increasing`) automatisch in Home Assistant an.
* **Shelly Smart Control App Integration (ab Firmware 1.4.0+):** Aktualisiert optionale *Virtual Components* (`number:200` bis `number:203`), sodass die saldierten Werte direkt als native Kacheln in der offiziellen Shelly App sichtbar sind.
* **Dreistufige Ausfallsicherheit & Flash-Schonung:**
  1. `Script.storage` (synchrones Speichern unmittelbar vor geplanten Neustarts oder Firmware-Updates)
  2. `KVS` (Key-Value-Store im Flash-Speicher mit Verschleißschutz – schreibt nur bei Wertänderung in konfigurierbaren Intervallen)
  3. `Retained MQTT` (inklusive Datumsstempel `{"v": ..., "d": "YYYY-MM-DD"}` für Tageswerte, um veraltete Vortageswerte nach mehrtägigen Ausfällen zu verhindern)

---

## Installation & Einrichtung

### 1. Skript auf dem Shelly Pro 3EM installieren
1. Öffne die Weboberfläche deines Shelly Pro 3EM im Browser (`http://<IP-ADRESSE>`).
2. Stelle unter **Settings → Time & Location** sicher, dass Zeitzone und NTP-Zeitserver korrekt eingerichtet sind (wichtig für den Mitternachts-Reset).
3. Navigiere zu **Scripts → Create Script**, vergib einen Namen (z. B. `NetMeter Pro 3EM`) und füge den Inhalt der Skriptdatei (`netmeter_pro_3em.js`) ein.
4. Klicke auf **Save**, aktiviere den Schalter **Run on startup** und starte das Skript über **Start**.

### 2. Home Assistant Integration (MQTT Auto-Discovery)
1. Aktiviere auf dem Shelly unter **Settings → MQTT** die Verbindung zu deinem MQTT-Broker (z. B. Mosquitto).
2. Nach dem Start des Skripts erscheint unter **Einstellungen → Geräte & Dienste → MQTT** automatisch das Gerät **Shelly Pro 3EM** mit vier neuen Entitäten:

| Sensor-Name | Einheit | Verwendung / Beschreibung |
| :--- | :---: | :--- |
| **Saldierend Import** | `kWh` | Gesamter Netzbezug → Im **HA Energie-Dashboard** unter *Netzbezug* hinterlegen |
| **Saldierend Export** | `kWh` | Gesamte Einspeisung → Im **HA Energie-Dashboard** unter *Netzeinspeisung* hinterlegen |
| **Täglicher Netzbezug** | `kWh` | Saldierter Bezug des aktuellen Tages (setzt sich um 00:00 Uhr auf `0` zurück) |
| **Tägliche Einspeisung** | `kWh` | Saldierte Einspeisung des aktuellen Tages (setzt sich um 00:00 Uhr auf `0` zurück) |

### 3. Anzeige in der Shelly App (Optional, ab Firmware 1.4.0)
Damit die saldierten Werte direkt in der **Shelly Smart Control App** angezeigt werden:
1. Öffne in der Shelly Weboberfläche **Components → Virtual Components**.
2. Klicke auf **Add component**, wähle den Typ **Number** und lege bis zu vier Komponenten an (Einheit: `kWh`, Ansicht/View: `Label` – die IDs vergibt Shelly automatisch fortlaufend ab `200`):
   * `number:200` → **Saldierend Import**
   * `number:201` → **Saldierend Export**
   * `number:202` → **Täglicher Netzbezug**
   * `number:203` → **Tägliche Einspeisung**
3. Stelle sicher, dass im Skript unter `SETTINGS` die Option `enableAppWidgets: true` aktiv ist (Standard). Nicht angelegte IDs werden automatisch ignoriert.

---

## Konfiguration (`SETTINGS`)

Alle Parameter lassen sich am Anfang des Skripts im Objekt `SETTINGS` anpassen:

| Parameter | Standard | Beschreibung |
| :--- | :--- | :--- |
| `sandboxMode` | `false` | Aktiviert parallelen Testbetrieb mit eigenen Topics, KVS-Keys und HA-Entitäten (`_dev`). |
| `loopCycleMs` | `500` | Abtastrate der Leistungsmessung und Berechnung in Millisekunden. |
| `maxCycleDeltaMs` | `5000` | Maximales Zeitfenster pro Integrationsschritt in Millisekunden. |
| `useFlashBackup` | `true` | Speichert Zählerstände lokal im Gerätespeicher (`Script.storage` und `KVS`). |
| `flashSyncMinutes` | `60` | Intervall in Minuten für KVS-Backups (schreibt nur bei geänderten Werten). |
| `publishThrottleMs` | `5000` | Mindestabstand in Millisekunden zwischen zwei MQTT- und Virtual-Component-Updates. |
| `mqttSyncTimeoutMs` | `5000` | Maximale Wartezeit in Millisekunden beim Start auf Retained-MQTT-Werte. |
| `haDiscoveryPrefix` | `"homeassistant"` | MQTT-Discovery-Präfix für Home Assistant. |
| `enableAppWidgets` | `true` | Aktualisiert Virtual Components (`number:200`–`number:203`) für die Shelly App. |

```javascript
const SETTINGS = {
    sandboxMode: false,
    loopCycleMs: 500,
    maxCycleDeltaMs: 5000,
    useFlashBackup: true,
    flashSyncMinutes: 60,
    publishThrottleMs: 5000,
    mqttSyncTimeoutMs: 5000,
    haDiscoveryPrefix: "homeassistant",
    enableAppWidgets: true,
    appWidgetMap: {
        gridImportTotal: "number:200",
        gridExportTotal: "number:201",
        gridImportDaily: "number:202",
        gridExportDaily: "number:203"
    }
};
```

---

## Diagnose & Fehlersuche

Über die Shelly Script-Konsole oder per HTTP-RPC-Aufruf lässt sich jederzeit der interne Status (aktuelle Zählerstände, Zykluszeiten, Flash-Schreibvorgänge) als JSON abfragen:

* **Skript-Konsole:**
  ```javascript
  inspectSystemStatus()
  ```
* **HTTP-RPC-Aufruf:**
  ```text
  http://<SHELLY-IP>/rpc/Script.Eval?id=<SCRIPT-ID>&code=inspectSystemStatus()
  ```

---

## Haftungsausschluss

Die Nutzung dieses Skripts erfolgt vollständig auf eigene Gefahr. Es wird keinerlei Haftung für direkte oder indirekte Schäden, Datenverlust, Fehlfunktionen oder Schäden an der Hardware übernommen.
