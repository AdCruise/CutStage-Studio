import React, { useState } from 'react';
import { MonitorDown, Smartphone, Laptop, X, Share, PlusSquare, MoreVertical, Download } from 'lucide-react';
import { usePWAInstall, type ClientPlatform } from '../hooks/usePWAInstall';

const PLATFORM_TABS: { id: ClientPlatform; label: string }[] = [
  { id: 'iphone', label: 'iPhone' },
  { id: 'android', label: 'Android' },
  { id: 'mac', label: 'MacBook' },
  { id: 'windows', label: 'Windows' },
];

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, platform, install } = usePWAInstall();
  const [guideOpen, setGuideOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<ClientPlatform | null>(null);

  if (isInstalled) {
    return null;
  }

  const activePlatform = selectedTab ?? platform;

  const handleClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setSelectedTab(platform);
    setGuideOpen(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        aria-label="Install CutStage App"
        title="Install CutStage as an app on iPhone, Android, Mac, or Windows"
        className="min-h-[30px] sm:min-h-[32px] px-2 sm:px-2.5 py-1 rounded-md bg-[#161616] hover:bg-[#222222] border border-white/[0.12] text-[11px] sm:text-xs font-medium text-neutral-100 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
      >
        <MonitorDown className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
        <span className="hidden md:inline">{isInstallable ? 'Install App' : 'Get App'}</span>
      </button>

      {guideOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Install CutStage App"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#111318] border border-white/[0.12] p-5 shadow-2xl text-white">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <img
                  src="/pwa-192x192.png"
                  alt="CutStage App Icon"
                  className="w-11 h-11 rounded-xl border border-white/10 shrink-0"
                />
                <div>
                  <h2 className="text-base font-display font-bold tracking-tight">
                    Install CutStage App
                  </h2>
                  <p className="text-xs text-neutral-400">
                    Launch offline on mobile or desktop with no browser bar
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                aria-label="Close install guide"
                className="w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center text-neutral-300 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isInstallable && (
              <button
                type="button"
                onClick={async () => {
                  const ok = await install();
                  if (ok) setGuideOpen(false);
                }}
                className="mt-4 w-full min-h-[42px] rounded-xl bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>Install Now</span>
              </button>
            )}

            {/* Platform Switcher */}
            <div
              role="tablist"
              aria-label="Choose device platform"
              className="mt-4 grid grid-cols-4 gap-1 bg-black/50 p-1 rounded-xl border border-white/[0.08]"
            >
              {PLATFORM_TABS.map((tab) => {
                const active = activePlatform === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSelectedTab(tab.id)}
                    className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#232730] text-[#00E5D6]'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Platform Instructions */}
            <div className="mt-3 rounded-xl bg-black/50 border border-white/[0.08] p-4 space-y-2.5 text-xs text-neutral-300 leading-relaxed">
              {activePlatform === 'iphone' && (
                <>
                  <div className="flex items-center gap-2 text-white font-semibold">
                    <Smartphone className="w-4 h-4 text-[#00E5D6]" />
                    <span>iPhone & iPad (Safari)</span>
                  </div>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">1</span>
                    <span>Open this site in <strong>Safari</strong> and tap <Share className="w-3.5 h-3.5 inline mx-0.5 text-[#00E5D6]" /> <strong>Share</strong>.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">2</span>
                    <span>Scroll down and tap <PlusSquare className="w-3.5 h-3.5 inline mx-0.5 text-[#00E5D6]" /> <strong>Add to Home Screen</strong>.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">3</span>
                    <span>Tap <strong>Add</strong> to get the standalone CutStage app icon.</span>
                  </p>
                </>
              )}

              {activePlatform === 'android' && (
                <>
                  <div className="flex items-center gap-2 text-white font-semibold">
                    <Smartphone className="w-4 h-4 text-[#00E5D6]" />
                    <span>Android (Chrome / Edge)</span>
                  </div>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">1</span>
                    <span>Tap the browser menu <MoreVertical className="w-3.5 h-3.5 inline text-[#00E5D6]" /> in the top corner.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">2</span>
                    <span>Choose <strong>Add to Home screen</strong> or <strong>Install app</strong>.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">3</span>
                    <span>Confirm <strong>Install</strong> to launch CutStage from your app drawer.</span>
                  </p>
                </>
              )}

              {activePlatform === 'mac' && (
                <>
                  <div className="flex items-center gap-2 text-white font-semibold">
                    <Laptop className="w-4 h-4 text-[#00E5D6]" />
                    <span>MacBook (Chrome or Safari)</span>
                  </div>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">1</span>
                    <span>In <strong>Chrome</strong>, click the install icon in the address bar or menu &rarr; <strong>Cast, save, and share &rarr; Install CutStage</strong>.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">2</span>
                    <span>In <strong>Safari</strong>, click <strong>File &rarr; Add to Dock...</strong> to pin CutStage as a macOS app.</span>
                  </p>
                </>
              )}

              {activePlatform === 'windows' && (
                <>
                  <div className="flex items-center gap-2 text-white font-semibold">
                    <Laptop className="w-4 h-4 text-[#00E5D6]" />
                    <span>Windows PC (Chrome / Edge)</span>
                  </div>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">1</span>
                    <span>Click the <strong>Install CutStage</strong> icon on the right side of the address bar.</span>
                  </p>
                  <p className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] font-mono flex items-center justify-center shrink-0">2</span>
                    <span>Or open browser menu &rarr; <strong>Apps &rarr; Install this site as an app</strong> to add a Desktop & Start Menu shortcut.</span>
                  </p>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={() => setGuideOpen(false)}
              className="mt-4 w-full min-h-[38px] rounded-xl bg-white/[0.08] hover:bg-white/[0.14] text-xs font-medium text-neutral-200 transition-colors"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </>
  );
};
