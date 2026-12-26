import { Type } from "typebox";
import type { Tool, ToolPresentation } from "#server/agent/tool.ts";
import { jsonResult } from "#server/agent/tool-result.ts";
import { buildTable } from "#server/agent/table.ts";
import { requestMovie, type Requester } from "#server/requests/service.ts";
import { removeLibraryItem } from "#server/library/service.ts";
import { discardStalled } from "#server/requests/retry.ts";
import * as ultra from "#server/ultra/api.ts";
import { localToday } from "#server/time/days.ts";
import { titleWithYear } from "#shared/media.ts";
import * as radarr from "./api.ts";
import {
  toPartialMovie,
  toMovieLookupResult,
  toPartialQueueItem,
  toPartialHistoryRecord,
  toMovieDetails,
  summarizeReleases,
  is4k,
  releaseId,
  sizeInGb,
} from "./utils.ts";

const emptyParams = Type.Object({});

/** A queue payload as it arrives back through JSON, so every field is optional. */
interface QueuedMovie {
  movie?: { title?: string; year?: number };
  status?: string;
  trackedDownloadState?: string;
  timeLeft?: string;
  quality?: string;
}

/** "Inception (2010)" from a result payload, or a bare noun when it has no title. */
function movieName(payload: unknown): string {
  const { title, year } = (payload ?? {}) as { title?: string; year?: number };
  return title ? titleWithYear(title, year) : "movie";
}

function movieQueueTable(payload: unknown) {
  const items = (payload as { downloads?: QueuedMovie[] })?.downloads ?? [];
  return buildTable(
    "Download queue",
    ["Movie", "Status", "Time left", "Quality"],
    items,
    (item) => [
      titleWithYear(item.movie?.title, item.movie?.year),
      item.trackedDownloadState ?? item.status ?? "\u2014",
      item.timeLeft ?? "\u2014",
      item.quality ?? "\u2014",
    ],
  );
}

const getRadarrMovieParams = Type.Object({
  radarrMovieId: Type.Number({
    description: "The ID of the movie to get information about",
  }),
});

const getRadarrMovieTool: Tool<typeof getRadarrMovieParams> = {
  name: "get_radarr_movie",
  description:
    "Get information about a specific movie in Radarr by ID, including when it is out in cinemas, digitally and physically. `isAvailable` is whether it has reached its `minimumAvailability`; until then Radarr's scheduled searches skip it.",
  parameters: getRadarrMovieParams,
  label: "Checking movie details in Radarr",
  summary: "Fetched movie details",
  async execute(params) {
    const movie = await radarr.getMovie(params.radarrMovieId);
    return jsonResult(toMovieDetails(movie, localToday()));
  },
};

const findLibraryMovieParams = Type.Object({
  tmdbId: Type.Number({ description: "The TMDB ID of the movie to look for" }),
});

const findLibraryMovieTool: Tool<typeof findLibraryMovieParams> = {
  name: "find_library_movie",
  description:
    "Check whether a movie is in the Radarr library by its TMDB ID, and if so return the same details as get_radarr_movie. Use this rather than get_all_movies when asking about one movie.",
  parameters: findLibraryMovieParams,
  label: "Looking for movie in Radarr",
  summary: "Checked the library for a movie",
  async execute(params) {
    const movie = await radarr.getLibraryMovieByTmdbId(params.tmdbId);
    if (!movie) return jsonResult({ inLibrary: false });
    return jsonResult({ inLibrary: true, ...toMovieDetails(movie, localToday()) });
  },
};

const getAllMoviesTool: Tool<typeof emptyParams> = {
  name: "get_all_movies",
  description:
    "Get all movies in the Radarr library. For a single movie, find_library_movie is far cheaper.",
  parameters: emptyParams,
  label: "Fetching movies from Radarr",
  summary: "Checked movie library",
  async execute() {
    const movies = await radarr.getMovies();
    return jsonResult(movies.map(toPartialMovie));
  },
};

const searchMoviesParams = Type.Object({
  title: Type.String({ description: "The title of the movie to search for" }),
});

const searchMoviesTool: Tool<typeof searchMoviesParams> = {
  name: "search_movies",
  description:
    "Search for movies in external databases (TMDB). Returns lookup results, not library entries — use get_all_movies to check what's already in the library.",
  parameters: searchMoviesParams,
  label: "Searching for movies in Radarr",
  summary: (args) => `Searched for movie '${args.title}'`,
  async execute(params) {
    const movies = await radarr.searchMovies(params.title);
    return jsonResult(movies.map(toMovieLookupResult));
  },
};

const addMovieParams = Type.Object({
  tmdbId: Type.Number({ description: "The TMDB ID of the movie to add" }),
  in4k: Type.Optional(
    Type.Boolean({
      description: "True only when the user asked for 4K. Movies are 1080p otherwise.",
    }),
  ),
});

/** Bound to the requester at call time, so the registry indexes it separately. */
const addMoviePresentation: ToolPresentation = {
  name: "add_movie",
  label: "Adding movie to Radarr",
  action: true,
  summary: (_args, payload) => {
    if ((payload as { alreadyInLibrary?: boolean })?.alreadyInLibrary) {
      return `${movieName(payload)} was already in Radarr`;
    }
    return `Added ${movieName(payload)} to Radarr`;
  },
};

export function createAddMovieTool(requestedBy?: Requester): Tool<typeof addMovieParams> {
  return {
    ...addMoviePresentation,
    description:
      "Add a movie to Radarr. Requires TMDB ID. The movie will be monitored and downloaded (if available). Adding one already in the library is safe and changes nothing; to get that one in 4K, use download_movie.",
    parameters: addMovieParams,
    async execute(params) {
      const { status, movie } = await requestMovie({
        tmdbId: params.tmdbId,
        in4k: params.in4k,
        requestedBy,
      });
      const name = titleWithYear(movie.title, movie.year);
      return jsonResult({
        title: movie.title,
        year: movie.year,
        id: movie.id,
        titleSlug: movie.titleSlug,
        alreadyInLibrary: status === "existing",
        message:
          status === "existing"
            ? `${name} is already in Radarr.`
            : `Added ${name} to Radarr. If the movie is available, it will start downloading shortly.`,
      });
    },
  };
}

const removeMovieParams = Type.Object({
  movieId: Type.Number({ description: "The Radarr ID of the movie to remove" }),
});

export const removeMovieTool: Tool<typeof removeMovieParams> = {
  name: "remove_movie",
  description: "Remove a movie from Radarr and delete files from disk",
  parameters: removeMovieParams,
  label: "Removing movie from Radarr",
  action: true,
  summary: (_args, payload) => `Removed ${movieName(payload)} from Radarr`,
  async execute(params) {
    const movie = await removeLibraryItem("movie", params.movieId, true, { name: "Kyle" });
    return jsonResult({
      success: true,
      message: `Removed ${movie.title} (${movie.year}) from Radarr and deleted files from disk.`,
      title: movie.title,
      year: movie.year,
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      titleSlug: movie.titleSlug,
      radarrId: params.movieId,
    });
  },
};

const downloadMovieParams = Type.Object({
  movieId: Type.Number({ description: "The Radarr ID of the movie to download" }),
  in4k: Type.Optional(
    Type.Boolean({
      description:
        "True only when the user asked for 4K. Lets Radarr take 4K releases of this movie from now on, then searches; a 4K copy replaces the one held.",
    }),
  ),
});

async function grabSince(movieId: number, since: string) {
  const history = await radarr.getMovieHistory(movieId);
  return history.find(
    (record) => record.eventType === "grabbed" && Date.parse(record.date) >= Date.parse(since),
  );
}

function searchOutcome(status: string | undefined, release: string | undefined): string {
  if (status === undefined) {
    return "Radarr is still searching after a minute; check get_movie_queue again later.";
  }
  if (status !== "completed") return `Radarr's search ended as ${status}.`;
  if (release) {
    return `Radarr grabbed ${release}. It shows in get_movie_queue once Radarr next checks the download client, usually within a minute.`;
  }
  return "Radarr searched and grabbed nothing; get_movie_releases says why.";
}

export const downloadMovieTool: Tool<typeof downloadMovieParams> = {
  name: "download_movie",
  description:
    "Search indexers now for a movie already in Radarr and grab the best release, instead of waiting for Radarr's scheduled search. A stalled download of it is dropped and blocklisted first. A search started here ignores the movie's minimumAvailability, so check get_movie_releases first when the movie is not yet `isAvailable`, and only go ahead when it has an approved release that is not a camrip.",
  parameters: downloadMovieParams,
  label: "Downloading movie from Radarr",
  action: true,
  summary: (_args, payload) => {
    if ((payload as { grabbed?: unknown })?.grabbed) return `Grabbed ${movieName(payload)}`;
    return `Searched for ${movieName(payload)}`;
  },
  async execute(params) {
    const movie = await radarr.getMovie(params.movieId);
    if (params.in4k) await radarr.allow4k(movie);
    const discarded = await discardStalled("movie", params.movieId);
    const search = await radarr.searchMovie(params.movieId);
    const finished = await radarr.waitForCommand(search.id);
    const grab = finished ? await grabSince(params.movieId, search.queued) : undefined;
    return jsonResult({
      title: movie.title,
      year: movie.year,
      radarrId: movie.id,
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      titleSlug: movie.titleSlug,
      discardedStalledDownloads: discarded,
      grabbed: grab ? { release: grab.sourceTitle, quality: grab.quality.quality.name } : null,
      message: searchOutcome(finished?.status, grab?.sourceTitle),
    });
  },
};

const grabReleaseParams = Type.Object({
  movieId: Type.Number({ description: "The Radarr ID of the movie" }),
  releaseId: Type.String({ description: "The `releaseId` get_movie_releases gave" }),
});

const MIN_FREE_GB_AFTER_GRAB = 200;

async function ensureRoomFor(sizeGb: number): Promise<void> {
  const freeGb = sizeInGb((await ultra.getStats()).free_storage_bytes);
  if (freeGb - sizeGb >= MIN_FREE_GB_AFTER_GRAB) return;
  throw new Error(
    `This release is ${sizeGb} GB and the seedbox has ${freeGb} GB free; ${MIN_FREE_GB_AFTER_GRAB} GB has to stay free.`,
  );
}

export const grabMovieReleaseTool: Tool<typeof grabReleaseParams> = {
  name: "grab_movie_release",
  description:
    "Download one particular release from get_movie_releases, even one Radarr rejects for its size or quality, such as a full 4K remux. Use it when the user wants something download_movie would not pick. It replaces the copy held, but only if its quality ranks at least as high. Full disc copies (BR-DISK) cannot be grabbed, since Plex does not play them.",
  parameters: grabReleaseParams,
  label: "Downloading a chosen release from Radarr",
  action: true,
  summary: (_args, payload) => `Grabbed a chosen release of ${movieName(payload)}`,
  async execute(params) {
    const [movie, releases] = await Promise.all([
      radarr.getMovie(params.movieId),
      radarr.getReleases(params.movieId),
    ]);
    const release = releases.find((each) => releaseId(each) === params.releaseId);
    if (!release) {
      throw new Error("The indexers no longer list that release; check get_movie_releases again.");
    }
    const quality = release.quality.quality.name;
    if (quality === "BR-DISK") {
      throw new Error("That is a full disc copy, which Plex cannot play. Pick a remux instead.");
    }
    if (!release.downloadAllowed) {
      throw new Error("Radarr cannot tell that this release is of this movie.");
    }

    const sizeGb = sizeInGb(release.size);
    await ensureRoomFor(sizeGb);
    if (is4k(release)) await radarr.allow4k(movie);
    await radarr.grabRelease(release);

    return jsonResult({
      title: movie.title,
      year: movie.year,
      radarrId: movie.id,
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      titleSlug: movie.titleSlug,
      grabbed: { release: release.title, quality, sizeGb },
      message:
        "Radarr sent it to the download client. It shows in get_movie_queue, usually within a minute.",
    });
  },
};

const getMovieReleasesParams = Type.Object({
  movieId: Type.Number({ description: "The Radarr ID of the movie" }),
});

const getMovieReleasesTool: Tool<typeof getMovieReleasesParams> = {
  name: "get_movie_releases",
  description:
    "Ask the indexers which releases they have right now for a movie in the library, best first by Radarr's own ranking. `approved` are ones Radarr would take now, `approvedIn4k` ones it would take once download_movie is called with `in4k`, and `rejected` the best of each quality it would refuse, with why; grab_movie_release can still get those. This is how to answer whether a good version is available — not web search. It grabs nothing; download_movie grabs the best approved release.",
  parameters: getMovieReleasesParams,
  label: "Searching indexers for releases",
  summary: "Checked available releases",
  async execute(params) {
    const [movie, profiles, releases] = await Promise.all([
      radarr.getMovie(params.movieId),
      radarr.getQualityProfiles(),
      radarr.getReleases(params.movieId),
    ]);
    const profile = profiles.find((each) => each.id === movie.qualityProfileId);
    return jsonResult(summarizeReleases(releases, profile));
  },
};

const getMovieQueueParams = Type.Object({
  movieId: Type.Optional(
    Type.Number({
      description: "Filter queue to a specific movie ID. Omit to see all queued items.",
    }),
  ),
});

const getMovieQueueTool: Tool<typeof getMovieQueueParams> = {
  name: "get_movie_queue",
  description: "Get movies currently downloading or in the queue",
  parameters: getMovieQueueParams,
  label: "Checking movie download queue",
  summary: "Checked download queue (movies)",
  table: movieQueueTable,
  async execute(params) {
    const queue = await radarr.getQueue({
      movieIds: params.movieId ? [params.movieId] : undefined,
    });
    return jsonResult({
      totalRecords: queue.totalRecords,
      downloads: queue.records.map(toPartialQueueItem),
    });
  },
};

const getMovieHistoryParams = Type.Object({
  movieId: Type.Optional(
    Type.Number({
      description: "The Radarr ID of one movie, to get everything Radarr has done with it",
    }),
  ),
  pageSize: Type.Optional(
    Type.Number({
      description: "How many of the latest events to return when no movieId is given",
    }),
  ),
});

const getMovieHistoryTool: Tool<typeof getMovieHistoryParams> = {
  name: "get_movie_history",
  description:
    "Get the history of movies in Radarr. Each item has a type, which indicates what action was taken (grabbed, downloaded, deleted, etc.). Grabbing in this context means to start downloading it. History can be quite noisy, and there may be an unexpected number of items returned.",
  parameters: getMovieHistoryParams,
  label: "Checking Radarr history",
  summary: "Checked movie history",
  async execute(params) {
    if (params.movieId !== undefined) {
      const records = await radarr.getMovieHistory(params.movieId);
      return jsonResult(records.map(toPartialHistoryRecord));
    }
    const history = await radarr.getHistory(params.pageSize);
    return jsonResult(history.records.map(toPartialHistoryRecord));
  },
};

export const radarrTools = [
  getRadarrMovieTool,
  getAllMoviesTool,
  findLibraryMovieTool,
  searchMoviesTool,
  removeMovieTool,
  downloadMovieTool,
  grabMovieReleaseTool,
  getMovieReleasesTool,
  getMovieQueueTool,
  getMovieHistoryTool,
];
