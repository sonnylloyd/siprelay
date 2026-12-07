#!/usr/bin/env python3
"""Run isolated real-engine RTP/SRTP protocol checks; no host ports or carrier traffic."""
import argparse
from pathlib import Path
import secrets
import subprocess

ROOT = Path(__file__).resolve().parents[1]

def run(command, **kwargs):
    return subprocess.run(command, check=True, **kwargs)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-build", action="store_true")
    parser.add_argument("--engine-image", default="siprelay-rtpengine:local")
    parser.add_argument("--relay-image", default="siprelay:rtpengine-test")
    args = parser.parse_args()
    if not args.skip_build:
        run(["docker", "build", "-f", str(ROOT / "examples/rtpengine/Dockerfile"), "-t", args.engine_image, str(ROOT)])
        run(["docker", "build", "-t", args.relay_image, str(ROOT)])
    name = "siprelay-media-lab-" + secrets.token_hex(4)
    engine, client = name + "-engine", name + "-client"
    try:
        run(["docker", "network", "create", "--internal", name], stdout=subprocess.DEVNULL)
        run(["docker", "run", "-d", "--name", engine, "--network", name, "--network-alias", "engine",
             "--entrypoint", "/bin/sh", args.engine_image, "-c",
             'ip=$(hostname -I | cut -d " " -f1); exec /usr/local/bin/rtpengine --foreground --table=-1 --log-stderr --log-level=4 --listen-ng="$ip:2223" --interface="external/$ip" --interface="internal/$ip" --port-min=20000 --port-max=20039 --delete-delay=0'], stdout=subprocess.DEVNULL)
        # Only startup reachability is retried inside the client; never mask a failed call test.
        result = subprocess.run(["docker", "run", "--rm", "--name", client, "--network", name,
             "-e", "MEDIA_MODE=rtpengine", "-e", "RTPENGINE_HOST=engine", "-e", "RTPENGINE_TIMEOUT_MS=500",
             "-v", str(ROOT / "examples/rtpengine/lab.cjs") + ":/lab.cjs:ro",
             "--entrypoint", "node", args.relay_image, "/lab.cjs"], capture_output=True, text=True, timeout=60)
        if result.returncode != 0:
            print(result.stderr)
            raise RuntimeError("RTPengine integration lab failed")
        print(result.stdout.strip())
    finally:
        for container in [client, engine]:
            subprocess.run(["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["docker", "network", "rm", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

if __name__ == "__main__":
    main()
