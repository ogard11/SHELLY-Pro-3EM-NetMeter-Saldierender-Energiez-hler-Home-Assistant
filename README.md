# NetMeter Pro 3EM – Saldierender Energiezähler & Home Assistant Auto-Discovery

Dieses Skript berechnet **phasensaldierende Energiezähler (kWh)** direkt auf einem **Shelly Pro 3EM** (einschließlich *Shelly Pro 3EM-3CT63* und *Pro 3EM-400* auf der Gen2/Gen3 Scripting Engine) [0.1.2]. Es stellt **Gesamtzähler**, **Monatszähler** (automatischer Reset am 1. des Monats um 00:00 Uhr) sowie **Tageszähler** (automatischer Reset täglich um 00:00 Uhr) für Netzbezug und Netzeinspeisung bereit [0.1.2].

---

## Warum dieses Skript?

Offizielle Haushaltsstromzähler (z. B. in Deutschland, Österreich und der Schweiz) arbeiten **phasensaldierend**: Speist eine PV-Anlage oder ein Balkonkraftwerk auf Phase A 500 W ein, während auf Phase B gleichzeitig 500 W verbraucht werden, beträgt der Saldo 0 W – der Zähler steht still [0.1.2].

Der Shelly Pro 3EM erfasst zwar die Momentanleistung (`total_act_power`) saldiert, summiert seine internen Energiezähler (`Total Active Energy` / `Total Returned Energy`) jedoch **phasengetrennt** auf [0.1.2]. Dadurch werden in der Shelly App und in Home Assistant zu hohe Werte für Bezug und Einspeisung angezeigt [0.1.2]. **NetMeter Pro 3EM** löst dieses Problem direkt auf dem Gerät, ohne dass externe Helfer-Sensoren in Home Assistant benötigt werden [0.1.2].

---

## Hauptfunktionen

* **Exakte Berechnung ohne Rundungsdrift:** Integriert die saldierte Wirkleistung über die exakt gemessene Zykluszeit (`500 ms` Standardintervall) und speichert Zählerstände intern in ganzzahligen Wattstunden (`Wh`) plus Rest-Wattsekunden (`Ws`) [0.1.2].
* **Gesamt-, Monats- und Tageszähler:**
  * *Saldierend Import* (Fortlaufender Gesamtzähler für Netzbezug in kWh seit erstem Start bzw. letztem manuellen Abgleich) [0.1.2]
  * *Saldierend Export* (Fortlaufender Gesamtzähler für Netzeinspeisung in kWh seit erstem Start bzw. letztem manuellen Abgleich) [0.1.2]
  * *Monatlicher Netzbezug* (kWh, automatischer Reset am 1. des Monats um 00:00 Uhr)
  * *Monatliche Einspeisung* (kWh, automatischer Reset am 1. des Monats um 00:00 Uhr)
  * *Täglicher Netzbezug* (kWh, automatischer Reset täglich um 00:00 Uhr) [0.1.2]
  * *Tägliche Einspeisung* (kWh, automatischer Reset täglich um 00:00 Uhr) [0.1.2]
* **Home Assistant MQTT Auto-Discovery:** Legt alle sechs Sensoren inklusive Geräteinformationen, Verfügbarkeitsstatus und Langzeitstatistik-Unterstützung (`total_increasing`) automatisch in Home Assistant an [0.1.2].
* **Shelly Smart Control App Integration (ab Firmware 1.4.0+):** Aktualisiert optionale *Virtual Components* (`number:200` bis `number:205`) unabhängig vom MQTT-Status, sodass die saldierten Werte direkt als native Kacheln in der offiziellen Shelly App sichtbar sind [0.1.2].
* **Dreistufige Ausfallsicherheit, NTP-Schutz & Flash-Schonung:**
  1. `Script.storage` (periodisches Backup nur bei Änderung alle `5` Minuten sowie unmittelbar vor geplanten Neustarts oder Firmware-Updates) [0.1.2]
  2. `KVS` (Key-Value-Store im Flash-Speicher mit Verschleißschutz – schreibt nur bei Wertänderung in konfigurierbaren Intervallen) [0.1.2]
  3. `Retained MQTT` (inklusive Datums-/Monatsstempel `{"v": ..., "d": "YYYY-MM-DD"}` bzw. `{"v": ..., "m": "YYYY-MM"}`, um veraltete Werte nach Ausfällen zu verhindern) [0.1.2]
  4. **Offline- & NTP-Absicherung:** Ein Startup-Fallback verhindert Hänger bei nicht erreichbarem MQTT-Broker; Monats- und Tageswerte werden erst nach gültiger NTP-Zeitsynchronisation (`>= 2024`) übernommen.
* **Manueller Zählerabgleich per Konsole oder HTTP-Endpoint:** Zählerstände lassen sich jederzeit über `setMeterValues(...)` oder per HTTP (`GET` / `POST` auf `/script/<SCRIPT-ID>/netmeter`, optional mit Token-Schutz) an den offiziellen Stromzähler anpassen.

---

## Installation & Einrichtung

### 1. Skript auf dem Shelly Pro 3EM installieren
1. Öffne die Weboberfläche deines Shelly Pro 3EM im Browser (`http://<IP-ADRESSE>`) [0.1.2].
2. Stelle unter **Settings → Time & Location** sicher, dass Zeitzone und NTP-Zeitserver korrekt eingerichtet sind (wichtig für Mitternachts- und Monatswechsel) [0.1.2].
3. Navigiere zu **Scripts → Create Script**, vergib einen Namen (z. B. `NetMeter Pro 3EM`) und füge den Inhalt der Skriptdatei (`netmeter_pro_3em.js`) ein [0.1.2].
4. Klicke auf **Save**, aktiviere den Schalter **Run on startup** und starte das Skript über **Start** [0.1.2].

### 2. Home Assistant Integration (MQTT Auto-Discovery)
1. Aktiviere auf dem Shelly unter **Settings → MQTT** die Verbindung zu deinem MQTT-Broker (z. B. Mosquitto) [0.1.2].
2. Nach dem Start des Skripts erscheint unter **Einstellungen → Geräte & Dienste → MQTT** automatisch das Gerät **Shelly Pro 3EM** mit sechs neuen Entitäten [0.1.2]:

| Sensor-Name | Einheit | Verwendung / Beschreibung |
| :--- | :---: | :--- |
| **Saldierend Import** | `kWh` | Fortlaufender Gesamtzähler für Netzbezug → Im **HA Energie-Dashboard** unter *Netzbezug* hinterlegen [0.1.2] |
| **Saldierend Export** | `kWh` | Fortlaufender Gesamtzähler für Einspeisung → Im **HA Energie-Dashboard** unter *Netzeinspeisung* hinterlegen [0.1.2] |
| **Monatlicher Netzbezug** | `kWh` | Saldierter Bezug des aktuellen Monats (setzt sich am 1. des Monats um 00:00 Uhr auf `0` zurück) |
| **Monatliche Einspeisung** | `kWh` | Saldierte Einspeisung des aktuellen Monats (setzt sich am 1. des Monats um 00:00 Uhr auf `0` zurück) |
| **Täglicher Netzbezug** | `kWh` | Saldierter Bezug des aktuellen Tages (setzt sich täglich um 00:00 Uhr auf `0` zurück) [0.1.2] |
| **Tägliche Einspeisung** | `kWh` | Saldierte Einspeisung des aktuellen Tages (setzt sich täglich um 00:00 Uhr auf `0` zurück) [0.1.2] |

### 3. Anzeige in der Shelly App (Optional, ab Firmware 1.4.0)
Damit die saldierten Werte direkt in der **Shelly Smart Control App** angezeigt werden [0.1.2]:
1. Öffne in der Shelly Weboberfläche **Components → Virtual Components** [0.1.2].
2. Klicke auf **Add component**, wähle den Typ **Number** und lege bis zu sechs Komponenten an (Einheit: `kWh`, Ansicht/View: `Label` – die IDs vergibt Shelly automatisch fortlaufend ab `200`) [0.1.2]:
   * `number:200` → **Saldierend Import** [0.1.2]
   * `number:201` → **Saldierend Export** [0.1.2]
   * `number:202` → **Täglicher Netzbezug** [0.1.2]
   * `number:203` → **Tägliche Einspeisung** [0.1.2]
   * `number:204` → **Monatlicher Netzbezug**
   * `number:205` → **Monatliche Einspeisung**
3. Stelle sicher, dass im Skript unter `SETTINGS` die Option `enableAppWidgets: true` aktiv ist (Standard) [0.1.2]. Nicht angelegte IDs werden automatisch ignoriert [0.1.2].

---

## Konfiguration (`SETTINGS`)

Alle Parameter lassen sich am Anfang des Skripts im Objekt `SETTINGS` anpassen [0.1.2]:

| Parameter | Standard | Beschreibung |
| :--- | :--- | :--- |
| `sandboxMode` | `false` | Aktiviert parallelen Testbetrieb mit eigenen Topics, KVS-Keys, HA-Entitäten und HTTP-Pfad (`_dev`) [0.1.2]. |
| `loopCycleMs` | `500` | Abtastrate der Leistungsmessung und Berechnung in Millisekunden [0.1.2]. |
| `maxCycleDeltaMs` | `5000` | Maximales Zeitfenster pro Integrationsschritt in Millisekunden [0.1.2]. |
| `useFlashBackup` | `true` | Speichert Zählerstände lokal im Gerätespeicher (`Script.storage` und `KVS`) [0.1.2]. |
| `ramSyncMinutes` | `5` | Intervall in Minuten für `Script.storage`-Backups (schreibt nur bei geänderten Werten). |
| `flashSyncMinutes` | `60` | Intervall in Minuten für KVS-Backups (schreibt nur bei geänderten Werten) [0.1.2]. |
| `publishThrottleMs` | `5000` | Mindestabstand in Millisekunden zwischen zwei MQTT- und Virtual-Component-Updates [0.1.2]. |
| `mqttSyncTimeoutMs` | `5000` | Maximale Wartezeit in Millisekunden beim Start auf Retained-MQTT-/KVS-Werte [0.1.2]. |
| `haDiscoveryPrefix` | `"homeassistant"` | MQTT-Discovery-Präfix für Home Assistant [0.1.2]. |
| `enableHttpEndpoint` | `true` | Aktiviert den HTTP-Endpoint `/script/<SCRIPT-ID>/netmeter`. |
| `httpEndpointName` | `"netmeter"` | Name des HTTP-Endpoints (im Sandbox-Modus automatisch `netmeter_dev`). |
| `httpApiToken` | `""` | Optionales Token zum Schutz von schreibenden HTTP-Aufrufen (`""` = deaktiviert). |
| `enableAppWidgets` | `true` | Aktualisiert Virtual Components (`number:200`–`number:205`) für die Shelly App [0.1.2]. |

```javascript
const SETTINGS = {
    sandboxMode: false,
    loopCycleMs: 500,
    maxCycleDeltaMs: 5000,
    useFlashBackup: true,
    ramSyncMinutes: 5,
    flashSyncMinutes: 60,
    publishThrottleMs: 5000,
    mqttSyncTimeoutMs: 5000,
    haDiscoveryPrefix: "homeassistant",
    enableHttpEndpoint: true,
    httpEndpointName: "netmeter",
    httpApiToken: "",
    enableAppWidgets: true,
    appWidgetMap: {
        gridImportTotal: "number:200",
        gridExportTotal: "number:201",
        gridImportDaily: "number:202",
        gridExportDaily: "number:203",
        gridImportMonthly: "number:204",
        gridExportMonthly: "number:205"
    }
};
```

---

## Zählerabgleich per HTTP-Endpoint & Home Assistant

Das Skript registriert automatisch den Endpoint `http://<SHELLY-IP>/script/<SCRIPT-ID>/netmeter` (im Sandbox-Modus `netmeter_dev`). Alle Angaben erfolgen in **kWh**. Es können auch nur einzelne Zähler übergeben werden; nicht angegebene Zähler bleiben unverändert.

* **Status als JSON abfragen (`GET` ohne Parameter):**
  ```text
  http://<SHELLY-IP>/script/1/netmeter
  ```
* **Einzelne oder mehrere Zähler im Browser setzen (`GET`):**
  ```text
  http://<SHELLY-IP>/script/1/netmeter?totalImport=1234.567&monthlyImport=142.300&dailyImport=6.450
  ```
* **Zähler per JSON setzen (`POST`):**
  ```bash
  curl -X POST http://<SHELLY-IP>/script/1/netmeter \
    -H "Content-Type: application/json" \
    -d '{"totalImport": 1234.567, "totalExport": 890.123}'
  ```
* **Optionaler Token-Schutz:** Ist `SETTINGS.httpApiToken` gesetzt, muss bei Schreibzugriffen `?token=<TOKEN>`, das JSON-Feld `"token"` oder der Header `X-API-Key: <TOKEN>` mitgesendet werden.

### Home Assistant `rest_command` & Dashboard-Button

In der `configuration.yaml` von Home Assistant (passe IP-Adresse, Script-ID und ggf. `token` an):

```yaml
input_number:
  netmeter_import_kwh:
    name: "Zählerstand Bezug (kWh)"
    min: 0
    max: 999999
    step: 0.001
    mode: box
    unit_of_measurement: "kWh"
  netmeter_export_kwh:
    name: "Zählerstand Einspeisung (kWh)"
    min: 0
    max: 999999
    step: 0.001
    mode: box
    unit_of_measurement: "kWh"

rest_command:
  netmeter_calibrate:
    url: "http://<SHELLY-IP>/script/1/netmeter"
    method: POST
    headers:
      Content-Type: "application/json"
      X-API-Key: ""
    payload: >-
      {"totalImport": {{ states('input_number.netmeter_import_kwh') | float(0) }},
       "totalExport": {{ states('input_number.netmeter_export_kwh') | float(0) }}}
```

Passende Karte für ein Lovelace-Dashboard:

```yaml
type: entities
title: NetMeter Zählerabgleich
entities:
  - entity: input_number.netmeter_import_kwh
  - entity: input_number.netmeter_export_kwh
  - type: button
    name: Auf Shelly Pro 3EM übernehmen
    action_name: Abgleichen
    tap_action:
      action: perform-action
      perform_action: rest_command.netmeter_calibrate
```

---

## Diagnose & Fehlersuche

Über die Shelly Script-Konsole oder per HTTP-RPC-Aufruf lässt sich jederzeit der interne Status (aktuelle Zählerstände, Zykluszeiten, Flash-Schreibvorgänge) als JSON abfragen oder manuell setzen [0.1.2]:

* **Skript-Konsole:**
  ```javascript
  inspectSystemStatus()
  setMeterValues({ totalImport: 1234.567 })
  ```
* **HTTP-RPC-Aufruf:**
  ```text
  http://<SHELLY-IP>/rpc/Script.Eval?id=<SCRIPT-ID>&code=inspectSystemStatus()
  ```

---

## Changelog

### v2.1.0
* **Monatszähler:** `Monatlicher Netzbezug` und `Monatliche Einspeisung` mit automatischem Reset am 1. des Monats (`YYYY-MM`), 3-stufiger Persistenz, Home Assistant Auto-Discovery (insgesamt 6 Sensoren) und optionalen Virtual Components (`number:204`–`number:205`).
* **Manueller Zählerabgleich:** Konsolenfunktion `setMeterValues(valuesObj)` sowie HTTP-Endpoint `/script/<id>/netmeter` (`GET` und `POST`, optional mit Token-Schutz).
* **Zuverlässigkeit & Flash-Schonung:** Startup-Fallback bei nicht erreichbarem MQTT-Broker oder stockendem KVS, verzögerte Datums-/Monatsprüfung bis zur NTP-Synchronisation (`>= 2024`), periodisches `Script.storage`-Backup nur bei Änderung (`ramSyncMinutes: 5`) und getrenntes Tracking für Virtual Components (`lastWidgetWh`).

### v2.0.0
* Erstveröffentlichung mit phasensaldierenden Gesamt- und Tageszählern, 3-stufiger Persistenz, Home Assistant MQTT Auto-Discovery und Virtual Components (`number:200`–`number:203`).

---

## Haftungsausschluss

Die Nutzung dieses Skripts erfolgt vollständig auf eigene Gefahr. Es wird keinerlei Haftung für direkte oder indirekte Schäden, Datenverlust, Fehlfunktionen oder Schäden an der Hardware übernommen [0.1.2].
