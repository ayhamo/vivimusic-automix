// From AutoMix (https://github.com/heydavidf/automix), Copyright (C) 2026 David Finnegan.
// AGPL-3.0-only (LICENSE in the repo root). Changed since; README.md says where.

export interface CamelotKey {
  num: number; // 1-12
  letter: 'A' | 'B'; // A = minor, B = major
}

/** Beat This!'s beats and downbeats over one window, on the track's timeline. */
export interface BeatSide {
  beats: number[];
  downbeats: number[];
  bpm: number;
  /** The phone's scale: 0.35-0.95, beatmatchable from 0.55. */
  confidence: number;
}

/** The vocal curve over one window: curve[i] is at startSec + i / fps. */
export interface VocalWindow {
  startSec: number;
  fps: number;
  curve: number[];
}

/** A beat grid fitted to one stretch of the track. */
export interface LocalGrid {
  bpm: number;
  beatIntervalSec: number;
  firstDownbeatSec: number;
  gridConfidence: number;
}
