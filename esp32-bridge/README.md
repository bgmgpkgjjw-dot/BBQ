# ESP32 BLE-to-Wi-Fi bridge

This prototype targets an ESP32-WROOM-32 with 4 MB flash. It scans for the
thermometer using the existing Pi gateway's discovery rule, connects to
service `FFB0`, subscribes to notification characteristic `FFB2`, and prints
raw packets plus decoded probe slots to serial at 115200 baud.

PlatformIO installs the NimBLE-Arduino dependency from `platformio.ini` when
building.

The decoder mirrors the existing PWA/Pi packet format: six big-endian
temperature values in tenths of a degree at byte offsets 2, 4, 6, 8, 10, and
12. A raw value of `0` is a no-update sample; `0xFFFF` means disconnected.

Build with PlatformIO:

```sh
pio run
```

The packet decoder's host-side checks can be run with a C++ compiler:

```sh
g++ -std=c++11 test/packet_decoder_test.cpp -o /tmp/bbq-packet-test
/tmp/bbq-packet-test
```

## Wi-Fi forwarding configuration

Copy `include/config.example.h` to `include/config.h` and set the Wi-Fi network,
the HTTPS endpoint URL, the `BBQ_ESP32_TOKEN` from the Pi's
`/etc/bbq/bbq.env`, and the CA certificate that validates the Pi's TLS
certificate. Keep `config.h` private; it is git-ignored. The URL hostname must
match the certificate and resolve on the ESP32's network. Certificate
verification is required; the firmware does not use an insecure TLS fallback.

The firmware queues BLE notifications outside the BLE callback, forwards
`dome`, `probe1`, and `probe2` as raw tenths of a degree Celsius, retries
transient HTTPS failures with the same sequence, and reserves sequence ranges
in NVS so a reboot does not reuse an accepted sequence. Probe slots 4–6 are
decoded and printed but are not yet sent because the Pi storage schema
currently accepts only three slots.

It also sends an authenticated HTTPS heartbeat every 10 seconds, including
while scanning or waiting to connect. The Pi uses this to give the ESP32
priority and coordinate automatic handoff with its Bluetooth gateway.

Build with PlatformIO:

```sh
pio run
```

Uploading replaces the board's existing firmware and partition layout. Only
upload if you intend to repurpose the board. The thermometer may need to be
disconnected from other Bluetooth clients because it accepts one BLE client at
a time.
