/* oxlint-disable t3code/no-global-process-runtime -- Packaging hook runs only on macOS host. */
const { spawnSync } = require("node:child_process");
const NodeFS = require("node:fs");
const NodeOS = require("node:os");
const NodePath = require("node:path");

const SERVER_HELPER_MINIMAL_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`;

/** Re-signs t8gnull-server with dev.t8gnull.app.server and seals t8gnull.app ad-hoc after fuses. */
module.exports = async ({ appOutDir, electronPlatformName, packager }) => {
  if (electronPlatformName !== "darwin" || process.platform !== "darwin") return;
  if (!appOutDir || !packager || !packager.appInfo) return;

  const appPath = NodePath.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  if (!NodeFS.existsSync(appPath)) return;

  // Skip ad-hoc re-seal if the bundle was signed with a real Apple Developer ID certificate.
  const inspect = spawnSync("codesign", ["-dvv", appPath], { encoding: "utf8" });
  const inspectOut = `${inspect.stdout || ""}${inspect.stderr || ""}`;
  if (/Authority=Developer ID Application:/i.test(inspectOut)) {
    return;
  }

  const helpersDir = NodePath.join(appPath, "Contents", "Helpers");
  const helperBin = NodePath.join(helpersDir, "t8gnull-server");
  if (!NodeFS.existsSync(helperBin)) return;

  const entDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t8gnull-after-sign-"));
  const entPath = NodePath.join(entDir, "server-helper.entitlements.plist");
  try {
    NodeFS.writeFileSync(entPath, SERVER_HELPER_MINIMAL_ENTITLEMENTS_PLIST, "utf8");
    spawnSync("codesign", ["--remove-signature", helperBin], { encoding: "utf8" });
    const helperSign = spawnSync(
      "codesign",
      [
        "--force",
        "--sign",
        "-",
        "--identifier",
        "dev.t8gnull.app.server",
        "--requirements",
        '=designated => identifier "dev.t8gnull.app.server"',
        "--entitlements",
        entPath,
        helperBin,
      ],
      { encoding: "utf8" },
    );
    if (helperSign.status !== 0) {
      throw new Error(
        `[after-sign-macos] failed to sign t8gnull-server: ${(helperSign.stderr || helperSign.stdout || "").trim()}`,
      );
    }

    // Re-seal outer bundle without --deep so nested helper identifiers/requirements stay intact.
    const appSign = spawnSync(
      "codesign",
      ["--force", "--sign", "-", "--preserve-metadata=entitlements,flags,runtime", appPath],
      { encoding: "utf8" },
    );
    if (appSign.status !== 0) {
      throw new Error(
        `[after-sign-macos] failed to re-seal ${appPath}: ${(appSign.stderr || appSign.stdout || "").trim()}`,
      );
    }

    const verify = spawnSync(
      "codesign",
      ["--verify", "--deep", "--strict", "--verbose=2", appPath],
      {
        encoding: "utf8",
      },
    );
    if (verify.status !== 0) {
      throw new Error(
        `[after-sign-macos] codesign --verify --deep --strict failed: ${(verify.stderr || verify.stdout || "").trim()}`,
      );
    }
    console.log(`[after-sign-macos] Verified strict deep code signature on ${appPath}`);
  } finally {
    NodeFS.rmSync(entDir, { recursive: true, force: true });
  }
};
