"""What leaves the network interface of the participant's browser, packet by packet (HYB-06).

Runs in the network namespace of the browser container with CAP_NET_RAW and reads packet headers
only. It sees every channel, also the ones a HAR and the gateway do not show: UDP (WebRTC, STUN,
QUIC), other hosts, other ports. One JSON line per packet that leaves; the last line has the
number of packets the kernel dropped, because a trace with gaps proves nothing.
"""

import ctypes
import json
import signal
import socket
import struct
import sys
import time

ETH_P_ALL = 0x0003
PACKET_OUTGOING = 4
SOL_PACKET, PACKET_STATISTICS = 263, 6
SNAP = 128  # IP and TCP headers; the payload is TLS anyway
SO_ATTACH_FILTER = 26
# Classic BPF, so that the kernel keeps only what leaves (type of the packet = outgoing) by any
# interface but the loopback, which has number 1: downloads of the models would fill the queue.
FILTER = (
    (0x20, 0, 0, 0xFFFFF008),
    (0x15, 3, 0, 1),
    (0x30, 0, 0, 0xFFFFF004),
    (0x15, 0, 1, PACKET_OUTGOING),
    (0x06, 0, 0, SNAP),
    (0x06, 0, 0, 0),
)


def parse(packet: bytes) -> tuple[str, str, int, int] | None:
    """(protocol, destination, port, bytes of payload) of an outgoing packet."""
    version = packet[0] >> 4
    if version == 4:
        head = (packet[0] & 15) * 4
        size, number = struct.unpack("!H", packet[2:4])[0], packet[9]
        target = socket.inet_ntoa(packet[16:20])
    elif version == 6:
        head = 40
        size, number = struct.unpack("!H", packet[4:6])[0] + 40, packet[6]
        target = socket.inet_ntop(socket.AF_INET6, packet[24:40])
    else:
        return None
    rest = packet[head:]
    if number == 6 and len(rest) >= 13:
        return "tcp", target, struct.unpack("!H", rest[2:4])[0], size - head - (rest[12] >> 4) * 4
    if number == 17 and len(rest) >= 4:
        return "udp", target, struct.unpack("!H", rest[2:4])[0], size - head - 8
    return f"ip-{number}", target, 0, size - head


def main() -> None:
    link = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(ETH_P_ALL))
    link.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 * 1024 * 1024)
    program = ctypes.create_string_buffer(b"".join(struct.pack("HBBI", *row) for row in FILTER))
    link.setsockopt(
        socket.SOL_SOCKET,
        SO_ATTACH_FILTER,
        struct.pack("HL", len(FILTER), ctypes.addressof(program)),
    )
    link.settimeout(0.5)
    running = [True]
    signal.signal(signal.SIGTERM, lambda *_: running.clear())
    print(json.dumps({"listening": True}), flush=True)
    while running:
        try:
            packet, (device, kind, direction, *_) = link.recvfrom(SNAP)
        except TimeoutError:
            continue
        # Each packet has its own time: the probe and the admission are a tenth of a second apart.
        at = time.time()
        # IPv4 and IPv6 only: ARP is not traffic of the participant.
        if direction != PACKET_OUTGOING or device == "lo" or kind not in (0x0800, 0x86DD):
            continue
        if found := parse(packet):
            proto, target, port, size = found
            row = dict(at=at, proto=proto, to=target, port=port, packets=1, bytes=size)
            print(json.dumps(row), flush=True)
    statistics = link.getsockopt(SOL_PACKET, PACKET_STATISTICS, 8)
    received, dropped = struct.unpack("II", statistics)
    print(json.dumps({"received": received, "dropped": dropped}), flush=True)


if __name__ == "__main__":
    sys.exit(main())
