import { Check, Palette, RotateCcw } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import {
  getThemePreset,
  QUICK_ACCENT_SWATCHES,
  THEME_PRESETS,
  ThemeId,
  ThemePreference,
} from '../engine/theme';

interface ThemeSwitcherButtonProps {
  preference: ThemePreference;
  onChangeTheme: (next: ThemePreference) => void;
  compactLabel?: boolean;
}

export function ThemeSwitcherButton({
  preference,
  onChangeTheme,
  compactLabel = false,
}: ThemeSwitcherButtonProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const activePreset = getThemePreset(preference.themeId);
  const effectiveAccent = preference.customAccent ?? activePreset.accentHex;

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const selectPreset = (themeId: ThemeId) => {
    onChangeTheme({ themeId, customAccent: null });
  };

  const selectCustomAccent = (hex: string) => {
    onChangeTheme({ themeId: preference.themeId, customAccent: hex.toUpperCase() });
  };

  const resetCustomAccent = () => {
    onChangeTheme({ themeId: preference.themeId, customAccent: null });
  };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Theme und Akzentfarbe wechseln"
        title={`Theme: ${activePreset.name}${preference.customAccent ? ` (${preference.customAccent})` : ''}`}
        className="inline-flex items-center gap-2 px-3 py-2 min-h-[40px] rounded-xl bg-studio-surface border border-sky-400/35 text-xs font-medium text-slate-200 hover:bg-studio-elevated hover:border-sky-400/65 transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-sky-400"
      >
        <span
          className="h-3 w-3 rounded-full ring-2 ring-studio-bg shrink-0"
          style={{
            backgroundColor: effectiveAccent,
            boxShadow: `0 0 10px ${effectiveAccent}80`,
          }}
          aria-hidden="true"
        />
        <Palette className="h-3.5 w-3.5 text-sky-400 shrink-0" />
        <span className={compactLabel ? 'hidden md:inline' : 'hidden sm:inline'}>
          {activePreset.name}
        </span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label="Theme-Auswahl"
            initial={{ opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.97 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="absolute right-0 mt-2 w-[310px] sm:w-[340px] z-50 rounded-2xl bg-studio-surface border border-studio-border-strong shadow-2xl p-4 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-50">
                  Design &amp; Theme
                </h3>
                <p className="text-[11px] text-slate-400">
                  Sofort wechselbar · lokal gespeichert
                </p>
              </div>
              {preference.customAccent && (
                <button
                  type="button"
                  onClick={resetCustomAccent}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-studio-elevated border border-studio-border text-[11px] text-slate-300 hover:text-slate-100 cursor-pointer"
                  title="Eigene Akzentfarbe zurücksetzen"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>

            {/* Curated Theme Preset Grid */}
            <div className="grid grid-cols-2 gap-2">
              {THEME_PRESETS.map((preset) => {
                const isSelected = preference.themeId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => selectPreset(preset.id)}
                    aria-pressed={isSelected}
                    className={`group relative rounded-xl border p-2.5 text-left transition-all cursor-pointer ${
                      isSelected
                        ? 'border-sky-400 bg-sky-400/10'
                        : 'border-studio-border bg-studio-bg hover:border-studio-border-strong'
                    }`}
                  >
                    {/* Mini Theme Swatch Card */}
                    <div
                      className="h-7 w-full rounded-lg border mb-2 px-2 flex items-center justify-between"
                      style={{
                        backgroundColor: preset.previewBg,
                        borderColor: preset.previewBorder,
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{
                            backgroundColor: preset.accentHex,
                            boxShadow: `0 0 8px ${preset.accentHex}99`,
                          }}
                        />
                        <span
                          className="h-2 w-8 rounded-full"
                          style={{ backgroundColor: preset.previewSurface }}
                        />
                      </div>
                      {isSelected && (
                        <Check className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                      )}
                    </div>
                    <div className="text-xs font-semibold text-slate-100 truncate">
                      {preset.name}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      {preset.subtitle}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Free Custom Accent Color Picker */}
            <div className="pt-3 border-t border-studio-border space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="lydra-custom-accent-picker"
                  className="text-xs font-medium text-slate-200"
                >
                  Freie Akzentfarbe
                </label>
                <span className="font-mono text-[11px] uppercase text-slate-400">
                  {effectiveAccent}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <label
                  htmlFor="lydra-custom-accent-picker"
                  className="relative h-8 w-10 rounded-lg border border-studio-border-strong overflow-hidden cursor-pointer shrink-0 flex items-center justify-center"
                  style={{ backgroundColor: effectiveAccent }}
                  title="Beliebige Farbe frei wählen"
                >
                  <input
                    id="lydra-custom-accent-picker"
                    type="color"
                    value={effectiveAccent}
                    onChange={(e) => selectCustomAccent(e.target.value)}
                    className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"
                  />
                </label>

                <div className="flex flex-wrap items-center gap-1.5 flex-1">
                  {QUICK_ACCENT_SWATCHES.map((swatch) => {
                    const active = effectiveAccent.toLowerCase() === swatch.hex.toLowerCase();
                    return (
                      <button
                        key={swatch.hex}
                        type="button"
                        onClick={() => selectCustomAccent(swatch.hex)}
                        title={swatch.label}
                        aria-label={`Akzentfarbe ${swatch.label}`}
                        className={`h-6 w-6 rounded-full border transition-transform hover:scale-110 cursor-pointer ${
                          active
                            ? 'ring-2 ring-slate-100 ring-offset-2 ring-offset-studio-surface border-transparent'
                            : 'border-white/20'
                        }`}
                        style={{ backgroundColor: swatch.hex }}
                      />
                    );
                  })}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
