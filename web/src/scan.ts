import jsQR from "jsqr";

import { interpretQr } from "./qrtext";
import type { QrRead, ScanEntry } from "./qrtext";

export type { ScanEntry };

export type QrScanCallbacks = {
  onCode: (entries: ScanEntry[]) => void;
  onReject: (message: string) => void;
  onError: (message: string) => void;
};

type Session = {
  stop: () => void;
};

type BarcodeHit = {
  rawValue?: string;
};

type BarcodeDetectorLike = {
  detect: (source: CanvasImageSource) => Promise<BarcodeHit[]>;
};

let active: Session | null = null;

export function stopQrScan(): void {
  active?.stop();
  active = null;
}

export function startQrScan(video: HTMLVideoElement, callbacks: QrScanCallbacks): void {
  stopQrScan();
  let stopped = false;
  let stream: MediaStream | null = null;
  let lastReject = "";
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const detector = createDetector();

  const stop = (): void => {
    stopped = true;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }
    stream = null;
    video.srcObject = null;
    if (active?.stop === stop) {
      active = null;
    }
  };

  active = { stop };
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "true");

  if (!navigator.mediaDevices?.getUserMedia) {
    stop();
    callbacks.onError("Camera is not available. Open the site over HTTPS.");
    return;
  }

  void openCamera()
    .then(async (opened) => {
      if (stopped) {
        for (const track of opened.getTracks()) {
          track.stop();
        }
        return;
      }
      stream = opened;
      video.srcObject = opened;
      await video.play();
      await waitForFrame(video);
      while (!stopped) {
        const hit = await readHit(detector, video, canvas, context);
        if (stopped) {
          return;
        }
        if (hit?.kind === "entries") {
          stop();
          callbacks.onCode(hit.entries);
          return;
        }
        if (hit?.kind === "reject" && hit.message !== lastReject) {
          lastReject = hit.message;
          callbacks.onReject(hit.message);
        }
        await nextFrame();
      }
    })
    .catch(() => {
      if (!stopped) {
        stop();
        callbacks.onError("Could not open the camera.");
      }
    });
}

function createDetector(): BarcodeDetectorLike | null {
  const scope = window as Window & {
    BarcodeDetector?: new (options: { formats: string[] }) => BarcodeDetectorLike;
  };
  if (!scope.BarcodeDetector) {
    return null;
  }
  try {
    return new scope.BarcodeDetector({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

async function openCamera(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" } },
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
      throw error;
    }
    return navigator.mediaDevices.getUserMedia({ audio: false, video: true });
  }
}

function waitForFrame(video: HTMLVideoElement): Promise<void> {
  if (video.videoWidth > 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => resolve();
    video.addEventListener("loadeddata", done, { once: true });
    window.setTimeout(done, 1500);
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function readHit(
  detector: BarcodeDetectorLike | null,
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D | null,
): Promise<QrRead | null> {
  const found: QrRead[] = [];
  if (detector) {
    try {
      const codes = await detector.detect(video);
      for (const code of codes) {
        const hit = interpretQr(code.rawValue ?? "");
        if (hit) {
          found.push(hit);
        }
      }
    } catch {
      // The native detector could not read this frame.
    }
  }
  const fallback = readWithJsQr(video, canvas, context);
  if (fallback) {
    found.push(fallback);
  }
  return found.find((hit) => hit.kind === "entries") ?? found[0] ?? null;
}

function readWithJsQr(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D | null,
): QrRead | null {
  if (!context || video.videoWidth === 0 || video.videoHeight === 0) {
    return null;
  }
  const full = sample(video, canvas, context, 0, 0, video.videoWidth, video.videoHeight);
  const cropX = Math.floor(video.videoWidth * 0.2);
  const cropY = Math.floor(video.videoHeight * 0.2);
  const crop = sample(
    video,
    canvas,
    context,
    cropX,
    cropY,
    Math.floor(video.videoWidth * 0.6),
    Math.floor(video.videoHeight * 0.6),
  );
  return [full, crop].find((hit) => hit?.kind === "entries") ?? full ?? crop;
}

function sample(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  sourceX: number,
  sourceY: number,
  sourceWidth: number,
  sourceHeight: number,
): QrRead | null {
  if (sourceWidth < 1 || sourceHeight < 1) {
    return null;
  }
  const scale = Math.min(1, 900 / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.floor(sourceWidth * scale));
  const height = Math.max(1, Math.floor(sourceHeight * scale));
  canvas.width = width;
  canvas.height = height;
  context.drawImage(video, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
  const image = context.getImageData(0, 0, width, height);
  const code = jsQR(image.data, width, height, { inversionAttempts: "attemptBoth" });
  if (!code) {
    return null;
  }
  return interpretQr(code.data);
}
