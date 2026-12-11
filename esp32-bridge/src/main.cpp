#include <Arduino.h>
#include <HTTPClient.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>

#include <cstdio>
#include <cstring>
#include <string>

#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

#if __has_include("config.h")
#include "config.h"
#else
#include "config.example.h"
#endif

#include "packet_decoder.h"

namespace {

const BLEUUID kThermometerService(
    "0000ffb0-0000-1000-8000-00805f9b34fb"
);
const BLEUUID kNotifyCharacteristic(
    "0000ffb2-0000-1000-8000-00805f9b34fb"
);
constexpr size_t kForwardedProbeCount = 3;
constexpr size_t kMaximumRawPacketLength = 64;
constexpr UBaseType_t kPacketQueueLength = 8;
constexpr uint64_t kSequenceBlockSize = 1024;
constexpr uint64_t kMaximumSafeSequence = 9007199254740991ULL;
constexpr uint32_t kWifiRetryIntervalMs = 10000;
constexpr uint32_t kHeartbeatIntervalMs = 10000;
constexpr char kReadingsPath[] = "/api/esp32/readings";
constexpr char kHeartbeatPath[] = "/api/esp32/heartbeat";

struct PendingPacket {
    size_t packetLength;
    size_t rawLength;
    uint8_t raw[kMaximumRawPacketLength];
    bbq::ProbeReading readings[bbq::kProbeCount];
};

NimBLEScan* scanner = nullptr;
NimBLEClient* client = nullptr;
NimBLEAddress discoveredAddress;
bool hasDiscoveredAddress = false;
volatile bool scanFinished = false;
QueueHandle_t packetQueue = nullptr;
Preferences preferences;
uint64_t nextSequenceValue = 0;
uint64_t reservedSequenceEnd = 0;
uint32_t lastWifiAttempt = 0;
uint32_t lastHeartbeatAttempt = 0;
bool forwardingEnabled = false;
bool wifiWasConnected = false;
bool heartbeatAccepted = false;
std::string deviceId;

bool hasForwardingConfig() {
    return std::strlen(BBQ_WIFI_SSID) > 0 &&
        std::strlen(BBQ_SERVER_URL) > 0 &&
        std::strncmp(BBQ_SERVER_URL, "https://", 8) == 0 &&
        std::strlen(BBQ_DEVICE_TOKEN) > 0 &&
        std::strstr(BBQ_SERVER_CA, "-----BEGIN CERTIFICATE-----") != nullptr;
}

bool reserveSequenceBlock() {
    const uint64_t lastReserved = preferences.getULong64("sequenceEnd", 0);
    if (lastReserved > kMaximumSafeSequence - kSequenceBlockSize) {
        return false;
    }

    reservedSequenceEnd = lastReserved + kSequenceBlockSize;
    if (preferences.putULong64("sequenceEnd", reservedSequenceEnd) !=
        sizeof(reservedSequenceEnd)) {
        return false;
    }

    // Reserve sequence ranges in NVS so ordinary readings do not write flash.
    nextSequenceValue = lastReserved + 1;
    return true;
}

bool nextSequence(uint64_t& sequence) {
    if (nextSequenceValue == 0 || nextSequenceValue > reservedSequenceEnd) {
        if (!reserveSequenceBlock()) {
            return false;
        }
    }

    sequence = nextSequenceValue++;
    return true;
}

void makeDeviceId() {
    const uint64_t mac = ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL;
    char value[24];
    std::snprintf(
        value,
        sizeof(value),
        "esp32-%012llX",
        static_cast<unsigned long long>(mac)
    );
    deviceId = value;
}

void queueNotification(uint8_t* data, size_t length) {
    if (packetQueue == nullptr) {
        return;
    }

    PendingPacket pending{};
    pending.packetLength = length;
    pending.rawLength = length < sizeof(pending.raw) ? length : sizeof(pending.raw);
    std::memcpy(pending.raw, data, pending.rawLength);
    if (!bbq::decodePacket(data, length, pending.readings)) {
        Serial.printf("Packet too short to decode: %u bytes\n",
                      static_cast<unsigned>(length));
        return;
    }

    if (xQueueSend(packetQueue, &pending, 0) != pdTRUE) {
        PendingPacket discarded{};
        xQueueReceive(packetQueue, &discarded, 0);
        if (xQueueSend(packetQueue, &pending, 0) != pdTRUE) {
            Serial.println("BLE reading queue is full; packet dropped");
            return;
        }
        Serial.println("BLE queue full; discarded oldest queued packet");
    }
}

void onNotification(
    NimBLERemoteCharacteristic*,
    uint8_t* data,
    size_t length,
    bool
) {
    queueNotification(data, length);
}

class ThermometerScanner final : public NimBLEScanCallbacks {
    void onResult(const NimBLEAdvertisedDevice* device) override {
        const bool advertisesService =
            device->haveServiceUUID() &&
            device->isAdvertisingService(kThermometerService);
        const std::string name = device->getName();
        const bool hasKnownName = name.rfind("Grill", 0) == 0;
        if (!advertisesService && !hasKnownName) {
            return;
        }

        discoveredAddress = device->getAddress();
        hasDiscoveredAddress = true;
        Serial.printf("Found thermometer candidate %s (%s)\n",
                      name.empty() ? "(unnamed)" : name.c_str(),
                      discoveredAddress.toString().c_str());
    }

    void onScanEnd(const NimBLEScanResults&, int) override {
        scanFinished = true;
    }
};

ThermometerScanner thermometerScanner;

bool connectToThermometer(const NimBLEAddress& address) {
    client = NimBLEDevice::createClient();
    if (!client->connect(address)) {
        Serial.println("Thermometer connection failed");
        NimBLEDevice::deleteClient(client);
        client = nullptr;
        return false;
    }

    NimBLERemoteService* service = client->getService(kThermometerService);
    if (service == nullptr) {
        Serial.println("Thermometer service FFB0 not found");
        client->disconnect();
        NimBLEDevice::deleteClient(client);
        client = nullptr;
        return false;
    }

    NimBLERemoteCharacteristic* characteristic =
        service->getCharacteristic(kNotifyCharacteristic);
    if (characteristic == nullptr || !characteristic->canNotify()) {
        Serial.println("Notify characteristic FFB2 not available");
        client->disconnect();
        NimBLEDevice::deleteClient(client);
        client = nullptr;
        return false;
    }

    if (!characteristic->subscribe(true, onNotification)) {
        Serial.println("Could not subscribe to thermometer notifications");
        client->disconnect();
        NimBLEDevice::deleteClient(client);
        client = nullptr;
        return false;
    }

    Serial.println("Connected; listening for thermometer notifications");
    return true;
}

void scanAndConnect() {
    hasDiscoveredAddress = false;
    scanFinished = false;
    Serial.println("Scanning for thermometer...");
    if (!scanner->start(5000, false)) {
        Serial.println("Could not start BLE scan; retrying shortly");
        delay(3000);
        return;
    }

    const uint32_t scanStartedAt = millis();
    while (!scanFinished && millis() - scanStartedAt < 6000) {
        delay(10);
    }
    if (!scanFinished) {
        scanner->stop();
        Serial.println("BLE scan did not complete; retrying shortly");
        delay(3000);
        return;
    }

    if (!hasDiscoveredAddress) {
        Serial.println("No matching thermometer found; retrying shortly");
        delay(3000);
        return;
    }

    if (!connectToThermometer(discoveredAddress)) {
        delay(3000);
    }
}

bool buildPayload(const PendingPacket& pending, uint64_t sequence, String& body) {
    const char* keys[kForwardedProbeCount] = { "dome", "probe1", "probe2" };
    bool hasReading = false;
    for (size_t i = 0; i < kForwardedProbeCount; ++i) {
        hasReading |= pending.readings[i].state != bbq::ProbeState::NoUpdate;
    }
    if (!hasReading) {
        return false;
    }

    char sequenceText[24];
    std::snprintf(
        sequenceText,
        sizeof(sequenceText),
        "%llu",
        static_cast<unsigned long long>(sequence)
    );

    body = "{\"deviceId\":\"";
    body += deviceId.c_str();
    body += "\",\"sequence\":";
    body += sequenceText;
    body += ",\"readings\":{";

    bool first = true;
    for (size_t i = 0; i < kForwardedProbeCount; ++i) {
        const bbq::ProbeReading& reading = pending.readings[i];
        if (reading.state == bbq::ProbeState::NoUpdate) {
            continue;
        }
        if (!first) {
            body += ',';
        }
        first = false;
        body += '"';
        body += keys[i];
        body += "\":";

        if (reading.state == bbq::ProbeState::Disconnected) {
            body += "null";
        } else {
            body += String(reading.raw);
        }
    }

    body += "}}";
    return true;
}

void printPacket(const PendingPacket& pending) {
    Serial.printf("Notification (%u bytes): ",
                  static_cast<unsigned>(pending.packetLength));
    for (size_t i = 0; i < pending.rawLength; ++i) {
        Serial.printf("%02X%s", pending.raw[i],
                      i + 1 == pending.rawLength ? "\n" : " ");
    }

    for (size_t i = 0; i < bbq::kProbeCount; ++i) {
        Serial.printf("Slot %u: ", static_cast<unsigned>(i + 1));
        switch (pending.readings[i].state) {
            case bbq::ProbeState::NoUpdate:
                Serial.println("no update");
                break;
            case bbq::ProbeState::Disconnected:
                Serial.println("disconnected");
                break;
            case bbq::ProbeState::Reading:
                Serial.printf("%.1f C (raw %u)\n",
                              pending.readings[i].raw / 10.0f,
                              pending.readings[i].raw);
                break;
        }
        if (i >= kForwardedProbeCount &&
            pending.readings[i].state != bbq::ProbeState::NoUpdate) {
            Serial.println("Not forwarded: Pi storage currently supports 3 slots");
        }
    }
}

bool postJson(const String& url, const String& body) {
    for (unsigned attempt = 1; attempt <= 3; ++attempt) {
        if (WiFi.status() != WL_CONNECTED) {
            Serial.println("Wi-Fi disconnected; reading remains queued");
            return false;
        }

        WiFiClientSecure secureClient;
        secureClient.setCACert(BBQ_SERVER_CA);

        HTTPClient request;
        request.setTimeout(5000);
        if (!request.begin(secureClient, url)) {
            Serial.println("Could not initialize HTTPS request");
            return false;
        }
        request.addHeader("Authorization", String("Bearer ") + BBQ_DEVICE_TOKEN);
        request.addHeader("Content-Type", "application/json");
        const int statusCode = request.POST(body);
        const String error = statusCode < 0
            ? HTTPClient::errorToString(statusCode)
            : String();
        request.end();

        if (statusCode == 202 || statusCode == 200) {
            return true;
        }
        if (statusCode == 409) {
            Serial.println("Pi rejected an old sequence; check ESP32 NVS state");
            return false;
        }
        if (statusCode >= 400 && statusCode < 500 && statusCode != 429) {
            Serial.printf("Pi rejected reading (HTTP %d)\n", statusCode);
            return false;
        }

        if (statusCode < 0) {
            Serial.printf("HTTPS send attempt %u failed: %s (%d)\n",
                          attempt, error.c_str(), statusCode);
        } else {
            Serial.printf("HTTPS send attempt %u failed (HTTP %d)\n",
                          attempt, statusCode);
        }
        if (attempt < 3) {
            delay(500 * attempt);
        }
    }

    return false;
}

bool postPayload(const String& body, uint64_t sequence) {
    if (!postJson(BBQ_SERVER_URL, body)) {
        return false;
    }

    Serial.printf("Pi accepted sequence %llu\n",
                  static_cast<unsigned long long>(sequence));
    return true;
}

String getHeartbeatUrl() {
    String url = BBQ_SERVER_URL;
    if (!url.endsWith(kReadingsPath)) {
        return "";
    }
    url.remove(url.length() - std::strlen(kReadingsPath));
    url += kHeartbeatPath;
    return url;
}

void sendHeartbeatIfDue() {
    if (!forwardingEnabled || WiFi.status() != WL_CONNECTED ||
        millis() - lastHeartbeatAttempt < kHeartbeatIntervalMs) {
        return;
    }
    lastHeartbeatAttempt = millis();

    const String url = getHeartbeatUrl();
    if (url.isEmpty()) {
        Serial.println("Cannot derive heartbeat endpoint from BBQ_SERVER_URL");
        return;
    }

    String body = "{\"deviceId\":\"";
    body += deviceId.c_str();
    body += "\"}";
    if (postJson(url, body) && !heartbeatAccepted) {
        heartbeatAccepted = true;
        Serial.println("Pi accepted ESP32 priority heartbeat");
    }
}

void processQueuedPacket() {
    if (packetQueue == nullptr || WiFi.status() != WL_CONNECTED) {
        return;
    }

    PendingPacket pending{};
    if (xQueueReceive(packetQueue, &pending, 0) != pdTRUE) {
        return;
    }
    printPacket(pending);

    uint64_t sequence = 0;
    if (!nextSequence(sequence)) {
        Serial.println("Could not reserve a persistent sequence number");
        return;
    }

    String body;
    if (!buildPayload(pending, sequence, body)) {
        Serial.println("No new dome or probe 1-2 reading to forward");
        return;
    }
    postPayload(body, sequence);
}

void maintainWifi() {
    if (!forwardingEnabled) {
        return;
    }

    const bool connected = WiFi.status() == WL_CONNECTED;
    if (connected != wifiWasConnected) {
        Serial.println(connected ? "Wi-Fi connected" : "Wi-Fi disconnected");
        wifiWasConnected = connected;
    }
    if (!connected && millis() - lastWifiAttempt >= kWifiRetryIntervalMs) {
        lastWifiAttempt = millis();
        Serial.println("Retrying Wi-Fi connection");
        WiFi.reconnect();
    }
}

}

void setup() {
    Serial.begin(115200);
    delay(500);
    Serial.println("\nBBQ ESP32 BLE-to-Wi-Fi bridge");
    makeDeviceId();
    Serial.printf("Device ID: %s\n", deviceId.c_str());

    packetQueue = xQueueCreate(kPacketQueueLength, sizeof(PendingPacket));
    if (packetQueue == nullptr) {
        Serial.println("Could not create BLE reading queue");
    }

    forwardingEnabled = hasForwardingConfig();
    if (!forwardingEnabled) {
        Serial.println("Wi-Fi forwarding disabled; add esp32-bridge/include/config.h");
    } else if (!preferences.begin("bbq-bridge", false)) {
        Serial.println("Could not open NVS for sequence tracking; forwarding disabled");
        forwardingEnabled = false;
    } else if (!reserveSequenceBlock()) {
        Serial.println("Could not reserve sequence numbers; forwarding disabled");
        forwardingEnabled = false;
    }

    if (forwardingEnabled) {
        WiFi.mode(WIFI_STA);
        WiFi.persistent(false);
        WiFi.setAutoReconnect(true);
        WiFi.begin(BBQ_WIFI_SSID, BBQ_WIFI_PASSWORD);
        lastWifiAttempt = millis();
        Serial.println("Connecting to configured Wi-Fi");
    }

    NimBLEDevice::init("BBQ ESP32 bridge");
    scanner = NimBLEDevice::getScan();
    scanner->setScanCallbacks(&thermometerScanner, false);
    scanner->setActiveScan(true);
    scanner->setInterval(100);
    scanner->setWindow(99);
}

void loop() {
    maintainWifi();
    processQueuedPacket();
    sendHeartbeatIfDue();

    if (client != nullptr && !client->isConnected()) {
        NimBLEDevice::deleteClient(client);
        client = nullptr;
        Serial.println("Thermometer disconnected");
    }

    if (client == nullptr) {
        scanAndConnect();
    } else {
        delay(25);
    }
}
