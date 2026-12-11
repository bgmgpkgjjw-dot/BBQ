"""Decode the thermometer's notification packets."""

from .const import SERVER_READING_KEYS


def decode_packet(data: bytes | bytearray) -> dict[int, float | None]:
    """Return changed probe values in Celsius; missing slots are dropouts."""
    if len(data) < 14:
        raise ValueError(f"Thermometer packet is too short: {len(data)} bytes")

    readings: dict[int, float | None] = {}
    for index in range(6):
        offset = 2 + index * 2
        raw = (data[offset] << 8) | data[offset + 1]
        if raw == 0:
            continue
        readings[index] = None if raw == 0xFFFF else raw / 10
    return readings


def decode_server_readings(payload: object) -> dict[int, float | None]:
    """Decode raw tenths-Celsius values from the Pi grill-server."""
    if not isinstance(payload, dict):
        raise ValueError("Grill server message must be a JSON object")

    readings: dict[int, float | None] = {}
    for index, key in enumerate(SERVER_READING_KEYS):
        if key not in payload:
            continue

        raw = payload[key]
        if raw is None:
            readings[index] = None
        elif isinstance(raw, int) and not isinstance(raw, bool) and 1 <= raw <= 0xFFFE:
            readings[index] = raw / 10
        else:
            raise ValueError(f"Invalid raw temperature for {key}")

    return readings
