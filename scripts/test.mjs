// Runs the tests from a temporary copy of the plugin with `node_modules` linked in from the repository.
//
// Pi Roam builds a plugin's facets in tests exactly as it does in production, copying the API files it publishes
// (`/v1/sessions`, `/v1/worker/harness`, ...) from the Pi Roam it imports. When that Pi Roam sits in the plugin's own
// `node_modules` inside the plugin root, Chord's build refuses those copies as package files imported by path; in
// production Pi Roam lives in its own install outside the plugin root. Building the copy from a temp root outside the
// repository resolves Pi Roam through the linked `node_modules` the same way, with the same paths production uses.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(join(tmpdir(), "roam-memory-test-"));
try {
	cpSync(repo, temp, {
		recursive: true,
		filter: (source) => {
			const name = source.slice(repo.length + 1).split("/")[0];
			return name !== "node_modules" && name !== ".git";
		},
	});
	symlinkSync(join(repo, "node_modules"), join(temp, "node_modules"), "dir");
	const run = spawnSync(
		process.execPath,
		[
			"--disable-warning=ExperimentalWarning",
			"--import",
			"@earendil-works/pi-roam/v1/testing/register",
			"--test",
			"--test-timeout=120000",
			"test/*.test.ts",
		],
		{ cwd: temp, stdio: "inherit" },
	);
	if (run.error !== undefined) throw run.error;
	process.exitCode = run.status ?? 1;
} finally {
	rmSync(temp, { recursive: true, force: true });
}
