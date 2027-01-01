import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Flag,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import { RiverDashEngine } from './game/engine';
import { BOAT_LIVERIES, type HudSnapshot, type InputState } from './game/types';

function formatTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const tenths = Math.floor((clamped * 10) % 10);
  const mm = mins > 0 ? `${String(mins).padStart(2, '0')}:` : '';
  return `${mm}${String(secs).padStart(2, '0')}.${tenths}`;
}

function getOrdinal(n: number): string {
  if (n === 1) return 'st';
  if (n === 2) return 'nd';
  if (n === 3) return 'rd';
  return 'th';
}

const INITIAL_HUD: HudSnapshot = {
  phase: 'title',
  countdownValue: 3,
  position: 1,
  speedKnots: 0,
  speedRatio: 0,
  boostCharge: 0.55,
  boostActive: false,
  raceTime: 0,
  topSpeedKnots: 0,
  bestTime: null,
  newBest: false,
  muted: false,
  playerProgress: 0,
  standings: BOAT_LIVERIES.map((b, i) => ({
    id: b.id,
    name: b.name,
    number: b.number,
    colorHex: b.hullHex,
    stripeHex: b.stripeHex,
    isPlayer: b.isPlayer,
    position: i + 1,
    progress: 0,
    finished: false,
    finishTime: null,
  })),
  gateFlash: 0,
  bumpFlash: 0,
  isTouchDevice: false,
  heavyEffects: true,
};

export default function App() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<RiverDashEngine | null>(null);
  const [hud, setHud] = useState<HudSnapshot>(INITIAL_HUD);
  const [activeTouch, setActiveTouch] = useState<Partial<Record<keyof InputState, boolean>>>({});

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const engine = new RiverDashEngine(mount, (snapshot) => {
      setHud(snapshot);
    });
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  const bindTouch = (control: keyof InputState) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setActiveTouch((prev) => ({ ...prev, [control]: true }));
      engineRef.current?.setTouchControl(control, true);
    },
    onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      setActiveTouch((prev) => ({ ...prev, [control]: false }));
      engineRef.current?.setTouchControl(control, false);
    },
    onPointerCancel: (e: React.PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      setActiveTouch((prev) => ({ ...prev, [control]: false }));
      engineRef.current?.setTouchControl(control, false);
    },
    onLostPointerCapture: () => {
      setActiveTouch((prev) => ({ ...prev, [control]: false }));
      engineRef.current?.setTouchControl(control, false);
    },
    onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
    },
  });

  const showTouchControls = hud.isTouchDevice || (typeof window !== 'undefined' && window.innerWidth < 768);
  const boostReady = hud.boostCharge >= 0.35;

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#232842]">
      {/* Isolated WebGL canvas mount — React never re-renders or tears down Three.js */}
      <div ref={mountRef} className="fixed inset-0 h-full w-full" />

      {/* Subtle screen-edge flash feedback on speed gate / rock bump */}
      {hud.phase === 'racing' && hud.gateFlash > 0.02 && (
        <div
          className="pointer-events-none fixed inset-0 z-10 border-[6px] border-[#ffc83b]"
          style={{ opacity: hud.gateFlash * 0.65 }}
        />
      )}
      {hud.phase === 'racing' && hud.bumpFlash > 0.02 && (
        <div
          className="pointer-events-none fixed inset-0 z-10 border-[6px] border-[#e04836]"
          style={{ opacity: hud.bumpFlash * 0.55 }}
        />
      )}

      {/* TITLE SCREEN — floats cleanly over calm sunlit sky without hiding the boats */}
      {hud.phase === 'title' && (
        <div className="pointer-events-none fixed inset-0 z-20 flex flex-col items-center justify-between px-4 py-8 sm:py-12">
          <div className="pointer-events-auto fixed right-4 top-4 z-30">
            <button
              type="button"
              onClick={() => engineRef.current?.toggleHeavyEffects()}
              aria-pressed={hud.heavyEffects}
              aria-label={
                hud.heavyEffects
                  ? 'Turn off heavy effects for slow phones'
                  : 'Turn on heavy effects'
              }
              title={
                hud.heavyEffects
                  ? 'Heavy effects on — tap for fast mode'
                  : 'Fast mode — tap to enable heavy effects'
              }
              className="flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-[#1f2e3d]/88 px-3 text-xs font-bold text-[#f7f0df] shadow-md transition-transform hover:bg-[#2a3d50] active:scale-95 focus-visible:outline-2 focus-visible:outline-[#ffc83b]"
            >
              <Sparkles
                className={`h-3.5 w-3.5 ${hud.heavyEffects ? 'text-[#ffc83b]' : 'text-[#8ea1b3]'}`}
              />
              <span>{hud.heavyEffects ? 'FX: High' : 'FX: Lite'}</span>
            </button>
          </div>
          <div className="flex flex-col items-center pt-1 sm:pt-3">
            {/* Bespoke inline SVG title lockup */}
            <svg
              viewBox="0 0 480 120"
              className="h-24 w-auto max-w-[92vw] drop-shadow-[0_6px_18px_rgba(31,46,61,0.22)] sm:h-28"
              role="img"
              aria-label="River Dash"
            >
              {/* Pennant ribbon behind wordmark */}
              <polygon points="36,24 444,20 428,60 448,100 32,96 48,58" fill="#1f2e3d" />
              <polygon points="44,30 432,27 420,60 435,92 42,89 54,58" fill="#f7f0df" />
              {/* Vermilion racing stripe accent */}
              <polygon points="54,84 428,86 432,92 44,89" fill="#e04836" />
              {/* Stylized geometric boat silhouette icon left */}
              <polygon points="66,64 102,64 112,56 68,56" fill="#e04836" />
              <polygon points="84,56 98,56 94,46 84,46" fill="#1f2e3d" />
              <polygon points="102,64 112,56 122,64" fill="#f5b82e" />
              {/* Stylized wave bars right */}
              <rect x="358" y="48" width="44" height="5" fill="#2ba4be" />
              <rect x="366" y="57" width="40" height="5" fill="#42bdd4" />
              <rect x="354" y="66" width="38" height="5" fill="#2ba4be" />
              {/* Crisp display lettering */}
              <text
                x="236"
                y="70"
                textAnchor="middle"
                fill="#1f2e3d"
                fontFamily="Bricolage Grotesque, ui-sans-serif, system-ui, sans-serif"
                fontWeight="800"
                fontSize="50"
                letterSpacing="1.5"
              >
                RIVER DASH
              </text>
            </svg>
          </div>

          <div className="pointer-events-auto flex flex-col items-center gap-3 pb-2">
            <button
              type="button"
              onClick={() => engineRef.current?.startRace()}
              className="flex cursor-pointer items-center gap-2.5 rounded-lg border-b-4 border-[#9e2b1d] bg-[#e04836] px-9 py-3.5 text-lg font-extrabold tracking-wide text-[#fffaf2] shadow-[0_10px_24px_rgba(31,46,61,0.28)] transition-transform duration-150 hover:bg-[#ec5441] active:translate-y-0.5 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f2e3d]"
            >
              <Play className="h-5 w-5 fill-current" />
              Start Race
            </button>
            <p className="rounded bg-[#1f2e3d]/80 px-3.5 py-1.5 text-center text-xs font-semibold tracking-wide text-[#f7f0df]">
              Arrow keys steer · Up full throttle · Space boost · Esc pause
            </p>
            {hud.bestTime !== null && (
              <p className="font-mono-num rounded bg-[#1f2e3d]/70 px-2.5 py-0.5 text-xs font-bold text-[#f7f0df]">
                Best Time · {formatTime(hud.bestTime)}
              </p>
            )}
          </div>
        </div>
      )}

      {/* TOP HUD (active during countdown, racing, finished preview) */}
      {(hud.phase === 'countdown' || hud.phase === 'racing') && (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-20 flex items-start justify-between gap-2 p-3 sm:p-5">
          {/* Position & Race Timer cluster */}
          <div className="flex items-stretch gap-2">
            <div className="flex flex-col justify-center rounded-lg bg-[#1f2e3d]/88 px-3.5 py-2 text-[#f7f0df] shadow-md sm:px-4">
              <div className="flex items-baseline leading-none">
                <span className="font-mono-num text-3xl font-extrabold tracking-tight text-[#ffc83b] sm:text-4xl">
                  {hud.position}
                </span>
                <span className="ml-0.5 text-sm font-bold text-[#f7f0df]">
                  {getOrdinal(hud.position)}
                </span>
                <span className="ml-1.5 font-mono-num text-xs font-semibold text-[#b8c7d4]">
                  /4
                </span>
              </div>
              <div className="mt-1 font-mono-num text-xs font-bold text-[#dce7ef]">
                {formatTime(hud.raceTime)}
              </div>
            </div>
          </div>

          {/* River Progress Strip (hidden on very narrow phones to keep view spacious) */}
          <div className="hidden max-w-xs flex-1 items-center gap-2 rounded-lg bg-[#1f2e3d]/82 px-3 py-2.5 shadow-md sm:flex md:max-w-sm">
            <span className="text-[11px] font-bold tracking-wide text-[#b8c7d4]">Start</span>
            <div className="relative h-2 flex-1 rounded-sm bg-[#324659]">
              <div
                className="absolute inset-y-0 left-0 rounded-sm bg-[#42bdd4]"
                style={{ width: `${Math.round(hud.playerProgress * 100)}%` }}
              />
              {hud.standings.map((entry) => (
                <div
                  key={entry.id}
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 border border-[#1f2e3d]"
                  style={{
                    left: `${Math.min(100, Math.max(0, entry.progress * 100))}%`,
                    width: entry.isPlayer ? 12 : 9,
                    height: entry.isPlayer ? 12 : 9,
                    backgroundColor: entry.colorHex,
                    zIndex: entry.isPlayer ? 5 : 2,
                  }}
                />
              ))}
            </div>
            <Flag className="h-3.5 w-3.5 shrink-0 text-[#ffc83b]" />
          </div>

          {/* Utility Buttons: FX Quality, Mute & Pause */}
          <div className="pointer-events-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => engineRef.current?.toggleHeavyEffects()}
              aria-pressed={hud.heavyEffects}
              aria-label={
                hud.heavyEffects
                  ? 'Turn off heavy effects for slow phones'
                  : 'Turn on heavy effects'
              }
              title={
                hud.heavyEffects
                  ? 'Heavy effects on — tap for fast mode'
                  : 'Fast mode — tap to enable heavy effects'
              }
              className="flex h-10 cursor-pointer items-center gap-1.5 rounded-lg bg-[#1f2e3d]/88 px-2.5 text-xs font-bold text-[#f7f0df] shadow-md transition-transform hover:bg-[#2a3d50] active:scale-95 focus-visible:outline-2 focus-visible:outline-[#ffc83b]"
            >
              <Sparkles
                className={`h-4 w-4 ${hud.heavyEffects ? 'text-[#ffc83b]' : 'text-[#8ea1b3]'}`}
              />
              <span className="hidden sm:inline">{hud.heavyEffects ? 'High' : 'Lite'}</span>
            </button>
            <button
              type="button"
              onClick={() => engineRef.current?.toggleMute()}
              aria-label={hud.muted ? 'Unmute audio' : 'Mute audio'}
              className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg bg-[#1f2e3d]/88 text-[#f7f0df] shadow-md transition-transform hover:bg-[#2a3d50] active:scale-95 focus-visible:outline-2 focus-visible:outline-[#ffc83b]"
            >
              {hud.muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={() => engineRef.current?.togglePause()}
              aria-label="Pause race"
              className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg bg-[#1f2e3d]/88 text-[#f7f0df] shadow-md transition-transform hover:bg-[#2a3d50] active:scale-95 focus-visible:outline-2 focus-visible:outline-[#ffc83b]"
            >
              <Pause className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {/* SPEEDOMETER & BOOST GAUGE */}
      {(hud.phase === 'countdown' || hud.phase === 'racing') && (
        <div
          className={`pointer-events-none fixed z-20 ${
            showTouchControls
              ? 'bottom-5 left-1/2 -translate-x-1/2'
              : 'bottom-5 right-5'
          }`}
        >
          <div className="flex min-w-[126px] flex-col items-end rounded-lg bg-[#1f2e3d]/88 px-4 py-2.5 text-[#f7f0df] shadow-md sm:min-w-[148px]">
            <div className="flex items-baseline gap-1.5 leading-none">
              <span
                className={`font-mono-num text-3xl font-extrabold sm:text-4xl ${
                  hud.boostActive ? 'text-[#ffc83b]' : 'text-[#f7f0df]'
                }`}
              >
                {hud.speedKnots}
              </span>
              <span className="text-xs font-bold text-[#9fb2c2]">kt</span>
            </div>
            {/* Slim Boost Charge Bar */}
            <div className="mt-2 h-2 w-full overflow-hidden rounded-sm bg-[#324659]">
              <div
                className="h-full transition-[width] duration-75"
                style={{
                  width: `${Math.round(hud.boostCharge * 100)}%`,
                  backgroundColor: hud.boostActive
                    ? '#fff08a'
                    : boostReady
                      ? '#ffc83b'
                      : '#42bdd4',
                }}
              />
            </div>
            <div className="mt-1 flex w-full items-center justify-between text-[11px] font-semibold text-[#b8c7d4]">
              <span>Boost</span>
              <span>{hud.boostActive ? 'Active' : boostReady ? 'Ready' : `${Math.round(hud.boostCharge * 100)}%`}</span>
            </div>
          </div>
        </div>
      )}

      {/* TOUCH CONTROLS (automatically displayed on phones/tablets) */}
      {hud.phase === 'racing' && showTouchControls && (
        <>
          {/* Left steering cluster */}
          <div className="pointer-events-auto fixed bottom-5 left-4 z-30 flex items-center gap-2.5">
            <button
              type="button"
              data-active={activeTouch.left ? 'true' : 'false'}
              aria-label="Steer left"
              className="touch-btn flex h-16 w-16 items-center justify-center rounded-xl border-b-4 border-[#15202b] bg-[#1f2e3d]/90 text-[#f7f0df] shadow-lg active:bg-[#2d4154]"
              {...bindTouch('left')}
            >
              <ChevronLeft className="h-9 w-9 stroke-[2.5]" />
            </button>
            <button
              type="button"
              data-active={activeTouch.right ? 'true' : 'false'}
              aria-label="Steer right"
              className="touch-btn flex h-16 w-16 items-center justify-center rounded-xl border-b-4 border-[#15202b] bg-[#1f2e3d]/90 text-[#f7f0df] shadow-lg active:bg-[#2d4154]"
              {...bindTouch('right')}
            >
              <ChevronRight className="h-9 w-9 stroke-[2.5]" />
            </button>
          </div>

          {/* Right action cluster (Brake + Boost) */}
          <div className="pointer-events-auto fixed bottom-5 right-4 z-30 flex items-center gap-2.5">
            <button
              type="button"
              data-active={activeTouch.brake ? 'true' : 'false'}
              aria-label="Brake"
              className="touch-btn flex h-14 w-14 items-center justify-center rounded-xl border-b-4 border-[#15202b] bg-[#1f2e3d]/90 text-xs font-extrabold text-[#f7f0df] shadow-lg active:bg-[#2d4154]"
              {...bindTouch('brake')}
            >
              Slow
            </button>
            <button
              type="button"
              data-active={activeTouch.boost ? 'true' : 'false'}
              aria-label="Boost"
              className={`touch-btn flex h-16 w-16 items-center justify-center rounded-xl border-b-4 shadow-lg ${
                boostReady
                  ? 'border-[#b57c0c] bg-[#f5b82e] text-[#1f2e3d]'
                  : 'border-[#15202b] bg-[#324659]/90 text-[#9fb2c2]'
              }`}
              {...bindTouch('boost')}
            >
              <Zap className="h-7 w-7 fill-current" />
            </button>
          </div>
        </>
      )}

      {/* COUNTDOWN DISPLAY (3 - 2 - 1 - GO!) */}
      {hud.phase === 'countdown' && (
        <div className="pointer-events-none fixed inset-0 z-20 flex items-center justify-center">
          <div className="font-display text-8xl font-extrabold tracking-tight text-[#fffaf0] drop-shadow-[0_6px_0_rgba(31,46,61,0.92)] sm:text-9xl">
            {hud.countdownValue > 0 ? hud.countdownValue : 'GO!'}
          </div>
        </div>
      )}

      {/* PAUSE MODAL */}
      {hud.phase === 'paused' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#1f2e3d]/55 p-4">
          <div className="w-full max-w-xs rounded-xl border-2 border-[#1f2e3d] bg-[#f7f0df] p-6 text-center shadow-2xl">
            <h2 className="font-display text-2xl font-extrabold text-[#1f2e3d]">Paused</h2>
            <p className="mt-1 font-mono-num text-xs font-semibold text-[#5a6c7b]">
              Time · {formatTime(hud.raceTime)} · Position · {hud.position}
              {getOrdinal(hud.position)}
            </p>
            <div className="mt-5 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => engineRef.current?.togglePause()}
                className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-b-4 border-[#9e2b1d] bg-[#e04836] py-2.5 text-sm font-bold text-[#fffaf2] hover:bg-[#ec5441] active:translate-y-0.5"
              >
                <Play className="h-4 w-4 fill-current" />
                Resume
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.startRace()}
                className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-[#1f2e3d] bg-[#fffaf0] py-2.5 text-sm font-bold text-[#1f2e3d] hover:bg-[#ece4d0]"
              >
                <RotateCcw className="h-4 w-4" />
                Restart Race
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.toggleHeavyEffects()}
                aria-pressed={hud.heavyEffects}
                className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-[#cfd7de] bg-[#edf2f5] py-2 text-sm font-bold text-[#1f2e3d] hover:bg-[#e1e9ee]"
              >
                <Sparkles
                  className={`h-4 w-4 ${hud.heavyEffects ? 'text-[#d4930d]' : 'text-[#6c7e8f]'}`}
                />
                {hud.heavyEffects ? 'Heavy Effects: On' : 'Heavy Effects: Off (Fast)'}
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.toggleMute()}
                className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-[#cfd7de] bg-[#edf2f5] py-2 text-sm font-bold text-[#1f2e3d] hover:bg-[#e1e9ee]"
              >
                {hud.muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                {hud.muted ? 'Unmute Audio' : 'Mute Audio'}
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.returnToTitle()}
                className="cursor-pointer py-1.5 text-xs font-bold text-[#5a6c7b] hover:text-[#1f2e3d]"
              >
                Back to Title
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FINISH / PODIUM MODAL */}
      {hud.phase === 'finished' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#1f2e3d]/45 p-4">
          <div className="w-full max-w-sm rounded-xl border-2 border-[#1f2e3d] bg-[#f7f0df] p-6 shadow-2xl">
            <div className="text-center">
              <div className="font-display text-4xl font-extrabold text-[#1f2e3d]">
                {hud.position}
                <span className="text-2xl">{getOrdinal(hud.position)}</span> Place
              </div>
              <p className="mt-1 text-xs font-semibold text-[#5a6c7b]">
                {hud.newBest
                  ? 'New best river time'
                  : hud.position === 1
                    ? 'You won the regatta'
                    : 'Race complete'}
              </p>
            </div>

            {/* Key Stats Strip */}
            <div className="mt-4 grid grid-cols-3 gap-2 border-y border-[#dfd6be] py-3 text-center">
              <div>
                <div className="text-[11px] font-semibold text-[#647483]">Time</div>
                <div className="font-mono-num text-base font-extrabold text-[#1f2e3d]">
                  {formatTime(hud.raceTime)}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold text-[#647483]">Top Speed</div>
                <div className="font-mono-num text-base font-extrabold text-[#1f2e3d]">
                  {hud.topSpeedKnots} kt
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold text-[#647483]">Best</div>
                <div className="font-mono-num text-base font-extrabold text-[#1f2e3d]">
                  {hud.bestTime !== null ? formatTime(hud.bestTime) : '--'}
                </div>
              </div>
            </div>

            {/* 4-Boat Standings */}
            <div className="mt-3 space-y-1.5">
              {hud.standings.map((entry) => (
                <div
                  key={entry.id}
                  className={`flex items-center justify-between rounded-md px-3 py-2 text-sm ${
                    entry.isPlayer
                      ? 'bg-[#1f2e3d] font-bold text-[#f7f0df]'
                      : 'bg-[#eee5ce] font-semibold text-[#1f2e3d]'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono-num w-5 text-xs font-bold opacity-80">
                      {entry.position}.
                    </span>
                    <span
                      className="h-3.5 w-3.5 shrink-0 border border-[#1f2e3d]/40"
                      style={{ backgroundColor: entry.colorHex }}
                    />
                    <span>{entry.name}</span>
                    {entry.isPlayer && (
                      <span className="text-[11px] font-semibold text-[#ffc83b]">You</span>
                    )}
                  </div>
                  <span className="font-mono-num text-xs opacity-90">
                    {entry.finishTime !== null ? formatTime(entry.finishTime) : `${Math.round(entry.progress * 100)}%`}
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => engineRef.current?.startRace()}
                className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border-b-4 border-[#9e2b1d] bg-[#e04836] py-2.5 text-sm font-extrabold text-[#fffaf2] hover:bg-[#ec5441] active:translate-y-0.5"
              >
                <RotateCcw className="h-4 w-4" />
                Race Again
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.returnToTitle()}
                className="cursor-pointer rounded-lg border-2 border-[#1f2e3d] bg-[#fffaf0] px-4 py-2.5 text-sm font-bold text-[#1f2e3d] hover:bg-[#ece4d0]"
              >
                Title
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
