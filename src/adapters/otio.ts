import type {
  Clip as OtioClip,
  ExternalReference,
  GeneratorReference,
  MediaReference,
  RationalTime,
  TimeRange,
  Timeline as OtioTimeline,
  Track as OtioTrack,
} from '../otio-core'
import { createRationalTime } from '../otio-core'
import type { TimelineClip, TimelineClipMarker, TimelineDocument, TimelineTrack, TimelineTrimRange } from '../model/types'
import { DEMO_FPS, demoDocument } from '../model/demoDocument'

function sameTime(a: unknown, b: unknown): boolean {
  return isRecord(a) && isRecord(b) && typeof a.value === 'number' && typeof a.rate === 'number'
    && typeof b.value === 'number' && typeof b.rate === 'number'
    // 同一时间换了帧率表示也算一致
    && a.value * b.rate === b.value * a.rate
}

function sameRange(exported: unknown, range: TimeRange | null | undefined): boolean {
  return isRecord(exported) && isRecord(range)
    && sameTime(exported.start_time, range.start_time)
    && sameTime(exported.duration, range.duration)
}

function readMarkers(value: unknown): TimelineClipMarker[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value
    .filter((marker): marker is Record<string, unknown> => isRecord(marker) && typeof marker.offsetMs === 'number')
    .map(marker => typeof marker.id === 'string'
      ? { offsetMs: marker.offsetMs as number, id: marker.id }
      : { offsetMs: marker.offsetMs as number })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rationalTimeToMs(time: RationalTime | undefined): number {
  if (!time || !time.rate) {
    return 0
  }
  return (time.value / time.rate) * 1000
}

function msToRationalTime(ms: number, fps: number): RationalTime {
  const safeFps = fps > 0 ? fps : 24
  return createRationalTime(Math.round((ms / 1000) * safeFps), safeFps)
}

function rangeToMs(range: TimeRange): { startMs: number, durationMs: number } {
  return {
    startMs: rationalTimeToMs(range.start_time),
    durationMs: rationalTimeToMs(range.duration),
  }
}

/**
 * `source_range` is optional in OTIO; external files may omit it. Fall back to
 * the media reference's available range, then to an empty range.
 */
function itemRangeMs(item: OtioTrack['children'][number]): { startMs: number, durationMs: number } {
  const range = (item as { source_range?: TimeRange }).source_range
  if (range) {
    return rangeToMs(range)
  }
  if (item.OTIO_SCHEMA === 'Clip.1' && item.media_reference?.OTIO_SCHEMA === 'ExternalReference.1' && item.media_reference.available_range) {
    return rangeToMs(item.media_reference.available_range)
  }
  return { startMs: 0, durationMs: 0 }
}

function msToFrames(ms: number, fps: number): number {
  return Math.round((ms / 1000) * fps)
}

function inferTrackKind(type: string): OtioTrack['kind'] {
  return type === 'audio' || type === 'music' ? 'Audio' : 'Video'
}

function extractClipResource(reference: MediaReference): string | undefined {
  if (reference.OTIO_SCHEMA === 'ExternalReference.1') {
    return reference.target_url
  }
  if (reference.OTIO_SCHEMA === 'GeneratorReference.1') {
    const content = reference.parameters.content ?? reference.parameters.text
    return typeof content === 'string' ? content : undefined
  }
  return undefined
}

function extractClipDurationMs(clip: OtioClip, legacyMeta?: Record<string, unknown>): number | undefined {
  if (clip.media_reference.OTIO_SCHEMA === 'ExternalReference.1' && clip.media_reference.available_range) {
    const ms = rationalTimeToMs(clip.media_reference.available_range.duration)
    if (ms > 0) {
      return ms
    }
  }

  const tkMeta = isRecord(clip.metadata?.timelineKit) ? clip.metadata.timelineKit : undefined
  if (typeof tkMeta?.durationMs === 'number' && tkMeta.durationMs > 0) {
    return tkMeta.durationMs
  }

  const legacySourceDurationSec = typeof legacyMeta?.sourceDurationSec === 'number'
    ? legacyMeta.sourceDurationSec * 1000
    : undefined
  if (legacySourceDurationSec && legacySourceDurationSec > 0) {
    return legacySourceDurationSec
  }

  const legacyResourceInfo = isRecord(legacyMeta?.resourceInfo) ? legacyMeta.resourceInfo : undefined
  if (typeof legacyResourceInfo?.duration === 'number' && legacyResourceInfo.duration > 0) {
    return legacyResourceInfo.duration
  }

  return undefined
}

function createMediaReference(clip: TimelineClip, fps: number): MediaReference {
  if (clip.type === 'text') {
    const parameters: Record<string, unknown> = {
      content: clip.resource ?? '',
    }
    if (clip.meta && typeof clip.meta === 'object') {
      Object.assign(parameters, clip.meta)
    }
    const generator: GeneratorReference = {
      OTIO_SCHEMA: 'GeneratorReference.1',
      generator_kind: 'timeline-kit:text',
      parameters,
    }
    return generator
  }

  const external: ExternalReference = {
    OTIO_SCHEMA: 'ExternalReference.1',
    target_url: clip.resource ?? '',
  }

  if (typeof clip.durationMs === 'number' && clip.durationMs > 0) {
    external.available_range = {
      start_time: createRationalTime(0, fps),
      duration: msToRationalTime(clip.durationMs, fps),
    }
  }

  return external
}

export function isOtioTimeline(value: unknown): value is OtioTimeline {
  return isRecord(value)
    && value.OTIO_SCHEMA === 'Timeline.1'
    && isRecord(value.tracks)
    && Array.isArray(value.tracks.children)
}

export function fromOtioTimeline(timeline: OtioTimeline): TimelineDocument {
  const fps = timeline.global_start_time?.rate && timeline.global_start_time.rate > 0
    ? timeline.global_start_time.rate
    : 24

  const tracks: TimelineTrack[] = timeline.tracks.children.map((otioTrack) => {
    const tkMeta = isRecord(otioTrack.metadata?.timelineKit) ? otioTrack.metadata.timelineKit : undefined
    const legacyMeta = isRecord(otioTrack.metadata?.flyCut) ? otioTrack.metadata.flyCut : undefined
    const trackType = typeof tkMeta?.type === 'string'
      ? tkMeta.type
      : typeof legacyMeta?.type === 'string'
        ? legacyMeta.type
        : otioTrack.kind === 'Audio'
          ? 'audio'
          : 'video'

    let cursorMs = 0
    const clips: TimelineClip[] = []

    for (const item of otioTrack.children) {
      const { startMs: sourceStartMs, durationMs } = itemRangeMs(item)

      if (item.OTIO_SCHEMA === 'Gap.1') {
        cursorMs += durationMs
        continue
      }

      const clipTkMeta = isRecord(item.metadata?.timelineKit) ? item.metadata.timelineKit : undefined
      const clipLegacyMeta = isRecord(item.metadata?.flyCut) ? item.metadata.flyCut : undefined

      const clipType = typeof clipTkMeta?.type === 'string'
        ? clipTkMeta.type
        : typeof clipLegacyMeta?.assetType === 'string'
          ? clipLegacyMeta.assetType
          : typeof clipLegacyMeta?.type === 'string'
            ? clipLegacyMeta.type
            : trackType

      // Positions in OTIO are frame-quantized. When timelineKit metadata carries the
      // exact millisecond bounds and they still agree with the OTIO position (within
      // one frame), restore them so a TimelineDocument round-trips losslessly. If the
      // OTIO was re-timed elsewhere, the OTIO position wins.
      const frameMs = 1000 / fps
      const exactStart = typeof clipTkMeta?.startMs === 'number' ? clipTkMeta.startMs : undefined
      const exactEnd = typeof clipTkMeta?.endMs === 'number' ? clipTkMeta.endMs : undefined
      const exactAgrees = exactStart !== undefined && exactEnd !== undefined
        && Math.abs(exactStart - cursorMs) < frameMs
        && Math.abs(exactEnd - (cursorMs + durationMs)) < frameMs
      const clipStartMs = exactAgrees ? exactStart : Math.round(cursorMs)
      const clipEndMs = exactAgrees ? exactEnd : Math.round(cursorMs + durationMs)
      // 标记偏移相对片段开头：素材入点和时长与导出时完全一致才可靠，单纯平移位置不影响
      const markersAgree = sameRange(clipTkMeta?.markerRange, (item as { source_range?: TimeRange }).source_range)
      cursorMs += durationMs

      let trim: TimelineTrimRange | undefined
      if (isRecord(clipTkMeta?.trim) && typeof clipTkMeta.trim.startMs === 'number' && typeof clipTkMeta.trim.endMs === 'number') {
        trim = { startMs: clipTkMeta.trim.startMs, endMs: clipTkMeta.trim.endMs }
      }
      else if (isRecord(clipLegacyMeta?.trimInfo) && typeof clipLegacyMeta.trimInfo.startMs === 'number' && typeof clipLegacyMeta.trimInfo.endMs === 'number') {
        trim = { startMs: clipLegacyMeta.trimInfo.startMs, endMs: clipLegacyMeta.trimInfo.endMs }
      }
      else if (!clipTkMeta && (sourceStartMs > 0 || clipType === 'video' || clipType === 'audio')) {
        // Foreign OTIO: source_range is the only trim information. timelineKit
        // metadata, when present, is authoritative (including "no trim").
        trim = {
          startMs: Math.round(sourceStartMs),
          endMs: Math.round(sourceStartMs + durationMs),
        }
      }

      const resource = typeof clipTkMeta?.resource === 'string'
        ? clipTkMeta.resource
        : typeof clipLegacyMeta?.resource === 'string'
          ? clipLegacyMeta.resource
          : extractClipResource(item.media_reference)

      const mediaDurationMs = extractClipDurationMs(item, clipLegacyMeta)

      const customMeta: Record<string, unknown> = {}
      if (item.metadata) {
        for (const [key, val] of Object.entries(item.metadata)) {
          if (key !== 'timelineKit' && key !== 'flyCut') {
            customMeta[key] = val
          }
        }
      }
      if (isRecord(clipTkMeta?.meta)) {
        Object.assign(customMeta, clipTkMeta.meta)
      }
      if (item.media_reference.OTIO_SCHEMA === 'GeneratorReference.1') {
        for (const [key, val] of Object.entries(item.media_reference.parameters)) {
          if (key !== 'content' && key !== 'text' && !(key in customMeta)) {
            customMeta[key] = val
          }
        }
      }

      clips.push({
        id: item.id,
        type: clipType,
        name: item.name,
        startMs: clipStartMs,
        endMs: clipEndMs,
        resource,
        durationMs: mediaDurationMs,
        trim,
        markers: markersAgree ? readMarkers(clipTkMeta?.markers) : undefined,
        meta: Object.keys(customMeta).length > 0 ? customMeta : undefined,
      })
    }

    const trackCustomMeta: Record<string, unknown> = {}
    if (otioTrack.metadata) {
      for (const [key, val] of Object.entries(otioTrack.metadata)) {
        if (key !== 'timelineKit' && key !== 'flyCut') {
          trackCustomMeta[key] = val
        }
      }
    }
    if (isRecord(tkMeta?.meta)) {
      Object.assign(trackCustomMeta, tkMeta.meta)
    }

    const locked = typeof tkMeta?.locked === 'boolean'
      ? tkMeta.locked
      : typeof legacyMeta?.lock === 'boolean'
        ? legacyMeta.lock
        : undefined
    const visible = typeof tkMeta?.visible === 'boolean'
      ? tkMeta.visible
      : typeof legacyMeta?.visible === 'boolean'
        ? legacyMeta.visible
        : undefined
    const muted = typeof tkMeta?.muted === 'boolean'
      ? tkMeta.muted
      : typeof legacyMeta?.mute === 'boolean'
        ? legacyMeta.mute
        : undefined
    const main = typeof tkMeta?.main === 'boolean'
      ? tkMeta.main
      : typeof legacyMeta?.main === 'boolean'
        ? legacyMeta.main
        : undefined

    return {
      id: otioTrack.id,
      type: trackType,
      name: otioTrack.name,
      clips,
      locked,
      visible,
      muted,
      main,
      meta: Object.keys(trackCustomMeta).length > 0 ? trackCustomMeta : undefined,
    }
  })

  return {
    id: timeline.id || 'timeline-kit',
    name: timeline.name || 'Timeline',
    fps,
    tracks,
    meta: timeline.metadata ? { ...timeline.metadata } : undefined,
  }
}

export function toOtioTimeline(doc: TimelineDocument): OtioTimeline {
  const fps = doc.fps > 0 ? doc.fps : 24

  return {
    OTIO_SCHEMA: 'Timeline.1',
    id: doc.id,
    name: doc.name,
    global_start_time: createRationalTime(0, fps),
    metadata: doc.meta ? { ...doc.meta } : {},
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: `${doc.name || 'Timeline'} Stack`,
      children: doc.tracks.map((track): OtioTrack => {
        const sortedClips = [...track.clips].sort((left, right) => left.startMs - right.startMs)
        const children: OtioTrack['children'] = []
        // Work in absolute frames: each clip boundary is rounded once, so gap and
        // duration rounding never accumulates along the track.
        let cursorFrame = 0

        for (const clip of sortedClips) {
          // OTIO tracks are sequential: an overlapping clip (allowOverlap policy) is
          // placed at the cursor but keeps its own length.
          const durationFrames = Math.max(0, msToFrames(clip.endMs, fps) - msToFrames(clip.startMs, fps))
          const startFrame = Math.max(cursorFrame, msToFrames(clip.startMs, fps))
          const endFrame = startFrame + durationFrames
          const gapFrames = startFrame - cursorFrame
          if (gapFrames > 0) {
            children.push({
              OTIO_SCHEMA: 'Gap.1',
              id: `${track.id}:${clip.id}:gap`,
              name: `${clip.name} gap`,
              source_range: {
                start_time: createRationalTime(0, fps),
                duration: createRationalTime(gapFrames, fps),
              },
              metadata: {},
            })
          }

          const sourceRange = {
            start_time: msToRationalTime(clip.trim?.startMs ?? 0, fps),
            duration: createRationalTime(endFrame - startFrame, fps),
          }
          const clipMetadata: Record<string, unknown> = {
            timelineKit: {
              type: clip.type,
              startMs: clip.startMs,
              endMs: clip.endMs,
              resource: clip.resource,
              durationMs: clip.durationMs,
              trim: clip.trim ? { ...clip.trim } : undefined,
              markers: clip.markers?.map(marker => ({ ...marker })),
              // 标记偏移只在素材范围没被别处改过时可靠，导入时逐值比对
              markerRange: clip.markers ? structuredClone(sourceRange) : undefined,
              meta: clip.meta ? { ...clip.meta } : undefined,
            },
          }

          children.push({
            OTIO_SCHEMA: 'Clip.1',
            id: clip.id,
            name: clip.name,
            media_reference: createMediaReference(clip, fps),
            source_range: sourceRange,
            metadata: clipMetadata,
          })

          cursorFrame = endFrame
        }

        return {
          OTIO_SCHEMA: 'Track.1',
          id: track.id,
          name: track.name,
          kind: inferTrackKind(track.type),
          metadata: {
            timelineKit: {
              type: track.type,
              locked: track.locked,
              visible: track.visible,
              muted: track.muted,
              main: track.main,
              meta: track.meta ? { ...track.meta } : undefined,
            },
          },
          children,
        }
      }),
    },
  }
}

export const OTIO_DEMO_FPS = DEMO_FPS
export const otioDemoTimeline: OtioTimeline = toOtioTimeline(demoDocument)
