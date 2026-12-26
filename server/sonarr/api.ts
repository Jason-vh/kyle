import type {
  SonarrCalendarEpisode,
  SonarrCommand,
  SonarrEpisode,
  SonarrEpisodeFile,
  SonarrHistoryItem,
  SonarrHistoryResponse,
  SonarrManualImportItem,
  SonarrQueueResponse,
  SonarrRootFolder,
  SonarrSeries,
} from "./types.ts";
import { pickProfile, profileToAllow4k } from "#server/releases/profiles.ts";
import type { QualityProfile, Release } from "#server/releases/types.ts";
import { createApiClient, optional } from "#server/http/client.ts";
import { readAllPages } from "#server/http/pagination.ts";
import { requireEnv } from "#server/config.ts";

function config() {
  const [host, apiKey] = requireEnv("SONARR_HOST", "SONARR_API_KEY");
  return {
    baseUrl: `${host}/api/v3`,
    headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
  };
}

const request = createApiClient({ service: "sonarr", config });

/** Sonarr answers an interactive search only once every indexer has. */
const searchRequest = createApiClient({ service: "sonarr", config, timeoutMs: 90_000 });

export async function getSeries(seriesId: number): Promise<SonarrSeries> {
  return request<SonarrSeries>(`/series/${seriesId}`);
}

export async function getAllSeries(): Promise<SonarrSeries[]> {
  return request<SonarrSeries[]>("/series");
}

export async function searchSeries(term: string): Promise<SonarrSeries[]> {
  return request<SonarrSeries[]>(`/series/lookup?term=${encodeURIComponent(term)}`);
}

/** What to ask of a series being added, in terms Sonarr applies in one go. */
export interface SeriesAddition {
  /** Seasons to monitor and search for now; every other season is left alone. */
  seasons: number[];
  /** Monitor seasons announced later, so the series is kept up with. */
  follow: boolean;
  in4k: boolean;
}

/**
 * Add a series from Sonarr's own lookup, so its seasons are numbered as Sonarr
 * numbers them. `monitor: "skip"` makes Sonarr take the season flags as given —
 * any other value rewrites them once the series has been refreshed, which
 * happens after this call returns and would undo anything done in between.
 */
export async function addSeries(
  lookup: SonarrSeries,
  { seasons, follow, in4k }: SeriesAddition,
): Promise<SonarrSeries> {
  const [profiles, rootFolders] = await Promise.all([getQualityProfiles(), getRootFolders()]);

  if (rootFolders.length === 0) {
    throw new Error("No root folders found");
  }

  const wanted = new Set(seasons);
  const seriesData = {
    title: lookup.title,
    year: lookup.year,
    tvdbId: lookup.tvdbId,
    qualityProfileId: pickProfile(profiles, in4k).id,
    languageProfileId: 1,
    rootFolderPath: rootFolders[0]!.path,
    monitored: true,
    monitorNewItems: follow ? "all" : "none",
    seasonFolder: true,
    seasons: (lookup.seasons ?? []).map((season) => ({
      seasonNumber: season.seasonNumber,
      monitored: wanted.has(season.seasonNumber),
    })),
    addOptions: {
      monitor: "skip",
      searchForMissingEpisodes: wanted.size > 0,
      searchForCutoffUnmetEpisodes: false,
    },
  };

  return request<SonarrSeries>("/series", {
    method: "POST",
    body: JSON.stringify(seriesData),
  });
}

export async function removeSeries(seriesId: number, deleteFiles: boolean = false): Promise<void> {
  await request<void>(`/series/${seriesId}?deleteFiles=${deleteFiles}`, {
    method: "DELETE",
  });
}

export async function deleteEpisodeFile(episodeFileId: number): Promise<void> {
  await request<void>(`/episodefile/${episodeFileId}`, {
    method: "DELETE",
  });
}

export async function updateSeries(
  seriesId: number,
  seriesData: SonarrSeries,
): Promise<SonarrSeries> {
  return request<SonarrSeries>(`/series/${seriesId}`, {
    method: "PUT",
    body: JSON.stringify(seriesData),
  });
}

export async function getEpisodes(seriesId: number): Promise<SonarrEpisode[]> {
  return request<SonarrEpisode[]>(`/episode?seriesId=${seriesId}`);
}

export async function getQueue(options?: { seriesIds?: number[] }): Promise<SonarrQueueResponse> {
  const params = new URLSearchParams({
    includeEpisode: "true",
    includeSeries: "true",
    pageSize: "1000",
  });
  const response = await readAllPages((page) => {
    params.set("page", String(page));
    return request<SonarrQueueResponse>(`/queue?${params.toString()}`);
  });

  // Sonarr's queue endpoint doesn't support server-side filtering, so filter client-side
  if (options?.seriesIds?.length) {
    const idSet = new Set(options.seriesIds);
    response.records = response.records.filter((r) => r.seriesId && idSet.has(r.seriesId));
    response.totalRecords = response.records.length;
  }
  return response;
}

export async function getQualityProfiles(): Promise<QualityProfile[]> {
  return request<QualityProfile[]>("/qualityprofile");
}

/**
 * Lets Sonarr take 4K releases of a series, all its seasons included, and says
 * whether that is new. Changes the series given too, so saving it later does
 * not undo this.
 */
export async function allow4k(series: SonarrSeries): Promise<boolean> {
  const profile = profileToAllow4k(await getQualityProfiles(), series.qualityProfileId);
  if (!profile) return false;

  series.qualityProfileId = profile.id;
  await updateSeries(series.id, series);
  return true;
}

/** What to list releases of: a season, or one episode of it. */
export interface ReleaseScope {
  seriesId: number;
  seasonNumber: number;
  episodeId?: number;
}

/**
 * Asks every indexer what it has, best first by Sonarr's own ranking; grabs
 * nothing. Indexers answer with other seasons too, which are left out.
 */
export async function getReleases(scope: ReleaseScope): Promise<Release[]> {
  const { seriesId, seasonNumber, episodeId } = scope;
  const query =
    episodeId === undefined
      ? `seriesId=${seriesId}&seasonNumber=${seasonNumber}`
      : `episodeId=${episodeId}`;
  const releases = await searchRequest<Release[]>(`/release?${query}`);
  return releases.filter((release) => release.mappedSeasonNumber === seasonNumber);
}

/** Downloads one release whatever Sonarr thinks of it. Only works soon after `getReleases` listed it. */
export async function grabRelease(release: Release): Promise<void> {
  await searchRequest<unknown>("/release", {
    method: "POST",
    body: JSON.stringify({ guid: release.guid, indexerId: release.indexerId }),
  });
}

async function getRootFolders(): Promise<SonarrRootFolder[]> {
  return request<SonarrRootFolder[]>("/rootfolder");
}

export async function getCalendar(
  start?: string,
  end?: string,
  includeSeries: boolean = true,
): Promise<SonarrCalendarEpisode[]> {
  const params = new URLSearchParams();
  if (start) params.append("start", start);
  if (end) params.append("end", end);
  params.append("includeSeries", includeSeries.toString());

  const endpoint = `/calendar${params.toString() ? `?${params.toString()}` : ""}`;
  return request<SonarrCalendarEpisode[]>(endpoint);
}

export async function monitorEpisodes(
  episodeIds: number[],
  monitored: boolean,
): Promise<SonarrEpisode[]> {
  return request<SonarrEpisode[]>("/episode/monitor", {
    method: "PUT",
    body: JSON.stringify({ episodeIds, monitored }),
  });
}

export async function searchEpisodes(
  seriesId?: number,
  episodeIds?: number[],
  seasonNumber?: number,
): Promise<SonarrCommand> {
  const commandBody: Record<string, unknown> = {};

  if (seriesId && seasonNumber !== undefined) {
    commandBody.name = "SeasonSearch";
    commandBody.seriesId = seriesId;
    commandBody.seasonNumber = seasonNumber;
  } else if (seriesId && !episodeIds) {
    commandBody.name = "SeriesSearch";
    commandBody.seriesId = seriesId;
  } else if (episodeIds && episodeIds.length > 0) {
    commandBody.name = "EpisodeSearch";
    commandBody.episodeIds = episodeIds;
  } else {
    throw new Error("Must provide either seriesId or episodeIds");
  }

  return request<SonarrCommand>("/command", {
    method: "POST",
    body: JSON.stringify(commandBody),
  });
}

export async function getHistory(
  page: number = 1,
  pageSize: number = 20,
  includeSeries: boolean = true,
  includeEpisode: boolean = true,
): Promise<SonarrHistoryResponse> {
  const params = new URLSearchParams({
    page: page.toString(),
    pageSize: pageSize.toString(),
    includeSeries: includeSeries.toString(),
    includeEpisode: includeEpisode.toString(),
  });

  return request<SonarrHistoryResponse>(`/history?${params.toString()}`);
}

export async function getSeriesHistory(
  seriesId: number,
  includeSeries: boolean = true,
  includeEpisode: boolean = true,
): Promise<SonarrHistoryItem[]> {
  const params = new URLSearchParams({
    seriesId: seriesId.toString(),
    includeSeries: includeSeries.toString(),
    includeEpisode: includeEpisode.toString(),
  });

  return request<SonarrHistoryItem[]>(`/history/series?${params.toString()}`);
}

/** Everything Sonarr did with one download: what it grabbed, and what it imported. */
export async function getDownloadHistory(downloadId: string): Promise<SonarrHistoryItem[]> {
  const params = new URLSearchParams({
    downloadId: downloadId.toUpperCase(),
    includeSeries: "true",
    includeEpisode: "true",
    pageSize: "200",
  });
  const response = await readAllPages((page) => {
    params.set("page", String(page));
    return request<SonarrHistoryResponse>(`/history?${params.toString()}`);
  });
  return response.records;
}

/** The file, or undefined once Sonarr no longer has it — upgraded, or deleted. */
export async function getEpisodeFile(
  episodeFileId: number,
): Promise<SonarrEpisodeFile | undefined> {
  return optional(async () => {
    const file = await request<SonarrEpisodeFile>(`/episodefile/${episodeFileId}`);
    if (file?.id !== episodeFileId) throw new Error("Invalid episode file response");
    return file;
  });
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

export async function getManualImport(
  downloadId: string,
  seriesId?: number,
): Promise<SonarrManualImportItem[]> {
  const params = new URLSearchParams({ downloadId });
  if (seriesId !== undefined) params.append("seriesId", seriesId.toString());

  return request<SonarrManualImportItem[]>(`/manualimport?${params.toString()}`);
}

export async function triggerManualImport(
  files: Array<{
    path: string;
    seriesId: number;
    seasonNumber: number;
    episodeIds: number[];
    quality: SonarrManualImportItem["quality"];
    languages: NonNullable<SonarrManualImportItem["languages"]>;
  }>,
): Promise<SonarrCommand> {
  return request<SonarrCommand>("/command", {
    method: "POST",
    body: JSON.stringify({
      name: "ManualImport",
      files,
      importMode: "move",
    }),
  });
}
