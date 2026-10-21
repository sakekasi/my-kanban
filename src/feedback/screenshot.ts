import type { Box } from "./types";

interface NativeImageLike {
  toPNG(): Uint8Array;
}

interface WebContentsLike {
  capturePage(): Promise<NativeImageLike>;
}

/** Full-window PNG via Electron's webContents.capturePage, or undefined when unavailable. */
export async function captureWindow(): Promise<Blob | undefined> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as {
      remote?: { getCurrentWebContents(): WebContentsLike };
    };
    const webContents = electron.remote?.getCurrentWebContents();
    if (!webContents) return undefined;
    const image = await webContents.capturePage();
    return new Blob([new Uint8Array(image.toPNG())], { type: "image/png" });
  } catch {
    return undefined;
  }
}

/** Crops a full-window PNG to a screen-space box (in CSS pixels), with some padding. */
export async function cropPng(
  full: Blob,
  box: Box,
  padding = 24,
): Promise<Blob | undefined> {
  const bitmap = await createImageBitmap(full);
  // The capture is in device pixels; the window may be scaled differently from devicePixelRatio.
  const scale = bitmap.width / window.innerWidth;
  const x = Math.max(0, (box.x - padding) * scale);
  const y = Math.max(0, (box.y - padding) * scale);
  const w = Math.min(bitmap.width - x, (box.w + padding * 2) * scale);
  const h = Math.min(bitmap.height - y, (box.h + padding * 2) * scale);
  if (w <= 0 || h <= 0) return undefined;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w);
  canvas.height = Math.round(h);
  canvas.getContext("2d")?.drawImage(bitmap, x, y, w, h, 0, 0, w, h);
  bitmap.close();
  return new Promise((resolve) =>
    canvas.toBlob((b) => resolve(b ?? undefined), "image/png"),
  );
}

/** Captures the window now, optionally cropped to an element (by selector) or a screen box. */
export async function captureOnDemand(request: {
  selector?: string;
  region?: Box;
  padding?: number;
}): Promise<Blob> {
  const full = await captureWindow();
  if (!full) throw new Error("Window capture is unavailable (no Electron webContents).");
  const box = request.selector ? selectorBox(request.selector) : request.region;
  if (!box) return full;
  const cropped = await cropPng(full, box, request.padding);
  if (!cropped) throw new Error("Crop region is outside the window.");
  return cropped;
}

function selectorBox(selector: string): Box {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`No element matches ${selector}`);
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, w: width, h: height };
}
