// Loaded only when a PDF is opened, so pdf.js never weighs on the first page load.
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

/** Canvas pixels are capped so a phone never allocates a huge bitmap for one page. */
const MAX_CANVAS_WIDTH = 2000;

/**
 * Draws every page of a PDF as a canvas inside `container`, one after another, sized to the
 * container's width. Mobile browsers cannot show PDFs inline, so the app renders them itself.
 */
export async function renderPdf(data: ArrayBuffer, container: HTMLElement, signal: AbortSignal): Promise<void> {
  const task = getDocument({ data });
  signal.addEventListener("abort", () => void task.destroy(), { once: true });
  const pdf = await task.promise;
  const ratio = window.devicePixelRatio || 1;

  for (let n = 1; n <= pdf.numPages; n++) {
    if (signal.aborted) return;
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const cssWidth = Math.max(1, container.clientWidth);
    const scale = Math.min((cssWidth * ratio) / base.width, MAX_CANVAS_WIDTH / base.width);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `第 ${n} 頁，共 ${pdf.numPages} 頁`);
    container.append(canvas);
    await page.render({ canvas, viewport }).promise;
    page.cleanup();
  }
}
