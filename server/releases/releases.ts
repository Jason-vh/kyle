import * as ultra from "#server/ultra/api.ts";
import { allows4k, RESOLUTION_4K } from "./profiles.ts";
import type { QualityProfile, Release } from "./types.ts";

const GB = 1024 ** 3;

export function sizeInGb(bytes: number): number {
  return Math.round((bytes / GB) * 10) / 10;
}

export function is4k(release: Release): boolean {
  return release.quality.quality.resolution >= RESOLUTION_4K;
}

/** A short stand-in for a release's guid, which is a long URL an agent could miscopy. */
export function releaseId(release: Release): string {
  return Bun.hash(`${release.indexerId}:${release.guid}`).toString(36);
}

function toPartialRelease(release: Release) {
  return {
    releaseId: releaseId(release),
    title: release.title,
    quality: release.quality.quality.name,
    sizeGb: sizeInGb(release.size),
    ...(release.fullSeason ? { fullSeason: true } : {}),
    ...(!release.fullSeason && release.mappedEpisodeNumbers?.length
      ? { episodes: release.mappedEpisodeNumbers }
      : {}),
    protocol: release.protocol,
    ...(release.protocol === "torrent" ? { seeders: release.seeders ?? 0 } : {}),
    indexer: release.indexer,
    ageDays: Math.floor(release.ageHours / 24),
    ...(release.rejections.length ? { rejections: release.rejections } : {}),
  };
}

const SHOWN_APPROVED = 8;
const SHOWN_REJECTED_PER_QUALITY = 3;

/** What is said of a 4K release only because the title's profile leaves 4K out. */
const PROFILE_REJECTION = /is not wanted in profile|^Existing file meets cutoff/;

function isRefusedOnlyByProfile(release: Release): boolean {
  return is4k(release) && release.rejections.every((reason) => PROFILE_REJECTION.test(reason));
}

/** Ruled out by a release profile in Radarr or Sonarr, as Dolby Vision is. */
function isBlocked(release: Release): boolean {
  return release.rejections.some((reason) => reason.startsWith("Contains these ignored terms"));
}

/** Capped per quality, or a long run of remuxes would hide every smaller release. */
function bestOfEachQuality(releases: Release[]): Release[] {
  const groups = Map.groupBy(releases, (release) => {
    return `${release.quality.quality.name} ${release.fullSeason ? "season" : "single"}`;
  });
  return [...groups.values()].flatMap((group) => group.slice(0, SHOWN_REJECTED_PER_QUALITY));
}

/** What the indexers have, split by what it would take to get it, in the ranking it came in. */
export function summarizeReleases(releases: Release[], profile: QualityProfile | undefined) {
  const profileAllows4k = profile !== undefined && allows4k(profile);
  const approved = releases.filter((release) => release.approved);
  const refused = releases.filter(
    (release) => !release.approved && release.downloadAllowed && !isBlocked(release),
  );
  const approvedIn4k = profileAllows4k ? [] : refused.filter(isRefusedOnlyByProfile);
  const rejected = refused.filter((release) => !approvedIn4k.includes(release));
  return {
    total: releases.length,
    profileAllows4k,
    approvedCount: approved.length,
    approved: approved.slice(0, SHOWN_APPROVED).map(toPartialRelease),
    approvedIn4kCount: approvedIn4k.length,
    approvedIn4k: approvedIn4k.slice(0, SHOWN_APPROVED).map(toPartialRelease),
    rejected: bestOfEachQuality(rejected).map(toPartialRelease),
  };
}

const MIN_FREE_GB_AFTER_GRAB = 200;

async function ensureRoomFor(sizeGb: number): Promise<void> {
  const freeGb = sizeInGb((await ultra.getStats()).free_storage_bytes);
  if (freeGb - sizeGb >= MIN_FREE_GB_AFTER_GRAB) return;
  throw new Error(
    `This release is ${sizeGb} GB and the seedbox has ${freeGb} GB free; ${MIN_FREE_GB_AFTER_GRAB} GB has to stay free.`,
  );
}

/** The release an id stands for, once it is known to be one that can be downloaded and played. */
export async function releaseToGrab(releases: Release[], id: string): Promise<Release> {
  const release = releases.find((each) => releaseId(each) === id);
  if (!release) throw new Error("The indexers no longer list that release; list them again.");
  if (release.quality.quality.name === "BR-DISK") {
    throw new Error("That is a full disc copy, which Plex cannot play. Pick a remux instead.");
  }
  if (!release.downloadAllowed) {
    throw new Error("It is not clear which title that release is of, so it cannot be imported.");
  }
  if (isBlocked(release)) throw new Error("A release profile blocks that release.");
  await ensureRoomFor(sizeInGb(release.size));
  return release;
}

/** What a grab reports of the release it took. */
export function toGrabbed(release: Release) {
  return {
    release: release.title,
    quality: release.quality.quality.name,
    sizeGb: sizeInGb(release.size),
  };
}
