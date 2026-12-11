# Hermanos BBQ for Home Assistant

This is a separate Home Assistant custom integration. It does not depend on or
modify the existing PWA. It provides six native temperature sensors using the
Pi grill-server's live WebSocket feed, so the ESP32 and Pi gateway can continue
to arbitrate thermometer Bluetooth access. It does **not** replace cook
tracking, recipes, alerts, AI, or migrate existing history and photos. Keep the
existing app and back up its data.

## Installation

1. Copy this project's `custom_components/hermanos_bbq` directory into
   `<home-assistant-config>/custom_components/hermanos_bbq` and restart Home
   Assistant.
2. On the Pi, obtain the TLS certificate fingerprint used by `grill-server`:

   ```sh
   cert="$(sudo awk -F= '$1=="BBQ_TLS_CERT" {print substr($0,index($0,"=")+1); exit}' /etc/bbq/bbq.env)"
   sudo openssl x509 -in "$cert" -noout -fingerprint -sha256
   unset cert
   ```

3. In **Settings > Devices & services > Add integration**, select **Hermanos
   BBQ** and enter:
   - The Pi's LAN IP address or hostname and port `8080`.
   - The `BBQ_API_TOKEN` value from `/etc/bbq/bbq.env` (not the ESP32 token).
   - The certificate fingerprint printed above; copy only the value after `=`.
     Colons are accepted.
4. Add the six temperature entities to a dashboard. Disconnected probes are
   unavailable; the Pi feed clears stale readings after 10 seconds. Home
   Assistant records sensor history according to its recorder settings.

## Native dashboard

This repository includes a Lovelace dashboard configuration at
[`dashboards/bbq.yaml`](dashboards/bbq.yaml). In Home Assistant, create a
dashboard from **Settings > Dashboards**, open its **Raw configuration editor**,
and paste the file contents. The starter view shows the current Dome and Meat
readings plus their 24-hour history; it uses the entity IDs from this setup.

The integration authenticates with an HTTP Bearer header and verifies the
server's TLS certificate against the configured SHA-256 fingerprint. The token
is not included in the WebSocket URL. If the Pi certificate is renewed, remove
and re-add the integration with the new fingerprint.

Keep `grill-server` and `btgateway` running on the Pi. If an older version of
this integration is already configured to connect directly to the thermometer
over Bluetooth, remove that entry before adding the Pi-server integration; the
thermometer only supports one Bluetooth connection at a time.

## Tests

From this directory, run `python -m unittest discover -s tests -v`. These tests
cover protocol decoding and the Bluetooth lifecycle with mocks; they are not an
end-to-end Home Assistant or hardware test.
