import { ChevronRight, Sparkles } from 'lucide-react';

/** Card linking to the SpeakFlow product site at /about. */
export function AboutBanner({ className = '' }: { className?: string }) {
  return (
    <a
      href="/about"
      className={`group flex items-center gap-5 p-6 md:p-8 rounded-[2rem] bg-slate-900 text-white hover:bg-slate-800 transition-all ${className}`}
    >
      <div className="w-12 h-12 shrink-0 rounded-2xl bg-white/10 flex items-center justify-center">
        <Sparkles size={22} className="text-indigo-300" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-lg font-display font-bold">About SpeakFlow</p>
        <p className="text-sm text-slate-300 mt-1">See every feature, the Pro plan, and the story behind the app.</p>
      </div>
      <span className="hidden sm:flex items-center gap-1 text-sm font-bold text-indigo-300 group-hover:text-white transition-colors">
        Visit the site <ChevronRight size={18} className="group-hover:translate-x-1 transition-transform" />
      </span>
      <ChevronRight size={20} className="sm:hidden text-indigo-300" />
    </a>
  );
}
