import type {
  RadarrHistoryRecord,
  RadarrMovie,
  RadarrQualityProfile,
  RadarrQualityProfileItem,
  RadarrQueueItem,
  RadarrRelease,
} from "./types.ts";
import { datedRelease } from "#server/time/days.ts";

export const toPartialMovie = (movie: RadarrMovie) => {
  return {
    id: movie.id,
    title: movie.title,
    year: movie.year,
    status: movie.status,
    hasFile: movie.hasFile,
    monitored: movie.monitored,
    sizeOnDisk: movie.sizeOnDisk ?? 0,
    tmdbId: movie.tmdbId,
    imdbId: movie.imdbId,
    quality: movie.movieFile?.quality?.quality?.name || "no file",
    isAvailable: movie.isAvailable,
  };
};

/** One movie in full, with each release dated against today. */
export const toMovieDetails = (movie: RadarrMovie, today: string) => {
  return {
    ...toPartialMovie(movie),
    minimumAvailability: movie.minimumAvailability,
    releases: {
      cinema: datedRelease(movie.inCinemas, today),
      digital: datedRelease(movie.digitalRelease, today),
      physical: datedRelease(movie.physicalRelease, today),
    },
  };
};

export const toMovieLookupResult = (movie: RadarrMovie) => {
  return {
    title: movie.title,
    year: movie.year,
    status: movie.status,
    overview: movie.overview,
    tmdbId: movie.tmdbId,
    imdbId: movie.imdbId,
  };
};

export const toPartialQueueItem = (item: RadarrQueueItem) => {
  return {
    id: item.id,
    movie: toPartialMovie(item.movie),
    status: item.status,
    trackedDownloadStatus: item.trackedDownloadStatus,
    trackedDownloadState: item.trackedDownloadState,
    ...(item.statusMessages?.length ? { statusMessages: item.statusMessages } : {}),
    ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
    ...(item.outputPath ? { outputPath: item.outputPath } : {}),
    ...(item.downloadId ? { downloadId: item.downloadId } : {}),
    timeLeft: item.timeleft,
    quality: item.quality.quality.name,
  };
};

export const toPartialHistoryRecord = (record: RadarrHistoryRecord) => {
  return {
    id: record.id,
    ...(record.movie ? { movie: toPartialMovie(record.movie) } : {}),
    sourceTitle: record.sourceTitle,
    date: record.date,
    eventType: record.eventType,
    quality: record.quality.quality.name,
  };
};

const RESOLUTION_4K = 2160;

export const is4k = (release: RadarrRelease) => {
  return release.quality.quality.resolution >= RESOLUTION_4K;
};

const itemAllows4k = (item: RadarrQualityProfileItem): boolean => {
  if (!item.allowed) return false;
  return (item.quality?.resolution ?? 0) >= RESOLUTION_4K || item.items.some(itemAllows4k);
};

export const allows4k = (profile: RadarrQualityProfile) => profile.items.some(itemAllows4k);

const GB = 1024 ** 3;

export const sizeInGb = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

/** A short stand-in for a release's guid, which is a long URL an agent could miscopy. */
export const releaseId = (release: RadarrRelease) => {
  return Bun.hash(`${release.indexerId}:${release.guid}`).toString(36);
};

const toPartialRelease = (release: RadarrRelease) => {
  return {
    releaseId: releaseId(release),
    title: release.title,
    quality: release.quality.quality.name,
    sizeGb: sizeInGb(release.size),
    protocol: release.protocol,
    ...(release.protocol === "torrent" ? { seeders: release.seeders ?? 0 } : {}),
    indexer: release.indexer,
    ageDays: Math.floor(release.ageHours / 24),
    ...(release.rejections.length ? { rejections: release.rejections } : {}),
  };
};

const SHOWN_APPROVED = 8;
const SHOWN_REJECTED_PER_QUALITY = 3;

/** What Radarr says of a 4K release only because the movie's profile leaves 4K out. */
const PROFILE_REJECTION = /is not wanted in profile|^Existing file meets cutoff/;

const isRefusedOnlyByProfile = (release: RadarrRelease) => {
  return is4k(release) && release.rejections.every((reason) => PROFILE_REJECTION.test(reason));
};

/** Capped per quality, or a long run of remuxes would hide every smaller release. */
const bestOfEachQuality = (releases: RadarrRelease[]) => {
  const byQuality = Map.groupBy(releases, (release) => release.quality.quality.name);
  return [...byQuality.values()].flatMap((group) => group.slice(0, SHOWN_REJECTED_PER_QUALITY));
};

/** What the indexers have, split by what it would take to get it; Radarr ranks them already. */
export const summarizeReleases = (
  releases: RadarrRelease[],
  profile: RadarrQualityProfile | undefined,
) => {
  const profileAllows4k = profile !== undefined && allows4k(profile);
  const approved = releases.filter((release) => release.approved);
  const refused = releases.filter((release) => !release.approved);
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
};
