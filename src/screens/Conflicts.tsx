import { useLiveQuery } from "dexie-react-hooks";
import { useId, useState } from "react";
import { useNavigate } from "react-router";
import { buildConflictView, type ConflictView, type GroupView } from "../data/conflictView";
import { listConflicts, resolveConflict } from "../sync/conflicts";
import { DELETED_GROUP, type Choice } from "../sync/merge";
import styles from "./Conflicts.module.css";

type Option = { value: Choice; title: string; detail: string; notes: string[]; disabled?: string };

function optionsFor(group: GroupView, { revives, lost }: Pick<ConflictView, "revives" | "lost">): Option[] {
  if (group.group === DELETED_GROUP) {
    const side = (value: "local" | "cloud", deleted: boolean): Option => ({
      value,
      title: deleted ? "刪除" : value === "local" ? "保留這台裝置的修改" : "保留雲端的修改",
      detail: value === "local" ? "這台裝置" : "雲端",
      notes: deleted
        ? []
        : [
            ...(revives[value].length > 0 ? [`會一起恢復${revives[value].join("、")}`] : []),
            ...(lost[value].length > 0 ? [`${lost[value].join("、")}的檔案已刪除，無法恢復`] : []),
          ],
    });
    return [side("local", group.local === "刪除"), side("cloud", group.cloud === "刪除")];
  }
  const options: Option[] = [
    { value: "local", title: "這台裝置", detail: group.local, notes: [] },
    { value: "cloud", title: "雲端", detail: group.cloud, notes: [] },
  ];
  if (group.joinable) {
    options.push({
      value: "both",
      title: "兩段都保留",
      detail: group.joined ?? "",
      notes: [],
      ...(group.joined === null ? { disabled: "合併後超過字數上限" } : {}),
    });
  }
  return options;
}

function ConflictCard({ view }: { view: ConflictView }) {
  const ids = useId();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState(false);
  const ready = view.groups.every((g) => choices[g.group] !== undefined);

  async function apply() {
    setBusy(true);
    try {
      await resolveConflict(view.table, view.id, choices);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.card} aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className={styles.title}>
        {view.title}
      </h2>
      {view.groups.map((group) => (
        <fieldset key={group.group} className={styles.fieldset}>
          <legend className="group-caption">{group.label}</legend>
          <div className="group glass">
            {optionsFor(group, view).map((option) => (
              <label key={option.value} className={`${styles.option} ${option.disabled ? styles.disabled : ""}`}>
                <input
                  type="radio"
                  name={`${ids}-${group.group}`}
                  value={option.value}
                  disabled={option.disabled !== undefined}
                  checked={choices[group.group] === option.value}
                  onChange={() => {
                    setChoices((prev) => ({ ...prev, [group.group]: option.value }));
                  }}
                />
                <span className={styles.optionText}>
                  <strong>{option.title}</strong>
                  <span className={styles.value}>{option.disabled ?? option.detail}</span>
                  {option.notes.map((note) => (
                    <small key={note}>{note}</small>
                  ))}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <button type="button" className="btn btn-primary btn-block" disabled={!ready || busy} onClick={() => void apply()}>
        套用
      </button>
    </section>
  );
}

export function Conflicts() {
  const navigate = useNavigate();
  const views = useLiveQuery(async () => Promise.all((await listConflicts()).map((c) => buildConflictView(c))), []);
  const canGoBack = ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

  return (
    <div className="screen">
      <header className="topbar glass">
        <button
          type="button"
          className="topbar-text-btn"
          onClick={() => {
            if (canGoBack) void navigate(-1);
            else void navigate("/", { replace: true });
          }}
        >
          返回
        </button>
        <h1 className="topbar-center">需要你決定</h1>
        <span className={styles.balance} aria-hidden="true" />
      </header>
      <main className="form">
        {views === undefined ? null : views.length === 0 ? (
          <p className="empty">沒有需要決定的資料。</p>
        ) : (
          <>
            <p className="hint">這些資料在這台裝置和雲端都被改過，而且改得不一樣。每一項選好要留下哪個版本後按「套用」。</p>
            {views.map((view) => (
              <ConflictCard key={`${view.table}/${view.id}`} view={view} />
            ))}
          </>
        )}
      </main>
    </div>
  );
}
