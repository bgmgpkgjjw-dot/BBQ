const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const test = require("node:test");

const { createEsp32ReadingWriter } = require("./esp32-store");

test("persists accepted sequences and rejects duplicates and older samples", () => {
    const database = new Database(":memory:");
    database.exec(`
        CREATE TABLE temperature_log (
            timestamp INTEGER NOT NULL,
            dome INTEGER,
            probe1 INTEGER,
            probe2 INTEGER
        );
        CREATE TABLE esp32_ingest_state (
            device_id TEXT PRIMARY KEY,
            last_sequence INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
    `);
    const insertReading = database.prepare(
        "INSERT INTO temperature_log (timestamp, dome, probe1, probe2) VALUES (?, ?, ?, ?)"
    );
    const write = createEsp32ReadingWriter(database, insertReading);

    assert.equal(write("esp32-a", 5, 1000, { dome: 220, probe1: 165 }), true);
    assert.equal(write("esp32-a", 5, 2000, { dome: 221 }), "duplicate");
    assert.equal(write("esp32-a", 4, 3000, { dome: 222 }), false);
    assert.equal(write("esp32-a", 6, 4000, { dome: null, probe2: 140 }), true);

    assert.equal(database.prepare(
        "SELECT COUNT(*) AS count FROM temperature_log"
    ).get().count, 2);
    assert.equal(database.prepare(
        "SELECT last_sequence FROM esp32_ingest_state WHERE device_id = ?"
    ).get("esp32-a").last_sequence, 6);

    database.close();
});
