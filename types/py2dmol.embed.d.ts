/**
 * Supported TypeScript contract for py2Dmol-uw browser embed hosts.
 * Covers embed mounting, clip state, camera v1 serialization, batched updates,
 * synchronized multi-viewer cameras, and viewer disposal.
 */

export type Py2DmolInput = string | ArrayBuffer | ArrayBufferView;

export type Py2DmolMat3 = [
  [number, number, number],
  [number, number, number],
  [number, number, number],
];

export type Py2DmolClipTuple = [number | null, number | null, number];

export type Py2DmolSelector =
  | string
  | number[]
  | {
      chain?: string;
      chains?: string[];
      res?: number | string | Array<number | string>;
      residues?: number | string | Array<number | string>;
      range?: [number, number];
      positions?: number[];
      indices?: number[];
    };

export interface Py2DmolCameraState {
  v: 1;
  rotation: number[][];
  center: [number, number, number] | null;
  extent: number | null;
  aspect: [number, number] | null;
  zoom: number;
  ortho: number;
  clip: Py2DmolClipTuple | null;
  focalLength?: number;
}

export interface Py2DmolCameraPatch {
  v?: 1;
  rotation: number[][];
  center?: [number, number, number] | { x: number; y: number; z: number } | null;
  extent?: number | null;
  aspect?: [number, number] | { x: number; y: number } | null;
  zoom?: number;
  ortho?: number;
  clip?: Py2DmolClipTuple | null;
  clipNear?: number | null;
  clipFar?: number | null;
  clipFade?: number;
  focalLength?: number;
}

export interface Py2DmolGetCameraOptions {
  includeFocalLength?: boolean;
}

export interface Py2DmolSetCameraOptions {
  animate?: boolean;
  durationMs?: number;
  silent?: boolean;
  reason?: string;
  syncReason?: string;
  motion?: boolean;
  motionMs?: number;
  preserveFocalLength?: boolean;
  wholeScene?: boolean;
}

export interface Py2DmolCameraChangeOptions {
  debounceMs?: number;
}

export interface Py2DmolShowOptions {
  controls?: boolean;
  play?: boolean;
  box?: boolean;
  rotate?: boolean | number;
  select?: boolean;
  biounit?: boolean;
  assembly?: boolean | string;
  width?: number;
  height?: number;
  style?: string;
  cameraStorageKey?: string;
  async?: boolean;
  signal?: AbortSignal;
  rendering?: Record<string, unknown>;
  display?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Py2DmolMountGridItem {
  target: string | HTMLElement;
  text?: Py2DmolInput;
  data?: Py2DmolInput;
  options?: Py2DmolShowOptions;
}

export interface Py2DmolMountGridOptions extends Py2DmolShowOptions {
  sliceBudgetMs?: number;
  prewarm?: boolean;
  signal?: AbortSignal;
}

export interface Py2DmolSyncEvent {
  source: Py2DmolViewer;
  camera: Py2DmolCameraState;
  reason: string;
}

export interface Py2DmolSyncCamerasOptions {
  motion?: boolean;
  motionMs?: number;
  syncReason?: string;
  initialSync?: boolean;
  statusThrottleMs?: number;
  stopPeerMomentum?: boolean;
  stopAutoRotate?: boolean;
  isEnabled?: () => boolean;
  onSync?: (event: Py2DmolSyncEvent) => void;
}

export type Py2DmolSyncCleanup = (() => void) & {
  dispose: () => void;
};

export interface Py2DmolViewerState {
  rotation: number[][];
  center: { x: number; y: number; z: number } | null;
  extent: number | null;
  extentAspect: { x: number; y: number } | null;
  zoom: number;
  ortho: number;
  focalLength: number;
  currentFrame: number;
  clipNear?: number | null;
  clipFar?: number | null;
  clipFade?: number;
}

export interface Py2DmolViewer {
  readonly canvas: HTMLCanvasElement | null;
  readonly viewerState: Py2DmolViewerState;
  readonly currentObjectName: string;
  readonly objectsData: Record<string, { viewerState?: Py2DmolViewerState; maxExtent?: number }>;
  clipNear: number | null;
  clipFar: number | null;
  clipFade: number;

  batch<T>(fn: (viewer: this) => T): T;
  render(reason?: string): void;
  noteMotion(ms?: number): void;

  setClipSlab(near: number | null, far: number | null): void;
  setClipFade(fade: number): void;
  clipSlabOn(): boolean;
  clipTo(sel?: Py2DmolSelector | null): this;

  validCamera(cam: unknown): boolean;
  getCamera(opts?: Py2DmolGetCameraOptions): Py2DmolCameraState | null;
  setCamera(state: Py2DmolCameraState | Py2DmolCameraPatch | string, opts?: Py2DmolSetCameraOptions): boolean;
  exportCameraJSON(pretty?: boolean, opts?: Py2DmolGetCameraOptions): string;
  importCameraJSON(jsonStr: string, opts?: Py2DmolSetCameraOptions): boolean;
  onCameraChange(cb: (camera: Py2DmolCameraState, reason?: string) => void, opts?: Py2DmolCameraChangeOptions): () => void;

  dispose(): void;
}

export interface Py2DmolGlobal {
  readonly version: number;
  show(target: string | HTMLElement, text: Py2DmolInput, options?: Py2DmolShowOptions): Py2DmolViewer;
  showAsync(target: string | HTMLElement, text: Py2DmolInput, options?: Py2DmolShowOptions): Promise<Py2DmolViewer>;
  mountGridAsync(items: Py2DmolMountGridItem[], options?: Py2DmolMountGridOptions): Promise<Py2DmolViewer[]>;
  syncCameras(
    viewers: Array<Py2DmolViewer | { renderer?: Py2DmolViewer; _renderer?: Py2DmolViewer }>,
    options?: Py2DmolSyncCamerasOptions,
  ): Py2DmolSyncCleanup;
}

declare global {
  interface Window {
    py2Dmol?: Py2DmolGlobal;
    py2DmolUW?: Py2DmolGlobal;
  }
}
