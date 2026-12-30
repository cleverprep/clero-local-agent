import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const crate = resolve(dirname(fileURLToPath(import.meta.url)), "../native/skills-disk");

/**
 * Builds the small program that changes the disk for the skills of coding apps,
 * see native/skills-disk. Gives its path. Not for Windows, where
 * Clero writes no skills yet.
 */
export function buildSkillsDisk(targetTriple) {
  const target = targetTriple ? ["--target", targetTriple] : [];
  execFileSync("cargo", ["build", "--release", "--locked", ...target], {
    cwd: crate,
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: join(crate, "target"), MACOSX_DEPLOYMENT_TARGET: "11.0" },
  });
  return join(crate, "target", ...(targetTriple ? [targetTriple] : []), "release/clero-skills-disk");
}

/** For tests only: a build that does not flush. In a folder of its own, so that it is never taken for the other one; the local agent refuses it. */
export function buildUnflushedSkillsDisk() {
  const target = join(crate, "target/without-flushing");
  execFileSync("cargo", ["build", "--release", "--locked", "--features", "without-flushing"], { cwd: crate, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: target } });
  return join(target, "release/clero-skills-disk");
}

/** Its own tests: of the instants nobody can hit from outside. */
export function testSkillsDisk() {
  execFileSync("cargo", ["test", "--locked", "--quiet"], { cwd: crate, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: join(crate, "target") } });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (!process.argv.includes("--test")) {
    console.log(buildSkillsDisk());
  } else if (process.platform !== "win32") {
    // The tests of skills change the disk by the real program, as the app does, and find both builds in the crate's target folder.
    testSkillsDisk();
    buildSkillsDisk();
    buildUnflushedSkillsDisk();
  }
}
