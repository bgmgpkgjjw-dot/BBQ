const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const test = require("node:test");

const { createEsp32IngestHandler } = require("./esp32-ingest");

const token = "test-device-token";
const payload = {
    deviceId: "esp32-test",
    sequence: 1,
    readings: {
        dome: 220,
        probe1: 165,
        probe2: null
    }
};

function makeRequest({
    body = payload,
    authorization = `Bearer ${token}`,
    encrypted = true,
    method = "POST",
    url = "/api/esp32/readings",
    contentType = "application/json"
} = {}) {
    const request = Readable.from([
        typeof body === "string" ? body : JSON.stringify(body)
    ]);
    request.method = method;
    request.url = url;
    request.headers = {
        authorization,
        "content-type": contentType
    };
    request.socket = { encrypted };
    return request;
}

function makeResponse() {
    return {
        statusCode: null,
        headers: {},
        body: "",
        writeHead(statusCode, headers) {
            this.statusCode = statusCode;
            this.headers = headers;
        },
        end(body) {
            this.body = body;
        }
    };
}

async function callHandler(options, requestOptions) {
    const response = makeResponse();
    const handler = createEsp32IngestHandler({
        token,
        tlsEnabled: true,
        onReading: () => true,
        onHeartbeat() {},
        logger: { error() {} },
        ...options
    });
    await handler(makeRequest(requestOptions), response);
    return response;
}

test("accepts authenticated HTTPS readings and passes normalized values", async () => {
    let received;
    const response = await callHandler({
        onReading(reading) {
            received = reading;
            return true;
        }
    });

    test("accepts authenticated HTTPS heartbeats for a valid device", async () => {
        let receivedDeviceId;
        const response = await callHandler({
            onHeartbeat(deviceId) {
                receivedDeviceId = deviceId;
            }
        }, {
            url: "/api/esp32/heartbeat",
            body: { deviceId: "esp32-test" }
        });

        assert.equal(response.statusCode, 202);
        assert.deepEqual(JSON.parse(response.body), {
            status: "heartbeat accepted"
        });
        assert.equal(receivedDeviceId, "esp32-test");
    });

    test("rejects malformed or extra heartbeat fields", async () => {
        const missingDeviceId = await callHandler({}, {
            url: "/api/esp32/heartbeat",
            body: {}
        });
        assert.equal(missingDeviceId.statusCode, 400);

        const extraFields = await callHandler({}, {
            url: "/api/esp32/heartbeat",
            body: { deviceId: "esp32-test", sequence: 1 }
        });
        assert.equal(extraFields.statusCode, 400);
    });

    assert.equal(response.statusCode, 202);
    assert.deepEqual(JSON.parse(response.body), { status: "accepted" });
    assert.deepEqual(received, payload);
});

test("rejects plaintext, unconfigured, and unauthorized requests", async () => {
    const plaintext = await callHandler({}, { encrypted: false });
    assert.equal(plaintext.statusCode, 426);

    const unconfigured = await callHandler({ tlsEnabled: false });
    assert.equal(unconfigured.statusCode, 503);

    const missingToken = await callHandler({ token: null });
    assert.equal(missingToken.statusCode, 503);

    const unauthorized = await callHandler({}, {
        authorization: "Bearer wrong-token"
    });
    assert.equal(unauthorized.statusCode, 401);
});

test("rejects invalid measurements and duplicate sequences", async () => {
    const invalid = await callHandler({}, {
        body: {
            ...payload,
            readings: { dome: 0 }
        }
    });
    assert.equal(invalid.statusCode, 400);

    const duplicate = await callHandler({
        onReading: () => "duplicate"
    });
    assert.equal(duplicate.statusCode, 200);

    const stale = await callHandler({
        onReading: () => false
    });
    assert.equal(stale.statusCode, 409);
});

test("limits the request body size", async () => {
    const oversized = await callHandler({}, {
        body: "x".repeat(2049)
    });
    assert.equal(oversized.statusCode, 413);
});

test("rejects non-POST requests and unsupported reading fields", async () => {
    const wrongMethod = await callHandler({}, { method: "GET" });
    assert.equal(wrongMethod.statusCode, 405);

    const unsupportedProbe = await callHandler({}, {
        body: {
            ...payload,
            readings: { probe3: 155 }
        }
    });
    assert.equal(unsupportedProbe.statusCode, 400);
});

test("rejects malformed JSON and non-JSON content types", async () => {
    const malformed = await callHandler({}, { body: "{" });
    assert.equal(malformed.statusCode, 400);

    const wrongContentType = await callHandler({}, {
        contentType: "text/plain"
    });
    assert.equal(wrongContentType.statusCode, 415);
});
