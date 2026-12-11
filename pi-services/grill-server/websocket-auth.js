function isWebSocketAuthorized(request, apiToken) {
    if (!apiToken) {
        return true;
    }

    const authorization = request.headers.authorization;
    if (authorization === `Bearer ${apiToken}`) {
        return true;
    }

    const requestUrl = new URL(request.url, "http://localhost");
    return requestUrl.searchParams.get("token") === apiToken;
}

module.exports = { isWebSocketAuthorized };
