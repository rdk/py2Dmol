import type {
  Py2DmolCameraState,
  Py2DmolClipTuple,
  Py2DmolGlobal,
  Py2DmolMountGridItem,
  Py2DmolShowOptions,
  Py2DmolSyncCleanup,
  Py2DmolViewer,
} from '../../types/py2dmol.embed';

declare const hostEl: HTMLElement;
declare const hostEl2: HTMLElement;
declare const cifText: string;

export async function verifyHostInterface(py2dmol: Py2DmolGlobal): Promise<void> {
  const controller = new AbortController();
  const showOpts: Py2DmolShowOptions = {
    controls: false,
    play: false,
    box: false,
    rotate: false,
    signal: controller.signal,
  };

  const syncViewer: Py2DmolViewer = py2dmol.show(hostEl, cifText, showOpts);
  const asyncViewer: Py2DmolViewer = await py2dmol.showAsync(hostEl2, cifText, {
    biounit: true,
    signal: controller.signal,
  });

  const gridItems: Py2DmolMountGridItem[] = [
    { target: hostEl, text: cifText, options: { signal: controller.signal } },
    { target: hostEl2, data: new Uint8Array([1, 2, 3]) },
  ];
  const gridViewers: Py2DmolViewer[] = await py2dmol.mountGridAsync(gridItems, {
    sliceBudgetMs: 8,
    prewarm: true,
    signal: controller.signal,
  });

  const cleanup: Py2DmolSyncCleanup = py2dmol.syncCameras([syncViewer, asyncViewer, ...gridViewers], {
    motion: true,
    motionMs: 160,
    onSync: ({ camera }) => {
      const syncedClip: Py2DmolClipTuple | null = camera.clip;
      void syncedClip;
    },
  });

  syncViewer.batch((v) => {
    v.setClipSlab(12, -12);
    v.setClipSlab(null, null);
    v.setClipFade(0.25);
    v.render('camera-sync');
  });

  const cam: Py2DmolCameraState | null = syncViewer.getCamera({ includeFocalLength: false });
  if (cam) {
    const clipVal: [number | null, number | null, number] | null = cam.clip;
    void clipVal;
    const applied: boolean = asyncViewer.setCamera(cam, { animate: false, silent: true });
    void applied;
  }

  const nullSlabApplied: boolean = asyncViewer.setCamera(
    {
      v: 1,
      rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      center: null,
      extent: null,
      aspect: null,
      zoom: 1.0,
      ortho: 0.5,
      clip: [null, null, 0.2],
    },
    { animate: false }
  );
  void nullSlabApplied;

  const exported: string = syncViewer.exportCameraJSON(true);
  const imported: boolean = asyncViewer.importCameraJSON(exported, { animate: false });
  void imported;

  cleanup.dispose();
  cleanup();
  syncViewer.dispose();
  asyncViewer.dispose();
}

export function checkGlobalWindowTyping(): Py2DmolGlobal | undefined {
  return window.py2Dmol ?? window.py2DmolUW;
}

// Negative compile-time checks: object-form clip & invalid tuple lengths must fail strict tsc.
const badObjectClip: Py2DmolCameraState = {
  v: 1,
  rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  center: null,
  extent: null,
  aspect: null,
  zoom: 1,
  ortho: 0.5,
  // @ts-expect-error object-form clip must be rejected by Py2DmolCameraState
  clip: { near: 10, far: -10, fade: 0.1 },
};
void badObjectClip;

// @ts-expect-error 2-element clip tuple is incomplete (fade element required)
const badShortTuple: Py2DmolClipTuple = [10, -10];
void badShortTuple;
