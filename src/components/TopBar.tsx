import { Menu, Play, RefreshCw, Sparkles } from 'lucide-react';
import { APP_VERSION } from '../engine/changelog';
import { NextModeAction } from '../engine/classifierAndPlanner';
import { ThemePreference } from '../engine/theme';
import { NavSectionId } from './Sidebar';
import { ThemeSwitcherButton } from './ThemeSwitcherButton';

interface TopBarProps {
  activeSection: NavSectionId;
  nextAction: NextModeAction;
  themePreference: ThemePreference;
  onChangeTheme: (next: ThemePreference) => void;
  onOpenChangelog: () => void;
  onTriggerPrimaryAction: () => void;
  onOpenMobileMenu: () => void;
}

const SECTION_TITLES: Record<NavSectionId, { desktop: string; mobile: string }> = {
  library: { desktop: 'Bibliothek', mobile: 'Bibliothek' },
  duplicates: { desktop: 'Duplikate', mobile: 'Duplikate' },
  artists: { desktop: 'Künstler-Check', mobile: 'Künstler' },
  rules: { desktop: 'Ordner & Regeln', mobile: 'Regeln' },
  pipeline: { desktop: 'Pipeline & Cache', mobile: 'Pipeline' },
  docker: { desktop: 'Docker-Export', mobile: 'Docker' },
};

export function TopBar({
  activeSection,
  nextAction,
  themePreference,
  onChangeTheme,
  onOpenChangelog,
  onTriggerPrimaryAction,
  onOpenMobileMenu,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 h-14 lg:h-16 bg-studio-bg/90 backdrop-blur-md border-b border-studio-border px-3 sm:px-5 lg:px-8 flex items-center justify-between gap-2 sm:gap-4 lg:gap-8">
      <div className="flex items-center gap-1.5 sm:gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Menü öffnen"
          className="lg:hidden min-h-[44px] min-w-[44px] -ml-1.5 flex items-center justify-center rounded-xl text-slate-300 hover:bg-studio-elevated active:bg-studio-hover transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-sky-400 shrink-0"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="hidden sm:inline text-slate-500 font-medium whitespace-nowrap shrink-0">
            Lydra
          </span>
          <span className="hidden sm:inline text-slate-700" aria-hidden="true">
            /
          </span>
          <h1 className="font-display text-base sm:text-[17px] font-semibold tracking-tight text-slate-50 truncate">
            <span className="sm:hidden">{SECTION_TITLES[activeSection].mobile}</span>
            <span className="hidden sm:inline">{SECTION_TITLES[activeSection].desktop}</span>
          </h1>
        </div>
      </div>

      {/* Changelog + Theme Switcher + Single primary contextual CTA */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenChangelog}
          title="Was ist neu in Lydra? (Changelog öffnen)"
          aria-label={`Changelog v${APP_VERSION} öffnen`}
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 min-h-[40px] rounded-xl bg-studio-surface border border-studio-border text-xs font-medium text-slate-300 hover:text-slate-50 hover:bg-studio-elevated hover:border-sky-400/45 transition-colors cursor-pointer shrink-0"
        >
          <Sparkles className="h-3.5 w-3.5 text-sky-400 shrink-0" />
          <span className="hidden md:inline font-mono text-[11px]">v{APP_VERSION}</span>
        </button>

        <ThemeSwitcherButton
          preference={themePreference}
          onChangeTheme={onChangeTheme}
          compactLabel
        />

        <button
          type="button"
          onClick={onTriggerPrimaryAction}
          disabled={!nextAction.enabled}
          title={nextAction.blockReason ?? undefined}
          className={`inline-flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2 min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 max-w-[148px] sm:max-w-none ${
            nextAction.enabled
              ? nextAction.mode === 'rerun'
                ? 'bg-emerald-400 text-slate-950 hover:bg-emerald-300 cursor-pointer'
                : 'bg-sky-400 text-slate-950 hover:bg-sky-300 cursor-pointer'
              : 'bg-studio-surface text-slate-400 border border-studio-border cursor-not-allowed'
          }`}
        >
          {nextAction.mode === 'rerun' ? (
            <RefreshCw className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" />
          ) : (
            <Play className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" />
          )}
          <span className="truncate">{nextAction.label}</span>
        </button>
      </div>
    </header>
  );
}
