import type {
  RadarrCommand,
  RadarrHistoryRecord,
  RadarrHistoryResponse,
  RadarrMovie,
  RadarrMovieFile,
  RadarrQualityProfile,
  RadarrQueueResponse,
  RadarrRelease,
} from "./types.ts";
import { allows4k } from "./utils.ts";
import { createApiClient, optional } from "#server/http/client.ts";
import { readAllPages } from "#server/http/pagination.ts";
import { requireEnv } from "#server/config.ts";

function config() {
  const [host, apiKey] = requireEnv("RADARR_HOST", "RADARR_API_KEY");
  return {
    baseUrl: `${host}/api/v3`,
    headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
  };
}

const request = createApiClient({ service: "radarr", config });

/** Radarr answers an interactive search only once every indexer has. */
const searchRequest = createApiClient({ service: "radarr", config, timeoutMs: 90_000 });

export async function getMovie(id: number): Promise<RadarrMovie> {
  return request<RadarrMovie>(`/movie/${id}`);
}

export async function getMovies(): Promise<RadarrMovie[]> {
  return request<RadarrMovie[]>("/movie");
}

export async function searchMovies(title: string): Promise<RadarrMovie[]> {
  return request<RadarrMovie[]>(`/movie/lookup?term=${encodeURIComponent(title)}`);
}

export async function lookupMovieByTmdbId(tmdbId: number): Promise<RadarrMovie> {
  return request<RadarrMovie>(`/movie/lookup/tmdb?tmdbId=${tmdbId}`);
}

/**
 * The library entry for a TMDB id, if Radarr already has it. Unlike Sonarr,
 * Radarr's lookup reports no id for a movie it already holds, so membership
 * has to be asked of the library itself.
 */
export async function getLibraryMovieByTmdbId(tmdbId: number): Promise<RadarrMovie | undefined> {
  const [movie] = await request<RadarrMovie[]>(`/movie?tmdbId=${tmdbId}`);
  return movie;
}

export async function getQualityProfiles(): Promise<RadarrQualityProfile[]> {
  return request<RadarrQualityProfile[]>("/qualityprofile");
}

/** The profile for movies wanted in 4K, or the one for every other movie. */
function pickProfile(profiles: RadarrQualityProfile[], in4k: boolean): RadarrQualityProfile {
  const profile = profiles.find((each) => allows4k(each) === in4k);
  if (!profile) {
    throw new Error(`Radarr has no quality profile that ${in4k ? "allows" : "leaves out"} 4K`);
  }
  return profile;
}

/** Lets Radarr take 4K releases of a movie; one that already may is left alone. */
export async function allow4k(movie: RadarrMovie): Promise<void> {
  const profiles = await getQualityProfiles();
  const current = profiles.find((profile) => profile.id === movie.qualityProfileId);
  if (current && allows4k(current)) return;

  const { id } = pickProfile(profiles, true);
  await request<unknown>("/movie/editor", {
    method: "PUT",
    body: JSON.stringify({ movieIds: [movie.id], qualityProfileId: id }),
  });
}

export async function addMovie(input: {
  title: string;
  year: number;
  tmdbId: number;
  in4k: boolean;
}): Promise<RadarrMovie> {
  const { title, year, tmdbId, in4k } = input;
  const [profiles, rootFolders] = await Promise.all([
    getQualityProfiles(),
    request<{ path: string }[]>("/rootfolder"),
  ]);

  const qualityProfile = pickProfile(profiles, in4k);
  const rootFolder = rootFolders[0];
  if (!rootFolder) {
    throw new Error("No root folders configured");
  }

  const movieData = {
    title,
    year,
    tmdbId,
    qualityProfileId: qualityProfile.id,
    rootFolderPath: rootFolder.path,
    path: `${rootFolder.path}/${title} (${year})`,
    monitored: true,
    minimumAvailability: "released",
    searchForMovie: true,
    addOptions: {
      searchForMovie: true,
    },
  };

  return request<RadarrMovie>("/movie", {
    method: "POST",
    body: JSON.stringify(movieData),
  });
}

export async function removeMovie(movieId: number, deleteFiles: boolean = true): Promise<void> {
  await request<void>(`/movie/${movieId}?deleteFiles=${deleteFiles}`, {
    method: "DELETE",
  });
}

export async function getQueue(options?: { movieIds?: number[] }): Promise<RadarrQueueResponse> {
  const params = new URLSearchParams({
    includeMovie: "true",
    pageSize: "1000",
  });
  const response = await readAllPages((page) => {
    params.set("page", String(page));
    return request<RadarrQueueResponse>(`/queue?${params.toString()}`);
  });

  // Radarr's queue endpoint may not support server-side filtering, so filter client-side
  if (options?.movieIds?.length) {
    const idSet = new Set(options.movieIds);
    response.records = response.records.filter((r) => r.movie?.id && idSet.has(r.movie.id));
    response.totalRecords = response.records.length;
  }
  return response;
}

export async function searchMovie(movieId: number): Promise<RadarrCommand> {
  return request<RadarrCommand>("/command", {
    method: "POST",
    body: JSON.stringify({ name: "MoviesSearch", movieIds: [movieId] }),
  });
}

const FINISHED_COMMAND_STATUSES = new Set([
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "orphaned",
]);

/** The command once Radarr has run it, or undefined if it is still running at the deadline. */
export async function waitForCommand(
  id: number,
  timeoutMs = 60_000,
  intervalMs = 1_000,
): Promise<RadarrCommand | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const command = await request<RadarrCommand>(`/command/${id}`);
    if (FINISHED_COMMAND_STATUSES.has(command.status)) return command;
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

/** Drops a download; blocklisting it stops the same release being grabbed again. */
export async function removeQueueItem(id: number, blocklist: boolean): Promise<void> {
  const params = new URLSearchParams({
    removeFromClient: "true",
    blocklist: String(blocklist),
    skipRedownload: "true",
  });
  await request<void>(`/queue/${id}?${params.toString()}`, { method: "DELETE" });
}

/** Asks every indexer what it has for the movie, best first by Radarr's own ranking; grabs nothing. */
export async function getReleases(movieId: number): Promise<RadarrRelease[]> {
  return searchRequest<RadarrRelease[]>(`/release?movieId=${movieId}`);
}

/** Downloads one release whatever Radarr thinks of it. Only works soon after `getReleases` listed it. */
export async function grabRelease(release: RadarrRelease): Promise<void> {
  await searchRequest<unknown>("/release", {
    method: "POST",
    body: JSON.stringify({ guid: release.guid, indexerId: release.indexerId }),
  });
}

export async function getHistory(pageSize: number = 20): Promise<RadarrHistoryResponse> {
  return request<RadarrHistoryResponse>(`/history?includeMovie=true&pageSize=${pageSize}`);
}

/** Everything Radarr has done with one movie. */
export async function getMovieHistory(movieId: number): Promise<RadarrHistoryRecord[]> {
  return request<RadarrHistoryRecord[]>(`/history/movie?movieId=${movieId}`);
}

/** Everything Radarr did with one download: what it grabbed, and what it imported. */
export async function getDownloadHistory(downloadId: string): Promise<RadarrHistoryRecord[]> {
  const params = new URLSearchParams({
    downloadId: downloadId.toUpperCase(),
    includeMovie: "true",
    pageSize: "100",
  });
  const response = await readAllPages((page) => {
    params.set("page", String(page));
    return request<RadarrHistoryResponse>(`/history?${params.toString()}`);
  });
  return response.records;
}

/** The file, or undefined once Radarr no longer has it — upgraded, or deleted. */
export async function getMovieFile(movieFileId: number): Promise<RadarrMovieFile | undefined> {
  return optional(async () => {
    const file = await request<RadarrMovieFile>(`/moviefile/${movieFileId}`);
    if (file?.id !== movieFileId) throw new Error("Invalid movie file response");
    return file;
  });
}
