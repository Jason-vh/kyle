import type { RadarrHistoryRecord, RadarrMovie, RadarrQueueItem } from "./types.ts";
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
