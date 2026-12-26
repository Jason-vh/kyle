import { afterEach, beforeEach, expect, test } from "bun:test";
import { invalidateStats } from "#server/ultra/api.ts";
import { createAddMovieTool, downloadMovieTool, grabMovieReleaseTool } from "./tools.ts";
import { releaseId } from "#server/releases/releases.ts";
import type { Release } from "#server/releases/types.ts";

process.env.RADARR_HOST = "http://radarr.test";
process.env.RADARR_API_KEY = "k";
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
  { id: PROFILE_1080P, name: "1080p", items: [item(1080, true), item(2160, false)] },
];

const remux = {
  guid: "https://indexer.test/1",
  indexerId: 14,
  title: "The.Odyssey.2026.2160p.UHD.Remux",
  quality: { quality: { name: "Remux-2160p", resolution: 2160 } },
  size: 90 * GB,
  downloadAllowed: true,
  rejections: ["too big"] as string[],
} as Release;
const disc = {
  ...remux,
  guid: "https://indexer.test/2",
  quality: { quality: { name: "BR-DISK", resolution: 1080 } },
} as Release;

const realFetch = globalThis.fetch;
beforeEach(invalidateStats);
afterEach(() => {
  globalThis.fetch = realFetch;
  invalidateStats();
});

function stubServices({ profileId = PROFILE_1080P, freeGb = 1600 } = {}) {
  const writes: { path: string; body: unknown }[] = [];
  const movie = { id: 1464, title: "The Odyssey", year: 2026, qualityProfileId: profileId };
  const handlers: Record<string, unknown> = {
    "/history/movie": [],
    "/movie?tmdbId=": [],
    "/movie/lookup/tmdb": movie,
    "/movie/1464": movie,
    "/movie": movie,
    "/qualityprofile": profiles,
    "/rootfolder": [{ path: "/movies" }],
    "/queue": { totalRecords: 0, records: [] },
    "/command": { id: 7, status: "completed", queued: "2026-12-26T17:00:00Z" },
    "/release": [remux, disc],
    "/total-stats": { service_stats_info: { free_storage_bytes: freeGb * GB } },
  };
  globalThis.fetch = ((url: string, init: RequestInit = {}) => {
    if (init.method && init.method !== "GET") {
      const path = new URL(url).pathname.replace("/api/v3", "");
      writes.push({ path, body: JSON.parse(String(init.body)) });
    }
    const match = Object.entries(handlers).find(([fragment]) => url.includes(fragment));
    return Promise.resolve(
      match ? Response.json(match[1]) : new Response("unexpected", { status: 500 }),
    );
  }) as unknown as typeof fetch;
  return writes;
}

const switchTo4k = {
  path: "/movie/editor",
  body: { movieIds: [1464], qualityProfileId: PROFILE_4K },
};

test("a movie is added in 1080p unless 4K is asked for", async () => {
  const writes = stubServices();

  await createAddMovieTool().execute({ tmdbId: 1368337 });
  await createAddMovieTool().execute({ tmdbId: 1368337, in4k: true });

  expect(writes).toEqual([
    { path: "/movie", body: expect.objectContaining({ qualityProfileId: PROFILE_1080P }) },
    { path: "/movie", body: expect.objectContaining({ qualityProfileId: PROFILE_4K }) },
  ]);
});

test("download_movie in 4K switches the profile before it searches", async () => {
  const writes = stubServices();

  await downloadMovieTool.execute({ movieId: 1464, in4k: true });

  expect(writes[0]).toEqual(switchTo4k);
  expect(writes[1]?.path).toBe("/command");
});

test("download_movie leaves the profile alone when 4K was not asked for, or is allowed", async () => {
  const plain = stubServices();
  await downloadMovieTool.execute({ movieId: 1464 });
  expect(plain.map((write) => write.path)).toEqual(["/command"]);

  const allowed = stubServices({ profileId: PROFILE_4K });
  await downloadMovieTool.execute({ movieId: 1464, in4k: true });
  expect(allowed.map((write) => write.path)).toEqual(["/command"]);
});

test("grab_movie_release grabs a 4K release Radarr would refuse, once its profile can import it", async () => {
  const writes = stubServices();

  await grabMovieReleaseTool.execute({ movieId: 1464, releaseId: releaseId(remux) });

  expect(writes).toEqual([
    switchTo4k,
    { path: "/release", body: { guid: remux.guid, indexerId: remux.indexerId } },
  ]);
});

test("grab_movie_release changes nothing when it cannot go ahead", async () => {
  const writes = stubServices({ freeGb: 250 });
  const grab = (id: string) => grabMovieReleaseTool.execute({ movieId: 1464, releaseId: id });

  await expect(grab(releaseId(remux))).rejects.toThrow("250 GB free");
  await expect(grab(releaseId(disc))).rejects.toThrow("full disc copy");
  await expect(grab("gone")).rejects.toThrow("no longer list");
  expect(writes).toEqual([]);
});
