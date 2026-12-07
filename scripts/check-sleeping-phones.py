#!/usr/bin/env python3
"""Carrier-free Asterisk/relay lab on an internal Docker network. No host ports."""
import argparse
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / "examples/sleeping-phone-lab"
DEFAULT_ASTERISK_IMAGE = "siprelay-asterisk-sleep-lab"


def run(command, **kwargs):
    return subprocess.run(command, check=True, **kwargs)


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-build", action="store_true")
    parser.add_argument("--asterisk-image", default=DEFAULT_ASTERISK_IMAGE)
    parser.add_argument("--relay-image", default="siprelay:sleep-lab")
    parser.add_argument("--asterisk-config", type=Path)
    return parser.parse_args()


def write_config(config, supplied, secret):
    config.mkdir()
    if supplied:
        for filename in ["pjsip.conf", "extensions.conf"]:
            shutil.copyfile(supplied / filename, config / filename)
    else:
        (config / "pjsip.conf").write_text('[transport-tcp]\ntype=transport\nprotocol=tcp\nbind=0.0.0.0:5060\n\n[201]\ntype=endpoint\ntransport=transport-tcp\ncontext=from-internal\ndisallow=all\nallow=ulaw,alaw\nauth=auth-201\naors=201\ndirect_media=no\nrewrite_contact=no\nforce_rport=yes\nrtp_symmetric=yes\n\n[auth-201]\ntype=auth\nauth_type=userpass\nusername=201\npassword='+secret+'\n\n[201]\ntype=aor\nmax_contacts=1\nremove_existing=yes\nsupport_path=yes\nqualify_frequency=0\nmaximum_expiration=604800\ndefault_expiration=604800\n')
        (config / "extensions.conf").write_text(
            "[from-internal]\nexten => 201,1,Dial(PJSIP/201,25)\nsame => n,Hangup()\n"
        )
    (config / "modules.conf").write_text("[modules]\nautoload=yes\n")
    (config / "logger.conf").write_text("[logfiles]\nconsole => error,warning\n")


def asterisk_command(pbx, command):
    return ["docker", "exec", pbx, "asterisk", "-C",
            "/tmp/sleep-asterisk/etc/asterisk.conf", "-rx", command]


def wait_for_asterisk(pbx):
    for _ in range(40):
        result = subprocess.run(asterisk_command(pbx, "pjsip show endpoint 201"),
                                capture_output=True, text=True)
        if result.returncode == 0 and re.search(r"Endpoint:\s+201(?:[/\s]|$)", result.stdout):
            return
        time.sleep(0.5)
    print(result.stdout, result.stderr)
    logs = subprocess.run(["docker", "logs", "--tail", "35", pbx], capture_output=True, text=True)
    print(logs.stdout, logs.stderr)
    raise RuntimeError("Lab Asterisk endpoint failed to become ready")


def main():
    args = options()
    if not args.skip_build:
        run(["docker", "build", "-t", args.relay_image, str(ROOT)])
        if args.asterisk_image == DEFAULT_ASTERISK_IMAGE:
            run(["docker", "build", "-f", str(LAB / "Dockerfile.asterisk"),
                 "-t", args.asterisk_image, str(ROOT)])
    secret = os.environ.get("LAB_SIP_PASSWORD") or secrets.token_hex(32)
    if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", secret):
        raise ValueError("LAB_SIP_PASSWORD must be a safe test-only SIP secret")
    network = "siprelay-sleep-" + secrets.token_hex(5)
    pbx, relay = network + "-pbx", network + "-relay"
    directory = Path(tempfile.mkdtemp(prefix=network + "-"))
    process = None
    try:
        config = directory / "config"
        write_config(config, args.asterisk_config, secret)
        run(["docker", "network", "create", "--internal", network], stdout=subprocess.DEVNULL)
        run(["docker", "run", "-d", "--name", pbx, "--user", "0:0", "--no-healthcheck",
             "--network", network, "--network-alias", "pbx", "-v", str(LAB) + ":/lab:ro",
             "-v", str(config) + ":/lab-config:ro", "--entrypoint", "/bin/sh",
             args.asterisk_image, "/lab/start-asterisk.sh"], stdout=subprocess.DEVNULL)
        wait_for_asterisk(pbx)
        info = json.loads(subprocess.check_output(["docker", "inspect", pbx], text=True))[0]
        ip = info["NetworkSettings"]["Networks"][network]["IPAddress"]
        env = {**os.environ, "LAB_SIP_PASSWORD": secret, "LAB_PBX_IP": ip}
        command = ["docker", "run", "--rm", "--name", relay, "--no-healthcheck",
                   "--network", network, "--network-alias", "relay", "-e", "LAB_SIP_PASSWORD",
                   "-e", "LAB_PBX_IP", "-v", str(LAB) + ":/lab:ro", "--entrypoint", "node",
                   args.relay_image, "/lab/phone-lab.cjs"]
        process = subprocess.Popen(command, env=env, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True)
        passed = False
        for line in process.stdout:
            data = json.loads(line)
            if data.get("event") == "ready-for-call":
                run(asterisk_command(pbx, "channel originate Local/201@from-internal application Wait 1"),
                    capture_output=True)
            if data.get("status") == "passed":
                passed = True
                print(json.dumps(data), flush=True)
        if process.wait(timeout=65) != 0 or not passed:
            print(process.stderr.read())
            raise RuntimeError("Sleeping phone lab failed")
    finally:
        for container in [relay, pbx]:
            subprocess.run(["docker", "rm", "-f", container],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if process is not None:
            process.communicate(timeout=10)
        subprocess.run(["docker", "network", "rm", network],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(directory)


if __name__ == "__main__":
    main()
