import os
import subprocess
import tempfile
import unittest

from release_watcher import pins


class RegenerateTests(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.widgets = os.path.join(self._dir.name, "source-widgets")
        os.makedirs(os.path.join(self.widgets, "scripts"))
        with open(os.path.join(self.widgets, "scripts", "fetch-pins.mjs"), "w") as handle:
            handle.write("// stands in for the real script\n")
        with open(os.path.join(self.widgets, "pins.json"), "w") as handle:
            handle.write("{}\n")

    def tearDown(self):
        self._dir.cleanup()

    def test_hands_back_the_vendored_bytes_the_script_writes_beside_the_pins(self):
        def fake_node(argv, cwd, **kwargs):
            os.makedirs(os.path.join(cwd, "widgets", "dist"))
            with open(os.path.join(cwd, "widgets", "dist", "portal.min.js"), "wb") as handle:
                handle.write(b"portal bytes\n")
            with open(os.path.join(cwd, "widgets", "pins.json"), "w") as handle:
                handle.write("pins\n")
            return subprocess.CompletedProcess(argv, 0, "", "")

        dist = {}
        text = pins.regenerate("FROM ghost\n", widgets_dir=self.widgets, run=fake_node, dist_out=dist)
        self.assertEqual(text, "pins\n")
        self.assertEqual(dist, {"portal.min.js": b"portal bytes\n"})

    def test_runs_the_repo_script_on_a_scratch_copy_with_the_dockerfile_beside_it(self):
        seen = {}

        def fake_node(argv, cwd, **kwargs):
            seen["argv"], seen["cwd"] = argv, cwd
            with open(os.path.join(cwd, "Dockerfile")) as handle:
                seen["dockerfile"] = handle.read()
            tree = os.path.join(cwd, "widgets")
            with open(os.path.join(tree, "pins.json"), "w") as handle:
                handle.write("regenerated\n")
            return subprocess.CompletedProcess(argv, 0, "", "")

        text = pins.regenerate("FROM ghost\n", widgets_dir=self.widgets, run=fake_node)
        self.assertEqual(text, "regenerated\n")
        self.assertEqual(seen["dockerfile"], "FROM ghost\n")
        self.assertTrue(seen["argv"][1].endswith(os.path.join("scripts", "fetch-pins.mjs")))
        self.assertNotEqual(seen["cwd"], self.widgets)
        self.assertFalse(os.path.exists(seen["cwd"]))

    def test_the_checkout_is_never_written(self):
        def fake_node(argv, cwd, **kwargs):
            with open(os.path.join(cwd, "widgets", "pins.json"), "w") as handle:
                handle.write("scratch only\n")
            return subprocess.CompletedProcess(argv, 0, "", "")

        pins.regenerate("FROM ghost\n", widgets_dir=self.widgets, run=fake_node)
        with open(os.path.join(self.widgets, "pins.json")) as handle:
            self.assertEqual(handle.read(), "{}\n")

    def test_a_failed_script_is_an_error_not_a_pins_file(self):
        def failing(argv, cwd, **kwargs):
            return subprocess.CompletedProcess(argv, 1, "", "no defaults.json")

        with self.assertRaises(RuntimeError) as raised:
            pins.regenerate("FROM ghost\n", widgets_dir=self.widgets, run=failing)
        self.assertIn("no defaults.json", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
