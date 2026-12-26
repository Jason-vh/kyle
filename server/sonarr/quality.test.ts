import { afterEach, beforeEach, expect, test } from "bun:test";
import { releaseId } from "#server/releases/releases.ts";
import type { Release } from "#server/releases/types.ts";
import { requestSeason } from "#server/requests/service.ts";
import { invalidateStats } from "#server/ultra/api.ts";
import { downloadEpisodesTool, grabSeriesReleaseTool } from "./tools.ts";

process.env.SONARR_HOST = "http://sonarr.test";
process.env.SONARR_API_KEY = "k";
process.env.ULTRA_HOST = "http://ultra.test";
process.env.ULTRA_API_TOKEN = "k";

const GB = 1024 ** 3;
const PROFILE_4K = 5;
const PROFILE_1080P = 7;

const item = (resolution: number, allowed: boolean) => ({
  quality: { resolution },
  items: [],
  allowed,
});
const profiles = [
  { id: PROFILE_4K, name: "4k", items: [item(1080, true), item(2160, true)] },
  { id: PROFILE_1080P, name: "1080", items: [item(1080, true), item(2160, false)] },
];

const seasonPack = {
  guid: "https://indexer.test/1",
  indexerId: 14,
  title: "Severance.S02.2160p.UHD.Remux",
  quality: { quality: { name: "Bluray-2160p Remux", resolution: 2160 } },
  size: 300 * GB,
  downloadAllowed: true,
  rejections: ["too big"] as string[],
  fullSeason: true,
  mappedSeasonNumber: 2,
} as Release;
const otherSeason = { ...seasonPack, guid: "https://indexer.test/2", mappedSeasonNumber: 1 };

const realFetch = globalThis.fetch;
beforeEach(invalidateStats);
afterEach(() => {
  globalThis.fetch = realFetch;
  invalidateStats();
});

/** Sonarr holding one series, whose season 2 is not monitored yet. */
function stubSonarr({ freeGb = 1600 } = {}) {
  const state = {
    series: {
      id: 9,
      tvdbId: 371980,
      title: "Severance",
      year: 2022,
      monitored: true,
      qualityProfileId: PROFILE_1080P,
      seasons: [
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: false },
      ],
    },
    /** Each write, with the profile the series was on when it came in. */
    writes: [] as { path: string; body: unknown; profileId: number }[],
  };
  const respond = (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v3", "");
    if (init.method && init.method !== "GET") {
      const body = JSON.parse(String(init.body));
      if (path === "/series/9") state.series = body;
      state.writes.push({ path, body, profileId: state.series.qualityProfileId });
    }
    if (path === "/series/lookup") return [state.series];
    if (path === "/series/9") return state.series;
    if (path === "/qualityprofile") return profiles;
    if (path === "/episode/monitor") return [{ id: 21, seriesId: 9 }];
    if (path === "/episode") return [{ id: 21, seasonNumber: 2, monitored: true }];
    if (path === "/queue") return { totalRecords: 0, records: [] };
    if (path === "/command") return { id: 1, status: "queued" };
    if (path === "/release") return [seasonPack, otherSeason];
    if (path.endsWith("/total-stats")) {
      return { service_stats_info: { free_storage_bytes: freeGb * GB } };
    }
    throw new Error(`unexpected ${path}`);
  };
  globalThis.fetch = (async (url: string, init: RequestInit = {}) =>
    Response.json(respond(url, init))) as unknown as typeof fetch;
  return state;
}

const search = (state: ReturnType<typeof stubSonarr>) => {
  return state.writes.find((write) => write.path === "/command");
};

test.each([
  ["a season", { seriesId: 9, seasonNumber: 2 }],
  ["one episode", { episodeIds: [21] }],
  ["the series", { seriesId: 9 }],
])("download_episodes allows 4K before it searches for %s", async (_scope, params) => {
  const state = stubSonarr();
  await downloadEpisodesTool.execute({ ...params, in4k: true });
  expect(search(state)?.profileId).toBe(PROFILE_4K);
  expect(state.series.qualityProfileId).toBe(PROFILE_4K);

  const plain = stubSonarr();
  await downloadEpisodesTool.execute(params);
  expect(plain.series.qualityProfileId).toBe(PROFILE_1080P);
});

test("a season asked for in 4K of a series already held is monitored and searched for in 4K", async () => {
  const state = stubSonarr();

  await requestSeason({ tvdbId: 371980, seasonNumber: 2, in4k: true });

  expect(search(state)?.profileId).toBe(PROFILE_4K);
  expect(state.series).toMatchObject({
    qualityProfileId: PROFILE_4K,
    seasons: [{ monitored: true }, { monitored: true }],
  });
});

test("grab_series_release grabs what was chosen, once its series may import it", async () => {
  const state = stubSonarr();

  await grabSeriesReleaseTool.execute({
    seriesId: 9,
    seasonNumber: 2,
    releaseId: releaseId(seasonPack),
  });

  expect(state.writes.at(-1)).toEqual({
    path: "/release",
    body: { guid: seasonPack.guid, indexerId: seasonPack.indexerId },
    profileId: PROFILE_4K,
  });
});

test("grab_series_release takes nothing from another season", async () => {
  const state = stubSonarr();
  const params = { seriesId: 9, seasonNumber: 2, releaseId: releaseId(otherSeason) };

  await expect(grabSeriesReleaseTool.execute(params)).rejects.toThrow("no longer list");
  expect(state.writes).toEqual([]);
});

test("grab_series_release changes nothing when the seedbox is short of room", async () => {
  const state = stubSonarr({ freeGb: 450 });
  const params = { seriesId: 9, seasonNumber: 2, releaseId: releaseId(seasonPack) };

  await expect(grabSeriesReleaseTool.execute(params)).rejects.toThrow("450 GB free");
  expect(state.writes).toEqual([]);
});
