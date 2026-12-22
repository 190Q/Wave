import type {
  AutomixContextRule,
  AutomixFadeMode,
  AutomixOptions,
  AutomixSettings,
  AutomixTrackOverride,
  Track,
} from "../types";
import { FADE_MS } from "./fade";

export const DEFAULT_AUTOMIX_SETTINGS: AutomixSettings = {
  fadeMode: "default",
  enabled: false,
  transitionType: "remove-silence-crossfade",
  durationMs: 6000,
  fadeInMs: 6000,
  fadeOutMs: 6000,
  linkFades: true,
  transitionLeadMs: 0,
  curve: "equal-power",
  silenceThresholdDb: -48,
  minSilenceMs: 500,
  maxLeadingSilenceMs: 3000,
  maxTrailingSilenceMs: 5000,
  beatMode: "frequent-subtle",
  tempoTolerancePercent: 10,
  beatConfidencePercent: 70,
  mixLengthBeats: 8,
  automaticNext: true,
  manualSkip: true,
  queueJump: true,
  shortTrackLimitMs: 30000,
  preserveSameAlbum: true,
  preserveSameArtist: false,
  preserveShuffledAlbum: true,
  sampleRate: "automatic",
  profiles: [],
  contextRules: [],
  trackOverrides: {},
};

export interface AutomixTrackContext {
  track: Track | undefined;
  playlistId?: string | null;
}

export interface ResolvedTransition {
  enabled: boolean;
  mode: AutomixFadeMode;
  type: AutomixOptions["transitionType"];
  fadeInMs: number;
  fadeOutMs: number;
  leadMs: number;
  curve: AutomixOptions["curve"];
  analysisFallback: boolean;
}

function norm(value: string | null | undefined): string {
  return value?.trim().toLocaleLowerCase() ?? "";
}

function ruleMatches(rule: AutomixContextRule, context: AutomixTrackContext): boolean {
  const { track, playlistId } = context;
  const value = norm(rule.value);
  if (!value) return false;
  switch (rule.kind) {
    case "album":
      return norm(track?.album) === value;
    case "artist":
      return norm(track?.albumArtist ?? track?.artist) === value ||
        (track?.artist?.split(",").some((artist) => norm(artist) === value) ?? false);
    case "genre":
      return norm(track?.genre) === value;
    case "playlist":
      return norm(playlistId) === value;
  }
}

export function resolveAutomixOptions(
  settings: AutomixSettings,
  context: AutomixTrackContext,
): AutomixOptions {
  const profileRule = settings.contextRules.find((rule) => ruleMatches(rule, context));
  const profile = settings.profiles.find((entry) => entry.id === profileRule?.profileId);
  const profileOptions = profile?.options ?? {};
  const trackOverride = context.track ? settings.trackOverrides[context.track.id] : undefined;
  return {
    transitionType: trackOverride?.options.transitionType ?? profileOptions.transitionType ?? settings.transitionType,
    fadeInMs: trackOverride?.options.fadeInMs ?? profileOptions.fadeInMs ?? settings.fadeInMs,
    fadeOutMs: trackOverride?.options.fadeOutMs ?? profileOptions.fadeOutMs ?? settings.fadeOutMs,
    curve: trackOverride?.options.curve ?? profileOptions.curve ?? settings.curve,
    silenceThresholdDb: trackOverride?.options.silenceThresholdDb ?? profileOptions.silenceThresholdDb ?? settings.silenceThresholdDb,
    minSilenceMs: trackOverride?.options.minSilenceMs ?? profileOptions.minSilenceMs ?? settings.minSilenceMs,
    maxLeadingSilenceMs: trackOverride?.options.maxLeadingSilenceMs ?? profileOptions.maxLeadingSilenceMs ?? settings.maxLeadingSilenceMs,
    maxTrailingSilenceMs: trackOverride?.options.maxTrailingSilenceMs ?? profileOptions.maxTrailingSilenceMs ?? settings.maxTrailingSilenceMs,
    beatMode: trackOverride?.options.beatMode ?? profileOptions.beatMode ?? settings.beatMode,
    tempoTolerancePercent: trackOverride?.options.tempoTolerancePercent ?? profileOptions.tempoTolerancePercent ?? settings.tempoTolerancePercent,
    beatConfidencePercent: trackOverride?.options.beatConfidencePercent ?? profileOptions.beatConfidencePercent ?? settings.beatConfidencePercent,
    mixLengthBeats: trackOverride?.options.mixLengthBeats ?? profileOptions.mixLengthBeats ?? settings.mixLengthBeats,
  };
}

export function transitionFor(
  settings: AutomixSettings,
  outgoing: AutomixTrackContext,
  incoming: AutomixTrackContext,
  trigger: "automatic" | "manual" | "queue",
  shuffled: boolean,
): ResolvedTransition {
  if (settings.fadeMode === "none") {
    return {
      enabled: false,
      mode: "none",
      type: "crossfade",
      fadeInMs: 0,
      fadeOutMs: 0,
      leadMs: 0,
      curve: "smoothstep",
      analysisFallback: false,
    };
  }
  if (settings.fadeMode === "default") {
    return {
      enabled: true,
      mode: "default",
      type: "crossfade",
      fadeInMs: FADE_MS,
      fadeOutMs: FADE_MS,
      leadMs: 0,
      curve: "smoothstep",
      analysisFallback: false,
    };
  }

  const options = resolveAutomixOptions(settings, incoming);
  const trackOverride: AutomixTrackOverride | undefined = incoming.track
    ? settings.trackOverrides[incoming.track.id]
    : undefined;
  const sameAlbum = norm(outgoing.track?.album) !== "" &&
    norm(outgoing.track?.album) === norm(incoming.track?.album) &&
    norm(outgoing.track?.albumArtist ?? outgoing.track?.artist) ===
      norm(incoming.track?.albumArtist ?? incoming.track?.artist);
  const sameArtist = norm(outgoing.track?.artist) !== "" &&
    norm(outgoing.track?.artist) === norm(incoming.track?.artist);
  const applicable = trigger === "automatic" ? settings.automaticNext
    : trigger === "manual" ? settings.manualSkip : settings.queueJump;
  const protectedSequence = (settings.preserveSameAlbum && sameAlbum) ||
    (settings.preserveSameArtist && sameArtist) ||
    (settings.preserveShuffledAlbum && shuffled && sameAlbum);
  const enabled = settings.enabled && (trackOverride?.enabled ?? true) && applicable &&
    !protectedSequence &&
    !(settings.shortTrackLimitMs > 0 && (outgoing.track?.durationMs ?? 0) < settings.shortTrackLimitMs);
  return {
    enabled,
    mode: "advanced",
    type: options.transitionType,
    fadeInMs: Math.max(0, Math.min(12000, settings.linkFades ? settings.durationMs : options.fadeInMs)),
    fadeOutMs: Math.max(0, Math.min(12000, settings.linkFades ? settings.durationMs : options.fadeOutMs)),
    leadMs: Math.max(0, Math.min(12000, settings.transitionLeadMs)),
    curve: options.curve,
    analysisFallback: options.transitionType === "remove-silence" ||
      options.transitionType === "remove-silence-crossfade" || options.beatMode !== "off",
  };
}

export function effectiveAutomixSampleRate(settings: AutomixSettings, mobile: boolean): AutomixSettings["sampleRate"] {
  return mobile ? "automatic" : settings.sampleRate;
}

export function automixCurve(value: number, curve: AutomixOptions["curve"]): number {
  const t = Math.max(0, Math.min(1, value));
  switch (curve) {
    case "linear":
      return t;
    case "smoothstep":
      return t * t * (3 - 2 * t);
    case "equal-power":
      return Math.sin(t * Math.PI / 2);
  }
}

export function automixFadeOutCurve(value: number, curve: AutomixOptions["curve"]): number {
  const t = Math.max(0, Math.min(1, value));
  switch (curve) {
    case "linear":
      return 1 - t;
    case "smoothstep": {
      const eased = t * t * (3 - 2 * t);
      return 1 - eased;
    }
    case "equal-power":
      return Math.cos(t * Math.PI / 2);
  }
}
