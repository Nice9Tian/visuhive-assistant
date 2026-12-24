"""Unit tests for headless / devserver external extension loading and hot reload."""
from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import extensions
import registry

WINDOWS_ROOT = Path(__file__).resolve().parent.parent
START_SH = WINDOWS_ROOT / "devserver" / "start.sh"


def _write_ext(
    folder: Path,
    ext_id: str,
    *,
    code: str = "VALUE = 1\ndef ping():\n    return VALUE\n",
    requires: str = "",
    order: int = 50,
) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    req_line = f"requires = {requires}\n" if requires else ""
    ini = folder / extensions.INI_NAME
    ini.write_text(
        f"[extension]\n"
        f"id = {ext_id}\n"
        f"shell = >=0.1.0,<0.2.0\n"
        f"name = {ext_id}\n"
        f"order = {order}\n"
        f"{req_line}\n"
        f"[functions]\n"
        f"{ext_id}_ping = ping\n",
        encoding="utf-8",
    )
    (folder / "main.py").write_text(code, encoding="utf-8")
    return ini


class ExternalExtensionDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.builtin_dir = self.root / "builtin"
        self.builtin_dir.mkdir()
        self.data_dir = self.root / "data"
        self.data_dir.mkdir()

        self._saved_extensions = dict(extensions._extensions)
        self._saved_generations = dict(extensions._generations)
        self._saved_rejected = dict(extensions._rejected)
        self._saved_commands = dict(registry.COMMANDS)
        extensions._extensions.clear()
        extensions._generations.clear()
        extensions._rejected.clear()

    def tearDown(self):
        for ext_id in list(extensions._extensions):
            extensions._unmount(extensions._extensions[ext_id], reloading=False)
        extensions._extensions.clear()
        extensions._extensions.update(self._saved_extensions)
        extensions._generations.clear()
        extensions._generations.update(self._saved_generations)
        extensions._rejected.clear()
        extensions._rejected.update(self._saved_rejected)
        registry.COMMANDS.clear()
        registry.COMMANDS.update(self._saved_commands)
        self.tmp.cleanup()

    def _clean_env(self, **overrides):
        env = {k: v for k, v in os.environ.items()
               if k not in ("WINAUTO_EXT_REGISTRY", "WINAUTO_EXTRA_EXT_DIRS", "WINAUTO_DATA_DIR", "APPDATA")}
        env["WINAUTO_DATA_DIR"] = str(self.data_dir)
        env.update(overrides)
        return env

    def test_extra_ext_dirs_multi_root_relative_dedup_missing_and_conflict(self):
        builtin_alpha = _write_ext(self.builtin_dir / "alpha", "alpha", code="VALUE = 'builtin'\ndef ping(): return VALUE\n")
        ext_root_a = self.root / "ext_a"
        ext_root_b = self.root / "ext_b"
        dup_alpha = _write_ext(ext_root_a / "alpha_dup", "alpha", code="VALUE = 'external'\ndef ping(): return VALUE\n")
        beta = _write_ext(ext_root_a / "beta", "beta", code="VALUE = 'beta'\ndef ping(): return VALUE\n")
        gamma = _write_ext(ext_root_b / "gamma", "gamma", code="VALUE = 'gamma'\ndef ping(): return VALUE\n")
        single = _write_ext(self.root / "single_ext", "delta", code="VALUE = 'delta'\ndef ping(): return VALUE\n")

        # Relative paths resolve against _STARTUP_CWD even if cwd changes later.
        rel_b = os.path.relpath(ext_root_b, self.root)
        missing_dir = str(self.root / "does_not_exist")
        extra_env = os.pathsep.join([
            str(ext_root_a),
            str(ext_root_a / "."),   # duplicate of ext_root_a
            rel_b,
            str(single.parent),      # direct single-extension directory
            missing_dir,             # missing directory tolerated silently
            "",
        ])

        orig_cwd = os.getcwd()
        other_cwd = self.root / "other_cwd"
        other_cwd.mkdir()
        try:
            os.chdir(other_cwd)
            with mock.patch.object(extensions, "BUILTIN_DIR", self.builtin_dir), \
                 mock.patch.object(extensions, "_STARTUP_CWD", self.root), \
                 mock.patch.dict(os.environ, self._clean_env(WINAUTO_EXTRA_EXT_DIRS=extra_env), clear=True):
                discovered = [p.resolve() for p in extensions.registry_ini_paths()]
                self.assertEqual(
                    discovered,
                    [builtin_alpha.resolve(), dup_alpha.resolve(), beta.resolve(), gamma.resolve(), single.resolve()],
                )
                with mock.patch.object(registry, "notify") as notify:
                    mounted = extensions.mount()
                self.assertEqual(set(mounted), {"alpha", "beta", "gamma", "delta"})
                # Built-in wins duplicate id conflict; external duplicate is skipped with warning.
                self.assertEqual(extensions.module("alpha").ping(), "builtin")
                self.assertEqual(extensions.module("beta").ping(), "beta")
                self.assertEqual(extensions.module("gamma").ping(), "gamma")
                self.assertEqual(extensions.module("delta").ping(), "delta")
                notify.assert_called_once()
        finally:
            os.chdir(orig_cwd)

    def test_user_data_imported_section_and_broken_manifest_preserved(self):
        builtin_one = _write_ext(self.builtin_dir / "one", "one")
        imp_ext = _write_ext(self.root / "imported_pkg", "imp_ext")
        rel_ext = _write_ext(self.data_dir / "rel_pkg", "rel_ext")
        broken_path = self.root / "missing_ext" / "extension.ini"

        (self.data_dir / "extensions.ini").write_text(
            "[imported]\n"
            f"a = {imp_ext.parent}\n"
            f"b = rel_pkg\n"
            f"dup = {imp_ext}\n"
            f"broken = {broken_path}\n",
            encoding="utf-8",
        )

        with mock.patch.object(extensions, "BUILTIN_DIR", self.builtin_dir), \
             mock.patch.dict(os.environ, self._clean_env(), clear=True):
            paths = extensions.registry_ini_paths()
            resolved = [p.resolve() for p in paths]
            self.assertEqual(
                resolved,
                [builtin_one.resolve(), imp_ext.resolve(), rel_ext.resolve(), broken_path.resolve()],
            )
            with mock.patch.object(registry, "notify") as notify:
                mounted = extensions.mount()
            self.assertEqual(set(mounted), {"one", "imp_ext", "rel_ext"})
            self.assertIn(broken_path.resolve(), extensions._rejected)
            notify.assert_called_once()

    def test_winauto_ext_registry_takes_precedence(self):
        _write_ext(self.builtin_dir / "ignored_builtin", "ignored_builtin")
        reg_ext = _write_ext(self.root / "reg_ext", "reg_ext")
        extra_ext = _write_ext(self.root / "extra" / "extra_ext", "extra_ext")
        reg_file = self.root / "shell_registry.ini"
        reg_file.write_text(f"[builtin]\nreg_ext = {reg_ext}\n", encoding="utf-8")

        with mock.patch.object(extensions, "BUILTIN_DIR", self.builtin_dir), \
             mock.patch.dict(
                 os.environ,
                 self._clean_env(
                     WINAUTO_EXT_REGISTRY=str(reg_file),
                     WINAUTO_EXTRA_EXT_DIRS=str(extra_ext.parents[1]),
                 ),
                 clear=True,
             ):
            paths = [p.resolve() for p in extensions.registry_ini_paths()]
            self.assertEqual(paths, [reg_ext.resolve()])

    def test_hot_reload_add_modify_delete_and_cross_root_requires(self):
        _write_ext(self.builtin_dir / "core_dep", "core_dep", code="VER = 1\ndef ping(): return VER\n", order=10)
        ext_root = self.root / "external_root"
        ext_a_dir = ext_root / "ext_a"
        _write_ext(
            ext_a_dir,
            "ext_a",
            requires="core_dep",
            code="import extensions\ndef ping(): return f'a:{extensions.module(\"core_dep\").ping()}'\n",
            order=20,
        )

        with mock.patch.object(extensions, "BUILTIN_DIR", self.builtin_dir), \
             mock.patch.dict(os.environ, self._clean_env(WINAUTO_EXTRA_EXT_DIRS=str(ext_root)), clear=True):
            mounted = extensions.mount()
            self.assertEqual(set(mounted), {"core_dep", "ext_a"})
            self.assertEqual(extensions.module("ext_a").ping(), "a:1")
            self.assertEqual(extensions._extensions["ext_a"].generation, 0)

            # 1. Modify external extension -> detected by changed_extensions() and reloaded with bumped generation.
            main_a = ext_a_dir / "main.py"
            main_a.write_text(
                "import extensions\ndef ping(): return f'a2:{extensions.module(\"core_dep\").ping()}'\n",
                encoding="utf-8",
            )
            os.utime(main_a, (time.time() + 2, time.time() + 2))
            diff = extensions.changed_extensions()
            self.assertEqual([item["id"] for item in diff["changed"]], ["ext_a"])
            res = extensions.reload(["ext_a"])
            self.assertEqual(res["reloaded"], ["ext_a"])
            self.assertEqual(res["failed"], [])
            self.assertEqual(extensions._extensions["ext_a"].generation, 1)
            self.assertEqual(extensions.module("ext_a").ping(), "a2:1")

            # 2. Cross-root requires dependency reload: reloading core_dep reloads external ext_a too.
            main_core = self.builtin_dir / "core_dep" / "main.py"
            main_core.write_text("VER = 2\ndef ping(): return VER\n", encoding="utf-8")
            os.utime(main_core, (time.time() + 4, time.time() + 4))
            res_dep = extensions.reload(["core_dep"])
            self.assertEqual(res_dep["reloaded"], ["core_dep", "ext_a"])
            self.assertEqual(extensions.module("ext_a").ping(), "a2:2")
            self.assertEqual(extensions._extensions["ext_a"].generation, 2)

            # 3. Add a new external extension -> detected in added, mounted by reload_new().
            ext_b_dir = ext_root / "ext_b"
            ext_b_ini = _write_ext(ext_b_dir, "ext_b", code="def ping(): return 'b'\n", order=30)
            diff_add = extensions.changed_extensions()
            self.assertEqual(diff_add["added"], [str(ext_b_ini.resolve())])
            newly = extensions.reload_new()
            self.assertEqual(newly, ["ext_b"])
            self.assertEqual(extensions.module("ext_b").ping(), "b")

            # 4. Add another external extension -> mounted by reload([]).
            ext_c_dir = ext_root / "ext_c"
            _write_ext(ext_c_dir, "ext_c", code="def ping(): return 'c'\n", order=40)
            res_add = extensions.reload([])
            self.assertEqual(res_add["added"], ["ext_c"])
            self.assertEqual(extensions.module("ext_c").ping(), "c")

            # 5. Delete external extension folder -> detected in removed and unmounted cleanly by reload([]).
            shutil.rmtree(ext_c_dir)
            diff_rem = extensions.changed_extensions()
            self.assertEqual([item["id"] for item in diff_rem["removed"]], ["ext_c"])
            res_rem = extensions.reload([])
            self.assertEqual(res_rem["removed"], ["ext_c"])
            self.assertNotIn("ext_c", extensions._extensions)
            self.assertNotIn("ext_c_ping", registry.COMMANDS)


@unittest.skipIf(sys.platform == "win32", "start.sh is a POSIX bash script")
class DevserverStartShTests(unittest.TestCase):
    def test_ext_dir_flags_normalize_dedup_and_reject_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            dir_a = base / "ext_a"
            dir_b = base / "ext_b"
            dir_c = base / "ext_c"
            data_dir = base / "data"
            for d in (dir_a, dir_b, dir_c, data_dir):
                d.mkdir()

            # Fake python executable that prints WINAUTO_EXTRA_EXT_DIRS and exits cleanly
            fake_py = base / "fake_python.sh"
            fake_py.write_text(
                "#!/usr/bin/env bash\n"
                "echo \"EXTRA=$WINAUTO_EXTRA_EXT_DIRS\"\n"
                "echo \"CWD=$(pwd)\"\n",
                encoding="utf-8",
            )
            fake_py.chmod(fake_py.stat().st_mode | stat.S_IEXEC)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": os.environ.get("HOME", str(base)),
                "WINAUTO_PYTHON": str(fake_py),
                "WINAUTO_DATA_DIR": str(data_dir),
                "WINAUTO_PORT": "29001",
                "WINAUTO_VITE_PORT": "29002",
                "WINAUTO_EXTRA_EXT_DIRS": "./ext_a::./ext_b",
            }
            # Mix --ext-dir <dir>, mode, and --ext-dir=<dir> in any position, with duplicates
            proc = subprocess.run(
                [
                    "bash",
                    str(START_SH),
                    "--ext-dir",
                    "./ext_b",
                    "backend",
                    "--ext-dir=./ext_c",
                    "--ext-dir",
                    str(dir_a),
                ],
                cwd=str(base),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = dict(line.split("=", 1) for line in proc.stdout.strip().splitlines() if "=" in line)
            expected = f"{dir_a.resolve()}:{dir_b.resolve()}:{dir_c.resolve()}"
            self.assertEqual(lines.get("EXTRA"), expected)
            self.assertEqual(lines.get("CWD"), str(data_dir.resolve()))

            # Missing argument rejected cleanly
            bad_missing = subprocess.run(
                ["bash", str(START_SH), "url", "--ext-dir"],
                cwd=str(base),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad_missing.returncode, 0)
            self.assertIn("--ext-dir", bad_missing.stderr)

            # Unknown flag rejected cleanly
            bad_flag = subprocess.run(
                ["bash", str(START_SH), "--unknown-flag"],
                cwd=str(base),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad_flag.returncode, 0)
            self.assertIn("--unknown-flag", bad_flag.stderr)


if __name__ == "__main__":
    unittest.main()
