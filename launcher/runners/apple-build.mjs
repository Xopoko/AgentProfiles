import os from 'node:os';
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { LaunchFailed } from './common.mjs';

// xcodebuild test needs a PTY even for standalone bundles. In the sandbox,
// run those bundles through Xcode's command-line runner instead.
function appleBuildGuide(derivedData) {
  return [
    'For standalone macOS unit tests run these steps separately (xcodebuild test can require a denied system service).',
    `1. xcodebuild build-for-testing -scheme <scheme> -configuration Debug -destination platform=macOS -derivedDataPath ${derivedData} -quiet`,
    '2. Only after a successful build, run xcrun xctest <absolute .xctest path> for each built bundle under that directory in Build/Products/Debug/.',
    'Check XCTest and Swift Testing totals. Zero tests is not a pass. Never drop sources or assets. Do not substitute direct bundles for hosted, UI, simulator or test-plan-specific runs.',
    'Use that temporary DerivedData path only for builds, never for -list. It is removed after this turn. For swiftc use -module-cache-path .build/modules.',
  ].join('\n');
}

// Configure only the child for this turn. Never grant a different sandbox mode.
// Xcode's shared asset compiler can retain the sandbox of a previous workspace.
export async function prepareAppleBuild(ctx, opts) {
  if (opts.appleBuild !== true || opts.readOnly || opts.sandbox !== 'workspace-write' || ctx.platform !== 'darwin') {
    return undefined;
  }
  const temp = await realpath(os.tmpdir());
  if (!/^\/private\/var\/folders\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/T$/.test(temp)) {
    throw new LaunchFailed('Cannot identify the macOS user temporary directory for apple_build.');
  }
  const derivedData = await mkdtemp(`${temp}/agentprofiles-dd-`);
  const cleanup = () => rm(derivedData, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  let config = ctx.env.XCODE_XCCONFIG_FILE;
  if (!config) {
    // AGY can read this turn's build directory but not the launcher's checkout.
    config = `${derivedData}/sandboxed-swift.xcconfig`;
    try {
      await copyFile(new URL('./sandboxed-swift.xcconfig', import.meta.url), config);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  return { temp, derivedData, env: { XCODE_XCCONFIG_FILE: config }, guide: appleBuildGuide(derivedData), cleanup };
}
