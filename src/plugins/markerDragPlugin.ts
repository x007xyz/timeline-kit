import type { TimelinePlugin } from './types'

const DRAG_THRESHOLD_PX = 3
// 与 domRenderer 的片段最小渲染宽度一致
const MIN_CLIP_WIDTH_PX = 32

/** 横向拖动片段上的标记（如关键帧），松开后执行 `clip:marker-move`；只点击不拖动时跳转播放头 */
export function createMarkerDragPlugin(): TimelinePlugin {
  return {
    name: 'builtin:marker-drag',
    interactions: [
      {
        id: 'marker-drag',
        priority: 75,
        onPointerDown(event, ctx) {
          const { hit } = event
          if (hit.zone !== 'clip-body' || event.button !== 0 || event.metaKey || event.ctrlKey
            || hit.markerIndex === undefined || !hit.clipId) {
            return null
          }
          const state = ctx.store.getState()
          const track = state.document.tracks[hit.trackIndex]
          const clip = track?.clips[hit.clipIndex]
          const marker = clip?.markers?.[hit.markerIndex]
          if (!track || !clip || !marker || track.locked === true) {
            return null
          }

          const clipId = clip.id
          const markerIndex = hit.markerIndex
          const { fps } = state.document
          const durationMs = clip.endMs - clip.startMs
          const originOffsetMs = hit.markerOffsetMs ?? marker.offsetMs
          const startClientX = event.clientX
          const seek = (offsetMs: number) => ctx.commands.execute('playhead:set', { frame: (clip.startMs + offsetMs) / 1000 * fps })
          // 片段太窄时渲染宽度会被撑到最小宽度，标记按渲染宽度的百分比定位
          const layoutClip = ctx.renderer.getLayout().tracks[hit.trackIndex]?.clips[hit.clipIndex]
          const widthPx = Math.max(layoutClip?.widthPx ?? 0, MIN_CLIP_WIDTH_PX)
          const offsetAt = (clientX: number) => {
            const ms = originOffsetMs + (clientX - startClientX) * durationMs / widthPx
            // 吸附到整帧
            const frameMs = fps > 0 ? 1000 / fps : 1
            const snapped = Math.round((clip.startMs + ms) / frameMs) * frameMs - clip.startMs
            return Math.min(Math.max(snapped, 0), durationMs)
          }

          ctx.renderer.focusContainer?.()
          if (state.selection.clipId !== clipId || state.selection.clipIds.length !== 1) {
            ctx.commands.execute('selection:set', { clipIds: [clipId], clipId })
          }
          seek(originOffsetMs)

          let dragging = false
          let offsetMs = originOffsetMs
          const reset = () => {
            ctx.renderer.setMarkerPreview?.(clipId, markerIndex, null)
            ctx.renderer.restoreUserSelect?.()
          }

          return {
            onMove(moveEvent) {
              if (!dragging && Math.abs(moveEvent.clientX - startClientX) < DRAG_THRESHOLD_PX) {
                return
              }
              if (!dragging) {
                dragging = true
                ctx.renderer.lockUserSelect?.()
              }
              const next = offsetAt(moveEvent.clientX)
              if (next === offsetMs) {
                return
              }
              offsetMs = next
              ctx.renderer.setMarkerPreview?.(clipId, markerIndex, offsetMs)
              seek(offsetMs)
            },
            onEnd() {
              reset()
              if (dragging && offsetMs !== originOffsetMs) {
                ctx.commands.execute('clip:marker-move', { clipId, markerIndex, markerId: marker.id, offsetMs })
              }
            },
            onCancel() {
              reset()
              seek(originOffsetMs)
            },
          }
        },
      },
    ],
  }
}
