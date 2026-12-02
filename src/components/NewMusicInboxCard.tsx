import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderInput,
  Loader2,
  Power,
  RefreshCw,
} from 'lucide-react';
import { useState } from 'react';
import { InboxImportItem, InboxStatus } from '../types/lydra';

interface NewMusicInboxCardProps {
  inboxStatus: InboxStatus | null;
  inboxBusy: boolean;
  compact?: boolean;
  onToggleInbox: (enabled: boolean) => void;
  onTriggerInboxProcess: () => void;
}

function getClassBadge(cls: InboxImportItem['classification']): { label: string; className: string } {
  if (cls === 'dj_remix') {
    return { label: 'DJ-Remix / Edit', className: 'bg-sky-400/15 text-sky-300 border-sky-400/30' };
  }
  if (cls === 'duplicate') {
    return { label: 'Duplikat', className: 'bg-amber-400/15 text-amber-300 border-amber-400/30' };
  }
  if (cls === 'review') {
    return { label: 'Review', className: 'bg-amber-400/15 text-amber-300 border-amber-400/30' };
  }
  return { label: 'Einsortiert', className: 'bg-emerald-400/15 text-emerald-300 border-emerald-400/30' };
}

export function NewMusicInboxCard({
  inboxStatus,
  inboxBusy,
  compact = false,
  onToggleInbox,
  onTriggerInboxProcess,
}: NewMusicInboxCardProps) {
  const [historyOpen, setHistoryOpen] = useState(false);

  const folderName = inboxStatus?.folderName || 'New Musik';
  const enabled = inboxStatus?.enabled ?? true;
  const processing = Boolean(inboxStatus?.processing || inboxBusy);
  const pollSec = inboxStatus?.pollIntervalSec || 10;
  const totalImported = inboxStatus?.totalImportedCount || 0;
  const pendingCount = inboxStatus?.pendingCount || 0;
  const recentImports = inboxStatus?.recentImports ?? [];

  return (
    <section
      className={`rounded-2xl bg-studio-surface border border-studio-border ${
        compact ? 'p-4' : 'p-4 sm:p-5'
      } space-y-3`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div
            className={`h-10 w-10 rounded-xl border flex items-center justify-center shrink-0 ${
              enabled
                ? 'bg-emerald-400/12 border-emerald-400/30 text-emerald-300'
                : 'bg-studio-bg border-studio-border text-slate-400'
            }`}
          >
            {processing ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <FolderInput className="h-5 w-5" />
            )}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Drop-Ordner{' '}
                <span className="font-mono text-sky-300">{folderName}/</span>
              </h3>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                  processing
                    ? 'bg-sky-400/15 text-sky-300 border-sky-400/35'
                    : enabled
                      ? 'bg-emerald-400/12 text-emerald-300 border-emerald-400/30'
                      : 'bg-studio-bg text-slate-400 border-studio-border'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    processing
                      ? 'bg-sky-400 animate-pulse'
                      : enabled
                        ? 'bg-emerald-400'
                        : 'bg-slate-500'
                  }`}
                />
                {processing
                  ? 'Sortiert neue Musik …'
                  : enabled
                    ? `Auto-Import aktiv · alle ${pollSec} s`
                    : 'Auto-Import pausiert'}
              </span>
              {pendingCount > 0 && !processing && (
                <span className="font-mono text-[11px] px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300 border border-amber-400/30">
                  {pendingCount} wartend
                </span>
              )}
            </div>

            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              Neue Dateien oder ganze Alben einfach in{' '}
              <code className="font-mono text-[11px] text-slate-200 bg-studio-bg px-1.5 py-0.5 rounded border border-studio-border">
                {inboxStatus?.folderPath || `/music/${folderName}`}
              </code>{' '}
              ziehen — Lydra scannt, taggt (Cover &amp; Lyrics) und sortiert sie vollautomatisch ein.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto shrink-0">
          <button
            type="button"
            onClick={() => onToggleInbox(!enabled)}
            title={enabled ? 'Automatische Überwachung pausieren' : 'Automatische Überwachung aktivieren'}
            className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[42px] sm:min-h-[38px] rounded-xl border text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
              enabled
                ? 'bg-emerald-400/10 border-emerald-400/35 text-emerald-300 hover:bg-emerald-400/18'
                : 'bg-studio-bg border-studio-border text-slate-300 hover:bg-studio-elevated'
            }`}
          >
            <Power className="h-3.5 w-3.5" />
            <span>{enabled ? 'Aktiv' : 'Pausiert'}</span>
          </button>

          <button
            type="button"
            onClick={onTriggerInboxProcess}
            disabled={processing}
            className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[42px] sm:min-h-[38px] rounded-xl bg-studio-elevated border border-studio-border hover:border-sky-400/50 text-xs font-medium text-slate-100 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-sky-400 ${processing ? 'animate-spin' : ''}`} />
            <span>Jetzt prüfen</span>
          </button>
        </div>
      </div>

      {inboxStatus?.lastError && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-400/30 px-3 py-2 text-xs text-amber-200">
          Hinweis beim letzten Import: {inboxStatus.lastError}
        </div>
      )}

      {totalImported > 0 && recentImports.length > 0 && (
        <div className="pt-2 border-t border-studio-border">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className="flex items-center justify-between gap-2 w-full text-left text-xs text-slate-300 hover:text-slate-100 transition-colors cursor-pointer py-1"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              <span>
                {totalImported} {totalImported === 1 ? 'Track' : 'Tracks'} automatisch aus{' '}
                {folderName}/ einsortiert
              </span>
            </span>
            {historyOpen ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronRight className="h-4 w-4 text-slate-400" />
            )}
          </button>

          {historyOpen && (
            <div className="mt-2 space-y-1.5 max-h-48 overflow-y-auto pr-1">
              {recentImports.slice(0, 10).map((item, idx) => {
                const badge = getClassBadge(item.classification);
                return (
                  <div
                    key={`${item.targetPath}-${idx}`}
                    className="rounded-lg bg-studio-bg border border-studio-border px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-slate-100 truncate">
                        {item.artist ? `${item.artist} — ${item.title}` : item.fileName}
                      </div>
                      <div className="font-mono text-[11px] text-slate-400 truncate">
                        → {item.targetPath}
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-semibold whitespace-nowrap self-start sm:self-center shrink-0 ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
