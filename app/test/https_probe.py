"""Run a read-only TLS probe on one KYF39. Build app/out/vipa.apk first.

Usage: python3 app/test/https_probe.py https://your-host.workers.dev
"""

import argparse
import os
import re
import secrets
import subprocess
import tempfile
import zipfile
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
SDK = Path(os.environ.get("ANDROID_HOME", Path.home() / "Library/Android/sdk"))
TOOLS = SDK / "build-tools/34.0.0"
ANDROID = SDK / "platforms/android-34/android.jar"


def prepare(directory):
    apk = APP / "out/vipa.apk"
    subprocess.run([TOOLS / "apksigner", "verify", apk], check=True)
    classes = directory / "classes"
    classes.mkdir()
    subprocess.run(
        [
            "javac",
            "--release",
            "8",
            "-cp",
            ANDROID,
            "-d",
            classes,
            APP / "src/os/vipa/kiosk/Tls.java",
            APP / "test/HttpsProbe.java",
        ],
        check=True,
    )
    subprocess.run(
        [
            TOOLS / "d8",
            "--min-api",
            "21",
            "--lib",
            ANDROID,
            "--output",
            directory,
            *classes.rglob("*.class"),
        ],
        check=True,
    )
    probe = directory / "probe.jar"
    with zipfile.ZipFile(apk) as signed, zipfile.ZipFile(probe, "w") as jar:
        jar.write(directory / "classes.dex", "classes.dex")
        # API 22's AssetManager expects a manifest and its compiled resources.
        jar.writestr("resources.arsc", signed.read("resources.arsc"))
        jar.writestr("AndroidManifest.xml", signed.read("AndroidManifest.xml"))
        jar.writestr("assets/roots.pem", signed.read("assets/roots.pem"))
    return probe


def run(origin):
    if not re.fullmatch(r"https://[a-z0-9]+(?:[.-][a-z0-9-]+)*\.[a-z]{2,}", origin):
        raise SystemExit("Provide an HTTPS origin with no path or credentials")
    devices = subprocess.check_output(["adb", "devices"], text=True).splitlines()[1:]
    devices = [line.split() for line in devices if line.strip()]
    if len(devices) != 1 or devices[0][1:] != ["device"]:
        raise SystemExit("Connect exactly one authorized KYF39")

    def adb(*args):
        return subprocess.check_output(
            ["adb", "-s", devices[0][0], *args], text=True, timeout=45
        ).strip()

    if adb("shell", "getprop", "ro.product.model") != "KYF39":
        raise SystemExit("Expected a KYF39")
    with tempfile.TemporaryDirectory() as tmp:
        local = prepare(Path(tmp))
        remote = "/data/local/tmp/vipa-https-" + secrets.token_hex(12) + ".jar"
        try:
            adb("push", local, remote)
            output = adb(
                "shell",
                "CLASSPATH=" + remote,
                "app_process",
                "/system/bin",
                "os.vipa.life.HttpsProbe",
                remote,
                origin,
            )
            print(output)
            # On Android 5 the shell transport may not propagate the remote exit code.
            if "VIPA_HTTPS_OK" not in output.splitlines():
                raise SystemExit("Handset HTTPS probe failed")
        finally:
            if adb("shell", "rm", remote, "&&", "echo", "CLEAN") != "CLEAN":
                raise SystemExit(f"Unable to remove the temporary probe at {remote}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    run(parser.parse_args().origin)
