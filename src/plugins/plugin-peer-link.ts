// Owns installed plugin host links and standalone build identity admission.
import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getEmbeddedStandaloneRuntimeRoot,
  isStandaloneRuntimeExecutable,
  readStandaloneRuntimeManifest,
  readStandaloneRuntimeManifestForRoot,
} from "../../cli-invocation.mjs";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveServingGitReleasePrefix } from "../infra/git-release-paths.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { sameFsObject } from "../infra/path-case.js";
import { pathMayExistSync } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveBundledPluginSources } from "./bundled-sources.js";
import {
  matchesExpectedPluginId,
  resolveDefaultPluginNpmDir,
  resolvePluginInstallDir,
  resolveRegisteredGitCheckout,
  validatePluginId,
} from "./install-paths.js";
import { resolveOpenClawTrustedNpmPackageInstall } from "./install-provenance.js";
import type { InstalledPluginIndexStoreOptions } from "./installed-plugin-index-store-path.js";
import {
  listManagedPluginNpmRootsForInstallRecords,
  resolveManagedPluginNpmPackage,
} from "./installed-plugin-npm-roots.js";
import { loadPluginManifest, resolvePackageExtensionEntries } from "./manifest.js";
import { listNpmPackageDirs } from "./npm-package-dirs.js";
import {
  conflictingRecordedNpmName,
  requiresNativeNpmPluginManifest,
  resolveRecordedRegistryNpmSpec,
  resolveTrustedSourceLinkedOfficialNpmInstall,
} from "./official-external-install-records.js";
import { safeRealpathSync } from "./path-safety.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import {
  linkOpenClawPeerDependency,
  readSafePackageManifest,
  safeRealpath,
  type PluginPeerLinkLogger,
} from "./plugin-peer-link-target.js";

type RelinkManagedNpmRootResult = {
  repaired: number;
};

export type OpenClawPeerLinkAuditIssue = {
  packageName: string;
  packageDir: string;
  reason: string;
};

type AuditManagedNpmRootResult = {
  issues: OpenClawPeerLinkAuditIssue[];
};

type OpenClawHostDependency = {
  declaration: "peerDependencies" | "dependencies" | "optionalDependencies";
  spec: string;
};

type RegisteredOpenClawHostLinkResult = {
  repaired: number;
  issues: OpenClawPeerLinkAuditIssue[];
};

/** Resolve the host declaration consistently for peer, direct, and optional dependencies. */
export function resolveOpenClawHostDependency(manifest: {
  dependencies?: unknown;
  optionalDependencies?: unknown;
  peerDependencies?: unknown;
}): OpenClawHostDependency | null {
  for (const declaration of ["peerDependencies", "optionalDependencies", "dependencies"] as const) {
    const spec = asOptionalRecord(manifest[declaration])?.openclaw;
    if (typeof spec === "string" && spec) {
      return { declaration, spec };
    }
  }
  return null;
}

async function readPackageOpenClawLinkDependencies(
  packageDir: string,
  onPackageReadError?: (error: unknown, packageDir: string) => void,
  packageManifests?: Map<string, Record<string, unknown>>,
): Promise<Record<string, string> | undefined> {
  try {
    const manifest = await readSafePackageManifest(packageDir);
    if (manifest) {
      packageManifests?.set(path.resolve(packageDir), {
        name: manifest.name,
        openclaw: manifest.openclaw,
      });
    }
    const dependency = manifest ? resolveOpenClawHostDependency(manifest) : null;
    return dependency ? { openclaw: dependency.spec } : undefined;
  } catch (error) {
    if (!onPackageReadError) {
      throw error;
    }
    onPackageReadError(error, packageDir);
    return undefined;
  }
}

async function listManagedNpmRootPackageDirs(npmRoot: string): Promise<string[]> {
  const packageDirs = await listNpmPackageDirs(npmRoot, {
    includeEntry: (entry, scoped) => entry.isDirectory() && (scoped || !entry.name.startsWith(".")),
  });
  return packageDirs.toSorted((a, b) => a.localeCompare(b));
}

function managedPackageNameFromDir(params: { npmRoot: string; packageDir: string }): string {
  return path
    .relative(path.join(params.npmRoot, "node_modules"), params.packageDir)
    .split(path.sep)
    .join("/");
}

function hostLinkNpmDir(params: InstalledPluginIndexStoreOptions): string {
  return params.stateDir
    ? path.join(params.stateDir, "npm")
    : resolveDefaultPluginNpmDir(params.env);
}

const NPM_PACKAGE_SOURCE_HINT = "Check which npm package should supply this plugin.";
function restorePackageHint(record: PluginInstallRecord, name: string): string {
  const spec = resolveRecordedRegistryNpmSpec(record, name);
  const hint = "Restore the plugin from its saved source, then rerun Doctor.";
  return spec ? terminalText`The saved npm spec is ${spec}. ${hint}` : hint;
}

function createManagedPackageChecks(options: InstalledPluginIndexStoreOptions) {
  let bundled: ReturnType<typeof resolveBundledPluginSources> | undefined;
  return {
    cache: createPluginCache(),
    isTrustedNpmPackage(spec: string) {
      bundled ??= resolveBundledPluginSources({
        env: options.stateDir
          ? { ...(options.env ?? process.env), OPENCLAW_STATE_DIR: options.stateDir }
          : options.env,
      });
      return Boolean(resolveOpenClawTrustedNpmPackageInstall(spec, bundled));
    },
  };
}

/** A null result confirms the installed ID. An unreadable identity remains unknown. */
function managedPackageIdentityWarning(
  id: string,
  record: PluginInstallRecord,
  packageDir: string,
  manifest: Record<string, unknown>,
  checks: ReturnType<typeof createManagedPackageChecks>,
): string | null | undefined {
  const npmName = typeof manifest.name === "string" ? manifest.name.trim() : undefined;
  if (npmName !== undefined) {
    const conflict = conflictingRecordedNpmName(record, npmName);
    if (conflict) {
      return terminalText`The install record for ${id} names npm package ${conflict}. The installed package is ${npmName}. ${NPM_PACKAGE_SOURCE_HINT}`;
    }
  }
  const plugin = withPluginCache(checks.cache, () => loadPluginManifest(packageDir));
  if (!plugin.ok) {
    if (!npmName || validatePluginId(npmName) || pathMayExistSync(plugin.manifestPath)) {
      return undefined;
    }
    if (
      resolvePackageExtensionEntries(manifest).status !== "missing" ||
      requiresNativeNpmPluginManifest(id, record, npmName, checks.isTrustedNpmPackage)
    ) {
      return terminalText`Managed npm package ${npmName} is missing openclaw.plugin.json. ${restorePackageHint(record, npmName)}`;
    }
    if (
      !matchesExpectedPluginId({ expectedPluginId: id, pluginId: npmName, npmPluginId: npmName })
    ) {
      return terminalText`The install record for ${id} points to npm package ${npmName}, which uses its name as the plugin ID. ${NPM_PACKAGE_SOURCE_HINT}`;
    }
    return null;
  }
  if (plugin.manifest.id !== id) {
    const replacement =
      npmName &&
      resolveTrustedSourceLinkedOfficialNpmInstall({ pluginId: id, record })?.replacementPluginId;
    if (plugin.manifest.id !== replacement) {
      return terminalText`The install record for ${id} points to a package with manifest ID ${plugin.manifest.id}. ${NPM_PACKAGE_SOURCE_HINT}`;
    }
  }
  return null;
}

async function readManagedPackageWarning(
  id: string,
  record: PluginInstallRecord,
  packageDir: string,
  managed: { packageName: string; projectRoot: string },
  checks: ReturnType<typeof createManagedPackageChecks>,
): Promise<string | null | undefined> {
  const name = managed.packageName;
  let manifest: Record<string, unknown> | null = null;
  try {
    manifest = await readSafePackageManifest(packageDir);
  } catch {
    if (pathMayExistSync(path.join(packageDir, "package.json"))) {
      return terminalText`Could not inspect package.json for managed npm package ${name}.`;
    }
  }
  if (manifest) {
    return managedPackageIdentityWarning(id, record, packageDir, manifest, checks);
  }
  const conflict = conflictingRecordedNpmName(record, name);
  if (conflict) {
    return terminalText`The install record for ${id} names npm package ${conflict}. Its saved install path points to ${name}. ${NPM_PACKAGE_SOURCE_HINT}`;
  }
  if (pathMayExistSync(packageDir)) {
    return terminalText`Managed npm package ${name} is missing package.json. ${restorePackageHint(record, name)}`;
  }
  const project = await readSafePackageManifest(managed.projectRoot).catch(() => null);
  const dependencies = asOptionalRecord(project?.dependencies);
  if (dependencies && Object.hasOwn(dependencies, name)) {
    return terminalText`The install directory for managed npm package ${name} is missing. ${restorePackageHint(record, name)}`;
  }
  return undefined;
}

/** Recheck only suspect records against the install ledger and package files left by recovery. */
export async function collectManagedNpmPackageWarnings(
  pluginIds: ReadonlySet<string>,
  records: Readonly<Record<string, PluginInstallRecord>>,
  options: InstalledPluginIndexStoreOptions,
): Promise<string[]> {
  const npmDir = hostLinkNpmDir(options);
  const warnings = new Set<string>();
  const checks = createManagedPackageChecks(options);
  for (const id of pluginIds) {
    const record = records[id];
    if (record?.source !== "npm" || !record.installPath) {
      continue;
    }
    const packageDir = resolveUserPath(record.installPath, options.env);
    const managed = resolveManagedPluginNpmPackage(npmDir, packageDir);
    if (!managed) {
      continue;
    }
    const warning = await readManagedPackageWarning(id, record, packageDir, managed, checks);
    if (warning) {
      warnings.add(warning);
    }
  }
  return Array.from(warnings, (message) =>
    message.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029"),
  );
}

function resolveOpenClawHostRoot(): string | null {
  const embeddedRoot = getEmbeddedStandaloneRuntimeRoot();
  if (embeddedRoot) {
    return safeRealpathSync(embeddedRoot) ?? embeddedRoot;
  }
  const manifest = readStandaloneRuntimeManifest();
  return manifest
    ? path.resolve(path.dirname(process.execPath), manifest.runtime.path)
    : resolveOpenClawPackageRootSync({
        argv1: process.argv[1],
        moduleUrl: import.meta.url,
        cwd: process.cwd(),
      });
}

/** Loose installs select a path; relocated standalone copies select the same immutable build. */
export function openClawHostRootsMatch(currentRoot: string, expectedRoot: string): boolean {
  const current = safeRealpathSync(currentRoot);
  const expected = safeRealpathSync(expectedRoot);
  if (!current || !expected) {
    return false;
  }
  if (current === expected) {
    return true;
  }
  try {
    // Windows realpath keeps each junction's or launcher's spelling of one directory.
    // Number inodes round on Windows, and libuv reports 0 when it cannot open a path.
    const currentIdentity = statSync(current, { bigint: true });
    if (
      currentIdentity.ino !== 0n &&
      sameFsObject(currentIdentity, statSync(expected, { bigint: true }))
    ) {
      return true;
    }
    const left = readStandaloneRuntimeManifestForRoot(current);
    const right = readStandaloneRuntimeManifestForRoot(expected);
    // Version alone also matches upgrades; require the packaged code and sidecar identities.
    return Boolean(
      left?.openclaw.commit &&
      left.executable.sha256 &&
      left.runtime.sha256 &&
      right &&
      left.openclaw.commit === right.openclaw.commit &&
      left.openclaw.version === right.openclaw.version &&
      left.executable.sha256 === right.executable.sha256 &&
      left.runtime.sha256 === right.runtime.sha256,
    );
  } catch {
    // Invalid or absent peer identity never widens the existing path admission.
    return false;
  }
}

function auditOpenClawPeerDependency(params: {
  hostRoot: string;
  packageDir: string;
  npmRoot?: string;
  packageName?: string;
}): OpenClawPeerLinkAuditIssue | null {
  const packageName =
    params.packageName ??
    (params.npmRoot
      ? managedPackageNameFromDir({
          npmRoot: params.npmRoot,
          packageDir: params.packageDir,
        })
      : path.basename(params.packageDir));
  const issue = (reason: string): OpenClawPeerLinkAuditIssue => ({
    packageName,
    packageDir: params.packageDir,
    reason: isStandaloneRuntimeExecutable()
      ? reason + ". Run `openclaw doctor --fix` with the selected runtime, then restart the Gateway"
      : reason,
  });
  const nodeModulesDir = path.join(params.packageDir, "node_modules");
  try {
    const existing = lstatSync(nodeModulesDir);
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      return issue(`${nodeModulesDir} is not a real directory`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return issue(`missing ${path.join(nodeModulesDir, "openclaw")}`);
    }
    throw error;
  }

  const linkPath = path.join(nodeModulesDir, "openclaw");
  const currentTarget = safeRealpathSync(linkPath);
  if (!currentTarget) {
    return issue(`missing ${linkPath}`);
  }
  const expectedTarget = safeRealpathSync(params.hostRoot) ?? params.hostRoot;
  if (!openClawHostRootsMatch(currentTarget, expectedTarget)) {
    return issue(`${linkPath} points to ${currentTarget} instead of ${expectedTarget}`);
  }
  return null;
}

export function auditOpenClawPeerDependencyLinkSync(params: {
  packageDir: string;
  packageName?: string;
}): OpenClawPeerLinkAuditIssue | null {
  const packageName = params.packageName ?? path.basename(params.packageDir);
  const hostRoot = resolveOpenClawHostRoot();
  if (!hostRoot) {
    return {
      packageName,
      packageDir: params.packageDir,
      reason: "could not locate openclaw package root",
    };
  }
  return auditOpenClawPeerDependency({
    hostRoot,
    packageDir: params.packageDir,
    packageName,
  });
}

export async function auditOpenClawPeerDependencyLink(
  params: Parameters<typeof auditOpenClawPeerDependencyLinkSync>[0],
): Promise<OpenClawPeerLinkAuditIssue | null> {
  return auditOpenClawPeerDependencyLinkSync(params);
}

/** Audit the installed host only when the package actually declares an OpenClaw dependency. */
export async function auditDeclaredOpenClawHostDependency(params: {
  packageDir: string;
  packageName?: string;
}): Promise<OpenClawPeerLinkAuditIssue | null> {
  const dependencies = await readPackageOpenClawLinkDependencies(params.packageDir);
  if (!dependencies) {
    return null;
  }
  return await auditOpenClawPeerDependencyLink(params);
}

/**
 * Symlink the host openclaw package for plugins that declare it as a dependency.
 * Plugin package managers still own third-party dependencies; this only wires
 * the host SDK package into the plugin-local Node graph.
 */
export async function linkOpenClawPeerDependencies(params: {
  installedDir: string;
  peerDependencies: Record<string, string>;
  logger: PluginPeerLinkLogger;
  /** Explicit source setup uses its selected checkout instead of the running host. */
  hostRoot?: string;
  beforePersistentApply?: () => void;
  beforePersistentEffect?: () => void | Promise<void>;
}): Promise<{ repaired: number; skipped: number }> {
  if (!Object.keys(params.peerDependencies).includes("openclaw")) {
    return { repaired: 0, skipped: 0 };
  }

  const hostRoot = params.hostRoot ?? resolveOpenClawHostRoot();
  if (!hostRoot) {
    params.logger.warn?.(
      "Could not locate openclaw package root to symlink peerDependencies; plugin may fail to resolve openclaw at runtime.",
    );
    return { repaired: 0, skipped: 1 };
  }

  const result = await linkOpenClawPeerDependency({ ...params, hostRoot });
  return { repaired: result === "linked" ? 1 : 0, skipped: result === "skipped" ? 1 : 0 };
}

/**
 * Repair registered package installs named by the authoritative install ledger.
 * Local/path installs and symlink escapes remain developer-owned and are never mutated.
 */
export async function reconcileRegisteredOpenClawHostLinks(
  params: InstalledPluginIndexStoreOptions & {
    installRecords: Record<string, PluginInstallRecord>;
    extensionsDir: string;
    mode: "audit" | "repair";
    checkedManagedPluginIds?: ReadonlySet<string>;
    logger?: PluginPeerLinkLogger;
    onPackageReadError?: (error: unknown, packageDir: string) => void;
    beforePersistentApply?: () => void;
    beforePersistentEffect?: () => void | Promise<void>;
  },
): Promise<RegisteredOpenClawHostLinkResult> {
  const extensionsRoot = path.resolve(params.extensionsDir);
  const extensionsRootRealPath = await safeRealpath(extensionsRoot);
  const gitEnv = params.stateDir
    ? { ...(params.env ?? process.env), OPENCLAW_STATE_DIR: params.stateDir }
    : params.env;

  let checks: ReturnType<typeof createManagedPackageChecks> | undefined;
  let repaired = 0;
  const issues: OpenClawPeerLinkAuditIssue[] = [];
  for (const [pluginId, record] of Object.entries(params.installRecords).toSorted(
    ([left], [right]) => left.localeCompare(right),
  )) {
    if (record.source === "git") {
      const checkout = await resolveRegisteredGitCheckout(record, gitEnv);
      if (
        !checkout ||
        !(await readPackageOpenClawLinkDependencies(checkout, params.onPackageReadError))
      ) {
        continue;
      }
      const issue = await auditOpenClawPeerDependencyLink({
        packageDir: checkout,
        packageName: pluginId,
      });
      if (issue) {
        issues.push(issue);
      }
      if (params.mode !== "repair") {
        continue;
      }
      const host = resolveOpenClawHostRoot();
      const hostRoot = host ? await safeRealpath(host) : null;
      const gitReleasePrefix = hostRoot ? resolveServingGitReleasePrefix(hostRoot) : null;
      if (!hostRoot || !gitReleasePrefix) {
        continue;
      }
      const result = await linkOpenClawPeerDependency({
        installedDir: checkout,
        hostRoot,
        gitReleasePrefix,
        logger: params.logger ?? {},
        beforePersistentApply: params.beforePersistentApply,
        beforePersistentEffect: params.beforePersistentEffect,
      });
      repaired += Number(result === "linked");
      continue;
    }
    if (
      !extensionsRootRealPath ||
      (record.source !== "npm" && record.source !== "clawhub" && record.source !== "archive") ||
      !record.installPath?.trim()
    ) {
      continue;
    }

    let packageDir: string;
    let expectedPackageDir: string;
    try {
      packageDir = path.resolve(resolveUserPath(record.installPath, params.env));
      expectedPackageDir = path.resolve(resolvePluginInstallDir(pluginId, extensionsRoot));
    } catch {
      params.logger?.warn?.(
        `Skipped registered plugin ${pluginId}: invalid install path or plugin ID.`,
      );
      continue;
    }

    const packageRealPath = await safeRealpath(packageDir);
    const expectedPackageRealPath = path.join(
      extensionsRootRealPath,
      path.relative(extensionsRoot, expectedPackageDir),
    );
    // Ledger paths cannot alias an outside directory or another developer-owned plugin in this root.
    if (!packageRealPath) {
      continue;
    }
    if (packageRealPath !== expectedPackageRealPath) {
      if (!params.logger?.warn) {
        continue;
      }
      const inside = isPathInside(extensionsRootRealPath, packageRealPath);
      const managed =
        record.source === "npm" &&
        resolveManagedPluginNpmPackage(hostLinkNpmDir(params), packageDir);
      if (managed) {
        if (!inside || params.checkedManagedPluginIds?.has(pluginId)) {
          continue;
        }
        // In a shared root, a healthy plugin's npm directory can differ from its ledger ID.
        checks ??= createManagedPackageChecks(params);
        const warning = await readManagedPackageWarning(
          pluginId,
          record,
          packageDir,
          managed,
          checks,
        );
        if (warning === null) {
          continue;
        }
      }
      const reason = inside ? "resolves to another plugin" : "outside the extensions root";
      params.logger.warn(terminalText`Skipped registered plugin ${pluginId}: ${reason}.`);
      continue;
    }

    const dependencies = await readPackageOpenClawLinkDependencies(
      packageDir,
      params.onPackageReadError,
    );
    if (!dependencies) {
      continue;
    }
    const issue = await auditOpenClawPeerDependencyLink({
      packageDir,
      packageName: pluginId,
    });
    if (issue) {
      issues.push(issue);
    }
    if (params.mode !== "repair") {
      continue;
    }

    const result = await linkOpenClawPeerDependencies({
      installedDir: packageDir,
      peerDependencies: dependencies,
      logger: params.logger ?? {},
      beforePersistentApply: params.beforePersistentApply,
      beforePersistentEffect: params.beforePersistentEffect,
    });
    repaired += result.repaired;
  }
  return { repaired, issues };
}

// Admitted repairs must settle before rejection; siblings must not keep
// mutating after their lifecycle owner has reported failure.
export async function repairInstalledOpenClawHostLinks(
  params: InstalledPluginIndexStoreOptions & {
    /** Omit to inspect the recorded installs. An explicit empty list requests registered links only. */
    managedNpmRoots?: string[];
    /** The repair coordinator checks these IDs against its post-recovery ledger. */
    deferredManagedPackageIds?: Set<string>;
    installRecords: Record<string, PluginInstallRecord> | null;
    extensionsDir: string;
    logger: PluginPeerLinkLogger;
    onPackageReadError?: (
      error: unknown,
      packageDir: string,
      kind: "managed npm" | "registered",
    ) => void;
    beforePersistentApply?: () => void;
    beforePersistentEffect?: () => void | Promise<void>;
  },
): Promise<{ managedRepaired: number; registeredRepaired: number }> {
  const onPackageReadError = params.onPackageReadError;
  const npmDir = hostLinkNpmDir(params);
  const records = params.installRecords ?? {};
  const managedNpmRoots =
    params.managedNpmRoots ??
    listManagedPluginNpmRootsForInstallRecords({
      npmRoot: npmDir,
      installRecords: params.installRecords,
      env: params.env,
    });
  // Presence records a successful read, including manifests without an npm name.
  const packageManifests =
    params.installRecords &&
    (params.logger.warn || params.deferredManagedPackageIds) &&
    params.managedNpmRoots?.length !== 0
      ? new Map<string, Record<string, unknown>>()
      : undefined;
  const results = await Promise.allSettled(
    managedNpmRoots.map((npmRoot) =>
      relinkManagedNpmRoot(
        {
          ...params,
          npmRoot,
          onPackageReadError: onPackageReadError
            ? (error, packageDir) => onPackageReadError(error, packageDir, "managed npm")
            : undefined,
        },
        packageManifests,
      ),
    ),
  );
  let managedRepaired = 0;
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
    managedRepaired += result.value.repaired;
  }
  const checkedManagedPluginIds = new Set<string>();
  if (packageManifests) {
    const selected =
      params.managedNpmRoots && new Set(params.managedNpmRoots.map((root) => path.resolve(root)));
    const pending = params.deferredManagedPackageIds ?? new Set<string>();
    const checks = createManagedPackageChecks(params);
    for (const [id, record] of Object.entries(records)) {
      if (record.source !== "npm" || !record.installPath?.trim()) {
        continue;
      }
      const dir = resolveUserPath(record.installPath, params.env);
      const managed = resolveManagedPluginNpmPackage(npmDir, dir);
      if (!managed || (selected && !selected.has(managed.projectRoot))) {
        continue;
      }
      const manifest = packageManifests.get(dir);
      if (!manifest) {
        // The relinker already reported errors reading an existing manifest.
        if (!pathMayExistSync(path.join(dir, "package.json"))) {
          checkedManagedPluginIds.add(id);
          pending.add(id);
        }
        continue;
      }
      const warning = managedPackageIdentityWarning(id, record, dir, manifest, checks);
      if (warning !== undefined) {
        checkedManagedPluginIds.add(id);
      }
      if (warning) {
        if (params.deferredManagedPackageIds) {
          pending.add(id);
        } else {
          params.logger.warn?.(warning);
        }
      }
    }
    if (!params.deferredManagedPackageIds && pending.size > 0) {
      for (const warning of await collectManagedNpmPackageWarnings(pending, records, params)) {
        params.logger.warn?.(warning);
      }
    }
  }
  const registered = await reconcileRegisteredOpenClawHostLinks({
    ...params,
    checkedManagedPluginIds,
    installRecords: records,
    mode: "repair",
    onPackageReadError: onPackageReadError
      ? (error, packageDir) => onPackageReadError(error, packageDir, "registered")
      : undefined,
  });
  return { managedRepaired, registeredRepaired: registered.repaired };
}

export async function relinkOpenClawPeerDependenciesInManagedNpmRoot(
  params: InstalledPluginIndexStoreOptions & {
    npmRoot: string;
    beforePersistentApply?: () => void;
    logger: PluginPeerLinkLogger;
    onPackageReadError?: (error: unknown, packageDir: string) => void;
    beforePersistentEffect?: () => void | Promise<void>;
  },
): Promise<RelinkManagedNpmRootResult> {
  return await relinkManagedNpmRoot(params);
}

async function relinkManagedNpmRoot(
  params: Parameters<typeof relinkOpenClawPeerDependenciesInManagedNpmRoot>[0],
  packageManifests?: Map<string, Record<string, unknown>>,
): Promise<RelinkManagedNpmRootResult> {
  let repaired = 0;
  for (const packageDir of await listManagedNpmRootPackageDirs(params.npmRoot)) {
    const openClawLinkDependencies = await readPackageOpenClawLinkDependencies(
      packageDir,
      params.onPackageReadError,
      packageManifests,
    );
    if (!openClawLinkDependencies) {
      continue;
    }
    const result = await linkOpenClawPeerDependencies({
      installedDir: packageDir,
      peerDependencies: openClawLinkDependencies,
      logger: params.logger,
      beforePersistentApply: params.beforePersistentApply,
      beforePersistentEffect: params.beforePersistentEffect,
    });
    repaired += result.repaired;
  }
  return { repaired };
}

export async function auditOpenClawPeerDependenciesInManagedNpmRoot(params: {
  npmRoot: string;
  onPackageReadError?: (error: unknown, packageDir: string) => void;
}): Promise<AuditManagedNpmRootResult> {
  const hostRoot = resolveOpenClawHostRoot();
  if (!hostRoot) {
    return { issues: [] };
  }

  const issues: OpenClawPeerLinkAuditIssue[] = [];
  for (const packageDir of await listManagedNpmRootPackageDirs(params.npmRoot)) {
    const openClawLinkDependencies = await readPackageOpenClawLinkDependencies(
      packageDir,
      params.onPackageReadError,
    );
    if (!openClawLinkDependencies) {
      continue;
    }
    const issue = auditOpenClawPeerDependency({
      hostRoot,
      npmRoot: params.npmRoot,
      packageDir,
    });
    if (issue) {
      issues.push(issue);
    }
  }
  return { issues };
}
