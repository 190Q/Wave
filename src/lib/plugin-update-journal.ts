import type { PluginValue } from "./plugin-contract";
import type { PluginPackage } from "./plugin-package";

const PACKAGE_LIMIT = 64 * 1024 * 1024;
const SNAPSHOT_LIMIT = 1024 * 1024;
const FINGERPRINT = /^[0-9a-f]{64}$/;

export interface ProfilePlugin {
  id: string;
  enabled: boolean;
  approval?: string;
  settings: Record<string, PluginValue>;
}

export interface InstalledPlugin {
  package: PluginPackage;
  source: "catalogue" | "import";
}

export interface UpdateJournal {
  version: 1;
  transaction: string;
  id: string;
  profile: string;
  previousRaw: Blob;
  previousFingerprint: string;
  previousSource: InstalledPlugin["source"];
  previousProfile: ProfilePlugin | null;
  nextFingerprint: string;
  nextSource: InstalledPlugin["source"];
  nextProfile: ProfilePlugin;
  storage: Record<string, PluginValue>;
}

export interface Repository {
  packages: InstalledPlugin[];
  profiles: Record<string, ProfilePlugin[]>;
  pendingUpdate?: UpdateJournal;
}

function serialised(value: unknown): string {
  const result = JSON.stringify(value);
  if (result === undefined || new TextEncoder().encode(result).length > SNAPSHOT_LIMIT) {
    throw new Error("The plugin update snapshot is invalid or too large.");
  }
  return result;
}

function currentProfile(repo: Repository, profile: string, id: string): ProfilePlugin | null {
  return repo.profiles[profile]?.find((item) => item.id === id) ?? null;
}

function sameProfile(left: ProfilePlugin | null, right: ProfilePlugin | null): boolean {
  return serialised(left) === serialised(right);
}

function replaceProfile(repo: Repository, profile: string, id: string, replacement: ProfilePlugin | null): void {
  const items = repo.profiles[profile] ?? (repo.profiles[profile] = []);
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) {
    if (replacement) items[index] = structuredClone(replacement);
    else items.splice(index, 1);
  } else if (replacement) items.push(structuredClone(replacement));
}

export function makeUpdateJournal(
  repo: Repository,
  previous: InstalledPlugin,
  next: PluginPackage,
  nextSource: InstalledPlugin["source"],
  profile: string,
  storage: Record<string, PluginValue>,
): UpdateJournal {
  const id = previous.package.manifest.id;
  const previousProfile = currentProfile(repo, profile, id);
  const nextProfile = structuredClone(previousProfile ?? { id, enabled: false, settings: {} });
  if (nextProfile.enabled) nextProfile.approval = `${profile}:${next.fingerprint}:${next.verification}`;
  const journal: UpdateJournal = {
    version: 1,
    transaction: crypto.randomUUID(),
    id,
    profile,
    previousRaw: previous.package.raw,
    previousFingerprint: previous.package.fingerprint,
    previousSource: previous.source,
    previousProfile: structuredClone(previousProfile),
    nextFingerprint: next.fingerprint,
    nextSource,
    nextProfile,
    storage: structuredClone(storage),
  };
  validateJournal(journal);
  return journal;
}

function validateJournal(journal: UpdateJournal): void {
  if (!journal || journal.version !== 1 || typeof journal.transaction !== "string" ||
      typeof journal.id !== "string" || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(journal.id) || journal.id.length > 128 ||
      typeof journal.profile !== "string" || journal.profile.length > 128 ||
      !(journal.previousRaw instanceof Blob) || !journal.previousRaw.size || journal.previousRaw.size > PACKAGE_LIMIT ||
      typeof journal.previousFingerprint !== "string" || !FINGERPRINT.test(journal.previousFingerprint) ||
      typeof journal.nextFingerprint !== "string" || !FINGERPRINT.test(journal.nextFingerprint) ||
      (journal.previousSource !== "catalogue" && journal.previousSource !== "import") ||
      (journal.nextSource !== "catalogue" && journal.nextSource !== "import") ||
      !journal.nextProfile || journal.nextProfile.id !== journal.id ||
      (journal.previousProfile !== null && journal.previousProfile?.id !== journal.id) ||
      !journal.storage || typeof journal.storage !== "object" || Array.isArray(journal.storage)) {
    throw new Error("The plugin update journal is invalid.");
  }
  serialised(journal.previousProfile);
  serialised(journal.nextProfile);
  serialised(journal.storage);
}

function checkJournal(repo: Repository, journal: UpdateJournal): number {
  validateJournal(journal);
  if (!repo.pendingUpdate || repo.pendingUpdate.transaction !== journal.transaction) {
    throw new Error("The plugin update journal changed.");
  }
  const index = repo.packages.findIndex((item) => item.package.manifest.id === journal.id);
  if (index < 0) throw new Error("The plugin changed during update recovery.");
  const fingerprint = repo.packages[index].package.fingerprint;
  const expected = fingerprint === journal.previousFingerprint ? journal.previousProfile
    : fingerprint === journal.nextFingerprint ? journal.nextProfile : undefined;
  const expectedSource = fingerprint === journal.previousFingerprint ? journal.previousSource : journal.nextSource;
  if (expected === undefined || repo.packages[index].source !== expectedSource ||
      !sameProfile(currentProfile(repo, journal.profile, journal.id), expected)) {
    throw new Error("The plugin or its settings changed during update recovery.");
  }
  return index;
}

export function beginUpdate(repo: Repository, journal: UpdateJournal): void {
  validateJournal(journal);
  if (repo.pendingUpdate) throw new Error("Another plugin update requires recovery.");
  const current = repo.packages.find((item) => item.package.manifest.id === journal.id);
  if (!current || current.package.fingerprint !== journal.previousFingerprint || current.source !== journal.previousSource ||
      !sameProfile(currentProfile(repo, journal.profile, journal.id), journal.previousProfile)) {
    throw new Error("The installed plugin changed; inspect the update again.");
  }
  repo.pendingUpdate = journal;
}

export function commitUpdate(repo: Repository, journal: UpdateJournal, next: InstalledPlugin): void {
  const index = checkJournal(repo, journal);
  if (repo.packages[index].package.fingerprint !== journal.previousFingerprint ||
      next.package.manifest.id !== journal.id || next.package.fingerprint !== journal.nextFingerprint || next.source !== journal.nextSource) {
    throw new Error("The installed plugin changed; inspect the update again.");
  }
  repo.packages[index] = next;
  replaceProfile(repo, journal.profile, journal.id, journal.nextProfile);
}

export function finishUpdate(repo: Repository, journal: UpdateJournal): void {
  const index = checkJournal(repo, journal);
  if (repo.packages[index].package.fingerprint !== journal.nextFingerprint) {
    throw new Error("The plugin update was not installed.");
  }
  delete repo.pendingUpdate;
}

export async function recoverUpdate(
  read: () => Promise<Repository>,
  change: (callback: (repo: Repository) => void) => Promise<void>,
  readPackage: (raw: Blob) => Promise<PluginPackage>,
  restoreStorage: (profile: string, id: string, values: Record<string, PluginValue>) => Promise<void>,
): Promise<boolean> {
  const repo = await read();
  const journal = repo.pendingUpdate;
  if (journal === undefined) return false;
  const index = checkJournal(repo, journal);
  const installed = await readPackage(repo.packages[index].package.raw);
  if (installed.manifest.id !== journal.id || installed.fingerprint !== repo.packages[index].package.fingerprint) {
    throw new Error("The installed plugin changed during update recovery.");
  }
  const previous = await readPackage(journal.previousRaw);
  if (previous.manifest.id !== journal.id || previous.fingerprint !== journal.previousFingerprint) {
    throw new Error("The saved plugin update backup is invalid.");
  }
  await restoreStorage(journal.profile, journal.id, journal.storage);
  await change((current) => {
    const index = checkJournal(current, journal);
    current.packages[index] = { package: previous, source: journal.previousSource };
    replaceProfile(current, journal.profile, journal.id, journal.previousProfile);
    delete current.pendingUpdate;
  });
  return true;
}
