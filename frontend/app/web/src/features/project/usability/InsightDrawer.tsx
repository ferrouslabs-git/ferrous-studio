// The insight form, as a drawer on the right: what the insight is, how severe,
// the recommendation, supporting quotes, a clip and annotated screenshots.
// Opened from the Observations, Answers and Insights & recommendations tabs.
//
// Everything is edited locally and written on Save, in order: the insight
// itself (created first when new, so media have somewhere to go), then media
// removed, then the clip, then new screenshots one at a time. If an upload
// fails the drawer stays open on the insight as saved so far, and Save again
// sends only what is still outstanding -- it never creates a second insight.
import { FormEvent, useEffect, useRef, useState } from "react";
import { Drawer } from "../../../components/Drawer";
import { errorMessage } from "../../../core/api";
import { ScreenshotField, ScreenshotItem } from "../../screenshot/ScreenshotField";
import {
  addInsight,
  CLIP_EXTENSIONS,
  Findings,
  Insight,
  removeClip,
  removeScreenshot,
  Severity,
  updateInsight,
  uploadInsightMedia,
} from "./usabilityApi";

const SEVERITIES: { value: Severity; label: string }[] = [
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

type Draft = { text: string; participant_id: string | null };

export function InsightDrawer({
  projectId,
  studyId,
  insight,
  participants,
  onClose,
  onSaved,
}: {
  projectId: string;
  studyId: string;
  /** Null for a new insight. */
  insight: Insight | null;
  participants: { id: string; code: string }[];
  onClose: () => void;
  onSaved: (findings: Findings, insightId: string) => void;
}) {
  // The insight as saved so far: set once a new one has been created.
  const [savedId, setSavedId] = useState<string | null>(insight?.id ?? null);
  const [title, setTitle] = useState(insight?.title ?? "");
  const [severity, setSeverity] = useState<Severity | "">(insight?.severity ?? "");
  const [recommendation, setRecommendation] = useState(insight?.recommendation ?? "");
  const [quotes, setQuotes] = useState<Draft[]>(
    insight?.quotes.map((q) => ({ text: q.text, participant_id: q.participant_id })) ?? [],
  );
  const [quoteText, setQuoteText] = useState("");
  const [quoteWho, setQuoteWho] = useState("");
  const [clip, setClip] = useState(insight?.clip ?? null);
  const [clipFile, setClipFile] = useState<File | null>(null);
  const [shots, setShots] = useState<ScreenshotItem[]>([]);
  const [removedShots, setRemovedShots] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clipInput = useRef<HTMLInputElement>(null);
  const shotsRef = useRef(shots);
  shotsRef.current = shots;

  // Saved screenshots arrive as bitmaps drawn into canvases (the CSP allows
  // no remote <img>), marked "saved" so they can still be removed.
  useEffect(() => {
    let live = true;
    for (const shot of insight?.screenshots ?? []) {
      if (!shot.url) continue;
      void fetch(shot.url)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
        .then(async (blob) => {
          const bitmap = await createImageBitmap(blob);
          if (!live) return bitmap.close();
          const file = new File([blob], shot.name, { type: shot.type });
          setShots((cur) => (cur.some((s) => s.id === shot.id) ? cur : [...cur, { id: shot.id, file, bitmap, status: "saved" }]));
        })
        .catch(() => {
          /* a screenshot that will not load must not stop the form opening */
        });
    }
    // Bitmaps are freed in `close`, not here: a cleanup also runs on a
    // development remount while this state (and its bitmaps) lives on, and a
    // closed bitmap throws when a thumbnail draws it.
    return () => {
      live = false;
    };
    // Only on open: the drawer is keyed by the insight it edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    for (const s of shotsRef.current) s.bitmap.close();
    onClose();
  };

  const addQuote = () => {
    if (!quoteText.trim()) return;
    setQuotes((cur) => [...cur, { text: quoteText.trim(), participant_id: quoteWho || null }]);
    setQuoteText("");
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("Say what the insight is.");
      return;
    }
    setSaving(true);
    setError(null);
    // A quote typed but not yet added goes in too.
    const allQuotes = quoteText.trim() ? [...quotes, { text: quoteText.trim(), participant_id: quoteWho || null }] : quotes;
    const fields = { title: title.trim(), severity, recommendation, quotes: allQuotes };
    let id = savedId;
    let latest: Findings | null = null;
    try {
      if (id) {
        latest = await updateInsight(projectId, studyId, id, fields);
      } else {
        latest = await addInsight(projectId, studyId, fields);
        id = latest.created ?? null;
        if (!id) throw new Error("The insight was not created.");
        setSavedId(id);
      }
      setQuotes(allQuotes);
      setQuoteText("");

      for (const shotId of removedShots) latest = await removeScreenshot(projectId, studyId, id, shotId);
      setRemovedShots([]);
      if (clipFile) {
        latest = await uploadInsightMedia(projectId, studyId, id, "clip", clipFile);
        setClipFile(null);
      } else if (!clip && insight?.clip) {
        latest = await removeClip(projectId, studyId, id);
      }

      let failed = 0;
      for (const shot of shotsRef.current) {
        if (shot.status !== "queued" && shot.status !== "failed") continue;
        setShots((cur) => cur.map((s) => (s.id === shot.id ? { ...s, status: "uploading", error: undefined } : s)));
        try {
          latest = await uploadInsightMedia(projectId, studyId, id, "screenshots", shot.file);
          // Take on the stored screenshot's id, so removing it later removes it there.
          const kept = latest.insights.find((i) => i.id === id)?.screenshots ?? [];
          const stored = kept[kept.length - 1]?.id ?? shot.id;
          setShots((cur) => cur.map((s) => (s.id === shot.id ? { ...s, id: stored, status: "saved" } : s)));
        } catch (err) {
          failed += 1;
          setShots((cur) => cur.map((s) => (s.id === shot.id ? { ...s, status: "failed", error: errorMessage(err) } : s)));
        }
      }
      if (failed > 0) {
        setError(`${failed} screenshot${failed === 1 ? "" : "s"} did not upload. Save again to retry.`);
        onSaved(latest, id);
        return;
      }
      onSaved(latest, id);
      close();
    } catch (err) {
      setError(errorMessage(err));
      if (latest && id) onSaved(latest, id);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open
      title={insight ? "Edit insight" : "Add insight"}
      onClose={close}
      onSubmit={save}
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={close} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      {error && (
        <div className="usab-warning" role="alert">
          {error}
        </div>
      )}
      <label className="drawer-field">
        <span className="drawer-field-label">Insight</span>
        <textarea className="input textarea" rows={2} value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="drawer-field">
        <span className="drawer-field-label">Severity</span>
        <select className="input" value={severity} onChange={(e) => setSeverity(e.target.value as Severity | "")}>
          <option value="">None</option>
          {SEVERITIES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <label className="drawer-field">
        <span className="drawer-field-label">Recommendation</span>
        <textarea
          className="input textarea"
          rows={4}
          value={recommendation}
          onChange={(e) => setRecommendation(e.target.value)}
        />
      </label>

      <div className="drawer-field">
        <span className="drawer-field-label">Supporting quotes</span>
        {quotes.length > 0 && (
          <ul className="usab-quotes">
            {quotes.map((q, i) => (
              <li key={i}>
                <blockquote>“{q.text}”</blockquote>
                <span className="muted">
                  {participants.find((p) => p.id === q.participant_id)?.code ?? "Unattributed"}
                </span>
                <button
                  type="button"
                  className="btn icon"
                  aria-label={`Remove quote ${i + 1}`}
                  title="Remove"
                  onClick={() => setQuotes((cur) => cur.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="usab-add-quote">
          <textarea
            className="input textarea"
            rows={2}
            placeholder="Add a quote"
            aria-label="New quote"
            value={quoteText}
            onChange={(e) => setQuoteText(e.target.value)}
          />
          <div className="row">
            <select className="input" aria-label="Said by" value={quoteWho} onChange={(e) => setQuoteWho(e.target.value)}>
              <option value="">Unattributed</option>
              {participants.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code}
                </option>
              ))}
            </select>
            <button type="button" className="btn small" disabled={!quoteText.trim()} onClick={addQuote}>
              Add quote
            </button>
          </div>
        </div>
      </div>

      <div className="drawer-field">
        <span className="drawer-field-label">Clip</span>
        {clip?.url && !clipFile && (
          <video className="usab-clip" controls preload="metadata" src={clip.url} aria-label={clip.name} />
        )}
        {(clipFile || (clip && !clip.url)) && <span className="mono">{clipFile?.name ?? clip?.name}</span>}
        <div className="row">
          <input
            ref={clipInput}
            type="file"
            accept={CLIP_EXTENSIONS}
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) setClipFile(file);
            }}
          />
          <button type="button" className="btn small ghost" onClick={() => clipInput.current?.click()}>
            {clip || clipFile ? "Replace clip" : "Add clip"}
          </button>
          {(clip || clipFile) && (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => {
                setClipFile(null);
                setClip(null);
              }}
            >
              Remove clip
            </button>
          )}
        </div>
      </div>

      <div className="drawer-field">
        <span className="drawer-field-label">Screenshots</span>
        <ScreenshotField
          note={false}
          items={shots}
          disabled={saving}
          onAdd={(file, bitmap) =>
            setShots((cur) => [...cur, { id: `new-${Date.now()}-${cur.length}`, file, bitmap, status: "queued" }])
          }
          onRemove={(shotId) => {
            const going = shotsRef.current.find((s) => s.id === shotId);
            if (!going) return;
            going.bitmap.close();
            if (going.status === "saved") setRemovedShots((r) => [...r, shotId]);
            setShots((cur) => cur.filter((s) => s.id !== shotId));
          }}
        />
      </div>
    </Drawer>
  );
}
