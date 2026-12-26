import { expect, test } from "bun:test";
import type { RadarrHistoryRecord, RadarrMovie } from "./types.ts";
import { toMovieDetails, toPartialHistoryRecord } from "./utils.ts";

test("a movie's details date each release against today", () => {
  const movie = {
    id: 1520,
    title: "Heart of the Beast",
    year: 2026,
    status: "inCinemas",
    isAvailable: false,
    minimumAvailability: "released",
    inCinemas: "2026-09-19T00:00:00Z",
    digitalRelease: "2026-11-10T00:00:00Z",
  } as RadarrMovie;

  expect(toMovieDetails(movie, "2026-11-07")).toMatchObject({
    isAvailable: false,
    minimumAvailability: "released",
    releases: {
      cinema: { date: "2026-09-19", when: "49 days ago" },
      digital: { date: "2026-11-10", when: "in 3 days" },
      physical: null,
    },
  });
});

test("a history record for one movie comes without the movie", () => {
  const record = {
    id: 1,
    sourceTitle: "Heart.of.the.Beast.2026.2160p",
    date: "2026-11-07T14:00:00Z",
    eventType: "grabbed",
    quality: { quality: { name: "WEBDL-2160p" } },
  } as RadarrHistoryRecord;

  expect(toPartialHistoryRecord(record)).toEqual({
    id: 1,
    sourceTitle: "Heart.of.the.Beast.2026.2160p",
    date: "2026-11-07T14:00:00Z",
    eventType: "grabbed",
    quality: "WEBDL-2160p",
  });
});
