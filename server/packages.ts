import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { DATA_DIR } from "./db";

const execAsync = promisify(exec);

export const CUSTOM_PACKAGES_FILE = path.join(DATA_DIR, "custom-packages.json");
export const PLAYWRIGHT_BROWSERS_DIR = path.join(DATA_DIR, "pw-browsers");

interface CustomPackagesManifest {
  dependencies: Record<string, string>;
}

export function ensurePlaywrightBrowsersEnv(): void {
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = PLAYWRIGHT_BROWSERS_DIR;
  }
  const targetDir = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
}

export function extractPackageName(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return trimmed;
  // Scoped package: @scope/name or @scope/name@version
  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) return trimmed;
    const atAfterSlash = trimmed.indexOf("@", slashIdx + 1);
    return atAfterSlash === -1 ? trimmed : trimmed.slice(0, atAfterSlash);
  }
  const atIdx = trimmed.indexOf("@");
  return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
}

export function readRootDependencies(): Record<string, string> {
  try {
    const pkgPath = path.join(process.cwd(), "package.json");
    if (!fs.existsSync(pkgPath)) return {};
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return { ...(pkg.dependencies || {}) };
  } catch {
    return {};
  }
}

export function readCustomPackagesManifest(): Record<string, string> {
  try {
    if (!fs.existsSync(CUSTOM_PACKAGES_FILE)) return {};
    const parsed = JSON.parse(
      fs.readFileSync(CUSTOM_PACKAGES_FILE, "utf8"),
    ) as CustomPackagesManifest;
    return parsed?.dependencies && typeof parsed.dependencies === "object"
      ? { ...parsed.dependencies }
      : {};
  } catch {
    return {};
  }
}

export function writeCustomPackagesManifest(
  dependencies: Record<string, string>,
): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const payload: CustomPackagesManifest = { dependencies };
  fs.writeFileSync(
    CUSTOM_PACKAGES_FILE,
    JSON.stringify(payload, null, 2) + "\n",
    "utf8",
  );
}

export function recordCustomPackageInstall(pkgSpec: string): void {
  const pkgName = extractPackageName(pkgSpec);
  if (!pkgName) return;

  const rootDeps = readRootDependencies();
  const manifest = readCustomPackagesManifest();
  manifest[pkgName] = rootDeps[pkgName] || "latest";
  writeCustomPackagesManifest(manifest);
}

export function removeCustomPackageRecord(pkgSpec: string): void {
  const pkgName = extractPackageName(pkgSpec);
  if (!pkgName) return;

  const manifest = readCustomPackagesManifest();
  if (pkgName in manifest) {
    delete manifest[pkgName];
    writeCustomPackagesManifest(manifest);
  }
}

export function syncCustomPackagesDiff(
  beforeDeps: Record<string, string>,
): void {
  const afterDeps = readRootDependencies();
  const manifest = readCustomPackagesManifest();
  let changed = false;

  for (const [name, version] of Object.entries(afterDeps)) {
    if (!(name in beforeDeps) || manifest[name] !== undefined) {
      if (manifest[name] !== version) {
        manifest[name] = version;
        changed = true;
      }
    }
  }

  for (const name of Object.keys(beforeDeps)) {
    if (!(name in afterDeps) && name in manifest) {
      delete manifest[name];
      changed = true;
    }
  }

  if (changed) {
    writeCustomPackagesManifest(manifest);
  }
}

export async function restoreCustomPackagesOnStartup(
  onRestored?: () => Promise<void> | void,
): Promise<void> {
  const manifest = readCustomPackagesManifest();
  const entries = Object.entries(manifest);
  if (entries.length === 0) return;

  const rootDeps = readRootDependencies();
  const missingSpecs: string[] = [];

  for (const [name, version] of entries) {
    const modDir = path.join(process.cwd(), "node_modules", ...name.split("/"));
    const isInstalledOnDisk = fs.existsSync(modDir);
    const isInRootPkg = name in rootDeps;

    if (!isInstalledOnDisk || !isInRootPkg) {
      const spec = version && version !== "latest" ? `${name}@${version}` : name;
      missingSpecs.push(spec);
    }
  }

  if (missingSpecs.length === 0) return;

  console.log(
    `[Packages] Restoring ${missingSpecs.length} persisted custom package(s): ${missingSpecs.join(", ")}`,
  );

  try {
    const quoted = missingSpecs.map((s) => `"${s}"`).join(" ");
    await execAsync(`npm install ${quoted} --save`, {
      cwd: process.cwd(),
    });
    console.log(`[Packages] Successfully restored custom packages.`);
    if (onRestored) {
      await onRestored();
    }
  } catch (err: any) {
    console.error(
      `[Packages] Failed to restore persisted custom packages:`,
      err?.message || err,
    );
  }
}
