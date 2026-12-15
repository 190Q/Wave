import type { Profiles } from "../types";
import * as ipc from "./ipc";

let profiles: Profiles | null = null;
let loading: Promise<Profiles> | null = null;
const listeners = new Set<() => void>();

export function profileStorageKey(key: string, profileId: string): string {
  return profileId === "default" ? key : `${key}:${profileId}`;
}

export function currentProfiles(): Profiles | null {
  return profiles;
}

export function activeProfileId(): string {
  if (!profiles) throw new Error("Profiles have not been loaded.");
  return profiles.activeId;
}

export function subscribeProfiles(listener: () => void): void {
  listeners.add(listener);
}

function apply(next: Profiles): Profiles {
  if (!next || typeof next.activeId !== "string" || !Array.isArray(next.profiles) ||
      !next.profiles.some((profile) => profile.id === next.activeId) ||
      typeof next.restoreOnSwitch !== "boolean") {
    throw new Error("Could not read profiles.");
  }
  profiles = next;
  for (const listener of listeners) listener();
  return next;
}

export function loadProfiles(): Promise<Profiles> {
  if (profiles) return Promise.resolve(profiles);
  if (!loading) {
    loading = ipc.getProfiles().then(apply).catch((error) => {
      loading = null;
      throw error;
    });
  }
  return loading;
}

export async function createProfile(name: string): Promise<void> {
  apply(await ipc.createProfile(name));
}

export async function renameProfile(profileId: string, name: string): Promise<void> {
  apply(await ipc.renameProfile(profileId, name));
}

export async function reorderProfiles(profileIds: string[]): Promise<void> {
  apply(await ipc.reorderProfiles(profileIds));
}

export async function setProfilePicture(profileId: string, picture: string | null): Promise<void> {
  apply(await ipc.setProfilePicture(profileId, picture));
}

export async function deleteProfile(profileId: string): Promise<void> {
  apply(await ipc.deleteProfile(profileId));
}

export async function acknowledgeProfileSwitch(): Promise<void> {
  await ipc.acknowledgeProfileSwitch();
  if (profiles) apply({ ...profiles, restoreOnSwitch: false });
}
