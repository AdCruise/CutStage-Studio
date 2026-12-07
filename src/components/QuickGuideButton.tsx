import React, { useState } from 'react';
import { HelpCircle, X, Layers, Scissors, LayoutGrid, Volume2, SlidersHorizontal } from 'lucide-react';

const GUIDE_SECTIONS = [
  {
    icon: <Layers className="w-4 h-4 text-[#00E5D6]" aria-hidden="true" />,
    title: '1. Media — Add Your Videos & Backdrop',
    items: [
      { name: 'Screen Video', desc: 'Your main screen recording, chart, or presentation behind you.' },
      { name: 'Face Video', desc: 'Your talking camera clip. Its room background is removed automatically.' },
      { name: 'Background', desc: 'The studio color, image, or video behind your screen. Tap Clear to make it black.' },
    ],
  },
  {
    icon: <Scissors className="w-4 h-4 text-[#00E5D6]" aria-hidden="true" />,
    title: '2. Cutout — Clean Up Your Background Removal',
    items: [
      { name: 'Auto Cutout vs Chroma Key', desc: 'Use Auto Cutout for normal rooms; switch to Chroma Key if you filmed on a green screen.' },
      { name: 'Motion Lock', desc: 'Stops cutout edges from flickering while you talk or move.' },
      { name: 'Hand Protection', desc: 'Keeps fast-moving hands and fingers visible instead of cutting them off.' },
      { name: 'Edge Feather & Clean Edge', desc: 'Softens your outline and trims faint wall shadows around your hair and shoulders.' },
    ],
  },
  {
    icon: <LayoutGrid className="w-4 h-4 text-[#00E5D6]" aria-hidden="true" />,
    title: '3. Layout — Position, Resize & Zoom',
    items: [
      { name: '16:9 / 9:16 / 1:1', desc: 'Pick Laptop/YouTube (16:9), Phone Reels/TikTok (9:16), or Square (1:1).' },
      { name: 'Drag on Canvas', desc: 'Click your facecam or screen to move it, or pull its corner dots to make it bigger or wider.' },
      { name: 'Timed Position Shifts', desc: 'Move or shrink your facecam for a short section, then it smoothly glides back to your Main size.' },
      { name: 'Screen Area Zoom', desc: 'Zoom closely into a specific part of your screen recording, like a chart or text.' },
    ],
  },
  {
    icon: <SlidersHorizontal className="w-4 h-4 text-[#00E5D6]" aria-hidden="true" />,
    title: '4. Timeline — Cut Mistakes & Adjust Length',
    items: [
      { name: 'Split', desc: 'Cuts the selected clip into two pieces right at the white playhead line.' },
      { name: 'Cut & Continue', desc: 'Deletes a mistake section and slides the rest of the video together with no empty gap.' },
      { name: 'Delete', desc: 'Removes the selected piece and leaves an empty spot there.' },
      { name: 'Single vs Sync All', desc: 'Single edits only the track you clicked; Sync All splits and cuts Facecam, Screen, and Backdrop together.' },
      { name: 'Drag Clip Edges', desc: 'Click any clip on the timeline and pull its white left/right handles to shorten or extend it.' },
    ],
  },
  {
    icon: <Volume2 className="w-4 h-4 text-[#00E5D6]" aria-hidden="true" />,
    title: '5. Audio & Export',
    items: [
      { name: 'Mic & Screen Volume', desc: 'Balance your talking voice against your screen audio, or mute either track.' },
      { name: '1080p / 30fps / Export', desc: 'Choose video sharpness and smoothness in the top bar, then tap Export to download an MP4.' },
    ],
  },
];

export const QuickGuideButton: React.FC = () => {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open quick feature guide"
        title="Learn what every button and setting does"
        className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2 rounded-md bg-[#161616] hover:bg-[#222222] border border-white/[0.1] text-[11px] sm:text-xs font-medium text-neutral-200 flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
      >
        <HelpCircle className="w-3.5 h-3.5 text-[#00E5D6]" aria-hidden="true" />
        <span className="hidden xl:inline">Guide</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="CutStage Quick Guide"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
        >
          <div className="w-full max-w-xl max-h-[85dvh] rounded-2xl bg-[#111318] border border-white/[0.12] shadow-2xl text-white flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div>
                <h2 className="text-base font-display font-bold tracking-tight">
                  How CutStage Works
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5">
                  Plain-English guide to every tool and setting
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close quick guide"
                className="w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center text-neutral-300 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
              {GUIDE_SECTIONS.map((sec) => (
                <section
                  key={sec.title}
                  className="rounded-xl bg-black/45 border border-white/[0.08] p-3.5 space-y-2"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    {sec.icon}
                    <span>{sec.title}</span>
                  </div>
                  <dl className="space-y-1.5">
                    {sec.items.map((item) => (
                      <div key={item.name} className="text-xs leading-relaxed">
                        <dt className="inline font-semibold text-neutral-100">{item.name}: </dt>
                        <dd className="inline text-neutral-400">{item.desc}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </div>

            <div className="px-5 py-3 border-t border-white/[0.08] shrink-0">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="w-full min-h-[38px] rounded-xl bg-[#00E5D6] hover:bg-[#28F2E4] text-black text-xs font-semibold transition-colors"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
