export type GamePhase = 'title' | 'countdown' | 'racing' | 'paused' | 'finished';

export interface BoatLivery {
  id: string;
  name: string;
  number: string;
  hullColor: number;
  hullHex: string;
  deckColor: number;
  stripeColor: number;
  stripeHex: string;
  trimColor: number;
  capColor: number;
  pennantColor: number;
  isPlayer: boolean;
}

export interface StandingEntry {
  id: string;
  name: string;
  number: string;
  colorHex: string;
  stripeHex: string;
  isPlayer: boolean;
  position: number;
  progress: number; // 0..1
  finished: boolean;
  finishTime: number | null;
}

export interface HudSnapshot {
  phase: GamePhase;
  countdownValue: number; // 3, 2, 1, 0 (GO!)
  position: number; // 1..4
  speedKnots: number;
  speedRatio: number; // 0..1.35
  boostCharge: number; // 0..1
  boostActive: boolean;
  raceTime: number;
  topSpeedKnots: number;
  bestTime: number | null;
  newBest: boolean;
  muted: boolean;
  playerProgress: number; // 0..1
  standings: StandingEntry[];
  gateFlash: number; // 0..1 brief non-blocking flash counter
  bumpFlash: number; // 0..1 brief non-blocking bump indicator
  isTouchDevice: boolean;
  heavyEffects: boolean;
}

export interface InputState {
  left: boolean;
  right: boolean;
  throttle: boolean;
  brake: boolean;
  boost: boolean;
}

export const BOAT_LIVERIES: BoatLivery[] = [
  {
    id: 'player',
    name: 'Sunfire',
    number: '01',
    hullColor: 0xe04836,
    hullHex: '#e04836',
    deckColor: 0xf7f0df,
    stripeColor: 0xf5b82e,
    stripeHex: '#f5b82e',
    trimColor: 0x1f2e3d,
    capColor: 0x1f2e3d,
    pennantColor: 0xf5b82e,
    isPlayer: true,
  },
  {
    id: 'rival-1',
    name: 'Kingfisher',
    number: '02',
    hullColor: 0x2b6cb0,
    hullHex: '#2b6cb0',
    deckColor: 0xf4f7fa,
    stripeColor: 0x56b4e9,
    stripeHex: '#56b4e9',
    trimColor: 0x1a365d,
    capColor: 0xf4f7fa,
    pennantColor: 0x56b4e9,
    isPlayer: false,
  },
  {
    id: 'rival-2',
    name: 'Meadowlark',
    number: '03',
    hullColor: 0xe09f24,
    hullHex: '#e09f24',
    deckColor: 0xfff8e6,
    stripeColor: 0x2f7a4d,
    stripeHex: '#2f7a4d',
    trimColor: 0x2d3436,
    capColor: 0x2f7a4d,
    pennantColor: 0x2f7a4d,
    isPlayer: false,
  },
  {
    id: 'rival-3',
    name: 'Pinecrest',
    number: '04',
    hullColor: 0x238b72,
    hullHex: '#238b72',
    deckColor: 0xeee2c8,
    stripeColor: 0xe87a5d,
    stripeHex: '#e87a5d',
    trimColor: 0x1e3a34,
    capColor: 0xe87a5d,
    pennantColor: 0xe87a5d,
    isPlayer: false,
  },
];
