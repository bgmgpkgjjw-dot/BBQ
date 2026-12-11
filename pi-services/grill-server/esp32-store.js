function createEsp32ReadingWriter(database, insertReading) {
    const getLastSequence = database.prepare(
        "SELECT last_sequence FROM esp32_ingest_state WHERE device_id = ?"
    );
    const saveSequence = database.prepare(`
        INSERT INTO esp32_ingest_state (device_id, last_sequence, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
            last_sequence = excluded.last_sequence,
            updated_at = excluded.updated_at
    `);

    return database.transaction((deviceId, sequence, timestamp, readings) => {
        const previous = getLastSequence.get(deviceId);
        if (previous && sequence === previous.last_sequence) {
            return "duplicate";
        }
        if (previous && sequence < previous.last_sequence) {
            return false;
        }

        saveSequence.run(deviceId, sequence, timestamp);
        insertReading.run(
            timestamp,
            readings.dome ?? null,
            readings.probe1 ?? null,
            readings.probe2 ?? null
        );
        return true;
    });
}

module.exports = {
    createEsp32ReadingWriter
};
