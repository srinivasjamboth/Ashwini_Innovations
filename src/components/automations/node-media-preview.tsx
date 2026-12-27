"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  FileAudio,
  FileSpreadsheet,
  FileText,
  Film,
  ImageOff,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { MEDIA_MAX_BYTES_BY_KIND } from "@/lib/storage/upload-media"

// ------------------------------------------------------------
// Shared validation + formatting + media/audio preview widgets
// used by:
//   - Automation canvas node cards (compact, nodrag/nopan)
//   - Node config side panel (with Replace & Remove)
//   - Test Flow simulator chat bubbles
// ------------------------------------------------------------

const AUDIO_ALLOWED_MIMES = new Set([
  "audio/aac",
  "audio/amr",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/ogg",
])
const AUDIO_ALLOWED_EXTS = new Set(["aac", "amr", "mp3", "m4a", "ogg"])

const IMAGE_ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])
const IMAGE_ALLOWED_EXTS = new Set(["png", "jpg", "jpeg", "webp"])

const VIDEO_ALLOWED_MIMES = new Set(["video/mp4", "video/3gpp"])
const VIDEO_ALLOWED_EXTS = new Set(["mp4", "3gp", "3gpp"])

const DOC_ALLOWED_EXTS = new Set([
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "txt",
])

function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name)
  return m ? m[1].toLowerCase() : ""
}

export function formatFileSize(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function inferFilenameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const last = decodeURIComponent(u.pathname.split("/").pop() ?? "")
    // Strip leading upload timestamp prefix (e.g. "1730000000000-photo.png")
    return last.replace(/^\d{10,}-/, "") || "file"
  } catch {
    return "file"
  }
}

export function validateAutomationMediaFile(
  kind: "image" | "video" | "document" | "audio",
  file: File,
): string | null {
  const maxBytes = MEDIA_MAX_BYTES_BY_KIND[kind]
  const maxMb = Math.round(maxBytes / (1024 * 1024))
  const ext = extOf(file.name)
  const mime = (file.type || "").toLowerCase()

  if (kind === "audio") {
    const okMime = mime ? AUDIO_ALLOWED_MIMES.has(mime) : false
    const okExt = AUDIO_ALLOWED_EXTS.has(ext)
    if (!okMime && !okExt) {
      return "Unsupported audio format. Allowed: AAC, AMR, MP3, M4A, or OGG."
    }
  } else if (kind === "image") {
    const okMime = mime ? IMAGE_ALLOWED_MIMES.has(mime) : false
    const okExt = IMAGE_ALLOWED_EXTS.has(ext)
    if (!okMime && !okExt) {
      return "Unsupported image format. Allowed: PNG, JPEG, or WebP."
    }
  } else if (kind === "video") {
    const okMime = mime ? VIDEO_ALLOWED_MIMES.has(mime) : false
    const okExt = VIDEO_ALLOWED_EXTS.has(ext)
    if (!okMime && !okExt) {
      return "Unsupported video format. Allowed: MP4 or 3GP."
    }
  } else if (kind === "document") {
    if (!DOC_ALLOWED_EXTS.has(ext)) {
      return "Unsupported document format. Allowed: PDF, DOC, DOCX, XLS, XLSX, PPT, PPTX, or TXT."
    }
  }

  if (file.size > maxBytes) {
    return `File is too large (${formatFileSize(file.size)}). Maximum allowed for ${kind} is ${maxMb} MB.`
  }

  return null
}

/**
 * Generate a small JPEG poster frame from a local video File in the browser
 * so canvas cards show a lightweight thumbnail and never load the full video.
 */
export function captureVideoPoster(file: File): Promise<File | null> {
  if (typeof document === "undefined") return Promise.resolve(null)
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file)
    const video = document.createElement("video")
    video.muted = true
    video.playsInline = true
    video.preload = "metadata"
    video.crossOrigin = "anonymous"

    const cleanup = () => {
      URL.revokeObjectURL(objectUrl)
      video.src = ""
    }

    const timer = window.setTimeout(() => {
      cleanup()
      resolve(null)
    }, 5000)

    video.onloadedmetadata = () => {
      try {
        video.currentTime = Math.min(0.1, (video.duration || 0) / 4)
      } catch {
        // Fallback: try capturing current frame on next event
      }
    }

    const capture = () => {
      try {
        const vw = video.videoWidth
        const vh = video.videoHeight
        if (!vw || !vh) {
          window.clearTimeout(timer)
          cleanup()
          resolve(null)
          return
        }
        const maxW = 480
        const scale = Math.min(1, maxW / vw)
        const canvas = document.createElement("canvas")
        canvas.width = Math.max(1, Math.round(vw * scale))
        canvas.height = Math.max(1, Math.round(vh * scale))
        const ctx = canvas.getContext("2d")
        if (!ctx) {
          window.clearTimeout(timer)
          cleanup()
          resolve(null)
          return
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        canvas.toBlob(
          (blob) => {
            window.clearTimeout(timer)
            cleanup()
            if (!blob) {
              resolve(null)
              return
            }
            const base = file.name.replace(/\.[^.]+$/, "") || "video"
            resolve(new File([blob], `${base}-poster.jpg`, { type: "image/jpeg" }))
          },
          "image/jpeg",
          0.78,
        )
      } catch {
        window.clearTimeout(timer)
        cleanup()
        resolve(null)
      }
    }

    video.onseeked = capture
    video.onloadeddata = () => {
      if (video.currentTime === 0) capture()
    }
    video.onerror = () => {
      window.clearTimeout(timer)
      cleanup()
      resolve(null)
    }

    video.src = objectUrl
  })
}

export interface LightboxPayload {
  kind: "image" | "video"
  url: string
  caption?: string
  filename?: string
  posterUrl?: string
}

export function NodeMediaLightbox({
  item,
  onClose,
}: {
  item: LightboxPayload | null
  onClose: () => void
}) {
  return (
    <Dialog open={item !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex w-auto max-w-[95vw] flex-col gap-3 p-4 sm:max-w-3xl">
        <DialogHeader className="pr-8">
          <DialogTitle className="truncate text-sm">
            {item?.filename || (item?.kind === "video" ? "Video preview" : "Image preview")}
          </DialogTitle>
          {item?.caption ? (
            <DialogDescription className="line-clamp-2 text-xs">
              {item.caption}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        {item && (
          <div className="flex items-center justify-center rounded-lg bg-black/5 p-1">
            {item.kind === "image" ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={item.url}
                alt={item.caption || item.filename || "Image preview"}
                className="max-h-[75vh] max-w-full rounded-md object-contain"
              />
            ) : (
              <video
                src={item.url}
                poster={item.posterUrl}
                controls
                preload="metadata"
                className="max-h-[75vh] max-w-full rounded-md"
              />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function docIcon(filename?: string) {
  const ext = extOf(filename ?? "")
  if (ext === "xls" || ext === "xlsx" || ext === "csv") return FileSpreadsheet
  return FileText
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00"
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, "0")}`
}

/**
 * Compact inline audio player that NEVER auto-preloads (`preload="none"`).
 * Loads audio bytes only when the user presses Play.
 */
export function InlineAudioPlayer({
  url,
  filename,
  size,
  onReplace,
  compact = false,
}: {
  url: string
  filename?: string
  size?: number
  onReplace?: () => void
  compact?: boolean
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setPlaying(false)
    setCurrentTime(0)
    setDuration(0)
    setFailed(false)
  }, [url])

  const togglePlay = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      const el = audioRef.current
      if (!el) return
      if (el.paused) {
        el.play().catch(() => {
          setPlaying(false)
          setFailed(true)
        })
      } else {
        el.pause()
      }
    },
    [],
  )

  const displayName = filename || inferFilenameFromUrl(url)
  const sizeLabel = formatFileSize(size)
  const progress = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0

  if (failed) {
    return (
      <div className="nodrag nopan flex items-center justify-between gap-2 rounded-md border border-border bg-muted/60 px-2.5 py-2 text-[11px] text-muted-foreground">
        <span>File unavailable. Replace it.</span>
        {onReplace && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onReplace()
            }}
            className="font-medium text-primary hover:underline"
          >
            Replace
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        "nodrag nopan rounded-md border border-border bg-muted/40 p-2",
        compact ? "space-y-1.5" : "space-y-2",
      )}
    >
      <audio
        ref={audioRef}
        src={url}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false)
          setCurrentTime(0)
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onError={() => {
          setPlaying(false)
          setFailed(true)
        }}
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? "Pause audio" : "Play audio"}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90"
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="ml-0.5 h-3.5 w-3.5" />}
        </button>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5">
            <FileAudio className="h-3 w-3 shrink-0 text-muted-foreground" />
            <span className="truncate text-[11px] font-medium text-foreground">{displayName}</span>
          </div>
          <div
            className="h-1.5 w-full cursor-pointer overflow-hidden rounded-full bg-border"
            onClick={(e) => {
              e.stopPropagation()
              const el = audioRef.current
              if (!el || !duration) return
              const rect = e.currentTarget.getBoundingClientRect()
              const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
              el.currentTime = ratio * duration
            }}
          >
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <div className="flex items-center justify-between text-[10px] tabular-nums text-muted-foreground">
            <span>
              {formatDuration(currentTime)}
              {duration > 0 ? ` / ${formatDuration(duration)}` : ""}
            </span>
            {sizeLabel && <span>{sizeLabel}</span>}
          </div>
        </div>
      </div>
    </div>
  )
}

export interface NodeMediaPreviewProps {
  kind: "image" | "video" | "document" | "audio"
  url: string
  caption?: string
  filename?: string
  size?: number
  posterUrl?: string
  /** Compact mode is used on the canvas card (max-h-[120px]). */
  compact?: boolean
  onOpenLightbox?: (item: LightboxPayload) => void
  onUploadClick?: () => void
  onReplace?: () => void
  onRemove?: () => void
  /** Fired after thumbnail/media loads so React Flow can re-measure handles. */
  onMediaLoad?: () => void
}

export function NodeMediaPreview({
  kind,
  url,
  caption,
  filename,
  size,
  posterUrl,
  compact = false,
  onOpenLightbox,
  onUploadClick,
  onReplace,
  onRemove,
  onMediaLoad,
}: NodeMediaPreviewProps) {
  const [imgFailed, setImgFailed] = useState(false)
  const [posterFailed, setPosterFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
    setPosterFailed(false)
  }, [url, posterUrl])

  if (!url) {
    return (
      <div
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="nodrag nopan flex items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground"
      >
        <span>No file yet</span>
        {onUploadClick && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={(e) => {
              e.stopPropagation()
              onUploadClick()
            }}
            className="h-6 gap-1 px-2 text-[10px]"
          >
            <Upload className="h-3 w-3" />
            Upload
          </Button>
        )}
      </div>
    )
  }

  const displayName = filename || inferFilenameFromUrl(url)
  const sizeLabel = formatFileSize(size)

  const renderBody = () => {
    if (kind === "audio") {
      return (
        <InlineAudioPlayer
          url={url}
          filename={filename}
          size={size}
          compact={compact}
          onReplace={onReplace}
        />
      )
    }

    if (kind === "image") {
      if (imgFailed) {
        return (
          <div className="nodrag nopan flex h-24 w-full flex-col items-center justify-center gap-1 rounded-md border border-border bg-muted/50 px-2 text-center text-[11px] text-muted-foreground">
            <ImageOff className="h-4 w-4" />
            <span>File unavailable. Replace it.</span>
          </div>
        )
      }
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onOpenLightbox?.({ kind: "image", url, caption, filename: displayName })
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="nodrag nopan block w-full overflow-hidden rounded-md border border-border bg-muted/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label="Open image preview"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            alt={caption || displayName}
            loading="lazy"
            onLoad={() => onMediaLoad?.()}
            onError={() => {
              setImgFailed(true)
              onMediaLoad?.()
            }}
            className={cn(
              "w-full object-cover",
              compact ? "max-h-[120px]" : "max-h-48",
            )}
          />
        </button>
      )
    }

    if (kind === "video") {
      const hasPoster = Boolean(posterUrl) && !posterFailed
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onOpenLightbox?.({
              kind: "video",
              url,
              caption,
              filename: displayName,
              posterUrl: hasPoster ? posterUrl : undefined,
            })
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className={cn(
            "nodrag nopan group/vid relative flex w-full items-center justify-center overflow-hidden rounded-md border border-border bg-black/80",
            compact ? "h-[110px]" : "h-40",
          )}
          aria-label="Play video preview"
        >
          {hasPoster ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={posterUrl}
              alt={caption || displayName}
              loading="lazy"
              onLoad={() => onMediaLoad?.()}
              onError={() => {
                setPosterFailed(true)
                onMediaLoad?.()
              }}
              className="h-full w-full object-cover opacity-90 transition-opacity group-hover/vid:opacity-100"
            />
          ) : (
            <div className="flex flex-col items-center gap-1 text-white/75">
              <Film className="h-6 w-6" />
              <span className="max-w-[180px] truncate px-2 text-[10px]">{displayName}</span>
            </div>
          )}
          <span className="pointer-events-none absolute flex h-9 w-9 items-center justify-center rounded-full bg-black/60 text-white shadow-md backdrop-blur-xs transition-transform group-hover/vid:scale-105">
            <Play className="ml-0.5 h-4 w-4 fill-current" />
          </span>
        </button>
      )
    }

    // document
    const DocIcon = docIcon(displayName)
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="nodrag nopan flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-left transition-colors hover:bg-muted"
      >
        <DocIcon className="h-5 w-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[11px] font-medium text-foreground">{displayName}</p>
          {sizeLabel && <p className="text-[10px] text-muted-foreground">{sizeLabel}</p>}
        </div>
      </a>
    )
  }

  return (
    <div className="space-y-1.5">
      {renderBody()}
      {caption && compact && (
        <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {caption}
        </p>
      )}
      {!compact && (onReplace || onRemove) && (
        <div className="flex items-center gap-1.5">
          {onReplace && (
            <Button type="button" variant="outline" size="sm" onClick={onReplace} className="h-7 gap-1 text-xs">
              <RefreshCw className="h-3 w-3" />
              Replace
            </Button>
          )}
          {onRemove && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onRemove}
              className="h-7 gap-1 text-xs text-red-500 hover:bg-red-500/10 hover:text-red-400"
            >
              <Trash2 className="h-3 w-3" />
              Remove
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
