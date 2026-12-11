const { timingSafeEqual } = require("node:crypto");

const READING_ENDPOINT = "/api/esp32/readings";
const HEARTBEAT_ENDPOINT = "/api/esp32/heartbeat";
const MAX_BODY_BYTES = 2048;
const READING_KEYS = new Set(["dome", "probe1", "probe2"]);

class RequestError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

function sendJson(response, statusCode, body, headers = {}) {
    response.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        ...headers
    });
    response.end(JSON.stringify(body));
}

function isAuthorized(request, token) {
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" ||
        !authorization.startsWith("Bearer ")) {
        return false;
    }

    const provided = Buffer.from(authorization.slice(7), "utf8");
    const expected = Buffer.from(token, "utf8");
    return provided.length === expected.length &&
        timingSafeEqual(provided, expected);
}

async function readJsonBody(request) {
    const contentLength = Number(request.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        throw new RequestError(413, "Request body too large");
    }

    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length > MAX_BODY_BYTES) {
            throw new RequestError(413, "Request body too large");
        }
        chunks.push(buffer);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new RequestError(400, "Invalid JSON");
    }
}

function validatePayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new RequestError(400, "Expected a JSON object");
    }

    const keys = Object.keys(payload);
    if (keys.length !== 3 ||
        !Object.hasOwn(payload, "deviceId") ||
        !Object.hasOwn(payload, "sequence") ||
        !Object.hasOwn(payload, "readings")) {
        throw new RequestError(400, "Expected deviceId, sequence, and readings");
    }

    if (typeof payload.deviceId !== "string" ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(payload.deviceId)) {
        throw new RequestError(400, "Invalid deviceId");
    }
    if (!Number.isSafeInteger(payload.sequence) || payload.sequence < 1) {
        throw new RequestError(400, "sequence must be a positive safe integer");
    }

    const readings = payload.readings;
    if (!readings || typeof readings !== "object" || Array.isArray(readings)) {
        throw new RequestError(400, "readings must be an object");
    }

    const readingKeys = Object.keys(readings);
    if (readingKeys.length === 0 ||
        readingKeys.some(key => !READING_KEYS.has(key))) {
        throw new RequestError(
            400,
            "readings must contain dome, probe1, or probe2"
        );
    }

    for (const [key, value] of Object.entries(readings)) {
        if (value !== null &&
            (!Number.isSafeInteger(value) || value < 1 || value > 0xFFFE)) {
            throw new RequestError(
                400,
                `${key} must be null or a raw temperature from 1 to 65534`
            );
        }
    }

    return {
        deviceId: payload.deviceId,
        sequence: payload.sequence,
        readings: { ...readings }
    };
}

function validateHeartbeat(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        Object.keys(payload).length !== 1 ||
        !Object.hasOwn(payload, "deviceId")) {
        throw new RequestError(400, "Expected only deviceId");
    }

    if (typeof payload.deviceId !== "string" ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(payload.deviceId)) {
        throw new RequestError(400, "Invalid deviceId");
    }

    return payload.deviceId;
}

function createEsp32IngestHandler({
    token,
    tlsEnabled,
    onReading,
    onHeartbeat = () => {},
    logger = console
}) {
    return async function handleEsp32Request(request, response) {
        const pathname = String(request.url || "").split("?", 1)[0];
        const isHeartbeat = pathname === HEARTBEAT_ENDPOINT;
        if (pathname !== READING_ENDPOINT && !isHeartbeat) {
            request.resume();
            sendJson(response, 404, { error: "Not found" });
            return;
        }
        if (request.method !== "POST") {
            request.resume();
            sendJson(
                response,
                405,
                { error: "Method not allowed" },
                { Allow: "POST" }
            );
            return;
        }
        if (!tlsEnabled) {
            request.resume();
            sendJson(response, 503, { error: "HTTPS is required for ESP32 ingest" });
            return;
        }
        if (!request.socket || request.socket.encrypted !== true) {
            request.resume();
            sendJson(response, 426, { error: "Use HTTPS" });
            return;
        }
        if (typeof token !== "string" || token.length === 0) {
            request.resume();
            sendJson(response, 503, { error: "ESP32 ingest is not configured" });
            return;
        }
        if (!isAuthorized(request, token)) {
            request.resume();
            sendJson(response, 401, { error: "Unauthorized" });
            return;
        }

        const contentType = request.headers["content-type"];
        if (typeof contentType !== "string" ||
            !/^application\/json(?:\s*;|$)/i.test(contentType)) {
            request.resume();
            sendJson(response, 415, { error: "Content-Type must be application/json" });
            return;
        }

        try {
            const body = await readJsonBody(request);
            if (isHeartbeat) {
                const deviceId = validateHeartbeat(body);
                onHeartbeat(deviceId);
                sendJson(response, 202, { status: "heartbeat accepted" });
                return;
            }

            const payload = validatePayload(body);
            const result = onReading(payload);
            if (result === false) {
                sendJson(response, 409, { error: "Sequence is older than the last accepted reading" });
                return;
            }
            if (result === "duplicate") {
                sendJson(response, 200, { status: "duplicate" });
                return;
            }
            sendJson(response, 202, { status: "accepted" });
        } catch (error) {
            if (error instanceof RequestError) {
                sendJson(response, error.statusCode, { error: error.message });
                return;
            }

            logger.error("Unable to accept ESP32 reading", error);
            sendJson(response, 500, { error: "Unable to accept reading" });
        }
    };
}

module.exports = {
    createEsp32IngestHandler
};
