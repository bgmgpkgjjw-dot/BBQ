"""Maintain the thermometer connection and publish its readings."""

import asyncio
import json
import logging
import time

import aiohttp
from bleak import BleakClient
from bleak.exc import BleakError
from homeassistant.components import bluetooth
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import NOTIFY_UUID, RETRY_SECONDS, STALE_SECONDS
from .readings import decode_packet, decode_server_readings

_LOGGER = logging.getLogger(__name__)


class Thermometer:
    """A single persistent Bluetooth connection."""

    def __init__(self, hass: HomeAssistant, address: str, signal: str) -> None:
        self.hass = hass
        self.address = address
        self.identity = address
        self.device_name = "Hermanos BBQ thermometer"
        self.bluetooth_address: str | None = address
        self.signal = signal
        self.values: list[float | None] = [None] * 6
        self._last_reading = 0.0
        self._task: asyncio.Task | None = None

    def start(self, entry: ConfigEntry) -> None:
        self._task = entry.async_create_background_task(
            self.hass, self._run(), f"BBQ thermometer {self.address}"
        )

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    @callback
    def _clear(self) -> None:
        self._last_reading = 0.0
        if any(value is not None for value in self.values):
            self.values = [None] * 6
            async_dispatcher_send(self.hass, self.signal)

    @callback
    def _notification(self, _sender: object, data: bytearray) -> None:
        try:
            readings = decode_packet(data)
        except ValueError as error:
            _LOGGER.warning("Invalid thermometer notification: %s", error)
            return
        if not readings:
            return
        for index, value in readings.items():
            self.values[index] = value
        self._last_reading = time.monotonic()
        async_dispatcher_send(self.hass, self.signal)

    async def _run(self) -> None:
        while True:
            try:
                device = bluetooth.async_ble_device_from_address(
                    self.hass, self.address, connectable=True
                )
                if device is None:
                    _LOGGER.debug("Thermometer %s is not currently visible", self.address)
                else:
                    disconnected = asyncio.Event()
                    async with BleakClient(
                        device,
                        disconnected_callback=lambda _client: disconnected.set(),
                        timeout=20,
                    ) as client:
                        await client.start_notify(NOTIFY_UUID, self._notification)
                        _LOGGER.info("Connected to BBQ thermometer %s", self.address)
                        while not disconnected.is_set() and client.is_connected:
                            try:
                                await asyncio.wait_for(disconnected.wait(), timeout=1)
                            except TimeoutError:
                                if self._last_reading and (
                                    time.monotonic() - self._last_reading > STALE_SECONDS
                                ):
                                    self._clear()
            except (BleakError, OSError, TimeoutError) as error:
                _LOGGER.warning("BBQ thermometer %s connection failed: %s", self.address, error)
            finally:
                self._clear()
            await asyncio.sleep(RETRY_SECONDS)


class PiGrillServer:
    """Receive live thermometer readings from the authenticated Pi WebSocket."""

    def __init__(
        self,
        hass: HomeAssistant,
        host: str,
        port: int,
        token: str,
        certificate_fingerprint: str,
        signal: str,
    ) -> None:
        self.hass = hass
        self.host = host
        self.port = port
        self.identity = f"{host}:{port}"
        self.device_name = "Hermanos BBQ Pi bridge"
        self.bluetooth_address: str | None = None
        self.signal = signal
        self.values: list[float | None] = [None] * 6
        self._url = f"wss://{host}:{port}/"
        self._headers = {"Authorization": f"Bearer {token}"}
        self._ssl = aiohttp.Fingerprint(bytes.fromhex(certificate_fingerprint))
        self._task: asyncio.Task | None = None

    def start(self, entry: ConfigEntry) -> None:
        self._task = entry.async_create_background_task(
            self.hass, self._run(), f"BBQ Pi server {self.host}:{self.port}"
        )

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    @callback
    def _apply_message(self, message: str) -> None:
        try:
            payload = json.loads(message)
            readings = decode_server_readings(payload)
        except (json.JSONDecodeError, ValueError) as error:
            _LOGGER.warning("Invalid reading from BBQ Pi server: %s", error)
            return

        changed = False
        for index, value in readings.items():
            if self.values[index] != value:
                self.values[index] = value
                changed = True
        if changed:
            async_dispatcher_send(self.hass, self.signal)

    @callback
    def _clear(self) -> None:
        if any(value is not None for value in self.values):
            self.values = [None] * 6
            async_dispatcher_send(self.hass, self.signal)

    async def _run(self) -> None:
        session = async_get_clientsession(self.hass)
        while True:
            try:
                async with session.ws_connect(
                    self._url,
                    headers=self._headers,
                    ssl=self._ssl,
                    heartbeat=20,
                ) as websocket:
                    _LOGGER.info("Connected to BBQ Pi server %s:%s", self.host, self.port)
                    async for message in websocket:
                        if message.type == aiohttp.WSMsgType.TEXT:
                            self._apply_message(message.data)
                        elif message.type == aiohttp.WSMsgType.ERROR:
                            error = websocket.exception()
                            if error is not None:
                                raise error
            except (aiohttp.ClientError, OSError, TimeoutError) as error:
                _LOGGER.warning(
                    "BBQ Pi server %s:%s connection failed: %s",
                    self.host,
                    self.port,
                    error,
                )
            finally:
                self._clear()
            await asyncio.sleep(RETRY_SECONDS)
