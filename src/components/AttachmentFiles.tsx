import { useState } from "react";
import type { Attachment } from "../../shared/schema";
import {
  prepareFile,
  renameFile,
  splitFilename,
  type AttachmentType,
  type PendingFile,
} from "../data/bookings";
import {
  AttachmentViewer,
  viewerFile,
  type ViewerFile,
} from "./AttachmentViewer";
import { CloseIcon, EditIcon, FileIcon, PlusIcon } from "./icons";
import styles from "./AttachmentFiles.module.css";

/** Unsaved file changes of one item: new files, removed files, and new names for kept files. */
export type FileDraft = {
  added: PendingFile[];
  removed: Attachment[];
  renamed: Record<string, string>;
};

export const EMPTY_FILE_DRAFT: FileDraft = {
  added: [],
  removed: [],
  renamed: {},
};

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function FileBadge({ type }: { type: AttachmentType }) {
  return type === "application/pdf" ? (
    <span className={`${styles.badge} ${styles.pdf}`}>PDF</span>
  ) : (
    <span className={styles.badge}>
      <FileIcon size={18} />
    </span>
  );
}

function RenameField({
  filename,
  onDone,
}: {
  filename: string;
  onDone: (next: string | null) => void;
}) {
  const { base, ext } = splitFilename(filename);
  const [value, setValue] = useState(base);
  return (
    <span className={styles.rename}>
      <input
        className="row-input"
        aria-label={`${filename} 的新名稱`}
        maxLength={255 - ext.length}
        value={value}
        autoFocus
        onFocus={(e) => {
          e.target.select();
        }}
        onChange={(e) => {
          setValue(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onDone(renameFile(filename, value));
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onDone(null);
          }
        }}
        onBlur={() => {
          onDone(renameFile(filename, value));
        }}
      />
      {ext && <small>{ext}</small>}
    </span>
  );
}

/** An item's files: preview, rename, remove and add photos or PDFs. Changes stay in `draft` until saved. */
export function AttachmentFiles({
  existing,
  draft,
  onChange,
}: {
  existing: Attachment[];
  draft: FileDraft;
  onChange: (next: FileDraft) => void;
}) {
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<ViewerFile | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const set = (patch: Partial<FileDraft>) => {
    onChange({ ...draft, ...patch });
  };
  const kept = existing.filter(
    (a) => !draft.removed.some((r) => r.id === a.id),
  );
  const nameOf = (a: Attachment) => draft.renamed[a.id] ?? a.filename;

  function renameButton(id: string, filename: string) {
    return (
      <button
        type="button"
        className="icon-btn"
        aria-label={`重新命名 ${filename}`}
        onClick={() => {
          setRenaming(id);
        }}
      >
        <EditIcon size={16} />
      </button>
    );
  }
  const fileCount = kept.length + draft.added.length;

  async function onFiles(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setFileError(null);
    const added: PendingFile[] = [];
    for (const file of Array.from(files)) {
      try {
        added.push(await prepareFile(file));
      } catch (error) {
        setFileError(
          error instanceof Error ? error.message : "無法讀取這個檔案。",
        );
      }
    }
    setBusy(false);
    onChange({ ...draft, added: [...draft.added, ...added] });
  }

  return (
    <>
      <div className={styles.block}>
        <span className="row-label">
          附件
          {fileCount > 0 && (
            <small className={styles.count}> {fileCount} 個</small>
          )}
        </span>
        {fileCount > 0 && (
          <ul className={styles.files} aria-label="附件">
            {kept.map((a) => (
              <li key={a.id}>
                <FileBadge type={a.content_type} />
                {renaming === a.id ? (
                  <RenameField
                    filename={nameOf(a)}
                    onDone={(next) => {
                      setRenaming(null);
                      if (next !== null)
                        set({ renamed: { ...draft.renamed, [a.id]: next } });
                    }}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.fileName}
                      aria-haspopup="dialog"
                      onClick={() => {
                        setViewing(viewerFile({ ...a, filename: nameOf(a) }));
                      }}
                    >
                      <strong>{nameOf(a)}</strong>
                      <small>
                        {formatSize(a.size)} ·{" "}
                        {nameOf(a) === a.filename
                          ? "點擊預覽"
                          : "儲存後改名，點擊預覽"}
                      </small>
                    </button>
                    {renameButton(a.id, nameOf(a))}
                  </>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`移除 ${nameOf(a)}`}
                  onClick={() => {
                    set({ removed: [...draft.removed, a] });
                  }}
                >
                  <CloseIcon size={16} />
                </button>
              </li>
            ))}
            {draft.added.map((f) => (
              <li key={f.id}>
                <FileBadge type={f.contentType} />
                {renaming === f.id ? (
                  <RenameField
                    filename={f.filename}
                    onDone={(next) => {
                      setRenaming(null);
                      if (next !== null) {
                        set({
                          added: draft.added.map((x) =>
                            x.id === f.id ? { ...x, filename: next } : x,
                          ),
                        });
                      }
                    }}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.fileName}
                      aria-haspopup="dialog"
                      onClick={() => {
                        setViewing({
                          id: f.id,
                          filename: f.filename,
                          contentType: f.contentType,
                          load: () => Promise.resolve(f.blob),
                        });
                      }}
                    >
                      <strong>{f.filename}</strong>
                      <small>
                        {formatSize(f.blob.size)} · 尚未上傳，點擊預覽
                      </small>
                    </button>
                    {renameButton(f.id, f.filename)}
                  </>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`移除 ${f.filename}`}
                  onClick={() => {
                    set({ added: draft.added.filter((x) => x.id !== f.id) });
                  }}
                >
                  <CloseIcon size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className={styles.attach}>
          <input
            type="file"
            className="visually-hidden"
            accept="image/jpeg,image/png,image/webp,application/pdf"
            multiple
            onChange={(e) => {
              void onFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <strong>
            <PlusIcon size={16} />
            {busy ? "處理中…" : "附上截圖或 PDF"}
          </strong>
          <small>JPG、PNG、WebP、PDF</small>
        </label>
        {fileError && (
          <p className="error-text" role="alert">
            {fileError}
          </p>
        )}
      </div>
      <AttachmentViewer
        file={viewing}
        onClose={() => {
          setViewing(null);
        }}
      />
    </>
  );
}
