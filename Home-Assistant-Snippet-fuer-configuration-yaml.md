\Home-Assistant-Snippet (configuration.yaml)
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
