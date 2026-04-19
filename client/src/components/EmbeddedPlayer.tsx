import { useEffect, useRef, useState, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import { Play, Pause, Square, Volume2, VolumeX } from 'lucide-react'

type MpvAPI = {
  start: (url: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<{ ok: boolean; error?: string }>
  stop: () => Promise<{ ok: boolean }>
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => Promise<{ ok: boolean }>
  command: (cmd: any[]) => Promise<{ ok: boolean; data?: any; error?: string }>
  setProperty: (name: string, value: any) => Promise<{ ok: boolean; data?: any; error?: string }>
  getState: () => Promise<{ ok: boolean; state: any }>
  on: (channel: 'mpv:property' | 'mpv:event' | 'mpv:exit', cb: (payload: any) => void) => () => void
}

const getMpv = (): MpvAPI | null => {
  const api = (window as any).electronAPI
  return api?.mpv || null
}

interface EmbeddedPlayerProps {
  url: string
  onExit?: () => void
  onError?: (err: string) => void
}

const fmt = (sec: number) => {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const s = Math.floor(sec % 60).toString().padStart(2, '0')
  const m = Math.floor((sec / 60) % 60)
  const h = Math.floor(sec / 3600)
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${s}` : `${m}:${s}`
}

export function EmbeddedPlayer({ url, onExit, onError }: EmbeddedPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [paused, setPaused] = useState(false)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(100)
  const [muted, setMuted] = useState(false)
  const [starting, setStarting] = useState(true)
  const [hoverBar, setHoverBar] = useState(false)
  const boundsRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null)

  const measureAndSend = useCallback(() => {
    const mpv = getMpv()
    const el = containerRef.current
    if (!mpv || !el) return null
    const r = el.getBoundingClientRect()
    const bounds = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    }
    boundsRef.current = bounds
    mpv.setBounds(bounds).catch(() => {})
    return bounds
  }, [])

  // Start mpv once we have a container measurement
  useEffect(() => {
    let cancelled = false
    const mpv = getMpv()
    if (!mpv) {
      onError?.('Embedded player unavailable (not running in Electron)')
      return
    }
    const el = containerRef.current
    if (!el) return

    // Wait a frame for layout
    const start = async () => {
      await new Promise((r) => requestAnimationFrame(() => r(null)))
      if (cancelled) return
      const r = el.getBoundingClientRect()
      const bounds = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.max(320, Math.round(r.width)),
        height: Math.max(180, Math.round(r.height)),
      }
      boundsRef.current = bounds
      const res = await mpv.start(url, bounds)
      if (cancelled) { mpv.stop().catch(() => {}); return }
      setStarting(false)
      if (!res.ok) onError?.(res.error || 'Failed to start embedded player')
    }
    start()
    return () => {
      cancelled = true
      mpv.stop().catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  // Observe container size changes
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver(() => measureAndSend())
    ro.observe(el)
    const onScrollOrResize = () => measureAndSend()
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [measureAndSend])

  // Subscribe to mpv property / exit events
  useEffect(() => {
    const mpv = getMpv()
    if (!mpv) return
    const offProp = mpv.on('mpv:property', (p: any) => {
      if (!p) return
      if (p.name === 'pause') setPaused(!!p.data)
      if (p.name === 'time-pos') setPosition(Number(p.data) || 0)
      if (p.name === 'duration') setDuration(Number(p.data) || 0)
      if (p.name === 'volume') setVolume(Number(p.data) || 0)
    })
    const offExit = mpv.on('mpv:exit', () => {
      onExit?.()
    })
    return () => { offProp(); offExit() }
  }, [onExit])

  const togglePlay = async () => {
    const mpv = getMpv(); if (!mpv) return
    await mpv.setProperty('pause', !paused)
  }
  const stop = async () => {
    const mpv = getMpv(); if (!mpv) return
    await mpv.stop()
    onExit?.()
  }
  const toggleMute = async () => {
    const mpv = getMpv(); if (!mpv) return
    const next = !muted
    setMuted(next)
    await mpv.setProperty('mute', next)
  }
  const seekTo = async (pct: number) => {
    const mpv = getMpv(); if (!mpv || !duration) return
    await mpv.command(['seek', Math.max(0, Math.min(duration, pct * duration)), 'absolute'])
  }
  const setVol = async (v: number) => {
    const mpv = getMpv(); if (!mpv) return
    setVolume(v)
    await mpv.setProperty('volume', v)
  }

  const progress = duration > 0 ? (position / duration) * 100 : 0

  return (
    <div
      className="w-full rounded-xl"
      style={{
        boxShadow:
          '0 0 60px 8px rgba(168, 85, 247, 0.35), 0 0 120px 16px rgba(59, 130, 246, 0.25), 0 0 180px 32px rgba(236, 72, 153, 0.2)',
      }}
    >
      <div
        ref={containerRef}
        className="relative aspect-video w-full overflow-hidden rounded-xl bg-black"
        onMouseEnter={() => setHoverBar(true)}
        onMouseLeave={() => setHoverBar(false)}
      >
        {/* The mpv child window renders on top of this div in screen space.
            Keep this element as a visual placeholder sized to the desired video area. */}
        {starting && (
          <div className="absolute inset-0 z-10 flex items-center justify-center text-white/80">
            Launching embedded player…
          </div>
        )}

        {/* Controls overlay (kept above via pointer-events; note: mpv window
            is a separate OS-level window, controls are rendered in React but
            hover interactions happen at the OS compositor level). */}
        <div
          className={`pointer-events-auto absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/80 to-transparent p-3 transition-opacity duration-200 ${hoverBar ? 'opacity-100' : 'opacity-0'}`}
        >
          <div className="mb-2 flex items-center gap-2 text-xs text-white/80">
            <span>{fmt(position)}</span>
            <div
              className="relative h-1.5 flex-1 cursor-pointer rounded bg-white/20"
              onClick={(e) => {
                const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect()
                const pct = (e.clientX - rect.left) / rect.width
                seekTo(pct)
              }}
            >
              <div className="absolute inset-y-0 left-0 rounded bg-white" style={{ width: `${progress}%` }} />
            </div>
            <span>{fmt(duration)}</span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="glass" onClick={togglePlay}>
              {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            </Button>
            <Button size="sm" variant="glass" onClick={stop}>
              <Square className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="glass" onClick={toggleMute}>
              {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </Button>
            <input
              type="range"
              min={0}
              max={130}
              value={volume}
              onChange={(e) => setVol(Number(e.target.value))}
              className="h-1 w-28 accent-white"
            />
            <span className="ml-auto rounded bg-black/60 px-2 py-0.5 text-xs text-white">
              🎬 MKV · Embedded mpv
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

export default EmbeddedPlayer
