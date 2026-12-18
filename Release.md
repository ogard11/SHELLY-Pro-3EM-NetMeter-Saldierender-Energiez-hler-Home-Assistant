## NetMeter Pro 3EM v2.1.0

Dieses Release fasst alle Erweiterungen und Stabilitätsverbesserungen seit `v2.0.0` zusammen.

### Neu in v2.1.0
- **Monatszähler (`Monatlicher Netzbezug` & `Monatliche Einspeisung`):** Automatischer Reset am 1. des Monats um `00:00` Uhr (`YYYY-MM`), 3-stufige Persistenz (`Script.storage`, `KVS`, retained MQTT mit `{"v": ..., "m": "YYYY-MM"}`), Home Assistant Auto-Discovery (jetzt **6 Sensoren**) und optionale Virtual Components (`number:204` und `number:205`).
- **Manueller Zählerabgleich per Konsole & HTTP-Endpoint:** Neue Funktion `setMeterValues(valuesObj)` sowie integrierter HTTP-Endpoint `/script/<SCRIPT-ID>/netmeter` (`GET` für Status/Query-Updates, `POST` mit JSON-Body, optionaler Token-Schutz über `SETTINGS.httpApiToken`).
- **Home-Assistant-Integration:** Beispiel für `rest_command` und Dashboard-Button in der `README.md`.

### Verbesserungen & Fehlerbehebungen
- **MQTT- & KVS-Start-Fallback:** Ist MQTT aktiviert, der Broker beim Booten aber offline, läuft die Messung und die lokale Aktualisierung der Virtual Components nach `mqttSyncTimeoutMs` normal weiter.
- **Sauberer NTP-Abgleich nach Stromausfall:** Tages- und Monatswerte werden erst gegen das aktuelle Datum geprüft, sobald NTP eine gültige Zeit (`>= 2024`) liefert.
- **Flash-Schonung & Widget-Tracking:** Periodisches `Script.storage`-Backup nur bei Änderung (`ramSyncMinutes: 5`) und getrenntes `lastWidgetWh`-Tracking für Virtual Components unabhängig vom MQTT-Status.

### Upgrade von v2.0.0
1. Bestehenden Skript-Code auf dem Shelly Pro 3EM durch `netmeter_pro_3em.js` (`v2.1.0`) ersetzen, speichern und neu starten.
2. Vorhandene Gesamt- und Tageszähler werden automatisch aus `Script.storage`, `KVS` und retained MQTT übernommen; die beiden Monatszähler starten ab dem Update oder können direkt über `/script/<SCRIPT-ID>/netmeter` bzw. `setMeterValues(...)` auf den aktuellen Monatswert gesetzt werden.
3. Optional für die Shelly App unter **Components → Virtual Components** zwei weitere *Number*-Komponenten (`number:204` und `number:205`, Einheit `kWh`, Ansicht `Label`) anlegen.
