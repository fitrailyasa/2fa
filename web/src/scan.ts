import jsQR from "jsqr";

export type QrScanCallbacks = {
  onCode: (text: string) => void;
  onReject: (message: string) => void;
  onError: (message: string) => void;
};

type Session = {
  stop: () => void;
};

let active: Session | null = null;

export function stopQrScan(): void {
  active?.stop();
  active = null;
}

export function startQrScan(video: HTMLVideoElement, callbacks: QrScanCallbacks): void {
  stopQrScan();
  let stopped = false;
  let frame = 0;
  let stream: MediaStream | null = null;
  let lastReject = "";
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });

  const stop = (): void => {
    stopped = true;
    window.cancelAnimationFrame(frame);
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

  if (!navigator.mediaDevices?.getUserMedia) {
    stop();
    callbacks.onError("Camera is not available. Open the site over HTTPS.");
    return;
  }

  void navigator.mediaDevices
    .getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" } },
    })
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
      const tick = (): void => {
        if (stopped) {
          return;
        }
        readFrame(video, canvas, context, lastReject, callbacks, stop, (value) => {
          lastReject = value;
        });
        frame = window.requestAnimationFrame(tick);
      };
      frame = window.requestAnimationFrame(tick);
    })
    .catch(() => {
      if (!stopped) {
        stop();
        callbacks.onError("Camera is not available.");
      }
    });
}

function readFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D | null,
  lastReject: string,
  callbacks: QrScanCallbacks,
  stop: () => void,
  setReject: (value: string) => void,
): void {
  if (!context || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return;
  }
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width === 0 || height === 0) {
    return;
  }
  const scale = Math.min(1, 640 / Math.max(width, height));
  const targetWidth = Math.max(1, Math.floor(width * scale));
  const targetHeight = Math.max(1, Math.floor(height * scale));
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  context.drawImage(video, 0, 0, targetWidth, targetHeight);
  const image = context.getImageData(0, 0, targetWidth, targetHeight);
  const code = jsQR(image.data, targetWidth, targetHeight, { inversionAttempts: "dontInvert" });
  if (!code) {
    return;
  }
  if (code.data.startsWith("otpauth://")) {
    stop();
    callbacks.onCode(code.data);
    return;
  }
  if (code.data !== lastReject) {
    setReject(code.data);
    callbacks.onReject("This QR code is not an otpauth URI.");
  }
}
