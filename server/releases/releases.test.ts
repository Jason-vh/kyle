import { describe, expect, test } from "bun:test";
import { releaseId, releaseToGrab, summarizeReleases } from "./releases.ts";
import type { QualityProfile, Release } from "./types.ts";

const GB = 1024 ** 3;

function quality(name: string, resolution: number): Release["quality"] {
  return { quality: { name, resolution } };
}

function profile(allowed4k: boolean): QualityProfile {
  const item = (resolution: number, allowed: boolean) => ({
    quality: { resolution },
    items: [],
    allowed,
  });
  return {
    id: 1,
    name: "any",
    items: [item(1080, true), { items: [item(2160, allowed4k)], allowed: allowed4k }],
  };
}

function release(overrides: Partial<Release>): Release {
  return {
    guid: "g",
    indexerId: 1,
    downloadAllowed: true,
    title: "Heart.of.the.Beast.2026.2160p.AMZN.WEB-DL",
    quality: quality("WEBDL-2160p", 2160),
    size: 13.3 * GB,
    ageHours: 50,
    indexer: "NZBgeek (Prowlarr)",
    protocol: "usenet",
    approved: true,
    rejections: [],
    ...overrides,
  };
}

describe("summarizeReleases", () => {
  test("keeps Radarr's ranking and splits what it would take from what it would refuse", () => {
    const summary = summarizeReleases(
      [
        release({ title: "best" }),
        release({
          title: "too big",
          approved: false,
          rejections: ["24.7 GB is larger than 18.7 GB"],
        }),
        release({ title: "second", protocol: "torrent", seeders: 1246 }),
      ],
      profile(true),
    );

    expect(summary.total).toBe(3);
    expect(summary.approvedCount).toBe(2);
    expect(summary.approved.map((r) => r.title)).toEqual(["best", "second"]);
    expect(summary.rejected).toEqual([
      expect.objectContaining({ title: "too big", rejections: ["24.7 GB is larger than 18.7 GB"] }),
    ]);
  });

  test("reads size in GB, age in days, and seeders only for torrents", () => {
    const [usenet, torrent] = summarizeReleases(
      [release({}), release({ protocol: "torrent", seeders: 12 })],
      profile(true),
    ).approved;

    expect(usenet).toMatchObject({ sizeGb: 13.3, ageDays: 2 });
    expect(usenet).not.toHaveProperty("seeders");
    expect(usenet).not.toHaveProperty("rejections");
    expect(torrent).toMatchObject({ seeders: 12 });
  });

  test("shows only the best few of a long list", () => {
    const summary = summarizeReleases(
      [
        ...Array.from({ length: 20 }, () => release({})),
        ...Array.from({ length: 20 }, () => release({ approved: false, rejections: ["x"] })),
      ],
      profile(true),
    );

    expect(summary.approvedCount).toBe(20);
    expect(summary.approved).toHaveLength(8);
    expect(summary.rejected).toHaveLength(3);
  });

  const onlyTheProfile = [
    "Bluray-2160p is not wanted in profile",
    "Existing file meets cutoff: Remux-1080p []",
  ];
  const refused = [
    ...Array.from({ length: 20 }, () =>
      release({
        title: "remux",
        quality: quality("Remux-2160p", 2160),
        approved: false,
        rejections: ["97.4 GB is larger than maximum allowed 32.1 GB", ...onlyTheProfile],
      }),
    ),
    release({
      title: "encode",
      quality: quality("Bluray-2160p", 2160),
      approved: false,
      rejections: onlyTheProfile,
    }),
  ];

  test("sets apart the 4K releases that only the movie's profile keeps out", () => {
    const summary = summarizeReleases(refused, profile(false));

    expect(summary.profileAllows4k).toBe(false);
    expect(summary.approvedIn4k.map((r) => r.title)).toEqual(["encode"]);
    expect(summary.rejected.map((r) => r.title)).toEqual(["remux", "remux", "remux"]);
  });

  test("promises nothing more of a profile that already allows 4K", () => {
    const summary = summarizeReleases(refused, profile(true));

    expect(summary.approvedIn4k).toEqual([]);
    expect(summary.rejected.map((r) => r.title)).toContain("encode");
  });

  test("shows whole seasons and single episodes of a quality side by side", () => {
    const refusedEpisode = release({
      approved: false,
      rejections: ["x"],
      fullSeason: false,
      mappedEpisodeNumbers: [4],
    });
    const summary = summarizeReleases(
      [
        ...Array.from({ length: 5 }, () => refusedEpisode),
        release({ ...refusedEpisode, fullSeason: true, mappedEpisodeNumbers: [1, 2, 3, 4] }),
      ],
      profile(true),
    );

    expect(summary.rejected).toHaveLength(4);
    expect(summary.rejected[0]).toMatchObject({ episodes: [4] });
    expect(summary.rejected[3]).toMatchObject({ fullSeason: true });
    expect(summary.rejected[3]).not.toHaveProperty("episodes");
  });

  test("a release a release profile blocks is neither shown nor grabbed", async () => {
    const blocked = release({
      approved: false,
      rejections: ["Contains these ignored terms: /DV/i"],
    });

    expect(summarizeReleases([blocked], profile(true)).rejected).toEqual([]);
    await expect(releaseToGrab([blocked], releaseId(blocked))).rejects.toThrow("blocks");
  });

  test("leaves out releases of who knows what", () => {
    const unknown = release({
      approved: false,
      downloadAllowed: false,
      rejections: ["Unknown Series"],
    });
    expect(summarizeReleases([unknown], profile(true)).rejected).toEqual([]);
  });
});
