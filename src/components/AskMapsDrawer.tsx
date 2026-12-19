import React, { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Clock,
  Loader2,
  LogIn,
  LogOut,
  MapPin,
  MessageSquareQuote,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  extractLatLngFromMapUrl,
  isGoogleMapsExternalUrl,
} from '../domain/liveWalkGuidance';
import type { LatLng } from '../domain/types';
import type { Lang } from '../i18n/translations';
import { commuterApi, type AskMapsResult } from '../lib/commuterApi';

export interface AskMapsPlaceContext {
  name: string;
  address?: string;
  position: LatLng;
}

interface AskMapsDrawerProps {
  open: boolean;
  lang: Lang;
  user: User | null;
  authBusy?: boolean;
  referencePosition: LatLng;
  referenceLabel: string;
  placeContext?: AskMapsPlaceContext | null;
  onSignInGoogle: () => Promise<{ ok: boolean; error?: string } | void>;
  onSignOut?: () => Promise<void> | void;
  onFocusMapPosition?: (target: { name: string; position: LatLng }) => void;
  onClose: () => void;
}

interface ConversationTurn {
  id: string;
  question: string;
  result?: AskMapsResult;
  error?: string;
  authRequired?: boolean;
  loading?: boolean;
}

function renderInlineBold(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-[#1F1F1F] dark:text-[#E8EAED]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export function SafeMarkdownBlock({ text }: { text: string }) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  return (
    <div className="space-y-1.5 text-[13px] leading-relaxed text-[#1F1F1F] dark:text-[#E8EAED]">
      {lines.map((line, i) => {
        const bulletMatch = line.match(/^(?:[-*•]|\d+\.)\s+(.*)$/);
        if (bulletMatch) {
          return (
            <div key={i} className="flex items-start gap-2 pl-0.5">
              <span className="text-[#007B83] dark:text-[#56C8D0] font-bold mt-0.5">•</span>
              <span className="flex-1">{renderInlineBold(bulletMatch[1])}</span>
            </div>
          );
        }
        return <p key={i}>{renderInlineBold(line)}</p>;
      })}
    </div>
  );
}

export const AskMapsDrawer: React.FC<AskMapsDrawerProps> = ({
  open,
  lang,
  user,
  authBusy = false,
  referencePosition,
  referenceLabel,
  placeContext = null,
  onSignInGoogle,
  onSignOut,
  onFocusMapPosition,
  onClose,
}) => {
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const isAuthenticated = Boolean(user && user.emailVerified !== false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const timer = window.setTimeout(() => {
      if (isAuthenticated) inputRef.current?.focus();
    }, 80);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.clearTimeout(timer);
    };
  }, [open, onClose, isAuthenticated]);

  useEffect(() => {
    if (isAuthenticated) {
      setAuthError(null);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [turns]);

  if (!open) return null;

  const anchorPos = placeContext?.position ?? referencePosition;

  const handleSignInClick = async () => {
    setAuthError(null);
    try {
      const outcome = await onSignInGoogle();
      if (outcome && outcome.ok === false && outcome.error) {
        setAuthError(outcome.error);
      }
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Unable to sign in with Google. Please try again.',
      );
    }
  };

  const quickPrompts = placeContext
    ? [
        lang === 'ta'
          ? `${placeContext.name} இப்போது திறந்திருக்கிறதா? இரவில் பாதுகாப்பானதா?`
          : `Is ${placeContext.name} open late tonight and well-lit nearby?`,
        lang === 'ta'
          ? `${placeContext.name} அருகில் 24 மணி நேர மருந்தகம் அல்லது ஏடிஎம் உள்ளதா?`
          : `What 24/7 pharmacy or busy spot is closest to ${placeContext.name}?`,
        lang === 'ta'
          ? `${placeContext.name} அருகில் இரவு ஆட்டோ அல்லது மெட்ரோ வசதி எப்படி?`
          : `How is late-night transit and auto pickup near ${placeContext.name}?`,
      ]
    : [
        lang === 'ta'
          ? 'இப்போது திறந்திருக்கும் 24 மணி நேர மருந்தகம் அருகில் எங்கே?'
          : 'Which 24-hour pharmacies or clinics are open nearby right now?',
        lang === 'ta'
          ? 'இரவு 10 மணிக்கு மேல் திறந்திருக்கும் பாதுகாப்பான உணவகங்கள் எவை?'
          : 'Safe, well-lit late-night food spots open nearby right now?',
        lang === 'ta'
          ? 'அருகிலுள்ள மெட்ரோ அல்லது பேருந்து நிறுத்தம் இரவு எத்தனை மணி வரை இயங்கும்?'
          : 'Nearest active metro, rail, or bus stops with good night lighting?',
      ];

  const submitQuestion = async (rawQ: string) => {
    const trimmed = rawQ.trim();
    if (!trimmed || busy) return;
    if (!isAuthenticated) {
      await handleSignInClick();
      return;
    }

    const turnId = `ask-${Date.now()}`;
    setQuestion('');
    setBusy(true);
    setTurns((prev) => [...prev, { id: turnId, question: trimmed, loading: true }]);

    try {
      const result = await commuterApi.askMaps({
        question: trimmed,
        position: anchorPos,
        lang,
        ...(placeContext
          ? { placeContext: { name: placeContext.name, address: placeContext.address } }
          : {}),
      });
      setTurns((prev) =>
        prev.map((item) => (item.id === turnId ? { ...item, loading: false, result } : item)),
      );
    } catch (err) {
      const typedErr = err as Error & { status?: number; code?: string };
      const authRequired = typedErr?.status === 401 || typedErr?.code === 'AUTH_REQUIRED';
      const msg = err instanceof Error ? err.message : 'Unable to reach Ask Maps right now.';
      setTurns((prev) =>
        prev.map((item) =>
          item.id === turnId ? { ...item, loading: false, error: msg, authRequired } : item,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const handlePlaceChipClick = (title: string, uri: string) => {
    const coords = extractLatLngFromMapUrl(uri);
    if (coords && onFocusMapPosition) {
      onFocusMapPosition({ name: title, position: coords });
      onClose();
      return;
    }
    if (onFocusMapPosition) {
      onFocusMapPosition({ name: title, position: anchorPos });
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Ask Maps late-night assistant"
      data-testid="ask-maps-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[820] bg-black/40 backdrop-blur-[2px] flex items-end md:items-center justify-center md:p-4"
    >
      <div className="w-full md:max-w-[520px] max-h-[85dvh] md:max-h-[82vh] rounded-t-[26px] md:rounded-3xl bg-white dark:bg-[#1F2022] border border-[#DDE5E8] dark:border-[#3C4043] gmap-shadow-lg flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-[#E3E8EC] dark:border-[#3C4043] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-9 h-9 rounded-full bg-[#D3F0F4] dark:bg-[#007B83]/35 text-[#007B83] dark:text-[#8CE0E5] flex items-center justify-center shrink-0">
              <Sparkles className="w-4.5 h-4.5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold text-[#1F1F1F] dark:text-[#E8EAED] leading-tight">
                {lang === 'ta' ? 'Ask Maps · இரவு வழிகாட்டி' : 'Ask Maps'}
              </h2>
              <p className="text-[11.5px] text-[#5E6368] dark:text-[#9AA0A6] truncate">
                {placeContext
                  ? `Grounded around ${placeContext.name}`
                  : `Live map context near ${referenceLabel}`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {isAuthenticated && user && (
              <div className="hidden sm:inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-full bg-[#F2F5F7] dark:bg-[#282A2D] border border-[#DDE5E8] dark:border-[#3C4043]">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName ?? 'Signed in user'}
                    referrerPolicy="no-referrer"
                    className="w-5 h-5 rounded-full object-cover"
                  />
                ) : (
                  <span className="w-5 h-5 rounded-full bg-[#007B83] text-white text-[10px] font-bold flex items-center justify-center">
                    {(user.displayName ?? user.email ?? 'U')[0].toUpperCase()}
                  </span>
                )}
                <span className="text-[11px] font-medium text-[#1F1F1F] dark:text-[#E8EAED] max-w-[100px] truncate">
                  {user.displayName || user.email}
                </span>
                {onSignOut && (
                  <button
                    type="button"
                    onClick={() => void onSignOut()}
                    disabled={authBusy}
                    aria-label="Sign out"
                    title="Sign out"
                    className="text-[#5E6368] hover:text-[#D93025] dark:text-[#9AA0A6] transition-colors"
                  >
                    <LogOut className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Ask Maps"
              className="w-8 h-8 rounded-full bg-[#F2F5F7] hover:bg-[#E3E8EC] dark:bg-[#2D2F31] dark:hover:bg-[#3C4043] text-[#5E6368] dark:text-[#E8EAED] flex items-center justify-center shrink-0 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Conversation Area */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {!isAuthenticated ? (
            <div
              data-testid="ask-maps-auth-gate"
              className="rounded-2xl bg-[#EEF4FA] dark:bg-[#24323F] border border-[#DDE5E8] dark:border-[#344657] p-4 space-y-3"
            >
              <div className="flex items-start gap-3">
                <span className="w-10 h-10 rounded-xl bg-[#D3F0F4] dark:bg-[#007B83]/35 text-[#007B83] dark:text-[#8CE0E5] flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5" aria-hidden="true" />
                </span>
                <div className="space-y-1 min-w-0">
                  <h3 className="text-[14px] font-bold text-[#1F1F1F] dark:text-[#E8EAED]">
                    {lang === 'ta'
                      ? 'Ask Maps பயன்படுத்த Google உள்நுழைவு தேவை'
                      : 'Sign in with Google to use Ask Maps'}
                  </h3>
                  <p className="text-xs text-[#5E6368] dark:text-[#BDC1C6] leading-relaxed">
                    {lang === 'ta'
                      ? 'நேரடி இரவு பாதுகாப்பு கேள்விகள் மற்றும் அருகிலுள்ள இடங்களைப் பாதுகாப்பாகச் சரிபார்க்க உங்கள் Google கணக்கில் உள்நுழையவும்.'
                      : 'Google Sign-In verifies your account before sending live AI requests for late-night pharmacies, food spots, lighting, and transit.'}
                  </p>
                </div>
              </div>

              {user && user.emailVerified === false && (
                <div className="rounded-xl bg-[#FEF7E0] dark:bg-[#F9AB00]/15 px-3 py-2 text-xs text-[#B06000] dark:text-[#FDD663]">
                  Your signed-in account email is not verified yet. Please sign in with a verified Google account.
                </div>
              )}

              {authError && (
                <div
                  role="alert"
                  className="rounded-xl bg-[#FCE8E6] dark:bg-[#D93025]/20 px-3 py-2 text-xs text-[#C5221F] dark:text-[#F28B82]"
                >
                  {authError}
                </div>
              )}

              <button
                type="button"
                onClick={() => void handleSignInClick()}
                disabled={authBusy}
                data-testid="ask-maps-google-signin-btn"
                className="w-full h-11 rounded-full bg-[#007B83] hover:bg-[#00636A] disabled:opacity-60 text-white font-semibold text-xs inline-flex items-center justify-center gap-2 shadow-sm transition-colors"
              >
                {authBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <LogIn className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {authBusy
                    ? lang === 'ta'
                      ? 'உள்நுழைகிறது...'
                      : 'Signing in...'
                    : lang === 'ta'
                      ? 'Google மூலம் தொடரவும்'
                      : 'Continue with Google'}
                </span>
              </button>

              <p className="text-[10.5px] text-center text-[#5E6368] dark:text-[#9AA0A6]">
                {lang === 'ta'
                  ? 'வரைபட வழித்தடங்களும் அவசர SOS உதவியும் உள்நுழையாமலேயே எப்போதும் இயங்கும்.'
                  : 'Default walking routes, transit lookup, and SOS emergency contacts work without signing in.'}
              </p>
            </div>
          ) : (
            <>
              {turns.length === 0 && (
                <div className="space-y-3">
                  <div className="rounded-2xl bg-[#EEF4FA] dark:bg-[#24323F] px-3.5 py-3 text-xs text-[#1F1F1F] dark:text-[#D9E7F5] leading-relaxed">
                    {lang === 'ta'
                      ? 'அருகிலுள்ள 24/7 மருந்தகங்கள், இரவு நேர உணவகங்கள், வெளிச்சம் மற்றும் போக்குவரத்து குறித்து நேரடி வரைபடத் தகவலுடன் கேளுங்கள்.'
                      : 'Ask about open late-night pharmacies, active food spots, safe waiting points, or transit near your Chennai route — grounded in live map data.'}
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5E6368] dark:text-[#9AA0A6]">
                      {lang === 'ta' ? 'விரைவு கேள்விகள்' : 'Suggested late-night questions'}
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {quickPrompts.map((promptText) => (
                        <button
                          key={promptText}
                          type="button"
                          onClick={() => void submitQuestion(promptText)}
                          className="w-full text-left px-3.5 py-2.5 rounded-xl border border-[#DDE5E8] dark:border-[#3C4043] hover:bg-[#F2F5F7] dark:hover:bg-[#282A2D] text-[12.5px] font-medium text-[#1F1F1F] dark:text-[#E8EAED] transition-colors flex items-center justify-between gap-2"
                        >
                          <span>{promptText}</span>
                          <Sparkles className="w-3.5 h-3.5 text-[#007B83] dark:text-[#56C8D0] shrink-0" />
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {turns.map((turn) => (
                <div key={turn.id} className="space-y-2.5">
                  {/* Student Question Bubble */}
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-[#007B83] text-white px-3.5 py-2.5 text-[13px] font-medium leading-snug">
                      {turn.question}
                    </div>
                  </div>

                  {/* Grounded Answer Card */}
                  {turn.loading && (
                    <div className="rounded-2xl bg-[#F2F5F7] dark:bg-[#282A2D] px-3.5 py-3 flex items-center gap-2 text-xs text-[#5E6368] dark:text-[#9AA0A6]">
                      <Loader2 className="w-4 h-4 animate-spin text-[#007B83] dark:text-[#56C8D0]" />
                      <span>Checking live places &amp; hours...</span>
                    </div>
                  )}

                  {turn.error && (
                    <div className="rounded-2xl bg-[#FCE8E6] dark:bg-[#D93025]/20 px-3.5 py-2.5 text-xs text-[#C5221F] dark:text-[#F28B82] space-y-2">
                      <div>{turn.error}</div>
                      {turn.authRequired && (
                        <button
                          type="button"
                          onClick={() => void handleSignInClick()}
                          disabled={authBusy}
                          className="h-7 px-3 rounded-full bg-[#007B83] text-white text-[11px] font-semibold inline-flex items-center gap-1"
                        >
                          <LogIn className="w-3 h-3" />
                          Sign in with Google
                        </button>
                      )}
                    </div>
                  )}

                  {turn.result && (
                    <div className="rounded-2xl bg-[#F2F5F7] dark:bg-[#282A2D] border border-[#E3E8EC] dark:border-[#3C4043] px-3.5 py-3 space-y-3">
                      <SafeMarkdownBlock text={turn.result.answerMarkdown} />

                      {/* Grounded Place Source Chips (always focus default in-app map, never redirect to Google Maps) */}
                      {turn.result.places.length > 0 && (
                        <div className="pt-2 border-t border-[#DDE5E8] dark:border-[#3C4043] space-y-1.5">
                          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#5E6368] dark:text-[#9AA0A6] flex items-center gap-1">
                            <MapPin className="w-3 h-3 text-[#007B83] dark:text-[#56C8D0]" />
                            Verified Place Sources
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {turn.result.places.map((p, idx) => {
                              const hasCoords = Boolean(extractLatLngFromMapUrl(p.uri));
                              const interactive = hasCoords || Boolean(onFocusMapPosition);
                              const shouldBlockExternal = isGoogleMapsExternalUrl(p.uri) || interactive;
                              return shouldBlockExternal ? (
                                <button
                                  key={`${p.uri}-${idx}`}
                                  type="button"
                                  onClick={() => handlePlaceChipClick(p.title, p.uri)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white dark:bg-[#1F2022] border border-[#DDE5E8] dark:border-[#5F6368] hover:border-[#007B83] text-[11.5px] font-medium text-[#004F54] dark:text-[#8CE0E5] transition-colors"
                                >
                                  <MapPin className="w-3 h-3 shrink-0" aria-hidden="true" />
                                  <span className="truncate max-w-[180px]">{p.title}</span>
                                </button>
                              ) : (
                                <span
                                  key={`${p.uri}-${idx}`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white dark:bg-[#1F2022] border border-[#DDE5E8] dark:border-[#5F6368] text-[11.5px] font-medium text-[#004F54] dark:text-[#8CE0E5]"
                                >
                                  <span className="truncate max-w-[180px]">{p.title}</span>
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Grounded Visitor Review Snippets (no external Google Maps redirects) */}
                      {turn.result.reviewSnippets.length > 0 && (
                        <div className="space-y-1.5">
                          {turn.result.reviewSnippets.slice(0, 2).map((rs, idx) => (
                            <div
                              key={idx}
                              className="rounded-xl bg-white dark:bg-[#1F2022] px-3 py-2 text-[11.5px] text-[#5E6368] dark:text-[#BDC1C6] flex items-start gap-2"
                            >
                              <MessageSquareQuote className="w-3.5 h-3.5 text-[#007B83] dark:text-[#56C8D0] shrink-0 mt-0.5" />
                              <div className="min-w-0">
                                <span className="font-semibold text-[#1F1F1F] dark:text-[#E8EAED]">
                                  {rs.placeTitle}:{' '}
                                </span>
                                <span>“{rs.snippet}”</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="space-y-1 pt-0.5">
                        <div className="flex items-center justify-between text-[10.5px] text-[#5E6368] dark:text-[#9AA0A6]">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            Checked{' '}
                            {new Date(turn.result.verifiedAtUtc).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          <span>
                            {turn.result.groundingMode === 'verified_local_directory'
                              ? 'Verified Chennai Directory'
                              : 'Live Map Grounding'}
                          </span>
                        </div>
                        {turn.result.groundingNotice && (
                          <div className="text-[10.5px] text-[#5E6368] dark:text-[#9AA0A6] leading-snug">
                            {turn.result.groundingNotice}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </>
          )}
        </div>

        {/* Input Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitQuestion(question);
          }}
          className="px-4 py-3 border-t border-[#E3E8EC] dark:border-[#3C4043] bg-white dark:bg-[#1F2022] flex items-center gap-2 shrink-0"
        >
          <input
            ref={inputRef}
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={!isAuthenticated}
            maxLength={280}
            placeholder={
              !isAuthenticated
                ? lang === 'ta'
                  ? 'கேட்க முதலில் Google மூலம் உள்நுழையவும்...'
                  : 'Sign in with Google above to ask...'
                : lang === 'ta'
                  ? 'அருகிலுள்ள பாதுகாப்பான இடங்களைப் பற்றி கேளுங்கள்...'
                  : 'Ask about late-night pharmacies, food, or lighting nearby...'
            }
            aria-label="Ask Maps question"
            className="flex-1 h-10 px-3.5 rounded-full bg-[#F2F5F7] dark:bg-[#282A2D] border border-[#DDE5E8] dark:border-[#5F6368] text-[13px] text-[#1F1F1F] dark:text-[#E8EAED] placeholder:text-[#5E6368] dark:placeholder:text-[#9AA0A6] disabled:opacity-60 focus:outline-none focus:border-[#007B83] dark:focus:border-[#56C8D0]"
          />
          <button
            type="submit"
            disabled={!isAuthenticated || busy || question.trim().length < 2}
            aria-label="Send question"
            className="h-10 w-10 rounded-full bg-[#007B83] hover:bg-[#00636A] disabled:opacity-45 text-white flex items-center justify-center shrink-0 transition-colors"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </form>
      </div>
    </div>
  );
};
