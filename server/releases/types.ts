/** One quality, or a named group of them, as a Radarr or Sonarr profile lists it. */
export interface QualityProfileItem {
  quality?: { resolution: number };
  items: QualityProfileItem[];
  allowed: boolean;
}

export interface QualityProfile {
  id: number;
  name: string;
  items: QualityProfileItem[];
}

/** A release an indexer has, as Radarr's or Sonarr's interactive search judges it. */
export interface Release {
  guid: string;
  indexerId: number;
  title: string;
  quality: { quality: { name: string; resolution: number } };
  size: number;
  ageHours: number;
  indexer: string;
  protocol: "torrent" | "usenet";
  seeders?: number;
  approved: boolean;
  /** False when the service cannot tell which title the release is of. */
  downloadAllowed: boolean;
  rejections: string[];
  /** Sonarr only: a whole season in one download. */
  fullSeason?: boolean;
  /** Sonarr only. */
  mappedSeasonNumber?: number;
  /** Sonarr only. */
  mappedEpisodeNumbers?: number[];
}
