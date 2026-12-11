const test = require("node:test");
const assert = require("node:assert/strict");
const { isWebSocketAuthorized } = require("./websocket-auth");

test("authorizes WebSocket clients with a Bearer header", () => {
    assert.equal(isWebSocketAuthorized({
        headers: { authorization: "Bearer secret-token" },
        url: "/"
    }, "secret-token"), true);
});

test("continues to authorize existing PWA clients with a query token", () => {
    assert.equal(isWebSocketAuthorized({
        headers: {},
        url: "/?token=secret-token"
    }, "secret-token"), true);
});

test("rejects missing and invalid WebSocket credentials", () => {
    assert.equal(isWebSocketAuthorized({ headers: {}, url: "/" }, "secret-token"), false);
    assert.equal(isWebSocketAuthorized({
        headers: { authorization: "Bearer wrong-token" },
        url: "/?token=wrong-token"
    }, "secret-token"), false);
});

test("allows unauthenticated WebSocket clients when no API token is configured", () => {
    assert.equal(isWebSocketAuthorized({ headers: {}, url: "/" }, null), true);
});
