import asyncio
import json
import websockets
import os
from bleak import BleakClient, BleakScanner

# Optional: pin a specific thermometer (MAC address). When unset, the gateway
# scans for the first device advertising the thermometer service.
DEVICE_ADDRESS = os.environ.get("BBQ_BLE_ADDRESS", "").strip() or None
SERVICE_UUID = "0000ffb0-0000-1000-8000-00805f9b34fb"
CHAR_UUID = "0000ffb2-0000-1000-8000-00805f9b34fb"
SCAN_SECONDS = 10
ESP32_STARTUP_GRACE_SECONDS = 30

# Bound to localhost only: this feed carries no auth token, so it must
# never be reachable from the network, only from grill-server on this Pi.
BIND_HOST = "127.0.0.1"
BIND_PORT = 8765

clients = set()
esp32_priority_active = False
gateway_can_scan = asyncio.Event()
gateway_can_scan.set()

async def websocket_handler(websocket):
    global esp32_priority_active
    clients.add(websocket)
    print(f"Web client connected ({len(clients)} total)")

    try:
        async for message in websocket:
            try:
                command = json.loads(message)
            except json.JSONDecodeError as error:
                print(f"Invalid gateway control message: {error}")
                continue

            if not isinstance(command, dict) or command.get("type") != "esp32-priority":
                continue

            active = command.get("active")
            if not isinstance(active, bool):
                print("Invalid ESP32 priority command")
                continue
            if active == esp32_priority_active:
                continue

            esp32_priority_active = active
            if active:
                gateway_can_scan.clear()
                print("ESP32 is active; Pi BLE gateway yielding")
            else:
                gateway_can_scan.set()
                print("ESP32 is inactive; Pi BLE gateway may connect")
    finally:
        clients.remove(websocket)
        print(f"Web client disconnected ({len(clients)} total)")

async def broadcast(data):
    if clients:
        await asyncio.gather(
            *(client.send(json.dumps(data)) for client in clients),
            return_exceptions=True
        )

def decode_ble_packet(data):
    """
    Decode BLE packet using same logic as bluetooth.js
    Probe slots at byte offsets: 2, 4, 6, 8, 10, 12
    """
    bytes_array = bytearray(data)

    if len(bytes_array) < 14:
        print(f"Packet too short: {len(bytes_array)} bytes")
        return None

    probes = {}
    probe_slots = [
        {"id": 1, "offset": 2, "key": "dome"},
        {"id": 2, "offset": 4, "key": "probe1"},
        {"id": 3, "offset": 6, "key": "probe2"},
        {"id": 4, "offset": 8, "key": "probe3"},
        {"id": 5, "offset": 10, "key": "probe4"},
        {"id": 6, "offset": 12, "key": "probe5"}
    ]

    for slot in probe_slots:
        offset = slot["offset"]
        probe_id = slot["id"]

        high = bytes_array[offset]
        low = bytes_array[offset + 1]

        raw = (high << 8) | low

        # 0 is a dropout sample: omit it so the last good reading is kept.
        # 0xFFFF means the probe is gone: send null so clients clear it.
        if raw == 0:
            continue
        if raw == 0xFFFF:
            probes[slot["key"]] = None
            print(f"Probe {probe_id}: disconnected")
            continue

        temperature = raw / 10
        probes[slot["key"]] = raw

        print(f"Probe {probe_id}: {temperature}°C (raw: {raw})")

    if probes:
        return probes

    return None

def notification_handler(sender, data):
    decoded = decode_ble_packet(data)

    if decoded:
        # For now, we'll add a placeholder
        packet = decoded.copy()

        print(f"Broadcasting: {packet}")

        asyncio.create_task(broadcast(packet))

async def find_device_address():
    if DEVICE_ADDRESS:
        return DEVICE_ADDRESS

    print(f"Scanning {SCAN_SECONDS}s for a thermometer...")
    found = await BleakScanner.discover(timeout=SCAN_SECONDS, return_adv=True)
    for device, adv in found.values():
        name = device.name or adv.local_name or ""
        if SERVICE_UUID in [u.lower() for u in adv.service_uuids] or name.startswith("Grill"):
            print(f"Found {name or 'device'} at {device.address}")
            return device.address

    return None

async def bluetooth_task():
    print(
        f"Waiting {ESP32_STARTUP_GRACE_SECONDS}s for ESP32 before Pi BLE fallback..."
    )
    await asyncio.sleep(ESP32_STARTUP_GRACE_SECONDS)

    while True:
        await gateway_can_scan.wait()
        try:
            address = await find_device_address()
            if esp32_priority_active:
                continue
            if not address:
                print("No thermometer found; is it on and not connected to another app?")
                await asyncio.sleep(5)
                continue

            if esp32_priority_active:
                continue

            print(f"Connecting to BLE device {address}...")

            async with BleakClient(address) as client:
                if esp32_priority_active:
                    print("ESP32 became active; closing Pi BLE connection")
                    continue

                print("BLE connected")

                await client.start_notify(
                    CHAR_UUID,
                    notification_handler
                )

                while client.is_connected and not esp32_priority_active:
                    await asyncio.sleep(1)

                if esp32_priority_active:
                    print("ESP32 became active; releasing thermometer")

        except Exception as e:
            print("BLE error:", e)

        if not esp32_priority_active:
            print("Retrying in 5 seconds...")
            await asyncio.sleep(5)

async def main():
    print(f"Starting WebSocket server on {BIND_HOST}:{BIND_PORT}")

    server = await websockets.serve(
        websocket_handler,
        BIND_HOST,
        BIND_PORT
    )

    asyncio.create_task(bluetooth_task())

    await server.wait_closed()

asyncio.run(main())
