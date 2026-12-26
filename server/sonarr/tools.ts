import { Type } from "typebox";
import type { Tool, ToolPresentation } from "#server/agent/tool.ts";
import { bulletList, jsonResult } from "#server/agent/tool-result.ts";
import { buildTable } from "#server/agent/table.ts";
import {
  releaseSeason,
  requestSeason,
  requestSeries,
  type Requester,
} from "#server/requests/service.ts";
import { removeLibraryItem } from "#server/library/service.ts";
import { is4k, releaseToGrab, summarizeReleases, toGrabbed } from "#server/releases/releases.ts";
import { episodeCode, episodeLabel, titleWithYear } from "#shared/media.ts";
import * as sonarr from "./api.ts";
import type { SonarrSeries } from "./types.ts";
import {
  isFollowing,
  toPartialSeries,
  toSeriesLookupResult,
  toPartialEpisode,
  toPartialQueueItem,
  toPartialCalendarEpisode,
  toPartialHistoryItem,
  toPartialManualImportItem,
} from "./utils.ts";

const emptyParams = Type.Object({});

/** Queue and calendar payloads as they arrive back through JSON, so every field is optional. */
interface QueuedEpisode {
  series?: { title?: string };
  episode?: { seasonNumber?: number; episodeNumber?: number; title?: string };
  status?: string;
  trackedDownloadState?: string;
  quality?: string;
}

interface CalendarEpisode {
  series?: { title?: string };
  seasonNumber?: number;
  episodeNumber?: number;
  title?: string;
  airDate?: string;
  hasFile?: boolean;
}

/** "Severance (2022)" from a result payload, or a bare noun when it has no title. */
function seriesName(payload: unknown, fallback = "series"): string {
  const { title, year, seriesTitle } = (payload ?? {}) as {
    title?: string;
    year?: number;
    seriesTitle?: string;
  };
  const name = title ?? seriesTitle;
  return name ? titleWithYear(name, year) : fallback;
}

function seriesQueueTable(payload: unknown) {
  const items = (payload as { items?: QueuedEpisode[] })?.items ?? [];
  return buildTable("Download queue", ["Series", "Episode", "Status", "Quality"], items, (item) => [
    item.series?.title ?? "\u2014",
    episodeLabel(item.episode?.seasonNumber, item.episode?.episodeNumber, item.episode?.title),
    item.trackedDownloadState ?? item.status ?? "\u2014",
    item.quality ?? "\u2014",
  ]);
}

function calendarTable(payload: unknown) {
  const episodes = Array.isArray(payload) ? (payload as CalendarEpisode[]) : [];
  return buildTable(
    "Upcoming episodes",
    ["Series", "Episode", "Airs", "Have it"],
    episodes,
    (episode) => [
      episode.series?.title ?? "\u2014",
      episodeLabel(episode.seasonNumber, episode.episodeNumber, episode.title),
      episode.airDate ?? "\u2014",
      episode.hasFile ? "Yes" : "No",
    ],
  );
}

const getAllSeriesTool: Tool<typeof emptyParams> = {
  name: "get_all_series",
  description: "Get all TV series currently in the Sonarr library",
  parameters: emptyParams,
  label: "Fetching series from Sonarr",
  summary: "Checked TV library",
  async execute() {
    const series = await sonarr.getAllSeries();
    return jsonResult(series.map(toPartialSeries));
  },
};

const getSeriesByIdParams = Type.Object({
  seriesId: Type.Number({
    description: "The ID of the series to get information about",
  }),
});

const getSeriesByIdTool: Tool<typeof getSeriesByIdParams> = {
  name: "get_series_by_id",
  description: "Get information about a specific TV series in Sonarr by ID",
  parameters: getSeriesByIdParams,
  label: "Checking series details in Sonarr",
  summary: "Fetched series details",
  async execute(params) {
    const series = await sonarr.getSeries(params.seriesId);
    return jsonResult(toPartialSeries(series));
  },
};

const searchSeriesParams = Type.Object({
  title: Type.String({
    description: "The title of the TV series to search for",
  }),
});

const searchSeriesTool: Tool<typeof searchSeriesParams> = {
  name: "search_series",
  description:
    "Search for TV series in external databases (TVDB). Returns lookup results, not library entries — use get_all_series to check what's already in the library.",
  parameters: searchSeriesParams,
  label: "Searching for series in Sonarr",
  summary: (args) => `Searched for series '${args.title}'`,
  async execute(params) {
    const series = await sonarr.searchSeries(params.title);
    return jsonResult(series.map(toSeriesLookupResult));
  },
};

const addSeriesParams = Type.Object({
  tvdbId: Type.Number({ description: "The TVDB ID of the series to add" }),
  seasons: Type.Optional(
    Type.Array(Type.Number(), {
      description:
        "Season numbers to download now (0 is specials). Omit for every regular season; [] for none, to only follow it.",
    }),
  ),
  follow: Type.Optional(
    Type.Boolean({
      description:
        "Keep up with the series: grab seasons announced later. Omit to follow a series still airing and not an ended one.",
    }),
  ),
  in4k: Type.Optional(
    Type.Boolean({
      description:
        "True only when the user asked for 4K. Applies to the whole series, which is 1080p otherwise.",
    }),
  ),
});

/** Bound to the requester at call time, so the registry indexes it separately. */
const addSeriesPresentation: ToolPresentation = {
  name: "add_series",
  label: "Adding series to Sonarr",
  action: true,
  summary: (_args, payload) => {
    const { series, alreadyInLibrary } = (payload ?? {}) as {
      series?: unknown;
      alreadyInLibrary?: boolean;
    };
    if (alreadyInLibrary) return `${seriesName(series)} was already in Sonarr`;
    return `Added ${seriesName(series)} to Sonarr`;
  },
  details: (args, payload) => {
    const { following } = (payload ?? {}) as { following?: boolean };
    const followLine = following ? "Following it for new seasons" : "Not following new seasons";
    return `${describeRequestedSeasons(args.seasons as number[] | undefined)}\n${followLine}`;
  },
};

function describeRequestedSeasons(seasons: number[] | undefined): string {
  if (seasons === undefined) return "Downloading every regular season";
  if (seasons.length === 0) return "Downloading no seasons yet";
  const label = seasons.length === 1 ? "season" : "seasons";
  return `Downloading ${label} ${seasons.join(", ")}`;
}

export function createAddSeriesTool(requestedBy?: Requester): Tool<typeof addSeriesParams> {
  return {
    ...addSeriesPresentation,
    description:
      "Add a TV series to Sonarr and record who asked for it: which seasons to download now, and whether to follow it for new seasons. For a series Sonarr already holds, the seasons given are searched for and following is set as given; nothing else changes. To ask for one season, prefer request_season; to get a series already held in 4K, use download_episodes.",
    parameters: addSeriesParams,
    async execute(params) {
      const { status, series } = await requestSeries({
        tvdbId: params.tvdbId,
        seasons: params.seasons,
        follow: params.follow,
        in4k: params.in4k,
        requestedBy,
      });
      const name = titleWithYear(series.title, series.year);
      return jsonResult({
        series: toPartialSeries(series),
        following: isFollowing(series),
        alreadyInLibrary: status === "existing",
        message:
          status === "existing"
            ? `${name} is already in Sonarr as asked; nothing changed.`
            : `Requested ${name}.`,
      });
    },
  };
}

const requestSeasonParams = Type.Object({
  tvdbId: Type.Optional(Type.Number({ description: "The TVDB ID of the series" })),
  tmdbId: Type.Optional(Type.Number({ description: "The TMDB ID of the series" })),
  seasonNumber: Type.Number({
    description: "The season wanted (0 for specials)",
  }),
  in4k: Type.Optional(
    Type.Boolean({
      description:
        "True only when the user asked for 4K. Lets Sonarr take 4K for every season of the series from now on, but searches only for this one.",
    }),
  ),
});

/** Bound to the requester at call time, so the registry indexes it separately. */
const requestSeasonPresentation: ToolPresentation = {
  name: "request_season",
  label: "Requesting a season in Sonarr",
  action: true,
  summary: (args, payload) =>
    `Requested ${seriesName(payload)} season ${(args as { seasonNumber?: number }).seasonNumber}`,
  details: (_args, payload) => {
    if (!(payload as { alreadyMonitored?: boolean })?.alreadyMonitored) return undefined;
    return "It was already monitored, so this searches for it again";
  },
};

export function createRequestSeasonTool(requestedBy?: Requester): Tool<typeof requestSeasonParams> {
  return {
    ...requestSeasonPresentation,
    description:
      "Request one season of a TV series and record who asked for it. Adds the series to Sonarr unmonitored if it is not there, monitors that season alone, and searches for it. This is how to ask for more of a series already in the library — add_series does nothing for one Sonarr already holds.",
    parameters: requestSeasonParams,
    async execute(params) {
      const { status, series, seasonNumber } = await requestSeason({
        tvdbId: params.tvdbId,
        tmdbId: params.tmdbId,
        seasonNumber: params.seasonNumber,
        in4k: params.in4k,
        requestedBy,
      });
      const name = titleWithYear(series.title, series.year);
      const already = status === "existing" ? " It was already monitored, so this is a retry." : "";
      return jsonResult({
        series: toPartialSeries(series),
        seriesId: series.id,
        seasonNumber,
        title: series.title,
        year: series.year,
        tvdbId: series.tvdbId,
        tmdbId: series.tmdbId,
        alreadyMonitored: status === "existing",
        message: `Requested season ${seasonNumber} of ${name}.${already}`,
      });
    },
  };
}

const removeSeriesParams = Type.Object({
  seriesId: Type.Number({
    description: "The ID of the series to remove",
  }),
});

export const removeSeriesTool: Tool<typeof removeSeriesParams> = {
  name: "remove_series",
  description: "Remove a TV series from Sonarr and delete the files from disk",
  parameters: removeSeriesParams,
  label: "Removing series from Sonarr",
  action: true,
  summary: (_args, payload) => `Removed ${seriesName(payload)} from Sonarr`,
  async execute(params) {
    const series = await removeLibraryItem("series", params.seriesId, true, { name: "Kyle" });
    return jsonResult({
      success: true,
      message: `Removed ${series.title} (${series.year}) from Sonarr and deleted files from disk.`,
      title: series.title,
      year: series.year,
      tvdbId: series.tvdbId,
      tmdbId: series.tmdbId,
      imdbId: series.imdbId,
      titleSlug: series.titleSlug,
      sonarrId: params.seriesId,
    });
  },
};

const removeSeasonParams = Type.Object({
  seriesId: Type.Number({ description: "The ID of the series" }),
  seasonNumber: Type.Number({
    description: "The season number to remove (e.g., 1 for Season 1, 0 for Specials)",
  }),
});

export const removeSeasonTool: Tool<typeof removeSeasonParams> = {
  name: "remove_season",
  description:
    "Remove a specific season from a TV series in Sonarr and delete all episode files from disk",
  parameters: removeSeasonParams,
  label: "Removing season from Sonarr",
  action: true,
  summary: (args, payload) => {
    const season = args.seasonNumber !== undefined ? ` season ${args.seasonNumber}` : "";
    return `Removed ${seriesName(payload)}${season} from Sonarr`;
  },
  details: (_args, payload) => {
    const { filesDeleted } = (payload ?? {}) as { filesDeleted?: number };
    if (filesDeleted === undefined) return undefined;
    return `Deleted ${filesDeleted} file${filesDeleted === 1 ? "" : "s"} from disk`;
  },
  async execute(params) {
    const { series, filesDeleted } = await releaseSeason(params.seriesId, params.seasonNumber);

    return jsonResult({
      success: true,
      message: `Released season ${params.seasonNumber} of ${series.title} and deleted ${filesDeleted} files.`,
      filesDeleted,
      title: series.title,
      tvdbId: series.tvdbId,
      tmdbId: series.tmdbId,
      titleSlug: series.titleSlug,
      sonarrId: params.seriesId,
      seasonNumber: params.seasonNumber,
    });
  },
};

const getEpisodesParams = Type.Object({
  seriesId: Type.Number({
    description: "The ID of the series to get episodes for",
  }),
  hasFile: Type.Optional(
    Type.Boolean({
      description:
        "Filter by file status: true = only episodes with files downloaded, false = only episodes without files. Omit to return all episodes.",
    }),
  ),
});

const getEpisodesTool: Tool<typeof getEpisodesParams> = {
  name: "get_episodes",
  description: "Get episodes for a specific TV series",
  parameters: getEpisodesParams,
  label: "Fetching episodes from Sonarr",
  summary: "Fetched episode list",
  async execute(params) {
    const episodes = await sonarr.getEpisodes(params.seriesId);
    const mapped = episodes.map(toPartialEpisode);
    const results =
      params.hasFile !== undefined ? mapped.filter((ep) => ep.hasFile === params.hasFile) : mapped;
    return jsonResult(results);
  },
};

const getSeriesQueueParams = Type.Object({
  seriesId: Type.Optional(
    Type.Number({
      description: "Filter queue to a specific series ID. Omit to see all queued items.",
    }),
  ),
});

const getSeriesQueueTool: Tool<typeof getSeriesQueueParams> = {
  name: "get_series_queue",
  description: "Get TV series episodes currently downloading or in the queue",
  parameters: getSeriesQueueParams,
  label: "Checking Sonarr download queue",
  summary: "Checked download queue (TV)",
  table: seriesQueueTable,
  async execute(params) {
    const queueResponse = await sonarr.getQueue({
      seriesIds: params.seriesId ? [params.seriesId] : undefined,
    });
    const queueItems = queueResponse.records.map(toPartialQueueItem);

    if (queueItems.length === 0) {
      return jsonResult({ message: "No downloads in progress" });
    }

    return jsonResult({
      totalRecords: queueResponse.totalRecords,
      items: queueItems,
    });
  },
};

const getCalendarParams = Type.Object({
  start: Type.Optional(
    Type.String({
      description: "Start date in ISO format (default: today)",
    }),
  ),
  end: Type.Optional(
    Type.String({
      description: "End date in ISO format (default: 7 days from start)",
    }),
  ),
  includeSeries: Type.Optional(
    Type.Boolean({
      description: "Include series information with each episode",
      default: true,
    }),
  ),
});

const getCalendarTool: Tool<typeof getCalendarParams> = {
  name: "get_calendar",
  description: "Get upcoming episodes from the calendar for a date range",
  parameters: getCalendarParams,
  label: "Checking Sonarr calendar",
  summary: "Checked upcoming episodes",
  table: calendarTable,
  async execute(params) {
    const includeSeries = params.includeSeries ?? true;
    const episodes = await sonarr.getCalendar(params.start, params.end, includeSeries);
    return jsonResult(episodes.map(toPartialCalendarEpisode));
  },
};

const searchEpisodesParams = Type.Object({
  seriesId: Type.Optional(
    Type.Number({
      description: "The ID of the series to search for missing episodes",
    }),
  ),
  seasonNumber: Type.Optional(
    Type.Number({
      description:
        "The season number to search (requires seriesId). Auto-monitors unmonitored episodes before searching.",
    }),
  ),
  episodeIds: Type.Optional(
    Type.Array(Type.Number(), {
      description: "Array of specific episode IDs to search for",
    }),
  ),
  in4k: Type.Optional(
    Type.Boolean({
      description:
        "True only when the user asked for 4K. Lets Sonarr take 4K for the whole series from now on, then searches as asked; 4K copies replace the ones held.",
    }),
  ),
});

async function allow4kFor(series: SonarrSeries): Promise<string[]> {
  return (await sonarr.allow4k(series)) ? [`Allowed 4K for ${series.title}`] : [];
}

export const downloadEpisodesTool: Tool<typeof searchEpisodesParams> = {
  name: "download_episodes",
  description:
    "Search indexers and download missing episodes for a series, a specific season, or specific episodes, or get ones already held in 4K. When seasonNumber is provided with seriesId, automatically monitors unmonitored episodes before searching.",
  parameters: searchEpisodesParams,
  label: "Downloading episodes from Sonarr",
  action: true,
  summary: (args, payload) => {
    const series = seriesName(payload, "missing episodes");
    return args.seasonNumber !== undefined
      ? `Started downloading ${series} season ${args.seasonNumber}`
      : `Started downloading ${series}`;
  },
  details: (_args, payload) => {
    const { monitoringActions } = (payload ?? {}) as { monitoringActions?: string[] };
    return monitoringActions?.join("\n");
  },
  async execute(params) {
    const monitoringActions: string[] = [];

    // Season-specific search with auto-monitoring
    if (params.seriesId && params.seasonNumber !== undefined) {
      const [series, episodes] = await Promise.all([
        sonarr.getSeries(params.seriesId),
        sonarr.getEpisodes(params.seriesId),
      ]);

      const seasonEpisodes = episodes.filter((ep) => ep.seasonNumber === params.seasonNumber);

      if (seasonEpisodes.length === 0) {
        return jsonResult({
          error: `Season ${params.seasonNumber} has no episodes in series ${series.title}`,
        });
      }

      if (params.in4k) monitoringActions.push(...(await allow4kFor(series)));

      // Auto-monitor the season on the series if needed
      const season = series.seasons.find((s) => s.seasonNumber === params.seasonNumber);
      if (season && !season.monitored) {
        season.monitored = true;
        await sonarr.updateSeries(params.seriesId, series);
        monitoringActions.push(`Monitored season ${params.seasonNumber} on ${series.title}`);
      }

      // Auto-monitor individual episodes if needed
      const unmonitoredIds = seasonEpisodes.filter((ep) => !ep.monitored).map((ep) => ep.id);
      if (unmonitoredIds.length > 0) {
        await sonarr.monitorEpisodes(unmonitoredIds, true);
        monitoringActions.push(
          `Monitored ${unmonitoredIds.length} episode${unmonitoredIds.length === 1 ? "" : "s"}`,
        );
      }

      const command = await sonarr.searchEpisodes(params.seriesId, undefined, params.seasonNumber);
      return jsonResult({
        commandId: command.id,
        status: command.status,
        message: `Searching for ${series.title} season ${params.seasonNumber}.`,
        seriesId: series.id,
        seriesTitle: series.title,
        tvdbId: series.tvdbId,
        ...(monitoringActions.length > 0 ? { monitoringActions } : {}),
      });
    }

    // Episode-specific search with auto-monitoring
    if (params.episodeIds && params.episodeIds.length > 0) {
      const monitoredEpisodes = await sonarr.monitorEpisodes(params.episodeIds, true);
      const seriesId = monitoredEpisodes[0]?.seriesId;
      const series = seriesId ? await sonarr.getSeries(seriesId) : undefined;
      if (params.in4k && series) monitoringActions.push(...(await allow4kFor(series)));
      const command = await sonarr.searchEpisodes(undefined, params.episodeIds);
      return jsonResult({
        commandId: command.id,
        status: command.status,
        message: `Searching for ${params.episodeIds.length} episode${params.episodeIds.length === 1 ? "" : "s"}${series ? ` of ${series.title}` : ""}.`,
        ...(series
          ? { seriesId: series.id, seriesTitle: series.title, tvdbId: series.tvdbId }
          : {}),
        ...(monitoringActions.length > 0 ? { monitoringActions } : {}),
      });
    }

    // Series-wide search (no auto-monitoring)
    if (params.seriesId) {
      const series = await sonarr.getSeries(params.seriesId);
      if (params.in4k) monitoringActions.push(...(await allow4kFor(series)));
      const command = await sonarr.searchEpisodes(params.seriesId);
      return jsonResult({
        commandId: command.id,
        status: command.status,
        message: params.in4k
          ? `Searching for every monitored episode of ${series.title} in 4K.`
          : `Searching for every missing episode of ${series.title}.`,
        seriesId: series.id,
        seriesTitle: series.title,
        tvdbId: series.tvdbId,
        ...(monitoringActions.length > 0 ? { monitoringActions } : {}),
      });
    }

    throw new Error("Must provide either seriesId or episodeIds");
  },
};

const getSeriesHistoryParams = Type.Object({
  seriesId: Type.Optional(
    Type.Number({
      description:
        "Filter history to a specific series ID. Uses a dedicated endpoint that returns all history for the series (no pagination needed). Omit for global history.",
    }),
  ),
  page: Type.Optional(
    Type.Number({
      description: "Page number for pagination (global history only, ignored when seriesId is set)",
      default: 1,
    }),
  ),
  pageSize: Type.Optional(
    Type.Number({
      description: "Number of items per page (global history only, ignored when seriesId is set)",
      default: 20,
    }),
  ),
});

const getSeriesHistoryTool: Tool<typeof getSeriesHistoryParams> = {
  name: "get_series_history",
  description:
    "Get download and import history from Sonarr. When investigating a specific series, pass seriesId to get all history for that series.",
  parameters: getSeriesHistoryParams,
  label: "Checking Sonarr history",
  summary: "Checked series history",
  async execute(params) {
    // Series-specific history uses a dedicated endpoint
    if (params.seriesId) {
      const items = await sonarr.getSeriesHistory(params.seriesId);
      return jsonResult({
        totalRecords: items.length,
        items: items.map(toPartialHistoryItem),
      });
    }

    // Global history with pagination
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;

    const historyResponse = await sonarr.getHistory(page, pageSize);

    return jsonResult({
      totalRecords: historyResponse.totalRecords,
      page: historyResponse.page,
      pageSize: historyResponse.pageSize,
      items: historyResponse.records.map(toPartialHistoryItem),
    });
  },
};

const manualImportParams = Type.Object({
  downloadId: Type.String({
    description:
      "The download client ID (from the queue item's downloadId field). Used to find files eligible for import.",
  }),
  seriesId: Type.Optional(
    Type.Number({
      description: "The series ID to scope the import to",
    }),
  ),
  importAll: Type.Optional(
    Type.Boolean({
      description:
        "If true, immediately import all eligible files (those without rejections and with matched episodes). If false or omitted, just list what's available for import.",
      default: false,
    }),
  ),
});

const manualImportTool: Tool<typeof manualImportParams> = {
  name: "manual_import",
  description:
    "Inspect and force-import downloaded files that are stuck in the queue (downloaded but not imported). First call without importAll to see what files are available and any rejections, then call with importAll=true to import them.",
  parameters: manualImportParams,
  label: "Checking manual import candidates",
  // The tool both lists and imports; only the import half is an action.
  action: (args) => args.importAll === true,
  summary: (args, payload) => {
    if (!args.importAll) return "Checked import candidates";
    const files = ((payload ?? {}) as { importedFiles?: { seriesTitle?: string }[] }).importedFiles;
    if (!files?.length) return "Imported files into Sonarr";
    const series = files[0]!.seriesTitle;
    const count = `${files.length} file${files.length === 1 ? "" : "s"}`;
    return series ? `Imported ${count} for ${series}` : `Imported ${count} into Sonarr`;
  },
  details: (args, payload) => {
    if (!args.importAll) return undefined;
    const { importedFiles, skippedFiles } = (payload ?? {}) as {
      importedFiles?: { name?: string; episodes?: string[] }[];
      skippedFiles?: number;
    };
    const lines: string[] = [];
    if (skippedFiles) lines.push(`Skipped ${skippedFiles} file${skippedFiles === 1 ? "" : "s"}`);
    if (importedFiles?.length) {
      lines.push(
        bulletList(importedFiles.map((file) => file.episodes?.join(", ") || file.name || "file")),
      );
    }
    return lines.join("\n") || undefined;
  },
  async execute(params) {
    const items = await sonarr.getManualImport(params.downloadId, params.seriesId);

    if (items.length === 0) {
      return jsonResult({
        message: "No files found for manual import with this download ID",
      });
    }

    // List-only mode
    if (!params.importAll) {
      return jsonResult({
        totalFiles: items.length,
        files: items.map(toPartialManualImportItem),
      });
    }

    // Import mode — filter to files that have matched episodes and no rejections
    const importable = items.filter(
      (item) =>
        item.series &&
        item.episodes &&
        item.episodes.length > 0 &&
        item.rejections.length === 0 &&
        item.seasonNumber !== undefined,
    );

    if (importable.length === 0) {
      return jsonResult({
        message:
          "No files eligible for automatic import (missing episode match or have rejections)",
        totalFiles: items.length,
        files: items.map(toPartialManualImportItem),
      });
    }

    const command = await sonarr.triggerManualImport(
      importable.map((item) => ({
        path: item.path,
        seriesId: item.series!.id,
        seasonNumber: item.seasonNumber!,
        episodeIds: item.episodes!.map((ep) => ep.id),
        quality: item.quality,
        languages: item.languages ?? [],
      })),
    );

    return jsonResult({
      commandId: command.id,
      status: command.status,
      message: `Manual import queued for ${importable.length} file${importable.length === 1 ? "" : "s"}`,
      importedFiles: importable.map((item) => ({
        name: item.name,
        seriesTitle: item.series!.title,
        seasonNumber: item.seasonNumber,
        episodes: item.episodes!.map((ep) => episodeCode(ep.seasonNumber, ep.episodeNumber)),
      })),
      ...(items.length > importable.length
        ? {
            skippedFiles: items.length - importable.length,
            skipped: items
              .filter((item) => !importable.includes(item))
              .map(toPartialManualImportItem),
          }
        : {}),
    });
  },
};

const releaseScopeParams = {
  seriesId: Type.Number({ description: "The Sonarr ID of the series" }),
  seasonNumber: Type.Number({ description: "The season to look for" }),
  episodeId: Type.Optional(
    Type.Number({
      description: "The Sonarr ID of one episode of that season. Omit for the season as a whole.",
    }),
  ),
};

const getSeriesReleasesParams = Type.Object(releaseScopeParams);

const getSeriesReleasesTool: Tool<typeof getSeriesReleasesParams> = {
  name: "get_series_releases",
  description:
    "Ask the indexers which releases they have right now for a season or one episode of a series in the library, best first by Sonarr's own ranking. `approved` are ones Sonarr would take now, `approvedIn4k` ones it would take once download_episodes is called with `in4k`, and `rejected` the best of each quality it would refuse, with why; grab_series_release can still get those. `fullSeason` marks a whole season in one download. This is how to answer whether a good version is available — not web search. It grabs nothing, and can take half a minute.",
  parameters: getSeriesReleasesParams,
  label: "Searching indexers for releases",
  summary: "Checked available releases (TV)",
  async execute(params) {
    const [series, profiles, releases] = await Promise.all([
      sonarr.getSeries(params.seriesId),
      sonarr.getQualityProfiles(),
      sonarr.getReleases(params),
    ]);
    const profile = profiles.find((each) => each.id === series.qualityProfileId);
    return jsonResult(summarizeReleases(releases, profile));
  },
};

const grabSeriesReleaseParams = Type.Object({
  ...releaseScopeParams,
  releaseId: Type.String({
    description:
      "The `releaseId` get_series_releases gave, for this same season and, if one was given, episode",
  }),
});

export const grabSeriesReleaseTool: Tool<typeof grabSeriesReleaseParams> = {
  name: "grab_series_release",
  description:
    "Download one particular release from get_series_releases, even one Sonarr rejects for its size or quality, such as a full 4K remux. Use it when the user wants something download_episodes would not pick. It replaces the copies held, but only where its quality ranks at least as high. A release rejected for ignored terms, such as Dolby Vision, was ruled out on purpose: take one only if the user asked for exactly that.",
  parameters: grabSeriesReleaseParams,
  label: "Downloading a chosen release from Sonarr",
  action: true,
  summary: (args, payload) =>
    `Grabbed a chosen release of ${seriesName(payload)} season ${args.seasonNumber}`,
  async execute(params) {
    const [series, releases] = await Promise.all([
      sonarr.getSeries(params.seriesId),
      sonarr.getReleases(params),
    ]);
    const release = await releaseToGrab(releases, params.releaseId);
    if (is4k(release)) await sonarr.allow4k(series);
    await sonarr.grabRelease(release);

    return jsonResult({
      seriesId: series.id,
      seriesTitle: series.title,
      tvdbId: series.tvdbId,
      grabbed: toGrabbed(release),
      message:
        "Sonarr sent it to the download client. It shows in get_series_queue, usually within a minute.",
    });
  },
};

export const sonarrTools = [
  getAllSeriesTool,
  getSeriesByIdTool,
  searchSeriesTool,
  removeSeriesTool,
  removeSeasonTool,
  getEpisodesTool,
  getSeriesQueueTool,
  getCalendarTool,
  downloadEpisodesTool,
  getSeriesReleasesTool,
  grabSeriesReleaseTool,
  getSeriesHistoryTool,
  manualImportTool,
];
