/**
 * Version Freeze Gate — hard gate (AGENTS.md version law).
 *
 * Rules:
 * 1. Internal consistency ALWAYS enforced: package.json version === android
 *    versionName, and versionCode === major*10000 + minor*100 + patch.
 * 2. ANY 1.x version is allowed as-is — the user builds 1.9.x test builds
 *    before the main release without touching the reference.
 * 3. major >= 2 is BLOCKED unless scripts/version-lock.json (updated ONLY
 *    by deployment/release.sh in the bump commit) carries the same major —
 *    the 2.x flip happens exclusively through the release pipeline.
 *
 * This is what stops accidental agent version bumps into 2.x.
 */
import { existsSync } from "fs";

const LOCK_FILE = "scripts/version-lock.json";
const errors: string[] = [];

const pkg = await Bun.file("package.json").json();
const version: string = pkg.version;
const gradle = await Bun.file("android/app/build.gradle").text();
const codeMatch = gradle.match(/versionCode (\d+)/);
const nameMatch = gradle.match(/versionName "([^"]+)"/);

if (!codeMatch || !nameMatch) {
  errors.push("android/app/build.gradle: versionCode/versionName not found.");
} else {
  if (nameMatch[1] !== version) {
    errors.push(
      `package.json version ${version} != android versionName "${nameMatch[1]}" — the two must move together.`
    );
  }
  // Scheme (the formula deployment/release.sh applies).
  const parts = version.split(".").map(Number);
  const expectedCode = parts[0] * 10000 + parts[1] * 100 + parts[2];
  if (Number(codeMatch[1]) !== expectedCode) {
    errors.push(
      `versionCode ${codeMatch[1]} does not match scheme ${expectedCode} for ${version} (major*10000 + minor*100 + patch).`
    );
  }
}

// 2.x+ is release-pipeline territory: the lock file (maintained ONLY by
// deployment/release.sh) must already sanction the same major.
const major = Number(version.split(".")[0]);
if (major >= 2) {
  if (!existsSync(LOCK_FILE)) {
    errors.push(
      `major ${major} requires a version-lock.json reference — versions change ONLY via deployment/release.sh.`
    );
  } else {
    const lock = await Bun.file(LOCK_FILE).json();
    if (typeof lock.version !== "string" || Number(lock.version.split(".")[0]) < major) {
      errors.push(
        `version ${version} (major ${major}) is NOT sanctioned — scripts/version-lock.json still references "${lock.version}". The 2.x flip happens ONLY via deployment/release.sh.`
      );
    }
  }
}

if (errors.length > 0) {
  console.error("version-freeze-gate: FAILED");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log("version-freeze-gate: passed (version consistent, 2.x not reached)");
