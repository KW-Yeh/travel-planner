import { useEffect, useRef, useState } from "react";
import type { Attachment } from "../../shared/schema";
import { loadAttachmentBlob } from "../data/bookings";
import { CloseIcon } from "./icons";
import styles from "./AttachmentViewer.module.css";

export type ViewerFile = {
  id: string;
  filename: string;
  contentType: string;
  load: () => Promise<Blob | null>;
};

export function viewerFile(att: Attachment): ViewerFile {
  return { id: att.id, filename: att.filename, contentType: att.content_type, load: () => loadAttachmentBlob(att) };
}

type Props = { file: ViewerFile | null; onClose: () => void };

/**
 * Full-screen preview for a booking's screenshot or PDF. Phones cannot open a local file in a
 * new tab (and installed apps have no tabs at all), so files are shown in place, with share
 * and download to hand them to other apps such as a wallet or file manager.
 */
export function AttachmentViewer({ file, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (file && !dialog.open) dialog.showModal();
    if (!file && dialog.open) dialog.close();
  }, [file]);

  // The page behind a modal must not scroll along with the preview on touch screens.
  useEffect(() => {
    if (!file) return;
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = previous;
    };
  }, [file]);

  return (
    <dialog ref={ref} className={styles.dialog} aria-label={file ? `預覽 ${file.filename}` : "預覽附件"} onClose={onClose}>
      {file && <ViewerBody key={file.id} file={file} onClose={onClose} />}
    </dialog>
  );
}

type Loaded = { status: "loading" } | { status: "missing" } | { status: "ready"; blob: Blob; url: string };

function ViewerBody({ file, onClose }: { file: ViewerFile; onClose: () => void }) {
  const [state, setState] = useState<Loaded>({ status: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const isPdf = file.contentType === "application/pdf";

  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    file.load().then(
      (blob) => {
        if (cancelled) return;
        if (!blob) {
          setState({ status: "missing" });
          return;
        }
        url = URL.createObjectURL(blob);
        setState({ status: "ready", blob, url });
      },
      () => {
        if (!cancelled) setState({ status: "missing" });
      },
    );
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);

  const shareFile = state.status === "ready" ? new File([state.blob], file.filename, { type: file.contentType }) : null;
  const canShare = shareFile !== null && typeof navigator.canShare === "function" && navigator.canShare({ files: [shareFile] });

  async function share() {
    if (!shareFile) return;
    try {
      await navigator.share({ files: [shareFile], title: file.filename });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setNotice("無法分享，請改用下載。");
    }
  }

  return (
    <div className={styles.frame}>
      <header className={styles.header}>
        <div className={styles.titles}>
          <strong title={file.filename}>{file.filename}</strong>
          <small>{isPdf ? "PDF" : "圖片"}</small>
        </div>
        <button type="button" className="icon-btn" aria-label="關閉預覽" autoFocus onClick={onClose}>
          <CloseIcon size={20} />
        </button>
      </header>

      <div className={styles.body}>
        {state.status === "loading" && <p className={styles.message}>載入中…</p>}
        {state.status === "missing" && <p className={styles.message}>這個附件還沒下載到這台裝置，連線後再試。</p>}
        {state.status === "ready" &&
          (isPdf ? <PdfPages blob={state.blob} /> : <img className={styles.image} src={state.url} alt={file.filename} />)}
      </div>

      {state.status === "ready" && (
        <footer className={styles.footer}>
          {notice && (
            <p className={styles.notice} role="status">
              {notice}
            </p>
          )}
          <div className={styles.actions}>
            {canShare && (
              <button type="button" className="btn btn-primary" onClick={() => void share()}>
                分享或儲存
              </button>
            )}
            <a className={`btn ${canShare ? "btn-quiet" : "btn-primary"}`} href={state.url} download={file.filename}>
              下載
            </a>
            <a className={`btn btn-quiet ${styles.newTab}`} href={state.url} target="_blank" rel="noopener noreferrer">
              在新分頁開啟
            </a>
          </div>
        </footer>
      )}
    </div>
  );
}

function PdfPages({ blob }: { blob: Blob }) {
  const ref = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const [{ renderPdf }, data] = await Promise.all([import("./pdf"), blob.arrayBuffer()]);
        await renderPdf(data, container, controller.signal);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => {
      controller.abort();
      container.replaceChildren();
    };
  }, [blob]);

  return (
    <>
      {failed && <p className={styles.message}>無法預覽這個 PDF，請改用下載或分享。</p>}
      <div ref={ref} className={styles.pages} hidden={failed} />
    </>
  );
}
