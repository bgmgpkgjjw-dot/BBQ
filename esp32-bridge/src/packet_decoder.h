#pragma once

#include <stddef.h>
#include <stdint.h>

namespace bbq {

constexpr size_t kProbeCount = 6;
constexpr size_t kMinimumPacketLength = 14;

enum class ProbeState : uint8_t {
    Reading,
    NoUpdate,
    Disconnected
};

struct ProbeReading {
    ProbeState state;
    uint16_t raw;
};

inline bool decodePacket(
    const uint8_t* packet,
    size_t length,
    ProbeReading (&readings)[kProbeCount]
) {
    if (packet == nullptr || length < kMinimumPacketLength) {
        return false;
    }

    constexpr size_t offsets[kProbeCount] = {2, 4, 6, 8, 10, 12};
    for (size_t i = 0; i < kProbeCount; ++i) {
        const size_t offset = offsets[i];
        const uint16_t raw =
            (static_cast<uint16_t>(packet[offset]) << 8) | packet[offset + 1];

        readings[i].raw = raw;
        if (raw == 0) {
            readings[i].state = ProbeState::NoUpdate;
        } else if (raw == 0xFFFF) {
            readings[i].state = ProbeState::Disconnected;
        } else {
            readings[i].state = ProbeState::Reading;
        }
    }

    return true;
}

}
