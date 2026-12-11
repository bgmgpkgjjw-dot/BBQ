#include <assert.h>
#include <stdint.h>

#include "../src/packet_decoder.h"

int main() {
    uint8_t packet[14] = {};
    bbq::ProbeReading readings[bbq::kProbeCount]{};

    assert(!bbq::decodePacket(packet, 13, readings));
    assert(!bbq::decodePacket(nullptr, sizeof(packet), readings));

    packet[2] = 0x01;
    packet[3] = 0x2C;
    packet[4] = 0x00;
    packet[5] = 0x00;
    packet[6] = 0xFF;
    packet[7] = 0xFF;
    packet[12] = 0x02;
    packet[13] = 0x58;

    assert(bbq::decodePacket(packet, sizeof(packet), readings));
    assert(readings[0].state == bbq::ProbeState::Reading);
    assert(readings[0].raw == 300);
    assert(readings[1].state == bbq::ProbeState::NoUpdate);
    assert(readings[2].state == bbq::ProbeState::Disconnected);
    assert(readings[5].state == bbq::ProbeState::Reading);
    assert(readings[5].raw == 600);
}
