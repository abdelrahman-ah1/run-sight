"""The server kit in deploy/: the seccomp profile is what its generator writes, the example settings hold no secrets,
nothing is published beyond the server itself, and the scripts parse. deploy/smoke.py and deploy/update.sh run for
real in CI's image job (.github/workflows/ci.yml)."""
import importlib.util
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy"


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class DeployKit(unittest.TestCase):
    def test_the_seccomp_profile_is_what_its_generator_writes(self):
        self.assertEqual((DEPLOY / "seccomp.json").read_text(), load(DEPLOY / "make_seccomp.py").text(),
                         "run python3 deploy/make_seccomp.py")

    def test_the_example_settings_hold_no_values(self):
        # Real keys and tokens go in /etc/codeviz on the server, never in the repository.
        for name in ("app.env.example", "tunnel.env.example"):
            for line in (DEPLOY / name).read_text().splitlines():
                if line and not line.startswith("#"):
                    self.assertRegex(line, r"^[A-Z_]+=$", f"{name}: {line}")

    def test_ports_are_published_on_the_server_only(self):
        compose = (DEPLOY / "compose.yaml").read_text()
        ports = re.findall(r'"(\d[^"]*:\d+)"', compose)
        self.assertTrue(ports)
        for port in ports:
            self.assertTrue(port.startswith("127.0.0.1:"), port)

    def test_the_app_containers_are_locked_down(self):
        compose = (DEPLOY / "compose.yaml").read_text()
        for setting in ("seccomp=./seccomp.json", "no-new-privileges:true", "cap_drop: [ALL]", "read_only: true", "pids_limit:"):
            self.assertIn(setting, compose)
        self.assertNotIn("seccomp=unconfined", compose)
        self.assertNotIn("privileged", compose)

    def test_share_links_use_one_shared_volume(self):
        # Both copies mount the same named volume, so links survive a blue/green switch, rollback and restart.
        compose = (DEPLOY / "compose.yaml").read_text()
        self.assertIn("CODEVIZ_SHARE_DIR: /var/lib/codeviz/shares", compose)
        self.assertIn("- shares:/var/lib/codeviz/shares", compose)
        self.assertRegex(compose, r"volumes:\n  builds:\n  shares:\n")

    def test_the_scripts_parse(self):
        for script in ("setup.sh", "update.sh", "pause.sh"):
            subprocess.run(["bash", "-n", str(DEPLOY / script)], check=True)
        load(DEPLOY / "smoke.py")
        load(ROOT / "backend" / "load_test.py")


if __name__ == "__main__":
    unittest.main()
