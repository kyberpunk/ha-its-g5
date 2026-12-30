"""Publish binary fixtures to the development-only ITS-G5 topic namespace."""
from __future__ import annotations

import argparse
import time
from pathlib import Path

from paho.mqtt import client as mqtt

if __package__:
    from .fixtures import fixtures
else:
    from fixtures import fixtures


def _positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be positive")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="isolated lab broker hostname")
    parser.add_argument("--port", type=int, default=1883)
    parser.add_argument("--repeat", type=_positive, default=1)
    parser.add_argument("--rate", type=_positive, help="maximum publications per second")
    parser.add_argument("--frame", type=Path, action="append",
                        help="publish an explicitly supplied binary frame to the front receiver")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    packets = [("front", path.name, path.read_bytes()) for path in args.frame] if args.frame else fixtures()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    client.connect(args.host, args.port)
    client.loop_start()
    try:
        for _ in range(args.repeat):
            for receiver, label, payload in packets:
                topic = f"lab/its/{receiver}/packet"
                publication = client.publish(topic, payload, qos=0, retain=False)
                publication.wait_for_publish(timeout=10)
                if not publication.is_published():
                    raise RuntimeError(f"Timed out publishing {label}")
                print(f"{topic} {label} {len(payload)} bytes")
                if args.rate:
                    time.sleep(1 / args.rate)
    finally:
        client.disconnect()
        client.loop_stop()


if __name__ == "__main__":
    main()
