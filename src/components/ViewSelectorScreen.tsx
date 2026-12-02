import { ArrowRight, Check, Disc3, LayoutDashboard, Sparkles, Wand2 } from 'lucide-react';
import { motion } from 'motion/react';
import { APP_VERSION } from '../engine/changelog';
import { ThemePreference } from '../engine/theme';
import { ThemeSwitcherButton } from './ThemeSwitcherButton';

interface ViewSelectorScreenProps {
  onSelectCompact: () => void;
  onSelectAdvanced: () => void;
  backendConnected: boolean;
  tracksCount: number;
  activeSourceLabel: string | null;
  themePreference: ThemePreference;
  onChangeTheme: (next: ThemePreference) => void;
  onOpenChangelog: () => void;
}

const EASE_STUDIO = [0.16, 1, 0.3, 1] as const;

export function ViewSelectorScreen({
  onSelectCompact,
  onSelectAdvanced,
  backendConnected,
  tracksCount,
  activeSourceLabel,
  themePreference,
  onChangeTheme,
  onOpenChangelog,
}: ViewSelectorScreenProps) {
  return (
    <div className="relative min-h-screen w-full overflow-hidden bg-studio-bg text-slate-100 flex flex-col justify-between">
      {/* Subtle architectural acoustic background rings (compositor transforms only) */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
        <motion.div
          initial={{ opacity: 0, scale: 0.92 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 1.1, ease: EASE_STUDIO }}
          className="absolute -top-48 left-1/2 -translate-x-1/2 h-[640px] w-[640px] rounded-full bg-sky-500/[0.06] blur-3xl"
        />
        <motion.div
          animate={{ rotate: 360 }}
          transition={{ duration: 90, repeat: Infinity, ease: 'linear' }}
          className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 h-[980px] w-[980px] opacity-[0.07]"
        >
          <svg viewBox="0 0 800 800" className="h-full w-full" fill="none">
            <circle cx="400" cy="400" r="140" stroke="var(--color-sky-400)" strokeWidth="1" strokeDasharray="6 10" />
            <circle cx="400" cy="400" r="230" stroke="var(--color-slate-400)" strokeWidth="0.75" />
            <circle cx="400" cy="400" r="315" stroke="var(--color-sky-400)" strokeWidth="0.75" strokeDasharray="3 14" />
            <circle cx="400" cy="400" r="390" stroke="var(--color-slate-600)" strokeWidth="0.75" />
          </svg>
        </motion.div>
      </div>

      {/* Top minimal wordmark bar */}
      <header className="relative z-20 w-full max-w-[1200px] mx-auto px-5 sm:px-8 pt-5 sm:pt-6 flex items-center justify-between gap-4">
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: EASE_STUDIO }}
          className="flex items-center gap-3"
        >
          <div className="h-9 w-9 rounded-xl bg-sky-400/15 border border-sky-400/30 flex items-center justify-center">
            <Disc3 className="h-5 w-5 text-sky-400" />
          </div>
          <span className="font-display text-lg font-bold tracking-tight text-slate-50 whitespace-nowrap">
            Lydra
          </span>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, delay: 0.06, ease: EASE_STUDIO }}
          className="flex items-center gap-2.5"
        >
          <div className="text-xs text-slate-400 hidden lg:flex items-center gap-2 mr-1">
            <span>Hi-Fi Musikarchiv-Manager</span>
            <span aria-hidden="true">·</span>
            <span>Jederzeit wechselbar</span>
          </div>
          <button
            type="button"
            onClick={onOpenChangelog}
            title="Was ist neu in Lydra? (Changelog öffnen)"
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-xl bg-studio-surface border border-studio-border text-xs font-medium text-slate-200 hover:bg-studio-elevated hover:border-sky-400/45 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Sparkles className="h-3.5 w-3.5 text-sky-400 shrink-0" />
            <span>Neu · v{APP_VERSION}</span>
          </button>
          <ThemeSwitcherButton
            preference={themePreference}
            onChangeTheme={onChangeTheme}
          />
        </motion.div>
      </header>

      {/* Main Centered Stage */}
      <main className="relative z-10 flex-1 flex flex-col justify-center w-full max-w-[1200px] mx-auto px-5 sm:px-8 py-5 sm:py-6">
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.48, ease: EASE_STUDIO }}
          className="max-w-2xl mx-auto text-center mb-6 sm:mb-8"
        >
          <p className="text-xs sm:text-sm font-medium text-sky-400 mb-2">
            Ansicht wählen
          </p>
          <h1 className="font-display text-3xl sm:text-[42px] font-bold tracking-tight text-slate-50 leading-[1.1]">
            Wie möchtest du dein Musikarchiv sortieren?
          </h1>
          <p className="mt-3 text-sm sm:text-[15px] text-slate-400 leading-relaxed">
            Starte im geführten Vollbild-Assistenten Schritt für Schritt oder öffne direkt das komplette Studio-Dashboard.
          </p>
        </motion.div>

        {/* Two Equal-Height Tactile View Cards */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 sm:gap-6 items-stretch">
          {/* COMPACT WIZARD CARD */}
          <motion.section
            initial={{ opacity: 0, y: 22, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.52, delay: 0.1, ease: EASE_STUDIO }}
            whileHover={{ y: -4 }}
            className="group relative flex flex-col justify-between rounded-2xl bg-studio-surface border border-sky-400/35 p-5 sm:p-6 transition-colors duration-200 hover:border-sky-400/65"
          >
            <div>
              <div className="flex items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-xl bg-sky-400/15 border border-sky-400/30 flex items-center justify-center text-sky-300">
                    <Wand2 className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-xl font-bold text-slate-50 tracking-tight">
                      Compact
                    </h2>
                    <p className="text-xs text-sky-400 font-medium">
                      Geführter Vollbild-Assistent · Empfohlen
                    </p>
                  </div>
                </div>
              </div>

              {/* Animated Studio Wizard Preview Graphic */}
              <div
                className="relative h-28 sm:h-32 rounded-xl bg-studio-bg border border-studio-border overflow-hidden mb-5 p-3.5 flex flex-col justify-between"
                aria-hidden="true"
              >
                {/* Step rail */}
                <div className="flex items-center gap-2">
                  {[0, 1, 2, 3, 4].map((idx) => (
                    <div key={idx} className="flex-1 flex items-center gap-1.5">
                      <motion.div
                        animate={{
                          opacity: idx <= 2 ? [0.65, 1, 0.65] : 0.35,
                        }}
                        transition={{
                          duration: 2.8,
                          delay: idx * 0.25,
                          repeat: Infinity,
                          ease: 'easeInOut',
                        }}
                        className={`h-1.5 w-full rounded-full ${
                          idx === 0
                            ? 'bg-emerald-400'
                            : idx === 1
                              ? 'bg-sky-400'
                              : 'bg-slate-700'
                        }`}
                      />
                    </div>
                  ))}
                </div>

                {/* Kinetic Equalizer & Center Focus Card */}
                <div className="flex items-end justify-between gap-4 my-auto pt-3">
                  <div className="space-y-2 flex-1">
                    <div className="h-2.5 w-28 rounded bg-slate-200/80" />
                    <div className="h-2 w-44 rounded bg-slate-600/70" />
                    <div className="pt-1 flex items-center gap-2">
                      <motion.div
                        animate={{ x: [0, 4, 0] }}
                        transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }}
                        className="h-6 w-20 rounded-lg bg-sky-400/90"
                      />
                      <div className="h-6 w-14 rounded-lg bg-studio-elevated border border-studio-border-strong" />
                    </div>
                  </div>

                  {/* Animated Audio Waveform */}
                  <div className="flex items-end gap-1.5 h-16 pr-1">
                    {[38, 72, 54, 92, 64, 82, 46].map((peak, i) => (
                      <motion.span
                        key={i}
                        className="w-1.5 rounded-full bg-sky-400/80 origin-bottom"
                        style={{ height: `${peak}%` }}
                        animate={{ scaleY: [0.35, 1, 0.5, 0.85, 0.35] }}
                        transition={{
                          duration: 1.9 + i * 0.16,
                          repeat: Infinity,
                          ease: 'easeInOut',
                        }}
                      />
                    ))}
                  </div>
                </div>
              </div>

              <p className="text-sm text-slate-300 leading-relaxed mb-4">
                Ein klarer Schritt pro Vollbildschirm — ohne Ablenkung. Vom Einbinden deines Ordners über Analyse, Konflikt-Check und Musik-ID bis zur fertigen Ordnerstruktur.
              </p>

              <ul className="space-y-2 text-sm text-slate-300 mb-6">
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
                  <span>5 klare Vollbild-Schritte mit nahtlosen Übergängen</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
                  <span>Ordner einbinden, auf „Weiter“ klicken, sicher abschließen</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
                  <span>Volle Schutzfunktionen: Read-Only Vorschau, Backup-Check &amp; Rollback</span>
                </li>
              </ul>
            </div>

            <motion.button
              type="button"
              whileTap={{ scale: 0.985 }}
              onClick={onSelectCompact}
              className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm flex items-center justify-center gap-2 hover:bg-sky-300 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 whitespace-nowrap"
            >
              <span>Compact-Assistent starten</span>
              <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-1" />
            </motion.button>
          </motion.section>

          {/* ADVANCED STUDIO DASHBOARD CARD */}
          <motion.section
            initial={{ opacity: 0, y: 22, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.52, delay: 0.16, ease: EASE_STUDIO }}
            whileHover={{ y: -4 }}
            className="group relative flex flex-col justify-between rounded-2xl bg-studio-surface border border-studio-border p-5 sm:p-6 transition-colors duration-200 hover:border-slate-600"
          >
            <div>
              <div className="flex items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-xl bg-studio-elevated border border-studio-border-strong flex items-center justify-center text-slate-200">
                    <LayoutDashboard className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-xl font-bold text-slate-50 tracking-tight">
                      Advanced
                    </h2>
                    <p className="text-xs text-slate-400 font-medium">
                      Komplettes Studio-Dashboard · Volle Kontrolle
                    </p>
                  </div>
                </div>
              </div>

              {/* Animated Dashboard Architecture Preview Graphic */}
              <div
                className="relative h-28 sm:h-32 rounded-xl bg-studio-bg border border-studio-border overflow-hidden mb-5 flex"
                aria-hidden="true"
              >
                {/* Mini sidebar */}
                <div className="w-16 sm:w-20 border-r border-studio-border bg-studio-sidebar p-2.5 flex flex-col gap-2">
                  <div className="h-2.5 w-10 rounded bg-sky-400/50 mb-1" />
                  {[0, 1, 2, 3, 4].map((row) => (
                    <div
                      key={row}
                      className={`h-2 rounded ${
                        row === 0 ? 'w-12 bg-sky-400/35' : 'w-9 bg-slate-700/70'
                      }`}
                    />
                  ))}
                </div>
                {/* Mini main workspace */}
                <div className="flex-1 p-3 flex flex-col justify-between">
                  <div className="grid grid-cols-4 gap-2">
                    {[0, 1, 2, 3].map((kpi) => (
                      <motion.div
                        key={kpi}
                        animate={{ opacity: [0.65, 1, 0.65] }}
                        transition={{
                          duration: 3.2,
                          delay: kpi * 0.35,
                          repeat: Infinity,
                          ease: 'easeInOut',
                        }}
                        className="h-8 rounded-lg bg-studio-surface border border-studio-border p-1.5 flex flex-col justify-between"
                      >
                        <div className="h-1.5 w-6 rounded bg-slate-600/80" />
                        <div className="h-2 w-8 rounded bg-slate-300/75" />
                      </motion.div>
                    ))}
                  </div>
                  <div className="space-y-1.5 pt-2">
                    {[0, 1, 2].map((line) => (
                      <div
                        key={line}
                        className="h-4 rounded bg-studio-surface border border-studio-border/80 px-2 flex items-center justify-between"
                      >
                        <div className="h-1.5 w-24 rounded bg-slate-500/80" />
                        <div className="h-1.5 w-12 rounded bg-emerald-400/50" />
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <p className="text-sm text-slate-300 leading-relaxed mb-4">
                Die vertraute Profi-Oberfläche mit direktem Zugriff auf alle Tabellen, Filter, Künstler-Cluster, Ordner-Regeln, SQLite-Cache und Docker-Export.
              </p>

              <ul className="space-y-2 text-sm text-slate-300 mb-6">
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>Komplette Bibliothekstabelle mit Live-Filter &amp; Track-Inspektor</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>Feinjustierung von Namensmustern, Codecs, DJ-Regeln &amp; Cache</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Check className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>Ideal für große Sammlungen und gezielte Einzel-Korrekturen</span>
                </li>
              </ul>
            </div>

            <motion.button
              type="button"
              whileTap={{ scale: 0.985 }}
              onClick={onSelectAdvanced}
              className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-studio-elevated border border-studio-border-strong text-slate-100 font-semibold text-sm flex items-center justify-center gap-2 hover:bg-studio-hover hover:border-slate-500 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 whitespace-nowrap"
            >
              <span>Advanced-Dashboard öffnen</span>
              <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-1" />
            </motion.button>
          </motion.section>
        </div>
      </main>

      {/* Quiet contextual footer */}
      <footer className="relative z-10 w-full max-w-[1200px] mx-auto px-5 sm:px-8 pb-5 sm:pb-6 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
        <div className="flex items-center gap-2 flex-wrap">
          {backendConnected ? (
            <>
              <span className="text-emerald-400 font-medium">Docker-Backend verbunden</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-400">{activeSourceLabel || '/music'}</span>
              {tracksCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums text-slate-300">
                    {tracksCount} Tracks bereit
                  </span>
                </>
              )}
            </>
          ) : tracksCount > 0 ? (
            <>
              <span className="text-sky-400 font-medium">Ordner geladen</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-300">{activeSourceLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-slate-300">{tracksCount} Tracks</span>
            </>
          ) : (
            <span>Du kannst später jederzeit zwischen Compact und Advanced wechseln.</span>
          )}
        </div>
        <span className="font-mono text-slate-500">100 % lokal · Keine Auto-Löschung</span>
      </footer>
    </div>
  );
}
