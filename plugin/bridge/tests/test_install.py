"""install.sh against fake homes in a fresh temporary folder: it never sees the real home. It runs
from a copy of plugin/bridge (install.sh and StemistaBridge/), so the repository stays as it is."""
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE_DIR = os.path.dirname(HERE)
REAL_HOME = os.path.realpath(os.path.expanduser("~"))

LIBRARY_CFG = """<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12300" SchemaChangeCount="1" Creator="Ableton Live 12.3.2">
	<ContentLibrary>
		<UserLibrary>
			<LibraryProject Id="0">
				<ProjectLocation />
				<ProjectName Value="{name}" />
				<ProjectPath Value="{path}" />
			</LibraryProject>
		</UserLibrary>
	</ContentLibrary>
</Ableton>
"""


def tree(root):
    """Every path under root, relative, sorted: what a rerun must leave the same."""
    out = []
    for folder, dirs, files in os.walk(root):
        for entry in dirs + files:
            out.append(os.path.relpath(os.path.join(folder, entry), root))
    return sorted(out)


def files_of(root):
    """{relative path: bytes} of the files under root."""
    found = {}
    for folder, _, files in os.walk(root):
        for entry in files:
            path = os.path.join(folder, entry)
            with open(path, "rb") as f:
                found[os.path.relpath(path, root)] = f.read()
    return found


class InstallTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.payload = os.path.join(self.root, "payload")
        os.makedirs(self.payload)
        shutil.copy(os.path.join(BRIDGE_DIR, "install.sh"), self.payload)
        shutil.copytree(os.path.join(BRIDGE_DIR, "StemistaBridge"), os.path.join(self.payload, "StemistaBridge"),
                        ignore=shutil.ignore_patterns("__pycache__"))
        self.source = files_of(os.path.join(self.payload, "StemistaBridge"))

    def home(self, name):
        home = os.path.join(self.root, "Users", name)
        os.makedirs(home)
        return home

    def live_prefs(self, home, live, path, name):
        prefs = os.path.join(home, "Library", "Preferences", "Ableton", live)
        os.makedirs(prefs, exist_ok=True)
        with open(os.path.join(prefs, "Library.cfg"), "w", encoding="utf-8") as f:
            f.write(LIBRARY_CFG.format(path=path, name=name))
        return prefs

    def install(self, home):
        self.assertTrue(home.startswith(self.root) and not REAL_HOME.startswith(home), home)
        env = {"HOME": home, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C"}
        done = subprocess.run(["/bin/bash", os.path.join(self.payload, "install.sh")], env=env, capture_output=True, text=True, timeout=60)
        return done.returncode, done.stdout, done.stderr

    def assert_installed(self, scripts):
        self.assertEqual(files_of(os.path.join(scripts, "StemistaBridge")), self.source)

    def test_every_library_a_live_names_gets_one_copy_and_nothing_else_changes(self):
        home = self.home("Sam Producer")
        drive = os.path.join(self.root, "Volumes", "Sample Drive", "Ableton Stuff")
        os.makedirs(drive)
        os.makedirs(os.path.join(home, "Music", "Ableton"))
        self.live_prefs(home, "Live 12.3.2", drive, "My User Library")
        self.live_prefs(home, "Live 12.2.7", os.path.join(home, "Music", "Ableton"), "User Library")
        self.live_prefs(home, "Live 12.0b20", drive + "/", "My User Library")  # the same library, with a trailing slash
        self.live_prefs(home, "Live 12.1", os.path.join(self.root, "Volumes", "Unplugged"), "User Library")
        other = os.path.join(home, "Music", "Ableton", "User Library", "Remote Scripts", "AbletonMCP")
        os.makedirs(other)
        with open(os.path.join(other, "__init__.py"), "w") as f:
            f.write("mcp\n")

        code, out, err = self.install(home)
        self.assertEqual(code, 0, err)
        self.assert_installed(os.path.join(drive, "My User Library", "Remote Scripts"))
        self.assert_installed(os.path.join(home, "Music", "Ableton", "User Library", "Remote Scripts"))
        self.assertEqual(err.count("installed in"), 2, err)
        self.assertTrue(os.path.isfile(os.path.join(other, "__init__.py")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "Volumes", "Unplugged")))
        self.assertIn("does not exist", err)

        before = tree(self.root)
        leftovers = [os.path.join(drive, "My User Library", "Remote Scripts", ".StemistaBridge.new.123"),
                     os.path.join(drive, "My User Library", "Remote Scripts", ".StemistaBridge.old.456")]
        for folder in leftovers:
            os.makedirs(folder)
        code, _, err = self.install(home)
        self.assertEqual(code, 0, err)
        self.assertEqual(tree(self.root), before)  # a rerun converges, and cleans a run that stopped halfway

    def test_without_a_library_cfg_the_default_user_library_is_made(self):
        home = self.home("new user")
        code, out, err = self.install(home)
        self.assertEqual(code, 0, err)
        self.assert_installed(os.path.join(home, "Music", "Ableton", "User Library", "Remote Scripts"))

    def test_an_older_copy_is_replaced_not_merged(self):
        home = self.home("producer")
        old = os.path.join(home, "Music", "Ableton", "User Library", "Remote Scripts", "StemistaBridge")
        os.makedirs(os.path.join(old, "__pycache__"))
        for path, text in (("__init__.py", "BRIDGE_VERSION = 'old'\n"), ("removed.py", "stale\n"), ("__pycache__/x.pyc", "stale\n")):
            with open(os.path.join(old, path), "w") as f:
                f.write(text)
        code, _, err = self.install(home)
        self.assertEqual(code, 0, err)
        self.assert_installed(os.path.dirname(old))

    def test_bytecode_beside_the_source_is_not_copied(self):
        pycache = os.path.join(self.payload, "StemistaBridge", "__pycache__")
        os.makedirs(pycache)
        with open(os.path.join(pycache, "__init__.cpython-314.pyc"), "wb") as f:
            f.write(b"\0")
        home = self.home("producer")
        code, _, err = self.install(home)
        self.assertEqual(code, 0, err)
        self.assert_installed(os.path.join(home, "Music", "Ableton", "User Library", "Remote Scripts"))

    def test_it_prints_the_step_left_in_lives_settings(self):
        home = self.home("producer")
        code, out, _ = self.install(home)
        self.assertEqual(code, 0)
        self.assertIn("One step left, in Live:", out)
        self.assertIn("Settings > Link, Tempo & MIDI", out)
        self.assertIn("In a free Control Surface slot, choose StemistaBridge.", out)
        self.assertIn("127.0.0.1:9881", out)

    def test_it_names_the_free_slots_lives_last_start_logged(self):
        home = self.home("producer")
        prefs = self.live_prefs(home, "Live 12.3.2", os.path.join(home, "Music", "Ableton"), "User Library")
        os.makedirs(os.path.join(home, "Music", "Ableton"), exist_ok=True)
        surfaces = ["Push2", "None", "Launchkey_MK3", "None", "None", "None", "None"]
        with open(os.path.join(prefs, "Log.txt"), "w") as f:
            for i, surface in enumerate(surfaces):
                f.write('2026-12-12T10:00:00.000: info: MidiRemoteScript {} [Control Surface="{}" Input="None"]\n'.format(i, surface))
        code, out, _ = self.install(home)
        self.assertEqual(code, 0)
        self.assertIn("free at Live's last start: 1, 3, 4, 5, 6", out)

        with open(os.path.join(prefs, "Log.txt"), "a") as f:
            for i, surface in enumerate(["Push2", "StemistaBridge", "None", "None", "None", "None", "None"]):
                f.write('2026-12-12T11:00:00.000: info: MidiRemoteScript {} [Control Surface="{}" Input="None"]\n'.format(i, surface))
        code, out, _ = self.install(home)
        self.assertIn("StemistaBridge is already a Control Surface in Live. Restart Live to load this copy.", out)

    def test_without_its_bridge_folder_it_fails_and_installs_nothing(self):
        shutil.rmtree(os.path.join(self.payload, "StemistaBridge"))
        home = self.home("producer")
        code, _, err = self.install(home)
        self.assertEqual(code, 1)
        self.assertIn("no bridge at", err)
        self.assertEqual(tree(home), [])


if __name__ == "__main__":
    unittest.main()
