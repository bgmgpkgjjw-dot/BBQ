const { WebSocketServer } = require("ws");
const WebSocket = require("ws");
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { createEsp32IngestHandler } = require("./esp32-ingest");
const { createEsp32ReadingWriter } = require("./esp32-store");

const port = Number(process.env.BBQ_GRILL_PORT || 8080);
const apiToken = process.env.BBQ_API_TOKEN || null;
const esp32Token = process.env.BBQ_ESP32_TOKEN || null;
const dataDirectory = process.env.BBQ_DATA_DIR || path.join(require("os").homedir(), "bbq-data");
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // keep 30 days of raw readings
const ESP32_HEARTBEAT_STALE_MS = 30_000;
const ESP32_STARTUP_GRACE_MS = 30_000;
const serverStartedAt = Date.now();

// iOS Safari requires HTTPS (wss) for a page loaded over https to open a socket at all.
const tlsCertPath = process.env.BBQ_TLS_CERT || null;
const tlsKeyPath = process.env.BBQ_TLS_KEY || null;
const tlsOptions = tlsCertPath && tlsKeyPath
    ? { cert: fs.readFileSync(tlsCertPath), key: fs.readFileSync(tlsKeyPath) }
    : null;

fs.mkdirSync(dataDirectory, { recursive: true });
const db = new Database(path.join(dataDirectory, "bbq.db"));
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.exec(`
    CREATE TABLE IF NOT EXISTS temperature_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        dome INTEGER,
        probe1 INTEGER,
        probe2 INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_temperature_log_timestamp ON temperature_log (timestamp);
    CREATE TABLE IF NOT EXISTS esp32_ingest_state (
        device_id TEXT PRIMARY KEY,
        last_sequence INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
`);
const insertReading = db.prepare(
    "INSERT INTO temperature_log (timestamp, dome, probe1, probe2) VALUES (?, ?, ?, ?)"
);
const pruneOldReadings = db.prepare("DELETE FROM temperature_log WHERE timestamp < ?");
const writeEsp32Reading = createEsp32ReadingWriter(db, insertReading);

function recordReading(data) {
    try {
        insertReading.run(
            Date.now(),
            data.dome ?? null,
            data.probe1 ?? null,
            data.probe2 ?? null
        );
    } catch (error) {
        console.error("Unable to record temperature reading", error);
    }
}

function prune() {
    try {
        pruneOldReadings.run(Date.now() - RETENTION_MS);
    } catch (error) {
        console.error("Unable to prune old temperature readings", error);
    }
}
prune();
setInterval(prune, 24 * 60 * 60 * 1000);

// Placeholder until real data arrives from btgateway; null explicitly signals "no reading yet"
// so the client clears any stale display instead of showing a fake/frozen temperature.
let latestData = {
    dome: null,
    probe1: null,
    probe2: null,
};
let lastReceivedAt = 0;
const READING_STALE_MS = 10000;
let btgw = null;
let lastEsp32HeartbeatAt = 0;
let esp32PriorityActive = false;
let lastGatewayPriorityCommand = null;

function setGatewayEsp32Priority(active) {
    if (!btgw || btgw.readyState !== WebSocket.OPEN ||
        lastGatewayPriorityCommand === active) {
        return;
    }

    btgw.send(JSON.stringify({
        type: "esp32-priority",
        active
    }), error => {
        if (error) {
            console.error("Unable to notify btgateway of ESP32 priority", error);
            lastGatewayPriorityCommand = null;
        }
    });
    lastGatewayPriorityCommand = active;
}

function recordEsp32Heartbeat(deviceId) {
    lastEsp32HeartbeatAt = Date.now();
    if (!esp32PriorityActive) {
        esp32PriorityActive = true;
        console.log(`ESP32 ${deviceId} active; Pi Bluetooth gateway yielding`);
    }
    setGatewayEsp32Priority(true);
}

function updateEsp32GatewayPriority() {
    const now = Date.now();
    const isActive = lastEsp32HeartbeatAt > 0 &&
        now - lastEsp32HeartbeatAt < ESP32_HEARTBEAT_STALE_MS;

    if (isActive) {
        if (!esp32PriorityActive) {
            esp32PriorityActive = true;
            console.log("ESP32 heartbeat resumed; Pi Bluetooth gateway yielding");
        }
        setGatewayEsp32Priority(true);
        return;
    }

    if (esp32PriorityActive) {
        esp32PriorityActive = false;
        console.log("ESP32 heartbeat stale; Pi Bluetooth gateway may take over");
    }
    if (now - serverStartedAt >= ESP32_STARTUP_GRACE_MS) {
        setGatewayEsp32Priority(false);
    }
}

console.log(`Grill server starting on port ${port}${apiToken ? " (token required)" : " (no token configured)"}`);
console.log(
    esp32Token && tlsOptions
        ? "ESP32 HTTPS ingest enabled"
        : "ESP32 ingest disabled (requires BBQ_ESP32_TOKEN and TLS)"
);

const esp32IngestHandler = createEsp32IngestHandler({
    token: esp32Token,
    tlsEnabled: Boolean(tlsOptions),
    onHeartbeat(deviceId) {
        recordEsp32Heartbeat(deviceId);
    },
    onReading({ deviceId, sequence, readings }) {
        recordEsp32Heartbeat(deviceId);
        const nextData = { ...latestData, ...readings };
        const receivedAt = Date.now();
        const accepted = writeEsp32Reading(
            deviceId,
            sequence,
            receivedAt,
            nextData
        );
        if (accepted === "duplicate") {
            return "duplicate";
        }
        if (!accepted) {
            return false;
        }

        latestData = nextData;
        lastReceivedAt = receivedAt;
        console.log(`Accepted ESP32 reading from ${deviceId}`);
        return true;
    }
});
setInterval(updateEsp32GatewayPriority, 1000);

const httpServer = tlsOptions
    ? https.createServer(tlsOptions, esp32IngestHandler)
    : http.createServer(esp32IngestHandler);
httpServer.listen(port, "0.0.0.0");
const wss = new WebSocketServer({ server: httpServer });

// Subscribe to btgateway
function connectToBtgateway() {
    console.log("Connecting to btgateway on :8765...");
    btgw = new WebSocket("ws://localhost:8765");

    btgw.onopen = () => {
        console.log("Connected to btgateway");
        lastGatewayPriorityCommand = null;
        updateEsp32GatewayPriority();
    };

    btgw.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            // Merge instead of replacing. An omitted slot is a dropout (keep the
            // last value); an explicit null is a disconnected probe.
            if (data && typeof data === "object") {
                for (const [key, value] of Object.entries(data)) {
                    if (key === "dome" || key.startsWith("probe")) {
                        latestData[key] = value ?? null;
                    }
                }
            }
            lastReceivedAt = Date.now();
            recordReading(latestData);
            console.log("Received from btgateway:", data);
        } catch (e) {
            console.error("Invalid JSON from btgateway:", e);
        }
    };

    btgw.onerror = (error) => {
        console.error("btgateway error:", error);
    };

    btgw.onclose = () => {
        console.log("Disconnected from btgateway, reconnecting in 5s...");
        setTimeout(connectToBtgateway, 5000);
    };
}

// Start listening to btgateway
connectToBtgateway();

// Broadcast to all PWA clients
setInterval(() => {
    // Once btgateway has gone quiet (probe off/out of range), stop re-sending the
    // cached reading as if it were live - broadcast nulls instead.
    const isStale = Date.now() - lastReceivedAt > READING_STALE_MS;
    const payload = isStale
        ? { dome: null, probe1: null, probe2: null }
        : latestData;

    wss.clients.forEach(client => {
        if (client.readyState === 1) {
            client.send(JSON.stringify(payload));
        }
    });
}, 1000);

wss.on("connection", (ws, request) => {
    if (apiToken) {
        const requestUrl = new URL(request.url, "http://localhost");
        const providedToken = requestUrl.searchParams.get("token");
        if (providedToken !== apiToken) {
            console.warn("PWA client rejected: invalid or missing token");
            ws.close(4001, "Unauthorized");
            return;
        }
    }

    console.log("PWA client connected");
    ws.on("close", () => console.log("PWA client disconnected"));
});

console.log(`WebSocket server listening on ${tlsOptions ? "wss" : "ws"}://0.0.0.0:${port}`);
