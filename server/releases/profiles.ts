import type { QualityProfile, QualityProfileItem } from "./types.ts";

export const RESOLUTION_4K = 2160;

function itemAllows4k(item: QualityProfileItem): boolean {
  if (!item.allowed) return false;
  return (item.quality?.resolution ?? 0) >= RESOLUTION_4K || item.items.some(itemAllows4k);
}

export function allows4k(profile: QualityProfile): boolean {
  return profile.items.some(itemAllows4k);
}

/** The profile for titles wanted in 4K, or the one for every other title. */
export function pickProfile(profiles: QualityProfile[], in4k: boolean): QualityProfile {
  const profile = profiles.find((each) => allows4k(each) === in4k);
  if (!profile) {
    throw new Error(`No quality profile ${in4k ? "allows" : "leaves out"} 4K`);
  }
  return profile;
}

/** The profile a title has to move to before it can be had in 4K, if it has to move at all. */
export function profileToAllow4k(
  profiles: QualityProfile[],
  currentId: number,
): QualityProfile | undefined {
  const current = profiles.find((profile) => profile.id === currentId);
  if (current && allows4k(current)) return undefined;
  return pickProfile(profiles, true);
}
