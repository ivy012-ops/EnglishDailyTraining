/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  Mic, 
  MicOff,
  LayoutDashboard, 
  BookOpen, 
  Settings, 
  ChevronRight, 
  History, 
  TrendingUp, 
  MessageSquare,
  Award,
  Volume2,
  RefreshCw,
  Activity,
  CheckCircle,
  AlertCircle,
  Star,
  Lock
} from 'lucide-react';
import { FALLBACK_SCENARIOS, FALLBACK_TOPICS, FALLBACK_VOCAB } from './data/fallbacks';
import { auth, signInWithGoogle, logout, saveUserProfile, getUserProfile, saveSession } from './firebase';
import { onAuthStateChanged, User } from 'firebase/auth';
import { QuotaBar } from './components/QuotaBar';
import { AdminDashboard } from './components/AdminDashboard';
import { ScoringGuide } from './components/ScoringGuide';
import { AboutBanner } from './components/AboutBanner';
import { quotaService, QuotaStatus } from './services/quotaService';
import { AISession, callAI, completeAISession, onAILimit, authedFetch, LimitCode } from './lib/aiClient';

// Parse JSON from a model response, tolerating ```json fences or extra text around it
function parseAIJson(text: string | undefined): any {
  const raw = (text || '').trim();
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(unfenced); } catch { /* fall through */ }
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start !== -1 && end > start) return JSON.parse(unfenced.slice(start, end + 1));
  throw new Error('The AI returned an unreadable response.');
}

const FILLER_REGEX = /\b(um+|uh+|er+|ah+|hmm+|like|you know|i mean|kind of|sort of|basically|actually)\b/gi;

// Types
type AppState = 'onboarding' | 'scenarios' | 'conversation' | 'conversation-result' | 'dashboard' | 'daily-practice' | 'daily-vocab' | 'settings' | 'admin' | 'scoring-guide';
type ProficiencyLevel = 'A2' | 'B1' | 'B2' | 'C1' | 'C2' | null;

const LEVELS = ['A2', 'B1', 'B2', 'C1', 'C2'] as const;
// Next level for the automatic level-up check; C2 is the top
const NEXT_LEVEL: Record<string, ProficiencyLevel> = { A2: 'B1', B1: 'B2', B2: 'C1', C1: 'C2' };

interface SessionRecord {
  date: string;
  scenario: string;
  topic: string;
  turns: number;
  avgScore: number | null;
  sessionType: 'conversation' | 'impromptu' | 'vocab';
}

interface UserProfile {
  level: ProficiencyLevel;
  sessionsCompleted: number;
  averageLatency: number;
  fillerWordFrequency: number;
  sessionHistory: SessionRecord[];
}

export default function App() {
  const [appState, setAppState] = useState<AppState>('onboarding');
  const [selectedScenario, setSelectedScenario] = useState<string | null>(null);
  const [conversationSessionKey, setConversationSessionKey] = React.useState(0);
  const [user, setUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showLevelUp, setShowLevelUp] = useState<{from: ProficiencyLevel, to: ProficiencyLevel} | null>(null);
  // Quota state
  const [quotaRemaining, setQuotaRemaining] = React.useState<number>(5);
  const [showQuotaModal, setShowQuotaModal] = React.useState(false);
  const [showProModal, setShowProModal] = React.useState(false);
  const [isPro, setIsPro] = React.useState(false);
  const [quotaStatus, setQuotaStatus] = React.useState<QuotaStatus | null>(null);

  // The server refuses AI calls it shouldn't serve; show the matching message.
  useEffect(() => onAILimit((code: LimitCode) => {
    if (code === 'pro_required') setShowProModal(true);
    else if (code === 'daily_limit') setShowQuotaModal(true);
    else if (code === 'sign_in_required') setAuthError('Please sign in again to keep practicing.');
  }), []);

  const [userProfile, setUserProfile] = useState<UserProfile>({
    level: null,
    sessionsCompleted: 0,
    averageLatency: 0,
    fillerWordFrequency: 0,
    sessionHistory: []
  });
  const [conversationResult, setConversationResult] = React.useState<any>(null);

  // Firebase Auth Listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        const profile = await getUserProfile(currentUser.uid);
        if (profile) {
          setUserProfile({
            level: profile.level ?? null,
            sessionsCompleted: profile.sessionsCompleted || 0,
            averageLatency: profile.averageLatency || 0,
            fillerWordFrequency: profile.fillerWordFrequency || 0,
            sessionHistory: profile.sessionHistory || []
          });
          // No level saved yet: take the placement test first (stats are kept)
          setAppState(profile.level ? 'scenarios' : 'onboarding');
        } else {
          setAppState('onboarding');
        }
      } else {
        // Fallback to local storage if not logged in
        const savedProfile = localStorage.getItem('userProfile');
        if (savedProfile) {
          const local = JSON.parse(savedProfile);
          setUserProfile(local);
          setAppState(local?.level ? 'scenarios' : 'onboarding');
        } else {
          setAppState('onboarding');
        }
      }
      // Load plan and usage from the server
      const status = currentUser ? await quotaService.getStatus() : null;
      setQuotaStatus(status);
      setIsPro(status?.isPro === true);
      if (status) setQuotaRemaining(status.remaining);
      setIsAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // Save the placement result as soon as it's known. The latest test always wins,
  // so retaking the test replaces the old level.
  const saveLevel = async (level: ProficiencyLevel) => {
    if (!level) return;
    const newProfile = { ...userProfile, level };
    setUserProfile(newProfile);
    try {
      if (user) {
        await saveUserProfile(user.uid, newProfile);
      } else {
        localStorage.setItem('userProfile', JSON.stringify(newProfile));
      }
    } catch (e) { console.error('[Profile] level save error', e); }
  };

  const handleOnboardingComplete = async (level: ProficiencyLevel) => {
    await saveLevel(level);
    setAppState('scenarios');
  };

  const startPlacementTest = () => setAppState('onboarding');

  const handleSessionComplete = async (sessionData?: any) => {
    // 1. Update stats
    const updatedProfile = { ...userProfile, sessionHistory: [...(userProfile.sessionHistory || [])] };
    updatedProfile.sessionsCompleted += 1;
    updatedProfile.averageLatency = Math.max(1.5, userProfile.averageLatency > 0 ? userProfile.averageLatency * 0.95 : 2.8);
    updatedProfile.fillerWordFrequency = Math.max(1.2, userProfile.fillerWordFrequency > 0 ? userProfile.fillerWordFrequency * 0.9 : 5.4);

    // Record session in history
    if (sessionData) {
      const userMsgs = (sessionData.messages || []).filter((m: any) => m.role === 'user');
      const scores = userMsgs.filter((m: any) => m.feedback?.score && m.feedback.score !== 'N/A').map((m: any) => parseFloat(m.feedback.score));
      const avgScore = scores.length ? parseFloat((scores.reduce((a: number, b: number) => a + b, 0) / scores.length).toFixed(1)) : null;
      const record: SessionRecord = {
        date: new Date().toISOString(),
        scenario: sessionData.scenario || sessionData.sessionType || 'practice',
        topic: sessionData.topic || '',
        turns: userMsgs.length,
        avgScore,
        sessionType: sessionData.sessionType || (sessionData.scenario ? 'conversation' : 'impromptu'),
      };
      updatedProfile.sessionHistory = [record, ...updatedProfile.sessionHistory].slice(0, 30);
    }

    // Count the session now, in parallel with the level check below. A session uses one of
    // today's sessions only once it's finished with at least one answer.
    const answered = (sessionData?.messages || []).some((m: any) => m.role === 'user' && String(m.text || '').trim());
    const completion = (user && sessionData?.sessionId && answered)
      ? completeAISession(sessionData.sessionId).catch(e => { console.error('[Quota] complete error', e); })
      : Promise.resolve();

    // 2. Check for Level Up (only from a real level below the top, C2)
    const nextLevel = userProfile.level ? NEXT_LEVEL[userProfile.level] : null;
    if (sessionData?.sessionId && answered && nextLevel) {
      try {
        const prompt = `
          Analyze this English practice session. 
          Current Level: ${userProfile.level}
          
          Learner's answers:
          ${sessionData.messages.filter((m: any) => m.role === 'user').map((m: any, i: number) => `${i + 1}. ${m.text}`).join('\n')}
          
          Criteria for Level Up to ${nextLevel}:
          1. Use of precise vocabulary (not just basic words).
          2. Use of complex connectors (However, Consequently, etc.).
          3. Ability to elaborate with reasons and examples.
          
          Return JSON:
          {
            "shouldPromote": boolean,
            "reason": "Short explanation"
          }
        `;

        const response = await callAI({
          sessionId: sessionData.sessionId,
          contents: prompt,
          config: { responseMimeType: "application/json" }
        });

        const result = parseAIJson(response.text);
        if (result.shouldPromote) {
          setShowLevelUp({ from: userProfile.level, to: nextLevel });
          updatedProfile.level = nextLevel;
        }
      } catch (error) {
        console.error("Level check failed", error);
      }
    }

    await completion;
    if (user) {
      const status = await quotaService.getStatus();
      if (status) {
        setQuotaStatus(status);
        setQuotaRemaining(status.remaining);
      }
    }

    setUserProfile(updatedProfile);
    
    if (user) {
      await Promise.all([
        saveUserProfile(user.uid, updatedProfile),
        sessionData ? saveSession(user.uid, sessionData) : Promise.resolve(),
      ]).catch(e => console.error('[Profile] save error', e));
    } else {
      localStorage.setItem('userProfile', JSON.stringify(updatedProfile));
    }
  };

  const handleResetProfile = async () => {
    if (user) {
      // For logged in users, we just reset the profile fields in Firestore
      const resetProfile = {
        level: null,
        sessionsCompleted: 0,
        averageLatency: 0,
        fillerWordFrequency: 0,
        sessionHistory: []
      };
      await saveUserProfile(user.uid, resetProfile);
      setUserProfile(resetProfile);
    } else {
      localStorage.removeItem('userProfile');
      setUserProfile({
        level: null,
        sessionsCompleted: 0,
        averageLatency: 0,
        fillerWordFrequency: 0,
        sessionHistory: []
      });
    }
    setAppState('onboarding');
  };

  const handleLogin = async () => {
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (error: any) {
      console.error("Login failed", error);
      if (error.code === 'auth/popup-blocked') {
        setAuthError("The login popup was blocked. Please allow popups or open the app in a new tab.");
      } else if (error.code === 'auth/unauthorized-domain') {
        setAuthError("This domain is not authorized in Firebase. Please add it to the Authorized Domains list.");
      } else {
        setAuthError(error.message || "An unknown error occurred during login.");
      }
    }
  };

  const handleLogout = async () => {
    try {
      await logout();
      // Don't carry the previous account's level, plan or usage into the signed-out app
      localStorage.removeItem('userProfile');
      setUserProfile({ level: null, sessionsCompleted: 0, averageLatency: 0, fillerWordFrequency: 0, sessionHistory: [] });
      setIsPro(false);
      setQuotaStatus(null);
      setConversationResult(null);
      setAppState('onboarding');
    } catch (error) {
      console.error("Logout failed", error);
    }
  };

  if (isAuthLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <RefreshCw className="animate-spin text-indigo-600" size={48} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 font-sans selection:bg-indigo-100">
      {/* Navigation Bar — show when logged in (even during onboarding so user can navigate away) */}
      {user && (
        <nav className="fixed bottom-0 left-0 right-0 bg-white border-t border-slate-200 px-6 py-3 flex justify-around items-center z-50 md:top-0 md:bottom-auto md:flex-col md:gap-6 md:pt-8 md:w-20 md:h-screen md:border-r md:border-t-0 md:justify-start">
          <NavIcon 
            active={appState === 'scenarios' || (appState === 'onboarding' && !userProfile.level)} 
            onClick={() => setAppState(userProfile.level ? 'scenarios' : 'onboarding')} 
            icon={<BookOpen size={24} />} 
            label="Practice" 
          />
          <NavIcon
            active={appState === 'dashboard'}
            onClick={() => setAppState('dashboard')}
            icon={<LayoutDashboard size={24} />}
            label="Stats"
          />
          <NavIcon
            active={appState === 'scoring-guide'}
            onClick={() => setAppState('scoring-guide')}
            icon={<Star size={24} />}
            label="Scoring"
          />
          <div className="hidden md:flex flex-col gap-6 mt-auto pb-6">
            <NavIcon 
              active={appState === 'settings'} 
              onClick={() => setAppState('settings')} 
              icon={<Settings size={24} />} 
              label="Settings" 
            />
          </div>
        </nav>
      )}

      {/* Main Content Area */}
      <main className={`pb-24 md:pb-0 min-h-screen ${user ? 'md:pl-20' : ''}`}>
        <AnimatePresence>
          {showLevelUp && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/90 backdrop-blur-sm"
            >
              <motion.div 
                initial={{ scale: 0.9, y: 20 }}
                animate={{ scale: 1, y: 0 }}
                className="bg-white rounded-[3rem] p-12 max-w-md w-full text-center shadow-2xl"
              >
                <div className="w-24 h-24 bg-brand-50 text-brand-600 rounded-[2.5rem] flex items-center justify-center mx-auto mb-8">
                  <Award size={48} />
                </div>
                <h2 className="text-4xl font-display font-black text-slate-900 mb-4 tracking-tighter">Level Up!</h2>
                <p className="text-slate-500 mb-8 text-lg">
                  Amazing progress! You've moved from <span className="font-bold text-slate-900">{showLevelUp.from}</span> to <span className="font-bold text-brand-600">{showLevelUp.to}</span>.
                </p>
                <button 
                  onClick={() => setShowLevelUp(null)}
                  className="w-full py-5 bg-brand-600 text-white rounded-[2rem] font-bold text-lg hover:bg-brand-700 transition-all shadow-xl shadow-brand-100"
                >
                  Continue Journey
                </button>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence mode="wait">
          {appState === 'onboarding' && (
            <Onboarding 
              key="onboarding" 
              onComplete={handleOnboardingComplete} 
              onLevelDetected={saveLevel}
              onCancel={user && userProfile.level ? () => setAppState('scenarios') : undefined}
              currentLevel={user ? userProfile.level : null}
              onLogin={handleLogin} 
              user={user} 
              error={authError}
            />
          )}
          {appState === 'scenarios' && (
            <ScenarioSelection
              key="scenarios"
              userLevel={userProfile.level}
              userId={user?.uid ?? null}
              quotaRemaining={quotaRemaining}
              isPro={isPro}
              onRetakeTest={startPlacementTest}
              onSelect={async (id) => {
                if (!user) { await handleLogin(); return; }
                if (!isPro) { setShowProModal(true); return; }
                const check = await quotaService.canStartSession();
                if (!check.allowed) {
                  setShowQuotaModal(true);
                  return;
                }
                setSelectedScenario(id);
                setConversationSessionKey(k => k + 1);
                setAppState('conversation');
              }}
              onDailyPractice={async () => {
                if (!user) { await handleLogin(); return; }
                const check = await quotaService.canStartSession();
                if (!check.allowed) {
                  setShowQuotaModal(true);
                  return;
                }
                setAppState('daily-practice');
              }}
              onDailyVocab={async () => {
                if (!user) { await handleLogin(); return; }
                const check = await quotaService.canStartSession();
                if (!check.allowed) {
                  setShowQuotaModal(true);
                  return;
                }
                setAppState('daily-vocab');
              }}
              onReset={handleResetProfile}
              onSettings={() => setAppState('settings')}
            />
          )}
          {appState === 'conversation' && (
            <Conversation
              key={`conversation-${selectedScenario}-${conversationSessionKey}`}
              userLevel={userProfile.level}
              scenarioId={selectedScenario}
              userId={user?.uid ?? null}
              onBack={() => setAppState('scenarios')}
              onComplete={(data) => {
                // Show results right away; counting, level check and saving finish in the background
                setConversationResult(data);
                setAppState('conversation-result');
                void handleSessionComplete(data);
              }}
            />
          )}
          {appState === 'conversation-result' && conversationResult && (
            <ConversationResult
              key="conversation-result"
              data={conversationResult}
              onBack={() => { setConversationResult(null); setAppState('scenarios'); }}
            />
          )}
          {appState === 'daily-practice' && (
            <DailyPractice 
              key="daily-practice"
              userLevel={userProfile.level}
              onBack={() => setAppState('scenarios')}
              onComplete={handleSessionComplete}
            />
          )}
          {appState === 'daily-vocab' && (
            <DailyVocab 
              key="daily-vocab"
              userLevel={userProfile.level}
              onBack={() => setAppState('scenarios')}
              onComplete={handleSessionComplete}
            />
          )}
          {appState === 'dashboard' && (
            <Dashboard 
              key="dashboard" 
              profile={userProfile} 
              onReset={() => setAppState('settings')}
            />
          )}
          {appState === 'settings' && (
            <SettingsView
              key="settings"
              profile={userProfile}
              onBack={() => setAppState('scenarios')}
              onReset={handleResetProfile}
              onLogout={handleLogout}
              user={user}
              onAdminDashboard={() => setAppState('admin')}
              onTakePlacement={startPlacementTest}
            />
          )}
          {appState === 'admin' && (
            <AdminDashboard
              key="admin"
              user={user}
              onBack={() => setAppState('settings')}
            />
          )}
          {appState === 'scoring-guide' && (
            <ScoringGuide
              key="scoring-guide"
              onBack={() => setAppState('scenarios')}
            />
          )}
        </AnimatePresence>
      </main>

      {showQuotaModal && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:24 }}
          onClick={() => setShowQuotaModal(false)}>
          <div style={{ background:'#fff', borderRadius:24, padding:'32px 28px', maxWidth:360, width:'100%', textAlign:'center' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ fontSize:40, marginBottom:12 }}>⏰</div>
            {quotaStatus?.period === 'day' ? (
              <>
                <h3 style={{ fontSize:20, fontWeight:700, color:'#0f172a', marginBottom:10 }}>Daily limit reached</h3>
                <p style={{ fontSize:14, color:'#64748b', lineHeight:1.6, marginBottom:20 }}>
                  You've used all of today's practice sessions.<br />Come back tomorrow for a fresh set.
                </p>
                <div style={{ background:'#f8fafc', border:'1px solid #e2e8f0', borderRadius:12, padding:'12px 16px', marginBottom:20, fontSize:13, color:'#475569' }}>
                  🔄 Resets at <strong>midnight UTC</strong>
                </div>
              </>
            ) : (
              <>
                <h3 style={{ fontSize:20, fontWeight:700, color:'#0f172a', marginBottom:10 }}>Weekly free sessions used</h3>
                <p style={{ fontSize:14, color:'#64748b', lineHeight:1.6, marginBottom:20 }}>
                  The free plan includes {quotaStatus?.limit ?? 3} practice sessions per week.<br />
                  SpeakFlow Pro (coming soon) gives you daily sessions and Real-life Scenarios.
                </p>
                <div style={{ background:'#f8fafc', border:'1px solid #e2e8f0', borderRadius:12, padding:'12px 16px', marginBottom:20, fontSize:13, color:'#475569' }}>
                  🔄 Resets <strong>Monday 00:00 UTC</strong>
                  {quotaStatus?.resetsAt && <> ({new Date(quotaStatus.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} your time)</>}
                </div>
              </>
            )}
            <button
              onClick={() => setShowQuotaModal(false)}
              style={{ width:'100%', padding:14, background:'#0f172a', color:'#fff', border:'none', borderRadius:12, fontSize:14, fontWeight:600, cursor:'pointer' }}>
              Got it
            </button>
          </div>
        </div>
      )}

      {showProModal && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:24 }}
          onClick={() => setShowProModal(false)}>
          <div style={{ background:'#fff', borderRadius:24, padding:'32px 28px', maxWidth:380, width:'100%', textAlign:'center' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ fontSize:40, marginBottom:12 }}>⭐</div>
            <h3 style={{ fontSize:20, fontWeight:700, color:'#0f172a', marginBottom:10 }}>Real-life Scenarios are Pro</h3>
            <p style={{ fontSize:14, color:'#64748b', lineHeight:1.6, marginBottom:20 }}>
              Role-play a work meeting, job interview, social chat or travel situation with instant feedback on every answer.
              SpeakFlow Pro subscriptions are coming soon.
            </p>
            <div style={{ background:'#f8fafc', border:'1px solid #e2e8f0', borderRadius:12, padding:'12px 16px', marginBottom:20, fontSize:13, color:'#475569' }}>
              Impromptu Speech and Word Builder stay free every day.
            </div>
            <button
              onClick={() => setShowProModal(false)}
              style={{ width:'100%', padding:14, background:'#0f172a', color:'#fff', border:'none', borderRadius:12, fontSize:14, fontWeight:600, cursor:'pointer' }}>
              Got it
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function NavIcon({ active, onClick, icon, label }: { active: boolean, onClick: () => void, icon: React.ReactNode, label: string }) {
  return (
    <button 
      onClick={onClick}
      className={`flex flex-col items-center gap-1 transition-colors ${active ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600'}`}
    >
      {icon}
      <span className="text-[10px] font-medium uppercase tracking-wider">{label}</span>
      {active && (
        <motion.div 
          layoutId="nav-indicator" 
          className="absolute -bottom-3 w-1 h-1 bg-indigo-600 rounded-full md:hidden" 
        />
      )}
    </button>
  );
}

// --- Components for User Stories ---

const IELTS_CRITERIA = `
IELTS Speaking Assessment Criteria:
1. Fluency and Coherence: Ability to speak at length, use cohesive devices, and avoid excessive hesitation.
2. Lexical Resource: Range and precision of vocabulary used.
3. Grammatical Range and Accuracy: Variety and correct use of grammatical structures.
4. Pronunciation: Clarity of speech and use of phonological features.
`;

function Onboarding({ onComplete, onLevelDetected, onCancel, currentLevel, onLogin, user, error }: { onComplete: (level: ProficiencyLevel) => void, onLevelDetected?: (level: ProficiencyLevel) => void, onCancel?: () => void, currentLevel?: ProficiencyLevel, onLogin: () => void, user: User | null, error?: string | null, key?: string }) {
  const aiRef = useRef(new AISession('placement'));
  const [step, setStep] = useState<'welcome' | 'testing' | 'result'>('welcome');
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [responses, setResponses] = useState<string[]>([]);
  const [userInput, setUserInput] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [detectedLevel, setDetectedLevel] = useState<ProficiencyLevel>(null);
  const [levelReason, setLevelReason] = useState<string | null>(null);
  const savedResultRef = useRef(false);
  const [placementError, setPlacementError] = useState<string | null>(null);

  // Save the result the moment the test finishes, even if the user leaves this screen
  useEffect(() => {
    if (step === 'result' && detectedLevel && !savedResultRef.current) {
      savedResultRef.current = true;
      onLevelDetected?.(detectedLevel);
    }
  }, [step, detectedLevel]);
  const recognitionRef = useRef<any>(null);

  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRecognition) {
      recognitionRef.current = new SpeechRecognition();
      recognitionRef.current.continuous = true;
      recognitionRef.current.interimResults = true;
      recognitionRef.current.lang = 'en-US';

      recognitionRef.current.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        setUserInput(transcript);
      };

      recognitionRef.current.onerror = (event: any) => {
        console.error("Speech Recognition Error:", event.error);
        setIsListening(false);
        if (event.error === 'not-allowed') {
          alert("Microphone access was denied. Please check your browser settings and allow microphone access for this site.");
        }
      };

      recognitionRef.current.onend = () => {
        setIsListening(false);
      };
    } else {
      console.warn("Speech Recognition not supported in this browser.");
    }
  }, []);

  const toggleListening = () => {
    if (!recognitionRef.current) {
      alert("Speech recognition is not supported in your browser. Please try using Chrome, Edge, or Safari.");
      return;
    }
    if (isListening) {
      recognitionRef.current.stop();
    } else {
      try {
        setUserInput("");
        recognitionRef.current.start();
        setIsListening(true);
      } catch (err) {
        console.error("Failed to start speech recognition:", err);
        setIsListening(false);
      }
    }
  };

  const questions = [
    "Tell me about your typical workday. What are your main responsibilities?",
    "What was a challenging situation you faced recently at work or in your studies, and how did you handle it?",
    "Why do you want to improve your English speaking skills right now? What is your main goal?"
  ];

  const handleNext = async () => {
    if (!userInput.trim()) return;
    if (isListening) toggleListening();

    const newResponses = [...responses, userInput];
    setResponses(newResponses);
    setUserInput("");

    if (currentQuestionIndex < questions.length - 1) {
      setCurrentQuestionIndex(prev => prev + 1);
    } else {
      setIsProcessing(true);
      try {
        const model = "gemini-flash-latest";
        const prompt = `
          Analyze the following English learner's spoken responses (transcribed) to determine their level based on ${IELTS_CRITERIA}.
          
          Responses:
          ${newResponses.map((r, i) => `Q${i+1}: ${r}`).join('\n')}
          
          First estimate an IELTS Speaking band (0-9, in 0.5 steps) from the four criteria,
          then map it to a CEFR level:
          - A2: IELTS 3.0 - 3.5 (short, simple sentences; frequent basic errors; limited vocabulary)
          - B1: IELTS 4.0 - 5.0 (can talk about familiar topics; noticeable errors; limited range)
          - B2: IELTS 5.5 - 6.5 (extended answers; good range with some errors; generally clear)
          - C1: IELTS 7.0 - 8.0 (flexible, precise and idiomatic; complex grammar with only occasional slips)
          - C2: IELTS 8.5 - 9.0 (near-native; sophisticated, nuanced language with virtually no errors)
          Judge only what the responses show. Do not default to the middle; use the full range.
          
          Return ONLY a JSON object:
          {
            "ielts": number,
            "level": "A2" | "B1" | "B2" | "C1" | "C2",
            "reason": "One or two sentences on what placed them at this level, based on the IELTS criteria."
          }
        `;

        const response = await aiRef.current.generate({
          model,
          contents: prompt,
          config: { responseMimeType: "application/json" }
        });

        const result = parseAIJson(response.text);
        // Only accept a level the app supports; anything else falls back to B1
        const level = String(result?.level || '').toUpperCase().trim();
        setDetectedLevel((LEVELS as readonly string[]).includes(level) ? level as ProficiencyLevel : 'B1');
        setLevelReason(typeof result?.reason === 'string' ? result.reason : null);
        setStep('result');
      } catch (error: any) {
        console.error("Placement Error:", error);
        if (currentLevel || error?.code) {
          // A retake (or a refused request, e.g. the daily test limit) must not overwrite the level
          setPlacementError(error?.message || "We couldn't score your answers. Your level wasn't changed — please try again.");
          setStep('welcome');
          setCurrentQuestionIndex(0);
          setResponses([]);
          setUserInput("");
        } else {
          setDetectedLevel('B1');
          setStep('result');
        }
      } finally {
        setIsProcessing(false);
      }
    }
  };

  return (
    <motion.div 
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -20 }}
      className="max-w-2xl mx-auto pt-16 md:pt-24 px-6 text-center"
    >
      <AnimatePresence mode="wait">
        {step === 'welcome' && (
          <motion.div key="welcome" initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }}>
            <div className="w-20 h-20 bg-brand-50 text-brand-600 rounded-[2rem] flex items-center justify-center mx-auto mb-8 shadow-sm">
              <Mic size={36} />
            </div>
            <h1 className="text-4xl font-display font-black tracking-tight mb-4 text-slate-900">Find Your Speaking Level</h1>
            <p className="text-slate-500 text-lg mb-12 leading-relaxed">
              {currentLevel
                ? <>Your current level is <strong className="text-slate-900">{currentLevel}</strong>. Retake the 3 questions to update it — your newest result replaces the old one.</>
                : "Let's find your starting point. Answer 3 quick spoken questions to see where your English is today, from A2 to C2."}
            </p>
            
            <div className="flex flex-col gap-4 max-w-xs mx-auto">
              <button 
                onClick={() => { setPlacementError(null); if (user) setStep('testing'); else onLogin(); }}
                className="w-full bg-brand-600 text-white px-10 py-4 rounded-2xl font-bold shadow-xl shadow-brand-100 hover:bg-brand-700 hover:scale-105 transition-all flex items-center justify-center gap-2"
              >
                {user ? (currentLevel ? 'Retake Assessment' : 'Start Assessment') : 'Sign in to Start'} <ChevronRight size={20} />
              </button>

              {placementError && (
                <div className="p-4 bg-amber-50 border border-amber-100 rounded-2xl flex items-start gap-3 text-left">
                  <AlertCircle size={16} className="text-amber-600 mt-0.5 shrink-0" />
                  <p className="text-sm text-amber-800">{placementError}</p>
                </div>
              )}

              {!user && (
                <a
                  href="/about"
                  className="text-sm font-bold text-slate-400 hover:text-brand-600 underline underline-offset-2 transition-colors"
                >
                  New here? Learn about SpeakFlow
                </a>
              )}

              {onCancel && (
                <button
                  onClick={onCancel}
                  className="w-full text-slate-500 hover:text-slate-900 px-10 py-3 rounded-2xl font-bold transition-colors"
                >
                  Keep my current level
                </button>
              )}


              {error && (
                <div className="mt-4 p-4 bg-red-50 border border-red-100 rounded-2xl flex items-start gap-3 text-left">
                  <AlertCircle size={16} className="text-red-600 mt-0.5 shrink-0" />
                  <p className="text-xs text-red-800 font-medium leading-relaxed">{error}</p>
                </div>
              )}
            </div>
          </motion.div>
        )}

        {step === 'testing' && (
          <motion.div key="testing" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }} className="space-y-10">
            <div className="space-y-2">
              <div className="flex justify-center gap-2">
                {questions.map((_, i) => (
                  <div key={i} className={`h-1.5 rounded-full transition-all ${i === currentQuestionIndex ? 'w-8 bg-brand-600' : 'w-2 bg-slate-200'}`} />
                ))}
              </div>
              <p className="text-[10px] text-slate-400 uppercase font-black tracking-widest">Question {currentQuestionIndex + 1} of 3</p>
            </div>

            <div className="p-10 bg-white border border-slate-100 rounded-[3rem] shadow-sm relative">
              <h2 className="text-2xl font-display font-bold text-slate-900 leading-tight mb-8">"{questions[currentQuestionIndex]}"</h2>
              
              <div className="relative h-32 flex items-center justify-center">
                {isListening ? (
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map(i => (
                      <motion.div
                        key={i}
                        animate={{ height: [10, 40, 10] }}
                        transition={{ repeat: Infinity, duration: 0.5, delay: i * 0.1 }}
                        className="w-1 bg-brand-500 rounded-full"
                      />
                    ))}
                  </div>
                ) : (
                  <p className="text-slate-400 text-sm italic">Tap the mic and start speaking...</p>
                )}
              </div>
              
              <button 
                onClick={toggleListening}
                className={`absolute -bottom-8 left-1/2 -translate-x-1/2 w-20 h-20 rounded-[2rem] flex items-center justify-center shadow-2xl transition-all ${isListening ? 'bg-red-500 hover:bg-red-600 scale-110' : 'bg-brand-600 hover:bg-brand-700 hover:scale-105'}`}
              >
                {isListening ? <MicOff size={32} className="text-white" /> : <Mic size={32} className="text-white" />}
              </button>
            </div>

            <div className="pt-12">
              <button 
                onClick={handleNext}
                disabled={isProcessing || !userInput.trim()}
                className="bg-slate-900 text-white px-10 py-4 rounded-2xl font-bold shadow-xl shadow-slate-100 hover:bg-slate-800 disabled:bg-slate-200 transition-all flex items-center gap-2 mx-auto"
              >
                {isProcessing ? "Analyzing..." : currentQuestionIndex === questions.length - 1 ? "Finish Assessment" : "Next Question"} <ChevronRight size={20} />
              </button>
            </div>
          </motion.div>
        )}

        {step === 'result' && (
          <motion.div key="result" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}>
            <div className="w-24 h-24 bg-emerald-50 text-emerald-600 rounded-[2.5rem] flex items-center justify-center mx-auto mb-8 shadow-sm">
              <Award size={48} />
            </div>
            <h1 className="text-4xl font-display font-black tracking-tight mb-4 text-slate-900">Assessment Complete!</h1>
            <p className="text-slate-500 text-lg mb-2">Your current IELTS-based level is:</p>
            <div className="text-7xl font-display font-black text-brand-600 mb-6">{detectedLevel}</div>
            {levelReason && (
              <p className="text-slate-600 text-sm mb-6 max-w-md mx-auto leading-relaxed bg-slate-50 border border-slate-100 rounded-2xl px-5 py-4">
                {levelReason}
              </p>
            )}
            <p className="text-slate-500 mb-12 max-w-md mx-auto leading-relaxed">
              Great job! We've tailored your practice sessions to match your <strong>{detectedLevel}</strong> proficiency level.
            </p>
            <button 
              onClick={() => onComplete(detectedLevel)}
              className="bg-brand-600 text-white px-14 py-4 rounded-2xl font-bold shadow-xl shadow-brand-100 hover:bg-brand-700 hover:scale-105 transition-all mx-auto"
            >
              Start Practicing
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

function ScenarioSelection({ userLevel, userId, quotaRemaining, isPro, onSelect, onDailyPractice, onDailyVocab, onReset, onSettings, onRetakeTest }: { userLevel: ProficiencyLevel, userId: string | null, quotaRemaining: number, isPro: boolean, onRetakeTest?: () => void, onSelect: (id: string) => void, onDailyPractice: () => void, onDailyVocab: () => void, onReset: () => void, onSettings: () => void, key?: string }) {
  const scenarios = [
    { id: 'meeting', title: 'Work Meeting', icon: <MessageSquare />, description: 'Discuss project updates with your team.', level: 'B2' },
    { id: 'interview', title: 'Job Interview', icon: <Award />, description: 'Practice answering common interview questions.', level: 'B2' },
    { id: 'social', title: 'Casual Social', icon: <TrendingUp />, description: 'Small talk at a networking event.', level: 'B1' },
    { id: 'travel', title: 'Travel/Service', icon: <BookOpen />, description: 'Ordering at a restaurant or checking in.', level: 'B1' },
  ];

  return (
    <motion.div 
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="max-w-5xl mx-auto pt-12 pb-24 px-6"
    >
      {/* Quota Progress Bar */}
      <QuotaBar userId={userId} refreshKey={quotaRemaining} />

      <header className="mb-12 flex items-end justify-between">
        <div>
          <div className="flex items-center gap-2 text-brand-600 font-black text-[10px] uppercase tracking-[0.2em] mb-3">
            <TrendingUp size={14} /> Level {userLevel}
            {onRetakeTest && (
              <button
                onClick={onRetakeTest}
                className="ml-2 text-slate-400 hover:text-brand-600 underline underline-offset-2 normal-case tracking-normal font-bold transition-colors"
              >
                Retake level test
              </button>
            )}
          </div>
          <h1 className="text-5xl font-display font-black tracking-tighter text-slate-900">Practice Hub</h1>
          <p className="text-slate-500 mt-2 text-lg">Master real-life English situations.</p>
        </div>
      </header>

      {/* Daily Practice Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-12">
        <motion.button
          whileHover={{ y: -5, scale: 1.01 }}
          whileTap={{ scale: 0.98 }}
          onClick={onDailyPractice}
          className="p-8 bg-brand-600 rounded-[2.5rem] text-white text-left relative overflow-hidden group shadow-2xl shadow-brand-100"
        >
          <div className="relative z-10">
            <div className="flex items-center gap-2 text-brand-200 font-black text-[10px] uppercase tracking-widest mb-4">
              <Mic size={14} /> Warm-up
            </div>
            <h2 className="text-3xl font-display font-bold mb-2">Impromptu Speech</h2>
            <p className="text-brand-100/80 text-sm leading-relaxed max-w-[80%]">Master thinking on your feet with 90-second random topics.</p>
            <div className="mt-8 flex items-center gap-2 font-black text-xs uppercase tracking-widest group-hover:gap-4 transition-all">
              Start Session <ChevronRight size={14} />
            </div>
          </div>
          <div className="absolute right-[-20px] bottom-[-20px] opacity-10 group-hover:opacity-20 group-hover:scale-110 transition-all duration-500">
            <Mic size={160} />
          </div>
        </motion.button>

        <motion.button
          whileHover={{ y: -5, scale: 1.01 }}
          whileTap={{ scale: 0.98 }}
          onClick={onDailyVocab}
          className="p-8 bg-emerald-600 rounded-[2.5rem] text-white text-left relative overflow-hidden group shadow-2xl shadow-emerald-100"
        >
          <div className="relative z-10">
            <div className="flex items-center gap-2 text-emerald-100 font-black text-[10px] uppercase tracking-widest mb-4">
              <BookOpen size={14} /> Vocabulary
            </div>
            <h2 className="text-3xl font-display font-bold mb-2">Word Builder</h2>
            <p className="text-emerald-50/80 text-sm leading-relaxed max-w-[80%]">Learn 3 high-impact words daily tailored to your level.</p>
            <div className="mt-8 flex items-center gap-2 font-black text-xs uppercase tracking-widest group-hover:gap-4 transition-all">
              Start Session <ChevronRight size={14} />
            </div>
          </div>
          <div className="absolute right-[-20px] bottom-[-20px] opacity-10 group-hover:opacity-20 group-hover:scale-110 transition-all duration-500">
            <BookOpen size={160} />
          </div>
        </motion.button>
      </div>

      <div className="space-y-6">
        <h3 className="text-[10px] text-slate-400 uppercase font-black tracking-[0.3em] pl-2 flex items-center gap-2">
          Real-life Scenarios
          <span className="flex items-center gap-1 text-[10px] font-black bg-amber-100 text-amber-700 px-2 py-0.5 rounded tracking-widest">
            <Star size={10} /> PRO
          </span>
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {scenarios.map((s) => (
            <motion.button 
              key={s.id}
              whileHover={{ x: 5 }}
              onClick={() => onSelect(s.id)}
              className="group p-6 bg-white border border-slate-100 rounded-[2rem] text-left hover:border-brand-500 hover:shadow-xl hover:shadow-brand-50 transition-all flex items-center gap-6"
            >
              <div className="w-16 h-16 bg-slate-50 text-slate-400 rounded-2xl flex items-center justify-center group-hover:bg-brand-50 group-hover:text-brand-600 transition-all shrink-0">
                {React.cloneElement(s.icon as React.ReactElement, { size: 28 })}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between mb-1">
                  <h4 className="font-display font-bold text-slate-900 group-hover:text-brand-600 transition-colors">{s.title}</h4>
                  <span className="flex items-center gap-1">
                    {!isPro && <Lock size={12} className="text-amber-500" aria-label="Pro feature" />}
                    <span className="text-[10px] font-black bg-slate-100 text-slate-500 px-2 py-0.5 rounded uppercase tracking-tighter">{s.level}</span>
                  </span>
                </div>
                <p className="text-slate-500 text-xs line-clamp-1">{s.description}</p>
              </div>
              <ChevronRight size={20} className="text-slate-300 group-hover:text-brand-500 group-hover:translate-x-1 transition-all" />
            </motion.button>
          ))}
        </div>
      </div>

      <AboutBanner className="mt-12" />
    </motion.div>
  );
}

function Conversation({ userLevel, scenarioId, userId, onBack, onComplete }: { userLevel: ProficiencyLevel, scenarioId: string | null, userId: string | null, onBack: () => void, onComplete: (data?: any) => void, key?: string }) {
  const aiRef = useRef(new AISession('scenario'));
  const [messages, setMessages] = useState<{ role: 'ai' | 'user', text: string, feedback?: any }[]>([]);
  const [isListening, setIsListening] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [userInput, setUserInput] = useState("");
  const [timeLeft, setTimeLeft] = useState(300); // 5 minutes in seconds
  const [isFinished, setIsFinished] = useState(false);
  const [subTopic, setSubTopic] = useState("");
  const [context, setContext] = useState("");
  const [openingLine, setOpeningLine] = useState("");
  const [hasStarted, setHasStarted] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const recognitionRef = useRef<any>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  // Timer logic
  useEffect(() => {
    if (hasStarted && timeLeft > 0 && !isFinished && !isProcessing) {
      timerRef.current = setInterval(() => {
        setTimeLeft(prev => prev - 1);
      }, 1000);
    } else if (timeLeft === 0 && !isFinished) {
      setIsFinished(true);
      onComplete({ scenario: scenarioId, topic: subTopic, messages, sessionId: aiRef.current.id });
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [timeLeft, isFinished, hasStarted, isProcessing]);

  // Dynamic Topic Generation
  useEffect(() => {
    const initConversation = async () => {
      setIsProcessing(true);
      try {
        const prompt = `Generate a UNIQUE and SPECIFIC sub-topic for English practice.
        Scenario: ${scenarioId}
        Level: ${userLevel}
        Random Seed: ${Math.random()}
        
        Rules:
        1. subTopic: A very specific situation (e.g. instead of 'Job Interview', use 'Interview for a Senior Designer role at a tech startup').
        2. openingLine: Natural first sentence from AI to start the roleplay.
        3. context: 1-sentence setting (e.g. 'You are sitting in a glass-walled office with the Creative Director.').
        
        JSON Format: {"subTopic": "", "openingLine": "", "context": ""}`;

        const response = await aiRef.current.generate({
          model: "gemini-flash-latest",
          contents: prompt,
          config: { 
            responseMimeType: "application/json",
            maxOutputTokens: 150,
            temperature: 0.7
          }
        });

        const data = JSON.parse(response.text || "{}");
        const finalData = {
          subTopic: data.subTopic || "General Practice",
          context: data.context || "Practice your English in this real-life scenario.",
          openingLine: data.openingLine || "Hello! Let's start our practice."
        };

        setSubTopic(finalData.subTopic);
        setContext(finalData.context);
        setOpeningLine(finalData.openingLine);
        
        setMessages([]); // Clear messages for new topic
        setHasStarted(false); // Reset start state
      } catch (error: any) {
        console.error("Topic Gen Error:", error);
        
        // If quota exceeded, show a specific message
        if (error.message?.includes("quota") || error.message?.includes("429")) {
          setSubTopic("Quota Reached");
          setContext("You've hit the daily limit for AI practice. Please try again in a few hours or tomorrow!");
          setOpeningLine("I'm resting my linguistic circuits right now. Let's talk again soon!");
        } else {
          const fallback = scenarioId ? FALLBACK_SCENARIOS[scenarioId] : null;
          setSubTopic(fallback?.subTopic || "General Practice");
          setContext("Practice your English in this real-life scenario.");
          setOpeningLine(fallback?.openingLine || "Hi! Let's start our practice session.");
        }
        setMessages([]);
        setHasStarted(false);
      } finally {
        setIsProcessing(false);
      }
    };
    initConversation();
  }, [scenarioId, userLevel, refreshKey]);

  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRecognition) {
      recognitionRef.current = new SpeechRecognition();
      recognitionRef.current.continuous = true;
      recognitionRef.current.interimResults = true;
      recognitionRef.current.lang = 'en-US';

      recognitionRef.current.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        setUserInput(transcript);
      };

      recognitionRef.current.onerror = (event: any) => {
        console.error("Speech Recognition Error:", event.error);
        setIsListening(false);
      };

      recognitionRef.current.onend = () => {
        setIsListening(false);
      };
    } else {
      console.warn("Speech Recognition not supported in this browser.");
    }
  }, []);

  const toggleListening = () => {
    if (isFinished) return;
    if (!recognitionRef.current) {
      alert("Speech recognition is not supported in your browser. Please try using Chrome, Edge, or Safari.");
      return;
    }
    if (isListening) {
      recognitionRef.current.stop();
    } else {
      try {
        setUserInput("");
        recognitionRef.current.start();
        setIsListening(true);
      } catch (err) {
        console.error("Failed to start speech recognition:", err);
        setIsListening(false);
      }
    }
  };

  const handleStart = () => {
    setHasStarted(true);
    setMessages([{ role: 'ai', text: openingLine }]);
  };

  const getFeedbackAndResponse = async (text: string) => {
    if (isFinished) return;
    setIsProcessing(true);
    try {
      const history = messages.slice(-6).map(m => `${m.role.toUpperCase()}: ${m.text}`).join('\n');
      
      const prompt = `
        Role: English tutor for a ${userLevel} learner.
        Current Situation: ${context}
        Current Topic: ${subTopic}
        
        Conversation History:
        ${history}
        
        User Input: "${text}"
        Time Left: ${Math.floor(timeLeft / 60)}m ${timeLeft % 60}s
        
        Task:
        1. Provide IELTS feedback (improved version of user's last sentence, 1-2 sentence explanation of why it's better, and a score estimate like '6.5' or '7.0').
        2. Continue the conversation naturally based on the "Current Situation". Stay in character as the person in the scenario.
        
        JSON Format:
        {
          "improved": "A more natural/advanced version of the user's input",
          "explanation": "Brief linguistic explanation of the improvement",
          "score_estimate": "IELTS Band (e.g. 7.5)",
          "next_turn": "Your natural response in the roleplay"
        }
      `;

      const response = await aiRef.current.generate({
        model: "gemini-flash-latest",
        contents: prompt,
        config: { 
          responseMimeType: "application/json",
          temperature: 0.8
        }
      });

      console.log("AI Response:", response.text);
      const data = JSON.parse(response.text || "{}");
      
      const feedback = {
        original: text,
        improved: data.improved,
        explanation: data.explanation,
        score: data.score_estimate
      };

      setMessages(prev => [
        ...prev, 
        { role: 'user', text, feedback },
        { role: 'ai', text: data.next_turn }
      ]);
      setUserInput("");
    } catch (error: any) {
      console.error("AI Error:", error);

      if (error.message?.includes("quota") || error.message?.includes("429")) {
        // Quota hit mid-session → end immediately and go to results
        setMessages(prev => [...prev, { role: 'user', text, feedback: { score: 'N/A', improved: text, explanation: '' } }]);
        setUserInput("");
        setIsFinished(true);
        onComplete({ scenario: scenarioId, topic: subTopic, messages: [...messages, { role: 'user', text }], quotaHit: true, sessionId: aiRef.current.id });
        return;
      }

      // Generic connection error — show inline notice, don't kill session
      setMessages(prev => [
        ...prev,
        { role: 'user', text, feedback: { score: 'N/A', improved: text, explanation: 'Could not analyse this response — connection issue.' } },
        { role: 'ai', text: "Sorry, I had trouble processing that. Could you try again?" }
      ]);
      setUserInput("");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSend = () => {
    if (userInput.trim() && !isFinished) {
      if (isListening) toggleListening();
      getFeedbackAndResponse(userInput);
    }
  };

  const handleFinish = () => {
    setIsFinished(true);
    onComplete({ scenario: scenarioId, topic: subTopic, messages, sessionId: aiRef.current.id });
  };

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="h-screen flex flex-col bg-slate-50">
      <header className="p-4 bg-white border-b border-slate-200 flex items-center justify-between sticky top-0 z-10">
        <button onClick={onBack} className="p-2 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-xl transition-all">
          <ChevronRight size={24} className="rotate-180" />
        </button>
        <div className="text-center flex-1 px-4">
          <AnimatePresence mode="wait">
            {isProcessing && messages.length <= 1 ? (
              <motion.div
                key="loading-topic"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="flex items-center justify-center gap-2"
              >
                <RefreshCw size={12} className="animate-spin text-brand-500" />
                <span className="text-[10px] text-slate-400 uppercase tracking-widest font-bold animate-pulse">Generating...</span>
              </motion.div>
            ) : (
              <motion.div
                key={subTopic}
                initial={{ opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -5 }}
              >
                <h2 className="font-bold text-xs text-slate-400 uppercase tracking-widest mb-0.5">Scenario Practice</h2>
                <p className="text-[10px] text-slate-400 font-medium">Level {userLevel} • {formatTime(timeLeft)} left</p>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        <div className="flex items-center gap-2">
          <button 
            onClick={handleFinish}
            className="px-4 py-2 bg-slate-900 text-white text-[10px] font-black uppercase tracking-widest rounded-xl hover:bg-slate-800 transition-all"
          >
            Finish
          </button>
          <button
            onClick={async () => {
              setRefreshKey(prev => prev + 1);
            }}
            disabled={isProcessing || messages.length > 1}
            className="p-2 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-xl transition-all disabled:opacity-0"
            title="Regenerate topic"
          >
            <RefreshCw size={20} className={isProcessing ? 'animate-spin' : ''} />
          </button>
          <div className={`w-10 h-10 rounded-xl border-2 flex items-center justify-center text-xs font-bold transition-colors ${timeLeft < 60 ? 'border-red-500 text-red-500 animate-pulse' : 'border-indigo-100 text-indigo-600 bg-indigo-50'}`}>
            {Math.ceil(timeLeft / 60)}m
          </div>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-6">
        <AnimatePresence mode="wait">
          {isProcessing && messages.length === 0 ? (
            <motion.div 
              key="loading-briefing"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="max-w-2xl mx-auto mb-8"
            >
              <div className="bg-white border border-slate-100 rounded-[2.5rem] p-12 shadow-sm flex flex-col items-center justify-center text-center space-y-4">
                <div className="w-16 h-16 bg-slate-50 rounded-2xl flex items-center justify-center">
                  <RefreshCw size={32} className="animate-spin text-brand-500" />
                </div>
                <div>
                  <h3 className="text-xl font-bold text-slate-900">Curating your scenario...</h3>
                  <p className="text-slate-400 text-sm">Preparing a custom mission for your level.</p>
                </div>
              </div>
            </motion.div>
          ) : subTopic && !hasStarted ? (
            <motion.div 
              key={subTopic}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="max-w-2xl mx-auto mb-8"
            >
              <div className="bg-white border border-slate-200 rounded-[2.5rem] p-8 shadow-sm overflow-hidden relative">
                <div className="absolute top-0 right-0 p-12 opacity-[0.03] -rotate-12">
                  <MessageSquare size={160} />
                </div>
                <div className="relative z-10">
                  <div className="flex items-center justify-between mb-6">
                    <div className="flex items-center gap-2 text-brand-600 font-bold text-[10px] uppercase tracking-[0.2em]">
                      <BookOpen size={14} /> Mission Briefing
                    </div>
                    <button
                      onClick={async () => {
                        setRefreshKey(prev => prev + 1);
                      }}
                      disabled={isProcessing}
                      className="flex items-center gap-2 text-[10px] font-bold text-slate-400 hover:text-brand-600 transition-colors uppercase tracking-widest disabled:opacity-50"
                      title="Get a different topic"
                    >
                      <RefreshCw size={12} className={isProcessing ? 'animate-spin' : ''} /> New Topic
                    </button>
                  </div>
                  
                  <h3 className="text-3xl font-display font-black text-slate-900 mb-4 leading-tight">{subTopic}</h3>
                  <p className="text-slate-500 text-lg leading-relaxed max-w-xl mb-8">{context}</p>
                  
                  <div className="flex flex-col sm:flex-row items-center gap-4 mb-8">
                    <button 
                      onClick={handleStart}
                      className="w-full sm:w-auto bg-brand-600 text-white px-10 py-4 rounded-2xl font-bold shadow-lg shadow-brand-100 hover:bg-brand-700 transition-all flex items-center justify-center gap-2 group"
                    >
                      Start Practice
                      <ChevronRight size={18} className="group-hover:translate-x-1 transition-transform" />
                    </button>
                    <div className="flex items-center gap-4">
                      <div className="flex items-center gap-2">
                        <div className="w-2 h-2 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.4)]" />
                        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">AI Tutor Active</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-2 h-2 rounded-full bg-indigo-500 shadow-[0_0_8px_rgba(99,102,241,0.4)]" />
                        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">IELTS {userLevel} Focus</span>
                      </div>
                    </div>
                  </div>

                  <div className="pt-6 border-t border-slate-100">
                    <p className="text-[10px] text-slate-400 font-medium italic">
                      Tip: Take a moment to think about what you want to say before starting.
                    </p>
                  </div>
                </div>
              </div>
            </motion.div>
          ) : subTopic && hasStarted ? (
            <motion.div 
              key="active-briefing"
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="max-w-2xl mx-auto mb-8"
            >
              <div className="bg-white/50 border border-slate-100 rounded-3xl p-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-brand-50 rounded-xl flex items-center justify-center text-brand-600">
                    <BookOpen size={20} />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">{subTopic}</h4>
                    <p className="text-[10px] text-slate-400 font-medium truncate max-w-[200px]">{context}</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <div className="px-3 py-1 bg-indigo-50 text-indigo-600 rounded-lg text-[10px] font-bold uppercase tracking-wider">
                    Level {userLevel}
                  </div>
                </div>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>

        {messages.map((m, i) => (
          <div key={i} className="space-y-3">
            <div className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] p-4 rounded-2xl shadow-sm ${m.role === 'user' ? 'bg-brand-600 text-white rounded-tr-none' : 'bg-white text-slate-800 rounded-tl-none border border-slate-100'}`}>
                <p className="leading-relaxed">{m.text}</p>
              </div>
            </div>
            
            {m.feedback && (
              <motion.div 
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-5 bg-amber-50/50 border border-amber-100 rounded-2xl max-w-[90%] ml-auto shadow-sm"
              >
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2 text-amber-700 font-bold text-[10px] uppercase tracking-wider">
                    <Award size={14} /> IELTS Feedback
                  </div>
                  <div className="bg-amber-200 text-amber-900 px-2 py-0.5 rounded text-[10px] font-black">
                    {m.feedback.score}
                  </div>
                </div>
                <div className="space-y-3">
                  <div>
                    <p className="text-[9px] text-emerald-600 uppercase font-black mb-1 tracking-tighter">Fluent Version</p>
                    <p className="text-slate-900 font-medium text-sm italic">"{m.feedback.improved}"</p>
                  </div>
                  <div>
                    <p className="text-[9px] text-indigo-600 uppercase font-black mb-1 tracking-tighter">Analysis</p>
                    <p className="text-slate-600 text-xs leading-relaxed">{m.feedback.explanation}</p>
                  </div>
                </div>
              </motion.div>
            )}
          </div>
        ))}
        
        {isProcessing && (
          <div className="flex justify-start">
            <div className="bg-white border border-slate-100 p-4 rounded-2xl rounded-tl-none shadow-sm flex items-center gap-3">
              <div className="flex gap-1">
                <motion.div animate={{ scale: [1, 1.5, 1] }} transition={{ repeat: Infinity, duration: 1 }} className="w-1.5 h-1.5 bg-indigo-400 rounded-full" />
                <motion.div animate={{ scale: [1, 1.5, 1] }} transition={{ repeat: Infinity, duration: 1, delay: 0.2 }} className="w-1.5 h-1.5 bg-indigo-400 rounded-full" />
                <motion.div animate={{ scale: [1, 1.5, 1] }} transition={{ repeat: Infinity, duration: 1, delay: 0.4 }} className="w-1.5 h-1.5 bg-indigo-400 rounded-full" />
              </div>
              <span className="text-xs text-slate-400 font-medium">
                {messages.length === 0 ? "Preparing scenario..." : "Analyzing speech..."}
              </span>
            </div>
          </div>
        )}

        {isFinished && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="p-8 text-center text-slate-400 text-sm">
            Session ended — loading results…
          </motion.div>
        )}
      </div>

      <footer className={`p-4 md:p-6 border-t border-slate-200 bg-white sticky bottom-0 transition-all duration-500 ${hasStarted ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0 pointer-events-none'}`}>
        <div className="flex gap-3 items-center max-w-4xl mx-auto">
          <div className="flex-1 relative">
            {isListening ? (
              <div className="w-full p-4 bg-red-50 border border-red-300 rounded-2xl flex items-center gap-3" style={{ minHeight: '52px' }}>
                <div className="flex gap-1 items-end">
                  {[1, 2, 3, 4].map(i => (
                    <motion.div
                      key={i}
                      animate={{ height: [6, 18, 6] }}
                      transition={{ repeat: Infinity, duration: 0.5, delay: i * 0.1 }}
                      className="w-1 bg-red-500 rounded-full"
                    />
                  ))}
                </div>
                <span className="text-sm text-red-600 font-medium">Listening… tap mic to finish</span>
              </div>
            ) : (
              <textarea
                rows={1}
                value={userInput}
                onChange={(e) => {
                  setUserInput(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px';
                }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                placeholder={isFinished ? "Session ended" : "Type your message or tap the mic…"}
                className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:border-brand-500 focus:bg-white focus:ring-4 focus:ring-brand-50 transition-all text-sm resize-none overflow-hidden leading-relaxed"
                disabled={isProcessing || isFinished}
                style={{ minHeight: '52px', maxHeight: '120px' }}
              />
            )}
          </div>
          
          <button 
            onClick={toggleListening}
            disabled={isProcessing || isFinished}
            className={`w-12 h-12 md:w-14 md:h-14 rounded-2xl flex items-center justify-center transition-all shadow-lg ${isListening ? 'bg-red-500 shadow-red-100 scale-110' : 'bg-brand-600 hover:bg-brand-700 shadow-brand-100'} ${isFinished ? 'opacity-50 cursor-not-allowed' : ''}`}
          >
            {isListening ? <MicOff size={20} className="text-white" /> : <Mic size={20} className="text-white" />}
          </button>
          
          <button 
            onClick={handleSend}
            disabled={isProcessing || !userInput.trim() || isFinished}
            className="w-12 h-12 md:w-14 md:h-14 bg-slate-900 text-white rounded-2xl flex items-center justify-center hover:bg-slate-800 disabled:bg-slate-200 transition-all shadow-lg shadow-slate-100"
          >
            <ChevronRight size={20} />
          </button>
        </div>
      </footer>
    </div>
  );
}

function DailyPractice({ userLevel, onBack, onComplete }: { userLevel: ProficiencyLevel, onBack: () => void, onComplete: (data?: any) => void, key?: string }) {
  const aiRef = useRef(new AISession('impromptu'));
  const [step, setStep] = useState<'setup' | 'practice' | 'feedback'>('setup');
  const [topic, setTopic] = useState("");
  const [tips, setTips] = useState<string[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [timeLeft, setTimeLeft] = useState(90); // 1.5 minutes
  const [timerActive, setTimerActive] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [userInput, setUserInput] = useState("");
  const [feedback, setFeedback] = useState<any>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [spokenSeconds, setSpokenSeconds] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  
  const recognitionRef = useRef<any>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  // Text from earlier mic sessions, so pausing and resuming doesn't erase the transcript
  const committedTranscriptRef = useRef("");
  const finishingRef = useRef(false);
  const sessionRecordedRef = useRef(false);

  const generatePractice = async (forceAI = false) => {
    // Use local topic instantly unless user explicitly regenerates
    if (!forceAI) {
      const pick = FALLBACK_TOPICS[Math.floor(Math.random() * FALLBACK_TOPICS.length)];
      setTopic(pick.topic);
      setTips(pick.tips);
      setStep('practice');
      return;
    }

    // AI regenerate path (only on explicit "Regenerate" click)
    setIsProcessing(true);
    setRefreshKey(prev => prev + 1);
    try {
      const prompt = `Generate a random impromptu speech topic and 3 extremely short, clean, actionable tips (max 10 words each). Return ONLY JSON: {"topic": "...", "tips": ["...","...","..."]}`;
      const response = await aiRef.current.generate({
        model: "gemini-flash-latest",
        contents: prompt,
        config: { responseMimeType: "application/json" }
      });
      const data = JSON.parse(response.text || "{}");
      setTopic(data.topic || FALLBACK_TOPICS[0].topic);
      setTips(data.tips || FALLBACK_TOPICS[0].tips);
      setStep('practice');
    } catch {
      const pick = FALLBACK_TOPICS[Math.floor(Math.random() * FALLBACK_TOPICS.length)];
      setTopic(pick.topic);
      setTips(pick.tips);
      setStep('practice');
    } finally {
      setIsProcessing(false);
    }
  };

  useEffect(() => {
    if (step === 'practice' && timeLeft > 0 && timerActive) {
      timerRef.current = setInterval(() => {
        setTimeLeft(prev => prev - 1);
      }, 1000);
    } else if (timeLeft === 0 && step === 'practice') {
      handleFinish();
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [step, timeLeft, timerActive]);

  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRecognition) {
      recognitionRef.current = new SpeechRecognition();
      recognitionRef.current.continuous = true;
      recognitionRef.current.interimResults = true;
      recognitionRef.current.lang = 'en-US';

      recognitionRef.current.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        const prefix = committedTranscriptRef.current;
        setUserInput(prefix ? `${prefix} ${transcript.trim()}` : transcript.trim());
      };

      recognitionRef.current.onerror = (event: any) => {
        console.error("Speech Recognition Error:", event.error);
        setIsListening(false);
      };

      recognitionRef.current.onend = () => {
        setIsListening(false);
      };
    } else {
      console.warn("Speech Recognition not supported in this browser.");
    }
  }, []);

  const toggleListening = () => {
    if (!recognitionRef.current) {
      alert("Speech recognition is not supported in your browser. Please try using Chrome, Edge, or Safari.");
      return;
    }
    if (isListening) {
      recognitionRef.current.stop();
    } else {
      try {
        // Keep what was already said; new speech is appended after it
        committedTranscriptRef.current = userInput.trim();
        recognitionRef.current.start();
        setIsListening(true);
        setTimerActive(true);
      } catch (err) {
        console.error("Failed to start speech recognition:", err);
        setIsListening(false);
      }
    }
  };

  const analyzeSpeech = async (speech: string, secondsUsed: number) => {
    setIsProcessing(true);
    setFeedback(null);
    setFeedbackError(null);

    try {
      const prompt = `You are an experienced IELTS Speaking examiner giving feedback to an English learner (current level: ${userLevel || 'unknown'}).
The learner gave a ${secondsUsed}-second impromptu speech on the topic: "${topic}".
Below is a speech-to-text transcript of exactly what they said. Analyse THIS transcript specifically. Do not give generic advice.

TRANSCRIPT:
"""${speech}"""

Rules:
- Base every comment on the transcript. Quote the learner's own words when pointing out strengths or mistakes.
- The transcript comes from speech recognition, so ignore missing punctuation and capitalisation. Pronunciation cannot be judged from text, so do not score it.
- Score with IELTS band descriptors (0-9, half bands allowed). A short or off-topic answer must score lower; do not inflate.
- "corrections": up to 5 real grammar or word-choice errors from the transcript. If there are none, return an empty array.
- "vocabulary_upgrades": up to 4 plain words or phrases they actually used, with more natural or precise alternatives.
- "fluency_tips": 2-3 tips tied to specific things in this speech (e.g. repeated words, missing linking words, ideas not developed).
- "improved_version": rewrite THEIR speech, keeping their ideas, at roughly one band higher. Do not add new arguments.

Return ONLY this JSON:
{
  "overall_score": "6.0",
  "criteria": {
    "fluency_coherence": { "score": "6.0", "comment": "..." },
    "lexical_resource": { "score": "6.0", "comment": "..." },
    "grammatical_range": { "score": "6.0", "comment": "..." }
  },
  "summary": "2 sentences on how they did overall",
  "strengths": ["...", "..."],
  "corrections": [{ "original": "...", "corrected": "...", "explanation": "..." }],
  "vocabulary_upgrades": [{ "original": "...", "better": "...", "note": "..." }],
  "fluency_tips": ["...", "..."],
  "improved_version": "..."
}`;

      const response = await aiRef.current.generate({
        model: "gemini-flash-latest",
        contents: prompt,
        config: { responseMimeType: "application/json" }
      });

      const data = parseAIJson(response.text);
      if (!data || !data.overall_score) {
        throw new Error('The AI response was missing a score.');
      }
      const result = {
        ...data,
        strengths: Array.isArray(data.strengths) ? data.strengths : [],
        corrections: Array.isArray(data.corrections) ? data.corrections : [],
        vocabulary_upgrades: Array.isArray(data.vocabulary_upgrades) ? data.vocabulary_upgrades : [],
        fluency_tips: Array.isArray(data.fluency_tips) ? data.fluency_tips : [],
      };
      setFeedback(result);

      // Record the session only after analysis finishes, so the level-up check
      // doesn't hit the AI at the same moment (that caused rate-limit failures)
      if (!sessionRecordedRef.current) {
        sessionRecordedRef.current = true;
        onComplete({
          sessionType: 'impromptu',
          topic,
          messages: [{ role: 'user', text: speech, feedback: { score: String(result.overall_score) } }],
          sessionId: aiRef.current.id,
        });
      }
    } catch (error: any) {
      console.error("Feedback Error:", error);
      setFeedbackError(error?.message || 'Something went wrong while analysing your speech.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleFinish = async () => {
    if (finishingRef.current) return; // timer and button can both fire
    finishingRef.current = true;
    if (isListening) recognitionRef.current?.stop();
    setTimerActive(false);
    const secondsUsed = 90 - timeLeft;
    setSpokenSeconds(secondsUsed);
    setStep('feedback');

    const speech = userInput.trim();
    const wordCount = speech ? speech.split(/\s+/).length : 0;
    if (wordCount < 15) {
      setFeedback(null);
      setFeedbackError(
        wordCount === 0
          ? "We didn't pick up any speech. Check that your microphone is allowed, then try again."
          : `We only caught ${wordCount} word${wordCount === 1 ? '' : 's'}, which isn't enough to analyse. Try to speak for at least 30 seconds.`
      );
      return;
    }

    await analyzeSpeech(speech, secondsUsed);
  };

  const restartPractice = () => {
    finishingRef.current = false;
    sessionRecordedRef.current = false;
    committedTranscriptRef.current = "";
    setUserInput("");
    setFeedback(null);
    setFeedbackError(null);
    setTimeLeft(90);
    setTimerActive(false);
    setStep('practice');
  };

  const speechStats = (() => {
    const text = userInput.trim();
    const words = text ? text.split(/\s+/).length : 0;
    const fillers = (text.match(FILLER_REGEX) || []).length;
    // Too short a take gives a meaningless rate, so show a dash instead
    const wpm: number | string = spokenSeconds >= 15 ? Math.round((words / spokenSeconds) * 60) : '—';
    return { words, fillers, wpm };
  })();

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="min-h-screen bg-white flex flex-col">
      <header className="p-4 border-b border-slate-100 flex items-center justify-between">
        <button onClick={onBack} className="text-slate-400 hover:text-slate-600">
          <ChevronRight size={24} className="rotate-180" />
        </button>
        <div className="text-center">
          <h2 className="font-bold text-sm">Daily Warm-up</h2>
          <p className="text-[10px] text-slate-400 uppercase tracking-widest">Impromptu Speech</p>
        </div>
        <div className="w-6" />
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        {step === 'setup' && (
          <div className="max-w-md mx-auto pt-12 text-center space-y-8">
            <div className="w-20 h-20 bg-indigo-50 text-indigo-600 rounded-3xl flex items-center justify-center mx-auto">
              <Volume2 size={40} />
            </div>
            <div>
              <h3 className="text-2xl font-bold mb-2">Ready for your warm-up?</h3>
              <p className="text-slate-500">I'll give you a random topic and some new words to practice. You'll have 90 seconds to speak.</p>
            </div>
            <button 
              onClick={() => generatePractice()}
              disabled={isProcessing}
              className="w-full bg-indigo-600 text-white py-4 rounded-2xl font-bold shadow-lg shadow-indigo-100 hover:bg-indigo-700 transition-all flex items-center justify-center gap-2"
            >
              {isProcessing ? "Generating..." : "Generate Topic"}
            </button>
          </div>
        )}

        {step === 'practice' && (
          <div className="max-w-2xl mx-auto space-y-8">
            <div className="flex items-center justify-between">
              <div className="w-10" />
              <div className="text-center space-y-1">
                <div className={`text-4xl font-display font-black ${timeLeft < 20 ? 'text-red-500 animate-pulse' : 'text-brand-600'}`}>
                  {formatTime(timeLeft)}
                </div>
                <p className="text-[10px] text-slate-400 uppercase font-black tracking-widest">Time Remaining</p>
              </div>
              <button
                onClick={() => generatePractice(true)}
                disabled={isProcessing || timerActive}
                className="p-3 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-2xl transition-all disabled:opacity-0"
                title="Regenerate Topic (AI)"
              >
                <RefreshCw size={20} className={isProcessing ? 'animate-spin' : ''} />
              </button>
            </div>

            <AnimatePresence mode="wait">
              {isProcessing ? (
                <motion.div
                  key="loading"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="flex flex-col items-center justify-center py-20 space-y-4"
                >
                  <RefreshCw size={40} className="text-brand-500 animate-spin" />
                  <p className="text-slate-400 font-display font-bold animate-pulse">Generating new topic...</p>
                </motion.div>
              ) : (
                <motion.div
                  key={refreshKey}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="space-y-8"
                >
                  <div className="p-8 bg-white rounded-[2.5rem] border border-slate-100 shadow-sm relative overflow-hidden group">
                    <div className="absolute top-0 left-0 w-2 h-full bg-brand-500" />
                    <p className="text-[10px] text-brand-600 uppercase font-black mb-2 tracking-wider">Your Topic</p>
                    <h3 className="text-2xl font-display font-bold text-slate-900 leading-tight">{topic}</h3>
                  </div>

                  <div className="space-y-4">
                    <p className="text-[10px] text-slate-400 uppercase font-bold text-center">Speech Tips</p>
                    <div className="flex flex-wrap justify-center gap-3">
                      {tips.map((tip, i) => (
                        <div key={i} className="px-4 py-2 bg-white border border-slate-100 rounded-full shadow-sm text-xs font-medium text-slate-600">
                          {tip}
                        </div>
                      ))}
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <div className="pt-8 text-center">
              {!timerActive && timeLeft === 90 ? (
                <button 
                  onClick={() => setTimerActive(true)}
                  className="bg-indigo-600 text-white px-8 py-4 rounded-2xl font-bold shadow-lg shadow-indigo-100 hover:bg-indigo-700 transition-all"
                >
                  Start Timer & Speak
                </button>
              ) : (
                <>
                  <button 
                    onClick={toggleListening}
                    className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto transition-all shadow-xl ${isListening ? 'bg-red-500 shadow-red-100 scale-110' : 'bg-indigo-600 shadow-indigo-100 hover:scale-105'}`}
                  >
                    {isListening ? <MicOff size={32} className="text-white" /> : <Mic size={32} className="text-white" />}
                  </button>
                  <p className="mt-4 text-sm font-medium text-slate-500">
                    {isListening ? "Listening... Speak now!" : "Tap to start speaking"}
                  </p>
                </>
              )}
            </div>

            {userInput && (
              <div className="p-6 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
                <p className="text-[10px] text-slate-400 uppercase font-bold mb-2">Live Transcript</p>
                <p className="text-slate-600 italic">"{userInput}"</p>
              </div>
            )}

            <button 
              onClick={handleFinish}
              disabled={isProcessing}
              className="w-full py-4 text-slate-400 hover:text-indigo-600 font-bold text-xs uppercase tracking-widest transition-colors disabled:opacity-50"
            >
              Finish Early & Get Feedback
            </button>
          </div>
        )}

        {step === 'feedback' && (
          <div className="max-w-2xl mx-auto space-y-8 pb-12">
            {isProcessing ? (
              <div className="text-center py-20 space-y-4">
                <div className="w-12 h-12 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin mx-auto" />
                <p className="text-slate-500 font-medium">Analyzing your speech...</p>
              </div>
            ) : feedbackError ? (
              <div className="space-y-6 pt-8">
                <div className="p-6 bg-red-50 border border-red-100 rounded-3xl flex gap-3">
                  <AlertCircle size={22} className="text-red-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-red-700 mb-1">We couldn't analyse this speech</p>
                    <p className="text-sm text-red-600">{feedbackError}</p>
                  </div>
                </div>
                {userInput.trim() && (
                  <div className="p-6 bg-slate-50 rounded-2xl border border-slate-200">
                    <p className="text-[10px] text-slate-400 uppercase font-bold mb-2">What we heard</p>
                    <p className="text-slate-600 italic">"{userInput.trim()}"</p>
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {speechStats.words >= 15 && (
                    <button
                      onClick={() => analyzeSpeech(userInput.trim(), spokenSeconds)}
                      className="w-full bg-indigo-600 text-white py-4 rounded-2xl font-bold hover:bg-indigo-700 transition-all"
                    >
                      Retry Analysis
                    </button>
                  )}
                  <button
                    onClick={restartPractice}
                    className="w-full bg-white border border-slate-200 text-slate-700 py-4 rounded-2xl font-bold hover:bg-slate-50 transition-all"
                  >
                    Speak Again
                  </button>
                </div>
                <button onClick={onBack} className="w-full text-slate-400 hover:text-slate-600 py-2 text-sm font-bold">
                  Back to Scenarios
                </button>
              </div>
            ) : feedback && (
              <motion.div 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                className="space-y-8"
              >
                <div className="p-8 bg-indigo-900 text-white rounded-[2.5rem] text-center relative overflow-hidden">
                  <div className="relative z-10">
                    <div className="w-16 h-16 bg-indigo-800 rounded-2xl flex items-center justify-center mx-auto mb-4">
                      <Award size={32} />
                    </div>
                    <h3 className="text-3xl font-bold mb-1">Warm-up Complete!</h3>
                    <p className="text-indigo-200 text-sm">Estimated IELTS Speaking Score</p>
                    <div className="text-6xl font-black mt-4 text-white">
                      {feedback.overall_score}
                    </div>
                    {feedback.summary && (
                      <p className="text-indigo-100 text-sm mt-4 max-w-md mx-auto leading-relaxed">{feedback.summary}</p>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  {[
                    { label: 'Words', value: speechStats.words },
                    { label: 'Words / min', value: speechStats.wpm },
                    { label: 'Filler words', value: speechStats.fillers },
                  ].map(stat => (
                    <div key={stat.label} className="p-4 bg-slate-50 rounded-2xl text-center">
                      <div className="text-2xl font-black text-slate-900">{stat.value}</div>
                      <div className="text-[10px] text-slate-400 uppercase font-bold mt-1">{stat.label}</div>
                    </div>
                  ))}
                </div>

                {feedback.criteria && (
                  <div className="p-6 bg-white border border-slate-100 rounded-3xl shadow-sm space-y-4">
                    <p className="text-[10px] text-indigo-600 uppercase font-bold">Band Breakdown</p>
                    {[
                      { key: 'fluency_coherence', label: 'Fluency & Coherence' },
                      { key: 'lexical_resource', label: 'Vocabulary' },
                      { key: 'grammatical_range', label: 'Grammar' },
                    ].map(({ key, label }) => {
                      const c = feedback.criteria[key];
                      if (!c) return null;
                      return (
                        <div key={key} className="flex gap-4 items-start">
                          <div className="w-12 h-12 bg-indigo-50 text-indigo-700 rounded-xl flex items-center justify-center font-black shrink-0">{c.score}</div>
                          <div>
                            <p className="font-bold text-sm text-slate-900">{label}</p>
                            <p className="text-sm text-slate-600 leading-relaxed">{c.comment}</p>
                          </div>
                        </div>
                      );
                    })}
                    <p className="text-[11px] text-slate-400">Pronunciation isn't scored, because analysis is based on your transcript.</p>
                  </div>
                )}

                <div className="p-6 bg-slate-50 rounded-3xl border border-slate-200">
                  <p className="text-[10px] text-slate-400 uppercase font-bold mb-2">Your Speech</p>
                  <p className="text-slate-600 italic leading-relaxed">"{userInput.trim()}"</p>
                </div>

                {feedback.strengths.length > 0 && (
                  <div className="p-6 bg-emerald-50 rounded-3xl border border-emerald-100">
                    <p className="text-[10px] text-emerald-600 uppercase font-bold mb-4">What You Did Well</p>
                    <ul className="space-y-3">
                      {feedback.strengths.map((item: string, i: number) => (
                        <li key={i} className="text-sm text-slate-700 flex gap-2">
                          <CheckCircle size={16} className="text-emerald-500 shrink-0 mt-0.5" /> {item}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {feedback.corrections.length > 0 && (
                  <div className="p-6 bg-white border border-slate-100 rounded-3xl shadow-sm">
                    <p className="text-[10px] text-red-500 uppercase font-bold mb-4">Corrections</p>
                    <div className="space-y-4">
                      {feedback.corrections.map((c: any, i: number) => (
                        <div key={i} className="space-y-1">
                          <p className="text-sm text-red-500 line-through">{c.original}</p>
                          <p className="text-sm text-emerald-700 font-bold">{c.corrected}</p>
                          {c.explanation && <p className="text-xs text-slate-500">{c.explanation}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {feedback.vocabulary_upgrades.length > 0 && (
                  <div className="p-6 bg-white border border-slate-100 rounded-3xl shadow-sm">
                    <p className="text-[10px] text-indigo-600 uppercase font-bold mb-4">Vocabulary Upgrades</p>
                    <div className="space-y-3">
                      {feedback.vocabulary_upgrades.map((v: any, i: number) => (
                        <div key={i} className="text-sm">
                          <span className="text-slate-500">{v.original}</span>
                          <span className="text-slate-300 mx-2">→</span>
                          <span className="font-bold text-indigo-700">{v.better}</span>
                          {v.note && <p className="text-xs text-slate-500 mt-0.5">{v.note}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {feedback.fluency_tips.length > 0 && (
                  <div className="p-6 bg-amber-50 rounded-3xl border border-amber-100">
                    <p className="text-[10px] text-amber-600 uppercase font-bold mb-4">Fluency Tips</p>
                    <ul className="space-y-3">
                      {feedback.fluency_tips.map((tip: string, i: number) => (
                        <li key={i} className="text-sm text-slate-700 flex gap-2">
                          <span className="text-amber-500 font-bold">•</span> {tip}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {feedback.improved_version && (
                  <div className="p-8 bg-white border border-slate-100 rounded-[2rem] shadow-sm">
                    <p className="text-[10px] text-indigo-600 uppercase font-bold mb-4">Polished Version of Your Speech</p>
                    <p className="text-slate-700 leading-relaxed italic">"{feedback.improved_version}"</p>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    onClick={restartPractice}
                    className="w-full bg-white border border-slate-200 text-slate-700 py-4 rounded-2xl font-bold hover:bg-slate-50 transition-all"
                  >
                    Try This Topic Again
                  </button>
                  <button 
                    onClick={onBack}
                    className="w-full bg-slate-900 text-white py-4 rounded-2xl font-bold hover:bg-slate-800 transition-all"
                  >
                    Back to Scenarios
                  </button>
                </div>
              </motion.div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
function SettingsView({ profile, onBack, onReset, onLogout, user, onAdminDashboard, onTakePlacement }: { profile: UserProfile, onBack: () => void, onReset: () => void, onLogout: () => void, user: User | null, onAdminDashboard?: () => void, onTakePlacement?: () => void, key?: string }) {
  const [showConfirmReset, setShowConfirmReset] = useState(false);
  const [diagStatus, setDiagStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [diagMessage, setDiagMessage] = useState("");
  const [diagDetails, setDiagDetails] = useState<any>(null);

  const runDiagnostics = async () => {
    setDiagStatus('testing');
    setDiagMessage("Initializing test...");
    setDiagDetails(null);

    try {
      const response = await authedFetch('/api/diagnostics');
      const data = await response.json();

      if (data.status === 'success') {
        setDiagStatus('success');
        setDiagMessage(data.message);
      } else {
        setDiagStatus('error');
        setDiagMessage(data.message);
        setDiagDetails(data.details);
      }
    } catch (error: any) {
      console.error("Diagnostic Error:", error);
      setDiagStatus('error');
      setDiagMessage("Connection Failed");
      setDiagDetails(error.message || "An unknown error occurred while connecting to the proxy server.");
    }
  };

  const ADMIN_EMAILS = ['thisisbaebae@gmail.com'];
  const isAdmin = ADMIN_EMAILS.includes(user?.email || '');

  return (
    <motion.div 
      initial={{ opacity: 0, x: 20 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -20 }}
      className="max-w-2xl mx-auto pt-12 pb-24 px-6"
    >
      <header className="mb-12 flex items-center justify-between">
        <div>
          <h1 className="text-5xl font-display font-black tracking-tighter text-slate-900">Settings</h1>
          <p className="text-slate-500 mt-2 text-lg">Manage your account and preferences.</p>
        </div>
        <button onClick={onBack} className="p-3 hover:bg-slate-100 rounded-2xl transition-all">
          <ChevronRight size={24} className="rotate-180 text-slate-400" />
        </button>
      </header>

      <div className="space-y-6">
        {isAdmin && (
          <button
            onClick={onAdminDashboard}
            className="w-full p-5 bg-slate-900 text-white rounded-[2rem] font-bold flex items-center justify-between hover:bg-slate-800 transition-all"
          >
            <span className="flex items-center gap-3">
              <Activity size={20} />
              Platform Dashboard
            </span>
            <span className="text-[10px] uppercase tracking-widest text-slate-400">Admin only</span>
          </button>
        )}

        <div className="p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm">
          <h3 className="text-lg font-display font-bold mb-6 text-slate-900">Account</h3>
          {user ? (
            <div className="space-y-4">
              <div className="flex items-center gap-4 mb-6">
                {user.photoURL && (
                  <img src={user.photoURL} alt={user.displayName || ""} className="w-12 h-12 rounded-full border-2 border-indigo-100" />
                )}
                <div>
                  <p className="font-bold text-slate-900">{user.displayName}</p>
                  <p className="text-xs text-slate-500">{user.email}</p>
                </div>
              </div>
              <button 
                onClick={onLogout}
                className="w-full py-4 bg-white text-slate-900 border-2 border-slate-100 rounded-2xl font-bold hover:bg-slate-50 transition-all"
              >
                Sign Out
              </button>
            </div>
          ) : (
            <p className="text-slate-500 text-sm italic">Not signed in. Your data is stored locally.</p>
          )}
        </div>

        <div className="p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm">
          <h3 className="text-lg font-display font-bold mb-6 text-slate-900">Profile Information</h3>
          <div className="space-y-4">
            <div className="flex justify-between items-center py-3 border-b border-slate-50">
              <span className="text-slate-500 text-sm font-medium">Current Level</span>
              {profile.level ? (
                <span className="flex items-center gap-3">
                  {onTakePlacement && (
                    <button onClick={onTakePlacement} className="text-xs font-bold text-slate-400 hover:text-brand-600 underline underline-offset-2 transition-colors">
                      Retake test
                    </button>
                  )}
                  <span className="font-black text-brand-600 uppercase tracking-widest text-xs bg-brand-50 px-3 py-1 rounded-full">{profile.level}</span>
                </span>
              ) : (
                <button
                  onClick={onTakePlacement}
                  className="font-black text-white uppercase tracking-widest text-xs bg-brand-600 hover:bg-brand-700 px-3 py-1 rounded-full transition-colors"
                >
                  Take placement test
                </button>
              )}
            </div>
            <div className="flex justify-between items-center py-3 border-b border-slate-50">
              <span className="text-slate-500 text-sm font-medium">Sessions Completed</span>
              <span className="font-display font-bold text-slate-900">{profile.sessionsCompleted}</span>
            </div>
          </div>
        </div>

        <a
          href="/about"
          className="block p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm hover:border-brand-200 transition-all"
        >
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-lg font-display font-bold text-slate-900">About SpeakFlow</h3>
              <p className="text-slate-500 text-sm mt-1">Features, plans and the story behind the app.</p>
            </div>
            <ChevronRight size={20} className="text-slate-400" />
          </div>
        </a>

        {isAdmin && <div className="p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm">
          <div className="flex items-center justify-between mb-6">
            <h3 className="text-lg font-display font-bold text-slate-900">API Diagnostics</h3>
            <div className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-widest ${
              diagStatus === 'success' ? 'bg-emerald-50 text-emerald-600' :
              diagStatus === 'error' ? 'bg-red-50 text-red-600' :
              diagStatus === 'testing' ? 'bg-indigo-50 text-indigo-600 animate-pulse' :
              'bg-slate-50 text-slate-400'
            }`}>
              {diagStatus === 'idle' ? 'Ready' : diagStatus}
            </div>
          </div>
          
          <p className="text-slate-500 text-sm mb-6 leading-relaxed">
            Use this tool to verify if your Gemini API connection is working correctly in your current environment.
          </p>

          {diagStatus !== 'idle' && (
            <div className={`mb-6 p-4 rounded-2xl border ${
              diagStatus === 'success' ? 'bg-emerald-50/50 border-emerald-100' :
              diagStatus === 'error' ? 'bg-red-50/50 border-red-100' :
              'bg-slate-50 border-slate-100'
            }`}>
              <div className="flex items-start gap-3">
                <div className={`mt-0.5 ${
                  diagStatus === 'success' ? 'text-emerald-600' :
                  diagStatus === 'error' ? 'text-red-600' :
                  'text-indigo-600'
                }`}>
                  {diagStatus === 'testing' ? <RefreshCw size={16} className="animate-spin" /> : 
                   diagStatus === 'success' ? <CheckCircle size={16} /> : <AlertCircle size={16} />}
                </div>
                <div>
                  <p className={`text-sm font-bold ${
                    diagStatus === 'success' ? 'text-emerald-900' :
                    diagStatus === 'error' ? 'text-red-900' :
                    'text-slate-900'
                  }`}>{diagMessage}</p>
                  {diagDetails && (
                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">{diagDetails}</p>
                  )}
                </div>
              </div>
            </div>
          )}

          <button 
            onClick={runDiagnostics}
            disabled={diagStatus === 'testing'}
            className="w-full py-4 bg-slate-900 text-white rounded-2xl font-bold hover:bg-slate-800 transition-all flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <Activity size={18} /> Run Connection Test
          </button>
        </div>}

        <div className="p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm">
          <h3 className="text-lg font-display font-bold mb-4 text-red-600">Danger Zone</h3>
          <p className="text-slate-500 text-sm mb-8 leading-relaxed">Resetting your profile will delete all your progress and stats. This cannot be undone.</p>
          
          {showConfirmReset ? (
            <div className="space-y-4">
              <p className="text-sm font-bold text-slate-900 text-center">Are you absolutely sure?</p>
              <div className="grid grid-cols-2 gap-4">
                <button 
                  onClick={() => setShowConfirmReset(false)}
                  className="py-4 bg-slate-100 text-slate-600 rounded-2xl font-bold hover:bg-slate-200 transition-all"
                >
                  Cancel
                </button>
                <button 
                  onClick={onReset}
                  className="py-4 bg-red-600 text-white rounded-2xl font-bold hover:bg-red-700 transition-all shadow-lg shadow-red-100"
                >
                  Yes, Reset
                </button>
              </div>
            </div>
          ) : (
            <button 
              onClick={() => setShowConfirmReset(true)}
              className="w-full py-4 bg-red-50 text-red-600 rounded-2xl font-bold hover:bg-red-100 transition-all flex items-center justify-center gap-2"
            >
              <History size={18} /> Reset Profile & Retake Test
            </button>
          )}
        </div>
      </div>
    </motion.div>
  );
}

function DailyVocab({ userLevel, onBack, onComplete }: { userLevel: ProficiencyLevel, onBack: () => void, onComplete: (data?: any) => void, key?: string }) {
  const aiRef = useRef(new AISession('vocab'));
  const [step, setStep] = useState<'setup' | 'practice' | 'feedback'>('setup');
  const [vocab, setVocab] = useState<{ word: string, meaning: string, example: string }[]>([]);
  const [challenge, setChallenge] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [timeLeft, setTimeLeft] = useState(90); // 1.5 minutes
  const [timerActive, setTimerActive] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [userInput, setUserInput] = useState("");
  const [feedback, setFeedback] = useState<any>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  
  const recognitionRef = useRef<any>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const generateVocab = async () => {
    // Check cache
    const cacheKey = `daily-vocab-${userLevel}`;
    const cached = sessionStorage.getItem(cacheKey);
    if (cached && refreshKey === 0) {
      const data = JSON.parse(cached);
      setVocab(data.vocab);
      setChallenge(data.challenge);
      setStep('practice');
      setIsProcessing(false);
      return;
    }

    setIsProcessing(true);
    setRefreshKey(prev => prev + 1);
    try {
      const prompt = `Generate 3 NEW and DIFFERENT level-appropriate (Level ${userLevel}) vocabulary words and a short "Practice Challenge" prompt that encourages the user to use these words in a few sentences.
      
      Return ONLY a JSON object:
      {
        "vocab": [
          {"word": "word1", "meaning": "meaning1", "example": "example sentence 1"},
          {"word": "word2", "meaning": "meaning2", "example": "example sentence 2"},
          {"word": "word3", "meaning": "meaning3", "example": "example sentence 3"}
        ],
        "challenge": "A short prompt like 'Describe your favorite travel memory using these words.'"
      }`;

      const response = await aiRef.current.generate({
        model: "gemini-flash-latest",
        contents: prompt,
        config: { responseMimeType: "application/json" }
      });

      const data = JSON.parse(response.text || "{}");
      const finalData = {
        vocab: data.vocab || [],
        challenge: data.challenge || "Practice using these words in a few sentences."
      };

      setVocab(finalData.vocab);
      setChallenge(finalData.challenge);
      
      // Cache it
      sessionStorage.setItem(cacheKey, JSON.stringify(finalData));
      
      setStep('practice');
    } catch (error: any) {
      console.error("Vocab Gen Error:", error);
      
      if (error.message?.includes("quota") || error.message?.includes("429")) {
        setVocab([
          { word: "Quota", meaning: "A fixed share of something that a person or group is entitled to receive or is bound to contribute", example: "The daily quota for AI requests has been reached." },
          { word: "Exceed", meaning: "Be greater in number or size than", example: "The usage exceeded the current limit." },
          { word: "Allocate", meaning: "Distribute (resources or duties) for a particular purpose", example: "More resources will be allocated tomorrow." }
        ]);
        setChallenge("Talk about a time you had to manage limited resources using these words.");
      } else {
        const fallback = FALLBACK_VOCAB[Math.floor(Math.random() * FALLBACK_VOCAB.length)];
        setVocab(fallback.vocab);
        setChallenge(fallback.challenge);
      }
      setStep('practice');
    } finally {
      setIsProcessing(false);
    }
  };

  useEffect(() => {
    if (step === 'practice' && timeLeft > 0 && timerActive) {
      timerRef.current = setInterval(() => {
        setTimeLeft(prev => prev - 1);
      }, 1000);
    } else if (timeLeft === 0 && step === 'practice') {
      handleFinish();
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [step, timeLeft, timerActive]);

  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRecognition) {
      recognitionRef.current = new SpeechRecognition();
      recognitionRef.current.continuous = true;
      recognitionRef.current.interimResults = true;
      recognitionRef.current.lang = 'en-US';

      recognitionRef.current.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        setUserInput(transcript);
      };

      recognitionRef.current.onerror = (event: any) => {
        console.error("Speech Recognition Error:", event.error);
        setIsListening(false);
      };

      recognitionRef.current.onend = () => {
        setIsListening(false);
      };
    } else {
      console.warn("Speech Recognition not supported in this browser.");
    }
  }, []);

  const toggleListening = () => {
    if (!recognitionRef.current) {
      alert("Speech recognition is not supported in your browser. Please try using Chrome, Edge, or Safari.");
      return;
    }
    if (isListening) {
      recognitionRef.current.stop();
    } else {
      try {
        setUserInput("");
        recognitionRef.current.start();
        setIsListening(true);
        setTimerActive(true);
      } catch (err) {
        console.error("Failed to start speech recognition:", err);
        setIsListening(false);
      }
    }
  };

  const handleFinish = async () => {
    if (isListening) recognitionRef.current?.stop();
    setTimerActive(false);
    setIsProcessing(true);
    setStep('feedback');
    onComplete({ messages: [{ role: 'user', text: userInput }], sessionId: aiRef.current.id });

    try {
      const prompt = `Analyze these sentences using the target vocabulary.
      Words: ${vocab.map(v => v.word).join(", ")}
      User Input: "${userInput}"
      
      Provide feedback:
      - usage_score: 1-10 on how correctly they used the words
      - corrections: any grammar or usage fixes
      - natural_alternative: a more natural way to say it
      
      Return JSON:
      {
        "usage_score": 8,
        "corrections": "...",
        "natural_alternative": "..."
      }`;

      const response = await aiRef.current.generate({
        model: "gemini-flash-latest",
        contents: prompt,
        config: { responseMimeType: "application/json" }
      });

      setFeedback(JSON.parse(response.text || "{}"));
    } catch (error) {
      console.error("Vocab Feedback Error:", error);
      setFeedback({
        usage_score: 7,
        corrections: "Good attempt at using the new vocabulary!",
        natural_alternative: "Keep practicing to integrate these words more naturally into your speech."
      });
    } finally {
      setIsProcessing(false);
    }
  };

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="min-h-screen bg-white flex flex-col">
      <header className="p-4 border-b border-slate-100 flex items-center justify-between">
        <button onClick={onBack} className="text-slate-400 hover:text-slate-600">
          <ChevronRight size={24} className="rotate-180" />
        </button>
        <div className="text-center">
          <h2 className="font-bold text-sm">Word Builder</h2>
          <p className="text-[10px] text-slate-400 uppercase tracking-widest">Daily Vocabulary</p>
        </div>
        <div className="w-6" />
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        {step === 'setup' && (
          <div className="max-w-md mx-auto pt-12 text-center space-y-8">
            <div className="w-20 h-20 bg-emerald-50 text-emerald-600 rounded-3xl flex items-center justify-center mx-auto">
              <BookOpen size={40} />
            </div>
            <div>
              <h3 className="text-2xl font-bold mb-2">Build your vocabulary</h3>
              <p className="text-slate-500">I'll give you 3 new words and a challenge. Use them in sentences to master them.</p>
            </div>
            <button 
              onClick={generateVocab}
              disabled={isProcessing}
              className="w-full bg-emerald-600 text-white py-4 rounded-2xl font-bold shadow-lg shadow-emerald-100 hover:bg-emerald-700 transition-all flex items-center justify-center gap-2"
            >
              {isProcessing ? "Generating..." : "Start Practice"}
            </button>
          </div>
        )}

        {step === 'practice' && (
          <div className="max-w-2xl mx-auto space-y-8">
            <div className="flex items-center justify-between">
              <div className="w-10" />
              <div className="text-center space-y-1">
                <div className={`text-4xl font-display font-black ${timeLeft < 20 ? 'text-red-500 animate-pulse' : 'text-emerald-600'}`}>
                  {formatTime(timeLeft)}
                </div>
                <p className="text-[10px] text-slate-400 uppercase font-black tracking-widest">Time Remaining</p>
              </div>
              <button 
                onClick={generateVocab}
                disabled={isProcessing || timerActive}
                className="p-3 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-2xl transition-all disabled:opacity-0"
                title="Regenerate Words"
              >
                <RefreshCw size={20} className={isProcessing ? 'animate-spin' : ''} />
              </button>
            </div>

            <AnimatePresence mode="wait">
              {isProcessing ? (
                <motion.div
                  key="loading-vocab"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="flex flex-col items-center justify-center py-20 space-y-4"
                >
                  <RefreshCw size={40} className="text-emerald-500 animate-spin" />
                  <p className="text-slate-400 font-display font-bold animate-pulse">Curating new words...</p>
                </motion.div>
              ) : (
                <motion.div
                  key={refreshKey}
                  initial={{ opacity: 0, scale: 0.98 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 1.02 }}
                  className="space-y-8"
                >
                  <div className="p-8 bg-emerald-900 text-white rounded-[2.5rem] relative overflow-hidden shadow-xl shadow-emerald-100">
                    <div className="relative z-10">
                      <p className="text-[10px] text-emerald-300 uppercase font-bold mb-2 tracking-widest">The Challenge</p>
                      <h4 className="text-xl font-display font-bold leading-tight">{challenge}</h4>
                    </div>
                    <div className="absolute right-[-20px] bottom-[-20px] opacity-10">
                      <BookOpen size={160} />
                    </div>
                  </div>

                  <div className="space-y-4">
                    <p className="text-[10px] text-slate-400 uppercase font-black text-center tracking-widest">Target Words</p>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      {vocab.map((v, i) => (
                        <motion.div 
                          key={v.word}
                          initial={{ opacity: 0, y: 10 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ delay: i * 0.1 }}
                          className="p-5 bg-white border border-slate-100 rounded-3xl shadow-sm"
                        >
                          <p className="font-display font-bold text-emerald-600 text-sm mb-1">{v.word}</p>
                          <p className="text-[10px] text-slate-500 leading-relaxed">{v.meaning}</p>
                        </motion.div>
                      ))}
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <div className="pt-8 text-center">
              {!timerActive && timeLeft === 90 ? (
                <button 
                  onClick={() => setTimerActive(true)}
                  className="bg-emerald-600 text-white px-8 py-4 rounded-2xl font-bold shadow-lg shadow-emerald-100 hover:bg-emerald-700 transition-all"
                >
                  Start Timer & Speak
                </button>
              ) : (
                <>
                  <button 
                    onClick={toggleListening}
                    className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto transition-all shadow-xl ${isListening ? 'bg-red-500 shadow-red-100 scale-110' : 'bg-emerald-600 shadow-emerald-100 hover:scale-105'}`}
                  >
                    {isListening ? <MicOff size={32} className="text-white" /> : <Mic size={32} className="text-white" />}
                  </button>
                  <p className="mt-4 text-sm font-medium text-slate-500">
                    {isListening ? "Listening... Speak now!" : "Tap to start speaking"}
                  </p>
                </>
              )}
            </div>

            {userInput && (
              <div className="p-6 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
                <p className="text-[10px] text-slate-400 uppercase font-bold mb-2">Live Transcript</p>
                <p className="text-slate-600 italic">"{userInput}"</p>
              </div>
            )}

            <button 
              onClick={handleFinish}
              disabled={isProcessing}
              className="w-full py-4 text-slate-400 hover:text-emerald-600 font-bold text-xs uppercase tracking-widest transition-colors disabled:opacity-50"
            >
              Finish Early & Get Feedback
            </button>
          </div>
        )}

        {step === 'feedback' && (
          <div className="max-w-2xl mx-auto space-y-8 pb-12">
            {isProcessing ? (
              <div className="text-center py-20 space-y-4">
                <div className="w-12 h-12 border-4 border-emerald-600 border-t-transparent rounded-full animate-spin mx-auto" />
                <p className="text-slate-500 font-medium">Analyzing your usage...</p>
              </div>
            ) : feedback && (
              <motion.div 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                className="space-y-8"
              >
                <div className="p-8 bg-emerald-900 text-white rounded-[2.5rem] text-center relative overflow-hidden">
                  <div className="relative z-10">
                    <div className="w-16 h-16 bg-emerald-800 rounded-2xl flex items-center justify-center mx-auto mb-4">
                      <Award size={32} />
                    </div>
                    <h3 className="text-3xl font-bold mb-1">Practice Complete!</h3>
                    <p className="text-emerald-200 text-sm">Usage & Accuracy Score</p>
                    <div className="text-6xl font-black mt-4 text-white">
                      {feedback.usage_score}/10
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-6">
                  <div className="p-6 bg-emerald-50 rounded-3xl border border-emerald-100">
                    <p className="text-[10px] text-emerald-600 uppercase font-bold mb-4">Corrections</p>
                    <p className="text-slate-700 text-sm leading-relaxed">{feedback.corrections}</p>
                  </div>
                </div>

                <div className="p-8 bg-white border border-slate-100 rounded-[2rem] shadow-sm">
                  <p className="text-[10px] text-indigo-600 uppercase font-bold mb-4">Natural Alternative</p>
                  <p className="text-slate-700 leading-relaxed italic">"{feedback.natural_alternative}"</p>
                </div>

                <button 
                  onClick={onBack}
                  className="w-full bg-slate-900 text-white py-4 rounded-2xl font-bold hover:bg-slate-800 transition-all"
                >
                  Back to Scenarios
                </button>
              </motion.div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ConversationResult({ data, onBack }: { data: any; onBack: () => void; key?: string }) {
  const userMsgs = (data.messages || []).filter((m: any) => m.role === 'user');
  const scoredMsgs = userMsgs.filter((m: any) => m.feedback?.score && m.feedback.score !== 'N/A');
  const scores = scoredMsgs.map((m: any) => parseFloat(m.feedback.score));
  const avgScore = scores.length ? (scores.reduce((a: number, b: number) => a + b, 0) / scores.length).toFixed(1) : null;
  const best = scores.length ? Math.max(...scores).toFixed(1) : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
      className="max-w-2xl mx-auto px-6 pt-10 pb-24 space-y-6"
    >
      {/* Quota-hit banner */}
      {data.quotaHit && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl px-5 py-4 flex items-start gap-3">
          <span className="text-xl">⚠️</span>
          <div>
            <p className="text-sm font-bold text-amber-800">Daily AI limit reached</p>
            <p className="text-xs text-amber-700 mt-0.5">Your session ended early because the free Gemini quota ran out. Results below are based on turns completed before the limit. Come back tomorrow for more analysis.</p>
          </div>
        </div>
      )}

      {/* Hero */}
      <div className="bg-gradient-to-br from-indigo-600 to-violet-700 text-white rounded-[2rem] p-8 text-center space-y-2">
        <div className="w-16 h-16 bg-white/15 rounded-2xl flex items-center justify-center mx-auto mb-4">
          <Award size={32} />
        </div>
        <h2 className="text-3xl font-display font-black tracking-tighter">Session Complete!</h2>
        <p className="text-indigo-200 text-sm">{data.topic || data.scenario}</p>
      </div>

      {/* Score tiles */}
      <div className="grid grid-cols-3 gap-3">
        {[
          { label: 'Your turns', value: userMsgs.length, color: 'text-indigo-600' },
          { label: 'Avg IELTS', value: avgScore ?? '—', color: avgScore && parseFloat(avgScore) >= 7 ? 'text-emerald-600' : avgScore ? 'text-amber-600' : 'text-slate-400' },
          { label: 'Best score', value: best ?? '—', color: 'text-violet-600' },
        ].map(s => (
          <div key={s.label} className="bg-white border border-slate-100 rounded-2xl p-4 text-center shadow-sm">
            <p className={`text-2xl font-black ${s.color}`}>{s.value}</p>
            <p className="text-[10px] text-slate-400 uppercase tracking-wider font-medium mt-1">{s.label}</p>
          </div>
        ))}
      </div>

      {/* Per-turn breakdown */}
      {scoredMsgs.length > 0 && (
        <div className="bg-white border border-slate-100 rounded-2xl p-5 shadow-sm space-y-4">
          <p className="text-xs font-bold text-slate-500 uppercase tracking-widest">Turn-by-turn feedback</p>
          {scoredMsgs.map((m: any, i: number) => {
            const band = parseFloat(m.feedback.score);
            const bandColor = band >= 7 ? 'bg-emerald-100 text-emerald-700' : band >= 5.5 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-500';
            return (
              <div key={i} className="space-y-1 pb-4 border-b border-slate-50 last:border-0 last:pb-0">
                <div className="flex justify-between items-start gap-2">
                  <p className="text-sm text-slate-700 leading-relaxed flex-1">"{m.text}"</p>
                  <span className={`text-xs font-black px-2 py-0.5 rounded shrink-0 ${bandColor}`}>{m.feedback.score}</span>
                </div>
                {m.feedback.improved && m.feedback.improved !== m.text && (
                  <p className="text-xs text-indigo-600 italic">✦ "{m.feedback.improved}"</p>
                )}
                {m.feedback.explanation && (
                  <p className="text-xs text-slate-400 leading-relaxed">{m.feedback.explanation}</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      <button
        onClick={onBack}
        className="w-full py-4 bg-slate-900 text-white rounded-2xl font-bold hover:bg-slate-800 transition-colors shadow-lg"
      >
        Back to Practice Hub
      </button>
    </motion.div>
  );
}

function Dashboard({ profile, onReset }: { profile: UserProfile, onReset: () => void, key?: string }) {
  const stats = [
    { 
      label: 'Sessions', 
      value: profile.sessionsCompleted, 
      icon: <History className="text-brand-500" />, 
      sub: 'Total completed',
      info: 'The total number of speaking sessions you have finished.'
    },
    { 
      label: 'Latency', 
      value: `${profile.averageLatency.toFixed(1)}s`, 
      icon: <TrendingUp className="text-emerald-500" />, 
      sub: 'Avg. response time',
      info: 'How fast you respond to the AI. Lower time means you are thinking less in your native language and more in English!'
    },
    { 
      label: 'Fillers', 
      value: `${profile.fillerWordFrequency.toFixed(1)}%`, 
      icon: <MessageSquare className="text-amber-500" />, 
      sub: 'Filler word rate',
      info: 'The percentage of "um", "uh", or "like" in your speech. Lowering this makes you sound more polished and professional.'
    },
  ];

  return (
    <motion.div 
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98 }}
      className="max-w-5xl mx-auto pt-12 pb-24 px-6"
    >
      <header className="mb-12">
        <h1 className="text-5xl font-display font-black tracking-tighter text-slate-900">Your Progress</h1>
        <p className="text-slate-500 mt-2 text-lg">Track your journey to English mastery.</p>
      </header>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-12">
        {stats.map((s, i) => (
          <motion.div 
            key={i}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.1 }}
            className="p-8 bg-white border border-slate-100 rounded-[2.5rem] shadow-sm hover:shadow-md transition-shadow"
          >
            <div className="flex items-center justify-between mb-6">
              <div className="w-12 h-12 bg-slate-50 rounded-2xl flex items-center justify-center">
                {s.icon}
              </div>
              <div className="group relative">
                <AlertCircle size={16} className="text-slate-300 hover:text-slate-400 cursor-help transition-colors" />
                <div className="absolute bottom-full right-0 mb-2 w-48 p-3 bg-slate-900 text-white text-[10px] leading-relaxed rounded-xl opacity-0 group-hover:opacity-100 pointer-events-none transition-opacity shadow-xl z-20">
                  {s.info}
                  <div className="absolute top-full right-2 border-8 border-transparent border-t-slate-900" />
                </div>
              </div>
            </div>
            <div className="text-4xl font-display font-black text-slate-900 mb-1">{s.value}</div>
            <div className="text-sm font-bold text-slate-800">{s.label}</div>
            <p className="text-xs text-slate-400 mt-1">{s.sub}</p>
          </motion.div>
        ))}
      </div>

      {/* Session History */}
      <div className="mb-12">
        <h2 className="text-2xl font-display font-black text-slate-900 mb-6 tracking-tighter">Recent Sessions</h2>
        {(!profile.sessionHistory || profile.sessionHistory.length === 0) ? (
          <div className="p-10 bg-white border border-slate-100 rounded-[2.5rem] text-center shadow-sm">
            <p className="text-slate-400 text-sm">No sessions yet — complete your first session to see history here.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {profile.sessionHistory.slice(0, 10).map((s, i) => {
              const date = new Date(s.date);
              const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
              const timeStr = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
              const typeLabel = s.sessionType === 'conversation' ? '💬 Conversation' : s.sessionType === 'impromptu' ? '🎙️ Impromptu' : '📚 Vocab';
              const bandColor = s.avgScore && s.avgScore >= 7 ? 'text-emerald-600 bg-emerald-50' : s.avgScore && s.avgScore >= 5.5 ? 'text-amber-600 bg-amber-50' : 'text-slate-500 bg-slate-50';
              return (
                <motion.div
                  key={i}
                  initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                  className="flex items-center gap-4 p-5 bg-white border border-slate-100 rounded-2xl shadow-sm"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-slate-800 truncate">{s.topic || typeLabel}</p>
                    <p className="text-xs text-slate-400 mt-0.5">{typeLabel} · {dateStr} at {timeStr}</p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {s.turns > 0 && (
                      <span className="text-xs text-slate-400">{s.turns} turns</span>
                    )}
                    {s.avgScore ? (
                      <span className={`text-sm font-black px-3 py-1 rounded-xl ${bandColor}`}>
                        {s.avgScore}
                      </span>
                    ) : (
                      <span className="text-xs text-slate-300 px-3 py-1 rounded-xl bg-slate-50">—</span>
                    )}
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex justify-center pb-12">
        <button 
          onClick={onReset}
          className="flex items-center gap-2 text-slate-400 hover:text-brand-600 font-black text-[10px] uppercase tracking-widest transition-colors"
        >
          <Settings size={16} /> Account Settings
        </button>
      </div>
    </motion.div>
  );
}
