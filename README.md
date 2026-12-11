# Hermanos BBQ

A grill-monitoring PWA with a Raspberry Pi backend (Bluetooth gateway, live relay, cook history storage, optional AI recipe help).

## Quick start (Raspberry Pi)

1. Clone this repo onto the Pi, e.g. `git clone <repo-url> ~/BBQ`.
2. Run the installer:
   ```
   cd ~/BBQ
   sudo ./install.sh
   ```
   It installs dependencies, creates a random API token in `/etc/bbq/bbq.env`, and enables the four services (`btgateway`, `grill-server`, `bbq-storage`, `bbq-web`).
3. The installer prints a pairing link and QR code. Scan it with your phone (or open the link) and confirm; the app saves the server address and token for you. You can also enter them manually in the network settings.

The pairing link contains your API token, so treat it like a password. To pair another device later, rerun `sudo ./install.sh` (it keeps your existing token and reprints the link).

Optional installer env vars: `BBQ_USER`, `BBQ_DATA_DIR` (default `~/bbq-data`), `BBQ_TLS_CERT`, `BBQ_TLS_KEY`, `OPENROUTER_API_KEY`.

## Try it without hardware

On first launch the welcome screen offers a **demo** with a simulated cook. It can be toggled later in Settings > Demo mode, and the welcome screen can be reopened from there.

## Cook-time forecast

The live ETA estimates when the meat probe will reach its target. It uses recent meat readings and the average dome temperature, assuming the current heating conditions continue; it does not account for cut, weight, wrapping, or future stalls. Small changes in dome readings are not fitted as changes in the meat's heating rate. If the heating model cannot be fitted, the app uses the recent meat-temperature trend instead.

The forecast needs at least six recent readings over 12 minutes and waits when the meat probe is disconnected or stale, or its latest recorded reading is over 10 minutes old. It reports a stall or an estimate exceeding 24 hours instead of displaying an ETA in those cases. An ETA is not a guarantee of doneness.

## HTTPS

iOS requires HTTPS for service workers and notifications. Add `BBQ_TLS_CERT` and `BBQ_TLS_KEY` (paths) to `/etc/bbq/bbq.env` and restart the services:

```
sudo systemctl restart bbq-web grill-server bbq-storage
```

## ESP32 bridge ingest (prototype)

The grill server accepts ESP32 readings at `POST /api/esp32/readings` only over
HTTPS. It uses a dedicated `BBQ_ESP32_TOKEN`; the installer creates one in
`/etc/bbq/bbq.env`. The token is separate from the PWA token. Keep it secret,
and configure a TLS certificate before enabling the bridge. The ESP32 firmware
must validate that certificate; do not disable certificate verification.

Requests use a bearer token and JSON body with a stable device ID and strictly
increasing sequence number:

```json
{
  "deviceId": "esp32-bridge-1",
  "sequence": 1,
  "readings": {
    "dome": 220,
    "probe1": 165,
    "probe2": null
  }
}
```

Send `Authorization: Bearer <BBQ_ESP32_TOKEN>` and
`Content-Type: application/json` headers.

Temperatures are raw tenths of a degree Celsius; `null` means disconnected.
Omit a field when there is no new sample. The current storage schema accepts
`dome`, `probe1`, and `probe2`; unsupported probe fields are rejected. The
Pi stores the last sequence per device, acknowledges an exact retry without
recording it twice, and rejects older requests. The device must keep its
sequence increasing across restarts.

The ESP32 also sends an authenticated heartbeat every 10 seconds. The Pi gives
the ESP32 first priority: the Bluetooth gateway waits 30 seconds at startup,
yields when ESP32 heartbeats arrive, and resumes BLE scanning after 30 seconds
without a heartbeat. When the ESP32 returns, the gateway releases the
thermometer so the ESP32 can reconnect. The gateway must be running for this
automatic fallback; the installer enables it separately from `grill-server`.

## Home Assistant

The Home Assistant custom integration receives live readings from the Pi
server over authenticated WSS, preserving ESP32/Pi Bluetooth failover. See
[home-assistant/README.md](home-assistant/README.md) for installation and
certificate-fingerprint setup.

## AI features

Set your own `OPENROUTER_API_KEY` in `/etc/bbq/bbq.env` to enable AI recipe suggestions.

The assistant uses free OpenRouter models only: it tries a pinned list in order and falls back when one is rate limited or answers badly. Override the list with `OPENROUTER_MODELS` (comma separated, best first) in the same file. Only what you type in the assistant is sent to the provider, never your cook history or notes. Free models are rate limited, so the app shows a "Try again" button when the limit is hit. After updating, restart the storage service.

## Bluetooth thermometer

The Pi gateway auto-detects a thermometer advertising the `ffb0` service (or named `Grill…`). To pin a specific unit, add `BBQ_BLE_ADDRESS=AA:BB:CC:DD:EE:FF` to `/etc/bbq/bbq.env` and run `sudo systemctl restart btgateway`. The thermometer accepts one connection at a time, so close other apps first.

The dashboard reports the Pi connection separately from thermometer readings. “Thermometer not connected or no readings” means the Pi is reachable but has no recent readings; it does not confirm the thermometer's Bluetooth connection state.

Direct phone Bluetooth needs a Web Bluetooth browser (Chrome on Android, Bluefy on iOS) and lists all nearby devices.

## Ports

| Service | Port |
|---|---|
| bbq-web (app) | 3000 |
| grill-server (live data) | 8080 |
| bbq-storage (history) | 8090 |
| btgateway (localhost only) | 8765 |
