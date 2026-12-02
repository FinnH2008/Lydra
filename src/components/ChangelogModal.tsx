import { Check, FolderInput, Sparkles, Wrench, X, Zap } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect } from 'react';
import {
  APP_VERSION,
  CHANGELOG_RELEASES,
  ChangelogCategory,
} from '../engine/changelog';

interface ChangelogModalProps {
  open: boolean;
  onClose: () => void;
}

const CATEGORY_META: Record<
  ChangelogCategory,
  { label: string; className: string }
> = {
  feature: {
    label: 'Neu',
    className: 'bg-sky-400/15 text-sky-300 border-sky-400/35',
  },
  improvement: {
    label: 'Verbessert',
    className: 'bg-emerald-400/15 text-emerald-300 border-emerald-400/35',
  },
  fix: {
    label: 'Fix',
    className: 'bg-amber-400/15 text-amber-300 border-amber-400/35',
  },
};

export function ChangelogModal({ open, onClose }: ChangelogModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="lydra-changelog-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
        >
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/70 backdrop-blur-sm"
            aria-hidden="true"
          />

          {/* Modal panel */}
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 w-full max-w-2xl max-h-[86vh] flex flex-col rounded-2xl bg-studio-surface border border-studio-border shadow-2xl overflow-hidden"
          >
            {/* Header */}
            <div className="px-5 sm:px-6 py-4 sm:py-5 border-b border-studio-border flex items-start justify-between gap-4 bg-studio-elevated/50">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-10 w-10 rounded-xl bg-sky-400/15 border border-sky-400/35 flex items-center justify-center text-sky-400 shrink-0 mt-0.5">
                  <Sparkles className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2
                      id="lydra-changelog-title"
                      className="font-display text-lg font-bold tracking-tight text-slate-50"
                    >
                      Was ist neu in Lydra?
                    </h2>
                    <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded-full bg-sky-400/15 text-sky-300 border border-sky-400/35">
                      v{APP_VERSION}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-1">
                    Aktuelle Neuerungen, Verbesserungen und Fehlerbehebungen.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Changelog schließen"
                className="h-9 w-9 rounded-xl flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-studio-elevated transition-colors cursor-pointer shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Scrollable Release Notes */}
            <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-5 space-y-6">
              {CHANGELOG_RELEASES.map((release, rIdx) => (
                <section
                  key={release.version}
                  className={
                    rIdx > 0 ? 'pt-5 border-t border-studio-border space-y-3.5' : 'space-y-3.5'
                  }
                >
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-xs font-bold px-2.5 py-1 rounded-lg bg-studio-bg border border-studio-border text-slate-100">
                        v{release.version}
                      </span>
                      <h3 className="font-display text-sm sm:text-[15px] font-semibold text-slate-100">
                        {release.title}
                      </h3>
                    </div>
                    <span className="text-[11px] font-medium text-slate-400">
                      {release.date}
                    </span>
                  </div>

                  <p className="text-xs text-slate-400 leading-relaxed">{release.summary}</p>

                  <ul className="space-y-2.5">
                    {release.items.map((item) => {
                      const meta = CATEGORY_META[item.category];
                      return (
                        <li
                          key={`${release.version}-${item.title}`}
                          className="rounded-xl bg-studio-bg border border-studio-border p-3.5 flex items-start gap-3"
                        >
                          <span
                            className={`mt-0.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold uppercase tracking-wide shrink-0 ${meta.className}`}
                          >
                            {item.category === 'feature' ? (
                              <FolderInput className="h-3 w-3" />
                            ) : item.category === 'improvement' ? (
                              <Zap className="h-3 w-3" />
                            ) : (
                              <Wrench className="h-3 w-3" />
                            )}
                            {meta.label}
                          </span>
                          <div className="min-w-0">
                            <div className="text-xs sm:text-[13px] font-semibold text-slate-100">
                              {item.title}
                            </div>
                            <p className="text-xs text-slate-400 leading-relaxed mt-0.5">
                              {item.description}
                            </p>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>

            {/* Footer */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-studio-border bg-studio-elevated/40 flex items-center justify-between gap-3">
              <span className="text-[11px] text-slate-400">
                Jederzeit über den Versions-Button oben wieder aufrufbar.
              </span>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-2 px-4 py-2 min-h-[38px] rounded-xl bg-sky-400 text-slate-950 hover:bg-sky-300 text-xs font-semibold transition-colors cursor-pointer shrink-0"
              >
                <Check className="h-3.5 w-3.5" />
                <span>Verstanden</span>
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
