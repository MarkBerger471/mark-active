'use client';

import { useAuth } from '@/contexts/AuthContext';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import Navigation from '@/components/Navigation';
import { getPresetWorkouts, getLastSessionForWorkout, saveTrainingSession, getTrainingSessions, deleteTrainingSession, updateSessionDuration, getMeasurements, localDateStr } from '@/utils/storage';
import { Workout, TrainingExercise, TrainingSession, TrainingSet, Measurement } from '@/types';
import { DumbbellIcon } from '@/components/BackgroundEffects';
import { calcSessionCalories, parseDurationMinutes } from '@/utils/calories';
import { shareSessionToWhatsApp } from '@/utils/whatsappShare';
import { getEffectiveReps } from '@/utils/training';
import { hapticLight } from '@/utils/haptics';

// LEGACY — replaced by shared @/utils/calories.ts
// MET values for cardio activities (HR 120-130 range)
const CARDIO_METS: Record<string, number> = {
  'stairmaster': 9.0,
  'stair': 9.0,
  'running': 8.0,
  'run': 8.0,
  'jogging': 7.0,
  'jog': 7.0,
  'rowing': 7.0,
  'row': 7.0,
  'elliptical': 5.0,
  'cycling': 6.5,
  'bike': 6.5,
  'swimming': 7.0,
  'walking': 3.8,
  'walk': 3.8,
  'incline walk': 5.5,
  'hiit': 10.0,
  'jump rope': 10.0,
  'cardio': 6.5, // generic fallback
};

// MET values for resistance exercises by category
// Compound multi-joint = higher MET, isolation single-joint = lower
const COMPOUND_KEYWORDS = [
  'press', 'squat', 'deadlift', 'dead lift', 'lunge', 'row', 'pull down',
  'pulldown', 'pull up', 'pullup', 'dip', 'leg press', 'clean', 'snatch',
  'thrust', 'pullover',
];

function getExerciseMET(name: string): number {
  const lower = name.toLowerCase();
  // Compound movements: MET ~6
  if (COMPOUND_KEYWORDS.some(kw => lower.includes(kw))) return 6.0;
  // Isolation movements: MET ~3.5
  return 3.5;
}

function getCardioMET(name: string): number {
  const lower = name.toLowerCase();
  for (const [key, met] of Object.entries(CARDIO_METS)) {
    if (lower.includes(key)) return met;
  }
  return 6.5; // default moderate cardio
}

function _localParseDurationMinutes(targetReps: string): number {
  // Parse "30 min", "45min", "1h", "1h 30min", "60 min" etc.
  const hMatch = targetReps.match(/(\d+)\s*h/i);
  const mMatch = targetReps.match(/(\d+)\s*min/i);
  let mins = 0;
  if (hMatch) mins += parseInt(hMatch[1]) * 60;
  if (mMatch) mins += parseInt(mMatch[1]);
  if (mins > 0) return mins;
  // Try bare number — assume minutes
  const bare = targetReps.match(/(\d+)/);
  if (bare) return parseInt(bare[1]);
  return 30; // default
}

// LEGACY — replaced by shared import
function _localCalcSessionCalories(session: TrainingSession, bodyWeight: number): number {
  if (session.workoutName === 'Cardio') {
    let totalCals = 0;
    for (const ex of session.exercises) {
      if (ex.skipped) continue;
      if (ex.calories && ex.calories > 0) {
        // Use manually entered calories from machine
        totalCals += ex.calories;
      } else {
        // Fallback: MET-based estimate
        const met = getCardioMET(ex.name);
        const mins = parseDurationMinutes(ex.targetReps);
        totalCals += met * bodyWeight * (mins / 60);
      }
    }
    return Math.round(totalCals || 6.5 * bodyWeight * 0.5);
  }

  // Weight training: use actual session duration if available
  const duration = session.durationMinutes;

  // Count sets to determine work vs rest split
  let totalSets = 0;
  let compoundSets = 0;
  let isolationSets = 0;
  for (const ex of session.exercises) {
    if (ex.skipped) continue;
    const hasDone = ex.sets.some(s => s.done);
    const isCompound = COMPOUND_KEYWORDS.some(kw => ex.name.toLowerCase().includes(kw));
    for (const set of ex.sets) {
      if (hasDone && !set.done) continue;
      totalSets++;
      if (isCompound) compoundSets++; else isolationSets++;
    }
  }

  if (totalSets === 0) return 0;

  // Weighted average MET based on compound/isolation ratio
  const avgMET = totalSets > 0
    ? (compoundSets * 6.0 + isolationSets * 3.5) / totalSets
    : 4.5;

  // Use actual duration, or estimate from sets (~3.2 min per set + ~3 min per exercise transition)
  const exerciseCount = session.exercises.filter(e => !e.skipped).length;
  const sessionMins = (duration && duration > 5) ? duration : totalSets * 3.2 + exerciseCount * 3;

  // Work time is ~30% of session, rest/transition ~70%
  const workMins = sessionMins * 0.3;
  const restMins = sessionMins * 0.7;

  let totalCals = 0;
  totalCals += avgMET * bodyWeight * (workMins / 60);    // work phase
  totalCals += 1.5 * bodyWeight * (restMins / 60);       // rest phase (elevated)

  // +15% EPOC
  totalCals *= 1.15;

  return Math.round(totalCals);
}

function getWeekKey(dateStr: string): string {
  const d = new Date(dateStr);
  // Get Monday of the week
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(d.setDate(diff));
  return monday.toISOString().split('T')[0];
}

function getWeekLabel(weekKey: string): string {
  const monday = new Date(weekKey + 'T00:00:00');
  const sunday = new Date(monday);
  sunday.setDate(sunday.getDate() + 6);
  const fmt = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return `${fmt(monday)} – ${fmt(sunday)}`;
}

const workoutImages: Record<string, string> = {
  'Shoulders + Abs': '/muscles/shoulders-new-opt.png',
  Legs: '/muscles/legs-new-opt.png',
  'Chest + Triceps': '/muscles/chest-new-opt.png',
  'Back + Biceps': '/muscles/back-new-opt.png',
  Cardio: '/muscles/cardio-new-opt.png',
};

type View = 'select' | 'workout' | 'history';

// Elapsed workout time. Its own component so the once-a-second tick re-renders
// this one label, not every exercise card on the page.
function ElapsedTimer({ sessionId }: { sessionId: string }) {
  const [str, setStr] = useState('');
  useEffect(() => {
    const startMs = parseInt(sessionId);
    // No timer for historical sessions (started more than 12h ago).
    if (isNaN(startMs) || Date.now() - startMs > 12 * 60 * 60 * 1000) { setStr(''); return; }
    const tick = () => {
      const sec = Math.floor((Date.now() - startMs) / 1000);
      setStr(`${Math.floor(sec / 60)}:${(sec % 60).toString().padStart(2, '0')}`);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [sessionId]);
  if (!str) return null;
  return <span className="text-xs text-white/40 font-mono data-value">{str}</span>;
}

export default function TrainingPlanPage() {
  const { isAuthenticated, isLoading } = useAuth();
  const router = useRouter();
  const [view, setView] = useState<View>('select');
  const [workouts] = useState<Workout[]>(getPresetWorkouts);
  const [activeWorkout, setActiveWorkout] = useState<string | null>(null);
  const [exercises, setExercises] = useState<TrainingExercise[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [sessionDate, setSessionDate] = useState('');
  const [expandedExercise, setExpandedExercise] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  const [sessions, setSessions] = useState<TrainingSession[]>([]);
  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [editingDuration, setEditingDuration] = useState<string | null>(null);
  const [durationInput, setDurationInput] = useState('');
  const [lastSessions, setLastSessions] = useState<Record<string, TrainingSession>>({});
  const [measurementDates, setMeasurementDates] = useState<string[]>([]);
  const [latestBmr, setLatestBmr] = useState<number>(0);
  const [latestWeight, setLatestWeight] = useState<number>(80);
  const [dailyActivity, setDailyActivity] = useState<Record<string, { steps: number; activeCalories: number; source?: string }>>({});
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [addingExercise, setAddingExercise] = useState(false);
  const [addExerciseInput, setAddExerciseInput] = useState('');
  // Tap-to-confirm exercise delete (iOS PWA swallows window.confirm,
  // so the X button now uses an inline two-step confirmation).
  const [pendingDeleteIdx, setPendingDeleteIdx] = useState<number | null>(null);
  const exercisesRef = useRef(exercises);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef(sessionId);
  const sessionDateRef = useRef(sessionDate);
  const activeWorkoutRef = useRef(activeWorkout);
  // Names of exercises that started this session with bumpNextTime carried
  // from the previous session — those flags get auto-cleared on first save
  // (the bump message has been delivered). Newly-toggled flags survive.
  const carriedBumpsRef = useRef<Set<string>>(new Set());
  const bumpsClearedRef = useRef(false);

  // Keep refs in sync
  exercisesRef.current = exercises;
  sessionIdRef.current = sessionId;
  sessionDateRef.current = sessionDate;
  activeWorkoutRef.current = activeWorkout;

  const refreshSessions = useCallback(async () => {
    const updated = await getTrainingSessions();
    setSessions(updated);
  }, []);

  const flushSave = useCallback(async () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (!activeWorkoutRef.current || !sessionIdRef.current) return;
    // Preserve fields set elsewhere (actualEnergy, readinessSnapshot) by merging with existing session
    const allSessions = await getTrainingSessions();
    const existing = allSessions.find(s => s.id === sessionIdRef.current);
    // Clear carried-over bumpNextTime flags on first save — also clear them
    // in local state so the badge disappears immediately for the user.
    let exercisesToSave = exercisesRef.current;
    if (!bumpsClearedRef.current && carriedBumpsRef.current.size > 0) {
      exercisesToSave = exercisesRef.current.map(e =>
        carriedBumpsRef.current.has(e.name) && e.bumpNextTime ? { ...e, bumpNextTime: false } : e
      );
      bumpsClearedRef.current = true;
      setExercises(exercisesToSave);
    }
    const session: TrainingSession = {
      ...(existing || {}),
      id: sessionIdRef.current,
      date: sessionDateRef.current || localDateStr(),
      workoutName: activeWorkoutRef.current,
      exercises: exercisesToSave,
    };
    await saveTrainingSession(session);
    await refreshSessions();
  }, [refreshSessions]);

  const triggerAutoSave = useCallback(() => {
    if (!activeWorkoutRef.current) return;
    setSaveStatus('saving');
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      await flushSave();
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
    }, 1000);
  }, [flushSave]);

  // Flush save on unmount or navigation away. Merges with the stored session
  // (as flushSave does) so fields set elsewhere — "How I feel", the readiness
  // snapshot, duration — are not wiped by this last write.
  useEffect(() => {
    const saveNow = () => {
      if (!debounceRef.current) return;
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
      const id = sessionIdRef.current;
      const workout = activeWorkoutRef.current;
      const exs = exercisesRef.current;
      const date = sessionDateRef.current || localDateStr();
      if (!id || !workout) return;
      getTrainingSessions().then(all => {
        const existing = all.find(s => s.id === id);
        return saveTrainingSession({ ...(existing || {}), id, date, workoutName: workout, exercises: exs });
      }).catch(() => {});
    };
    // The app going to the background may be the last chance to save: iOS can
    // kill it there, and the 1s debounce would never fire.
    const onHide = () => { if (document.visibilityState === 'hidden') saveNow(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', saveNow);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', saveNow);
      saveNow();
    };
  }, []);

  // Reorder + add/delete exercises during a live session.
  // Edits propagate to future sessions automatically because startWorkout()
  // re-loads from getLastSessionForWorkout(), which uses the just-saved exercises.
  const moveExercise = (idx: number, dir: -1 | 1) => {
    setExercises(prev => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
    setExpandedExercise(null); // collapse to avoid stale-index confusion
    triggerAutoSave();
  };

  const deleteExercise = (idx: number) => {
    const ex = exercisesRef.current[idx];
    if (!ex) return;
    setExercises(prev => prev.filter((_, i) => i !== idx));
    setExpandedExercise(null);
    setPendingDeleteIdx(null);
    triggerAutoSave();
  };

  const toggleBumpNextTime = (idx: number) => {
    setExercises(prev => prev.map((e, i) => i === idx ? { ...e, bumpNextTime: !e.bumpNextTime } : e));
    // User explicitly toggled — pull this exercise out of the auto-clear set
    // so flushSave doesn't immediately wipe what they just set.
    const ex = exercisesRef.current[idx];
    if (ex) carriedBumpsRef.current.delete(ex.name);
    triggerAutoSave();
  };

  // Two-step delete: first tap arms (idx becomes pending), second tap deletes.
  // Auto-disarms after 3s so an accidental tap doesn't linger.
  const handleDeleteTap = (idx: number) => {
    if (pendingDeleteIdx === idx) {
      deleteExercise(idx);
      return;
    }
    setPendingDeleteIdx(idx);
    setTimeout(() => {
      setPendingDeleteIdx(prev => prev === idx ? null : prev);
    }, 3000);
  };

  const addExercise = (rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    setExercises(prev => [...prev, {
      name,
      targetReps: '8-10',
      sets: [
        { weight: 0, isWarmup: false, done: false },
        { weight: 0, isWarmup: false, done: false },
        { weight: 0, isWarmup: false, done: false },
      ],
    }]);
    setAddingExercise(false);
    setAddExerciseInput('');
    triggerAutoSave();
  };

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.push('/login');
    }
  }, [isAuthenticated, isLoading, router]);



  useEffect(() => {
    if (isAuthenticated) {
      getTrainingSessions().then(setSessions);
      getMeasurements().then(ms => {
        // Mid-week weight-only weigh-ins don't represent a full check-in; skip
        // them from the inline session timeline dividers (they'd just clutter
        // the timeline with extra rows).
        setMeasurementDates(ms.filter(m => !m.weightOnly).map(m => m.date));
        if (ms.length > 0) {
          setLatestWeight(ms[ms.length - 1].weight);
        }
        for (let i = ms.length - 1; i >= 0; i--) {
          if (ms[i].bmr) { setLatestBmr(ms[i].bmr!); break; }
        }
      });
      // Fetch activity data: Oura NEAT + Apple Watch (watch takes priority)
      (async () => {
        const act: Record<string, { steps: number; activeCalories: number; source?: string }> = {};
        try {
          const d = await fetch('/api/oura?days=60').then(r => r.json());
          const addDay = (day: string, steps?: number, activeCal?: number) => {
            if (steps || activeCal) act[day] = { steps: steps || 0, activeCalories: activeCal || 0, source: 'oura' };
          };
          if (d.data) for (const day of d.data) addDay(day.day, day.steps, day.activeCalories);
          if (d.activity) for (const day of d.activity) addDay(day.day, day.steps, day.activeCalories);
        } catch {}
        try {
          const h = await fetch('/api/health-sync?days=60').then(r => r.json());
          if (h.activity) {
            for (const [day, data] of Object.entries(h.activity) as [string, { activeCalories: number; steps?: number }][]) {
              if (data.activeCalories > 0) act[day] = { steps: data.steps || 0, activeCalories: data.activeCalories, source: 'apple-watch' };
            }
          }
        } catch {}
        setDailyActivity(act);
      })();
      // Load last session for each workout
      Promise.all(workouts.map(async w => {
        const last = await getLastSessionForWorkout(w.name);
        return [w.name, last] as const;
      })).then(results => {
        const map: Record<string, TrainingSession> = {};
        results.forEach(([name, session]) => { if (session) map[name] = session; });
        setLastSessions(map);
      });
    }
    // workouts is stable (set once from getPresetWorkouts), view doesn't need refetch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  // Typeahead source: every unique exercise name from past lifting sessions.
  // Used by the "Add Exercise" sheet to autocomplete known names.
  // Declared above the auth-gate early return so hook order stays stable.
  const exerciseHistory = useMemo(() => {
    const seen = new Map<string, string>(); // lowercase key → original casing
    for (const s of sessions) {
      if (s.workoutName === 'Cardio') continue;
      for (const ex of s.exercises) {
        const key = ex.name.toLowerCase().trim();
        if (key && !seen.has(key)) seen.set(key, ex.name);
      }
    }
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
  }, [sessions]);

  const filteredHistory = useMemo(() => {
    const q = addExerciseInput.toLowerCase().trim();
    const currentNames = new Set(exercises.map(e => e.name.toLowerCase().trim()));
    const pool = exerciseHistory.filter(n => !currentNames.has(n.toLowerCase().trim()));
    if (!q) return pool.slice(0, 8);
    return pool.filter(n => n.toLowerCase().includes(q)).slice(0, 8);
  }, [exerciseHistory, addExerciseInput, exercises]);

  if (isLoading || !isAuthenticated) {
    return (
      <div className="min-h-screen">
        <Navigation />
        <main className="main-content p-6 pt-32 md:pt-6 pwa-main">
          <div className="max-w-3xl mx-auto flex items-center justify-center min-h-[60vh]">
            <div className="text-white/40 text-lg">Loading...</div>
          </div>
        </main>
      </div>
    );
  }

  const startWorkout = async (workoutName: string) => {
    const preset = workouts.find(w => w.name === workoutName);
    if (!preset) return;

    // Load from last session if available, otherwise use preset.
    // bumpNextTime is carried over from the prior session (so the user sees
    // the flag during this session) and auto-cleared on first save below.
    const lastSession = await getLastSessionForWorkout(workoutName);
    const exerciseData: TrainingExercise[] = lastSession
      ? lastSession.exercises
          .filter(e => workoutName === 'Cardio' || e.name !== 'Cardio')
          .map(e => ({
            ...e,
            sets: e.sets.map(s => ({ ...s, done: !!s.done })),
            skipped: false,
          }))
      : preset.exercises.map(e => ({
          ...e,
          sets: e.sets.map(s => ({ ...s, done: false })),
        }));

    const newId = Date.now().toString();
    const today = localDateStr();
    // Snapshot which exercises started this session with bumpNextTime carried
    // over from the prior session. flushSave will clear those flags on first
    // save so they don't propagate into N+2.
    carriedBumpsRef.current = new Set(exerciseData.filter(e => e.bumpNextTime).map(e => e.name));
    bumpsClearedRef.current = false;
    setExercises(exerciseData);
    setActiveWorkout(workoutName);
    setSessionId(newId);
    setSessionDate(today);
    setExpandedExercise(null);
    setSaved(true);
    setSaveStatus('saving');
    setView('workout');

    // Snapshot the current readiness score (computed by the dashboard)
    let readinessSnapshot: TrainingSession['readinessSnapshot'];
    try {
      const raw = localStorage.getItem('latest_readiness');
      if (raw) {
        const parsed = JSON.parse(raw);
        // Only use if it's from the last 12 hours (stale otherwise)
        const ageMs = Date.now() - new Date(parsed.timestamp).getTime();
        if (ageMs < 12 * 3600 * 1000) readinessSnapshot = parsed;
      }
    } catch {}

    // Save immediately
    const session: TrainingSession = {
      id: newId,
      date: today,
      workoutName,
      exercises: exerciseData,
      readinessSnapshot,
    };
    await saveTrainingSession(session);
    await refreshSessions();
    setSaveStatus('saved');
    setTimeout(() => setSaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
  };

  const updateSetWeight = (exIdx: number, setIdx: number, weight: string) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const sets = [...ex.sets];
      sets[setIdx] = { ...sets[setIdx], weight: weight === '' ? '' : (isNaN(Number(weight)) ? weight : Number(weight)) };
      ex.sets = sets;
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  const updateSetReps = (exIdx: number, setIdx: number, reps: string) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const sets = [...ex.sets];
      // Allow ranges like "8-10" — store as string. Pure integer stored as
      // number. Empty → undefined (so getEffectiveReps falls back to target).
      let stored: number | string | undefined;
      if (reps === '') stored = undefined;
      else if (/^\d+$/.test(reps)) stored = Number(reps);
      else stored = reps;
      sets[setIdx] = { ...sets[setIdx], reps: stored };
      ex.sets = sets;
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  const toggleSetDone = (exIdx: number, setIdx: number) => {
    hapticLight();
    let wasDone = false;
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const sets = [...ex.sets];
      wasDone = !!sets[setIdx].done;
      sets[setIdx] = { ...sets[setIdx], done: !sets[setIdx].done };
      ex.sets = sets;
      updated[exIdx] = ex;
      return updated;
    });
    // (timer removed)
    triggerAutoSave();
  };

  const toggleSkipExercise = (exIdx: number) => {
    setExercises(prev => {
      const updated = [...prev];
      updated[exIdx] = { ...updated[exIdx], skipped: !updated[exIdx].skipped };
      return updated;
    });
    triggerAutoSave();
  };

  const addSet = (exIdx: number) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const lastWorkingSet = [...ex.sets].reverse().find(s => !s.isWarmup);
      ex.sets = [...ex.sets, { weight: lastWorkingSet?.weight || 0, isWarmup: false, done: false }];
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  const removeSet = (exIdx: number, setIdx: number) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      ex.sets = ex.sets.filter((_, i) => i !== setIdx);
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  // Add a warmup set in front of the first working set. New warmup defaults to
  // the weight of the last existing warmup (or 0).
  const addWarmup = (exIdx: number) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const lastWarmup = [...ex.sets].reverse().find(s => s.isWarmup);
      const newWarmup = { weight: lastWarmup?.weight ?? 0, isWarmup: true, done: false };
      const firstWorkingIdx = ex.sets.findIndex(s => !s.isWarmup);
      const insertAt = firstWorkingIdx === -1 ? ex.sets.length : firstWorkingIdx;
      ex.sets = [...ex.sets.slice(0, insertAt), newWarmup, ...ex.sets.slice(insertAt)];
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  // Remove the LAST warmup set (closest to the working sets).
  const removeLastWarmup = (exIdx: number) => {
    setExercises(prev => {
      const updated = [...prev];
      const ex = { ...updated[exIdx] };
      const warmupIndices = ex.sets.map((s, i) => s.isWarmup ? i : -1).filter(i => i !== -1);
      if (warmupIndices.length === 0) return prev;
      const removeIdx = warmupIndices[warmupIndices.length - 1];
      ex.sets = ex.sets.filter((_, i) => i !== removeIdx);
      updated[exIdx] = ex;
      return updated;
    });
    triggerAutoSave();
  };

  const saveWorkout = async () => {
    await flushSave();
    setSaveStatus('saved');
    setTimeout(() => setSaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
  };

  const finishWorkout = async () => {
    await flushSave();
    setView('select');
    setActiveWorkout(null);
    setExercises([]);
    setSessionDate('');
    setSaveStatus('idle');
  };

  const editSession = (session: TrainingSession) => {
    setExercises(session.exercises.map(e => ({ ...e, sets: e.sets.map(s => ({ ...s })) })));
    setActiveWorkout(session.workoutName);
    setSessionId(session.id);
    setSessionDate(session.date);
    setExpandedExercise(null);
    setSaved(true);
    setSaveStatus('idle');
    setView('workout');
  };

  const handleDeleteSession = async (id: string) => {
    if (!confirm('Delete this session?')) return;
    await deleteTrainingSession(id);
    setSessions(await getTrainingSessions());
  };

  const formatWeight = (w: number | string) => {
    if (w === 0 || w === '0' || w === '') return 'BW';
    return `${w}`;
  };

  // Get all previous sessions of same workout, ordered newest first
  const getPreviousSessions = (session: TrainingSession): TrainingSession[] => {
    const thisTime = session.savedAt || session.date;
    return sessions
      .filter(s => s.workoutName === session.workoutName && s.id !== session.id && (s.savedAt || s.date) < thisTime)
      .sort((a, b) => (b.savedAt || b.date).localeCompare(a.savedAt || a.date));
  };

  // Search back through sessions to find the last time an exercise was done with data
  const findPrevExerciseData = (exerciseName: string, prevSessions: TrainingSession[]): { sets: number; reps: number; maxWeight: number } | null => {
    for (const ps of prevSessions) {
      const hasDone = ps.exercises.some(e => e.sets.some(set => set.done));
      const ex = ps.exercises.find(e => e.name === exerciseName && !e.skipped);
      if (!ex) continue;
      const isDone = (set: TrainingSet) => hasDone ? set.done : true;
      const working = ex.sets.filter(set => !set.isWarmup && isDone(set));
      if (working.length === 0) continue;
      const maxW = Math.max(...working.map(set => typeof set.weight === 'number' ? set.weight : parseFloat(set.weight as string) || 0));
      const totalReps = working.reduce((sum, set) => sum + getEffectiveReps(set, ex.targetReps), 0);
      return { sets: working.length, reps: totalReps, maxWeight: maxW };
    }
    return null;
  };

  const renderDiff = (current: number, previous: number | undefined) => {
    if (previous == null) return null;
    const diff = current - previous;
    if (diff === 0) return null;
    const color = diff > 0 ? 'text-green-400' : 'text-red-400';
    const sign = diff > 0 ? '+' : '';
    return <span className={`${color} text-[10px] ml-1`}>{sign}{diff % 1 === 0 ? diff : diff.toFixed(1)}</span>;
  };

  // Select workout view
  if (view === 'select') {
    return (
      <div className="min-h-screen">
        <Navigation />
        <main className="main-content p-6 pt-32 md:pt-6 pwa-main">
          <div className="max-w-5xl mx-auto">
            <div className="mb-4 relative">
              <DumbbellIcon className="absolute -top-2 right-0 w-24 h-24 text-white opacity-[0.04] pointer-events-none" />
              <h1 className="text-3xl font-bold text-white">Training</h1>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-8">
              {workouts.map((w, i) => {
                const lastSession = lastSessions[w.name];
                const colors = ['from-red-500/10', 'from-blue-500/10', 'from-amber-500/10', 'from-green-500/10', 'from-rose-600/20'];
                return (
                  <button
                    key={w.name}
                    onClick={() => startWorkout(w.name)}
                    className={`glass-card p-6 text-left transition-all active:scale-[0.98] relative${w.name === 'Cardio' ? ' sm:col-span-2 border border-rose-500/20' : ''}`}
                  >
                    <div className={`absolute inset-0 bg-gradient-to-br ${colors[i % 5]} to-transparent rounded-2xl opacity-50`} />
                    {workoutImages[w.name] ? (
                      <div className="absolute inset-0 pointer-events-none overflow-hidden rounded-2xl" style={{ maskImage: 'linear-gradient(to right, transparent 20%, rgba(0,0,0,0.3) 40%, rgba(0,0,0,0.7) 60%, black 80%)', WebkitMaskImage: 'linear-gradient(to right, transparent 20%, rgba(0,0,0,0.3) 40%, rgba(0,0,0,0.7) 60%, black 80%)' }}>
                        <img src={workoutImages[w.name]} alt={w.name} className="absolute inset-0 w-[80%] h-full ml-auto object-cover mix-blend-screen" />
                      </div>
                    ) : (
                      <DumbbellIcon className="absolute bottom-3 right-3 w-14 h-14 text-white opacity-[0.15]" />
                    )}
                    <div className="relative z-10">
                      <h3 className="text-xl font-bold text-white mb-1">{w.name}</h3>
                      <p className="text-sm text-white/40">{w.exercises.length} exercises</p>
                      {lastSession && (
                        <p className="text-xs text-white/25 mt-2">
                          Last: {new Date(lastSession.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* TDEE moved to Dashboard → Energy Balance card (intake-based, more accurate) */}

            {/* Recent sessions */}
            {sessions.length > 0 && (
              <div>
                <h2 className="text-lg font-semibold text-white mb-4">Recent Sessions</h2>
                <div className="space-y-2">
                  {(() => {
                    const sessionTs = (s: TrainingSession) => s.savedAt || s.date + 'T23:59:59.999Z';
                    // Show sessions from the last 2 months. Older data stays in
                    // storage (needed for previous-session lookups, all-time
                    // history, etc.) but is hidden from this list.
                    const cutoff = new Date();
                    cutoff.setDate(cutoff.getDate() - 62);
                    const cutoffStr = localDateStr(cutoff);
                    const sorted = [...sessions]
                      .filter(s => s.date >= cutoffStr)
                      .sort((a, b) => sessionTs(b).localeCompare(sessionTs(a)));
                    const elements: React.ReactNode[] = [];

                    // Total working-set volume (kg × reps) for a session.
                    // Only filter by done flag if at least one *working* set is marked done —
                    // otherwise warmup-only done flags would zero out sessions that were
                    // logged with weights but never tap-confirmed.
                    const sessionVolumeKg = (sess: TrainingSession): number => {
                      const hasWorkingDoneFlags = sess.exercises.some(e =>
                        e.sets.some(set => !set.isWarmup && set.done)
                      );
                      let total = 0;
                      for (const ex of sess.exercises) {
                        if (ex.skipped) continue;
                        for (const set of ex.sets) {
                          if (set.isWarmup) continue;
                          if (hasWorkingDoneFlags && !set.done) continue;
                          const w = typeof set.weight === 'number' ? set.weight : parseFloat(set.weight as string) || 0;
                          if (w <= 0) continue;
                          total += w * getEffectiveReps(set, ex.targetReps);
                        }
                      }
                      return total;
                    };

                    // Find the most recent session of the same workout that is older than s.
                    const findPrevSameWorkout = (s: TrainingSession): TrainingSession | null => {
                      const sCmp = sessionTs(s);
                      let best: TrainingSession | null = null;
                      let bestTs = '';
                      for (const x of sessions) {
                        if (x.id === s.id || x.workoutName !== s.workoutName) continue;
                        const ts = sessionTs(x);
                        if (ts >= sCmp) continue;
                        if (!best || ts > bestTs) { best = x; bestTs = ts; }
                      }
                      return best;
                    };

                    // Only show measurement dividers within the range of recorded sessions
                    const oldestSessionDate = sorted.length > 0 ? sorted[sorted.length - 1].date : '';

                    const renderMeasurementDivider = (md: string) => (
                      <div key={`divider-${md}`} className="flex items-center gap-3 py-1">
                        <div className="flex-1 h-px bg-va-red/30" />
                        <span className="text-[10px] text-va-red/50 uppercase tracking-widest shrink-0">
                          Measurement {new Date(md + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                        </span>
                        <div className="flex-1 h-px bg-va-red/30" />
                      </div>
                    );

                    sorted.forEach((s, sIdx) => {

                    const isExpanded = expandedSession === s.id;
                    const prevSessions = isExpanded ? getPreviousSessions(s) : [];
                    const hasDoneFlags = s.exercises.some(e => e.sets.some(set => set.done));
                    const doneExercises = s.exercises.filter(e => !e.skipped && (hasDoneFlags ? e.sets.some(set => set.done) : true));

                    // Compare to previous session of same workout name — lifting only.
                    // Cardio rows stay neutral (no comparison glow / kg colour).
                    const isCardioRow = s.workoutName === 'Cardio';
                    const prevSession = isCardioRow ? null : findPrevSameWorkout(s);
                    const currentMetric = isCardioRow ? 0 : sessionVolumeKg(s);
                    const prevMetric = prevSession ? sessionVolumeKg(prevSession) : null;
                    let direction: 'up' | 'down' | 'flat' | 'none' = 'none';
                    if (!isCardioRow && prevMetric != null && currentMetric > 0 && prevMetric > 0) {
                      const pctDelta = (currentMetric - prevMetric) / prevMetric;
                      if (pctDelta > 0.02) direction = 'up';
                      else if (pctDelta < -0.02) direction = 'down';
                      else direction = 'flat';
                    }
                    // Inline style overrides the .glass-card `background:` shorthand
                    // so the colour wash actually paints on the card. Tuned to match
                    // the body-metric card subtlety (~0.08 wash).
                    const cardStyle: React.CSSProperties =
                      direction === 'up' ? {
                        background: 'linear-gradient(135deg, rgba(34,197,94,0.10) 0%, rgba(34,197,94,0.03) 60%, rgba(255,255,255,0.02) 100%)',
                        borderColor: 'rgba(34,197,94,0.20)',
                      } :
                      direction === 'down' ? {
                        background: 'linear-gradient(135deg, rgba(239,68,68,0.10) 0%, rgba(239,68,68,0.03) 60%, rgba(255,255,255,0.02) 100%)',
                        borderColor: 'rgba(239,68,68,0.20)',
                      } : {};
                    const kgToneClass =
                      direction === 'up' ? 'text-green-400' :
                      direction === 'down' ? 'text-red-400' :
                      'text-purple-400/70';

                    elements.push(
                      <div key={s.id} className="glass-card overflow-hidden" style={cardStyle}>
                        <div
                          className="p-4 flex items-center justify-between cursor-pointer"
                          onClick={() => setExpandedSession(isExpanded ? null : s.id)}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-baseline gap-2 whitespace-nowrap overflow-hidden">
                              <span className={`font-medium text-sm ${s.workoutName === 'Cardio' ? 'text-rose-400' : 'text-white'}`}>{s.workoutName}</span>
                              <span className="text-white/30 text-xs">
                                {new Date(s.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                                {s.savedAt && (
                                  <span className="ml-1">{new Date(s.savedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
                                )}
                              </span>
                              <span className="text-[10px] text-white/20">
                                {doneExercises.length}/{s.exercises.length}
                              </span>
                            {(() => {
                              if (s.workoutName === 'Cardio') {
                                const mins = doneExercises.reduce((t, ex) => t + parseDurationMinutes(ex.targetReps), 0);
                                if (mins > 0) return <span className="text-[10px] text-blue-400/70 ml-1">{mins} min</span>;
                              } else if (editingDuration === s.id) {
                                return (
                                  <span className="ml-2 inline-flex items-center gap-1" onClick={e => e.stopPropagation()}>
                                    <input type="number" className="w-12 bg-white/10 rounded px-1 py-0.5 text-xs text-blue-400 text-center outline-none"
                                      value={durationInput} onChange={e => setDurationInput(e.target.value)} autoFocus
                                      onKeyDown={async e => {
                                        if (e.key === 'Enter') {
                                          const mins = parseInt(durationInput);
                                          if (mins > 0) { await updateSessionDuration(s.id, mins); setSessions(await getTrainingSessions()); }
                                          setEditingDuration(null);
                                        } else if (e.key === 'Escape') { setEditingDuration(null); }
                                      }}
                                      onBlur={async () => {
                                        const mins = parseInt(durationInput);
                                        if (mins > 0) { await updateSessionDuration(s.id, mins); setSessions(await getTrainingSessions()); }
                                        setEditingDuration(null);
                                      }}
                                    />
                                    <span className="text-[10px] text-white/30">min</span>
                                  </span>
                                );
                              } else if (s.durationMinutes != null && s.durationMinutes > 0) {
                                return (
                                  <span className="text-xs text-blue-400/70 ml-2 cursor-pointer hover:text-blue-400 transition-colors"
                                    onClick={e => { e.stopPropagation(); setEditingDuration(s.id); setDurationInput(String(s.durationMinutes)); }}
                                    title="Click to edit duration"
                                  >{s.durationMinutes} min</span>
                                );
                              } else {
                                const sets = doneExercises.reduce((n, ex) => n + ex.sets.length, 0);
                                const exCount = doneExercises.length;
                                if (sets > 0) {
                                  const estimate = Math.round(sets * 3.2 + exCount * 3);
                                  return (
                                    <span
                                      className="text-xs text-blue-400/40 ml-2 cursor-pointer hover:text-blue-400 transition-colors"
                                      onClick={e => { e.stopPropagation(); setEditingDuration(s.id); setDurationInput(String(estimate)); }}
                                      title="Click to edit duration"
                                    >~{estimate} min</span>
                                  );
                                }
                              }
                              return null;
                            })()}
                            <span className="text-[10px] text-orange-400/80 ml-1">
                              {calcSessionCalories(s, latestWeight)} kcal
                            </span>
                            {!isCardioRow && currentMetric > 0 && (
                              <span className={`text-[10px] ml-1 ${kgToneClass}`}>
                                {Math.round(currentMetric).toLocaleString('en-US')} kg
                                {direction !== 'none' && prevMetric != null && (() => {
                                  const delta = Math.round(currentMetric - prevMetric);
                                  const sign = delta > 0 ? '+' : '';
                                  return <span className="ml-0.5 opacity-80">({sign}{delta.toLocaleString('en-US')})</span>;
                                })()}
                              </span>
                            )}
                            </div>
                          </div>
                          <div className="flex gap-2 ml-2 shrink-0">
                            <button
                              onClick={(e) => { e.stopPropagation(); shareSessionToWhatsApp(s, latestWeight); }}
                              className="text-xs text-white/30 hover:text-green-400 px-2 py-1 rounded-lg hover:bg-white/5 transition-all"
                              title="Share to WhatsApp"
                            >
                              Share
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); editSession(s); }}
                              className="text-xs text-white/30 hover:text-white/70 px-2 py-1 rounded-lg hover:bg-white/5 transition-all"
                            >
                              Edit
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); handleDeleteSession(s.id); }}
                              className="text-xs text-white/30 hover:text-red-400 px-2 py-1 rounded-lg hover:bg-white/5 transition-all"
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                        {isExpanded && doneExercises.length > 0 && s.workoutName === 'Cardio' && (
                          <div className="px-4 pb-3 border-t border-white/5">
                            <table className="w-full text-xs mt-2">
                              <thead>
                                <tr className="text-white/30 text-left">
                                  <th className="pb-1 font-normal">Activity</th>
                                  <th className="pb-1 font-normal text-right">Duration</th>
                                </tr>
                              </thead>
                              <tbody>
                                {doneExercises.map((ex, i) => (
                                  <tr key={i} className="text-white/70 border-t border-white/5">
                                    <td className="py-1 pr-2">{ex.name}</td>
                                    <td className="py-1 text-right">{ex.targetReps}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                        {isExpanded && doneExercises.length > 0 && s.workoutName !== 'Cardio' && (
                          <div className="px-4 pb-3 border-t border-white/5">
                            <table className="w-full text-xs mt-2">
                              <thead>
                                <tr className="text-white/30 text-left">
                                  <th className="pb-1 font-normal">Exercise</th>
                                  <th className="pb-1 font-normal text-right">WU</th>
                                  <th className="pb-1 font-normal text-right">Sets</th>
                                  <th className="pb-1 font-normal text-right">Max kg</th>
                                  <th className="pb-1 font-normal text-right">Reps</th>
                                </tr>
                              </thead>
                              <tbody>
                                {doneExercises.map((ex, i) => {
                                  const isDone = (set: TrainingSet) => hasDoneFlags ? set.done : true;
                                  const warmupSets = ex.sets.filter(set => set.isWarmup && isDone(set));
                                  const workingSets = ex.sets.filter(set => !set.isWarmup && isDone(set));
                                  if (workingSets.length === 0 && warmupSets.length === 0) return null;
                                  const maxWeight = workingSets.length > 0 ? Math.max(...workingSets.map(set => typeof set.weight === 'number' ? set.weight : parseFloat(set.weight as string) || 0)) : 0;
                                  const totalReps = workingSets.reduce((sum, set) => sum + getEffectiveReps(set, ex.targetReps), 0);
                                  const setCount = workingSets.length;
                                  const wuCount = warmupSets.length;

                                  // Find previous data for this exercise (search back through history)
                                  const prevData = findPrevExerciseData(ex.name, prevSessions);
                                  const prevSetCount = prevData?.sets ?? (prevSessions.length > 0 ? 0 : undefined);
                                  const prevTotalReps = prevData?.reps ?? (prevSessions.length > 0 ? 0 : undefined);
                                  const prevMaxWeight = prevData?.maxWeight;

                                  return (
                                    <tr key={i} className="text-white/70 border-t border-white/5">
                                      <td className="py-1 pr-2 truncate max-w-[140px]">{ex.name}</td>
                                      <td className="py-1 text-right whitespace-nowrap text-white/30">
                                        {wuCount > 0 ? wuCount : '-'}
                                      </td>
                                      <td className="py-1 text-right whitespace-nowrap">
                                        {setCount}{renderDiff(setCount, prevSetCount)}
                                      </td>
                                      <td className="py-1 text-right whitespace-nowrap">
                                        {formatWeight(maxWeight)}{maxWeight > 0 && renderDiff(maxWeight, prevMaxWeight)}
                                      </td>
                                      <td className="py-1 text-right whitespace-nowrap">
                                        {totalReps}{renderDiff(totalReps, prevTotalReps)}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );

                    // Show measurement dividers between sessions (only within session date range)
                    const nextSessionDate = sIdx < sorted.length - 1 ? sorted[sIdx + 1].date : '';
                    if (nextSessionDate !== s.date) {
                      const between = measurementDates
                        .filter(md => md <= s.date && md > nextSessionDate && md >= oldestSessionDate)
                        .sort((a, b) => b.localeCompare(a));
                      for (const md of between) elements.push(renderMeasurementDivider(md));
                    }
                    });
                    return elements;
                  })()}
                </div>

              </div>
            )}
          </div>
        </main>
      </div>
    );
  }

  // Active workout view
  const isCardio = activeWorkout === 'Cardio';
  const completedSets = exercises.reduce((acc, ex) => acc + ex.sets.filter(s => s.done).length, 0);
  const totalSets = exercises.reduce((acc, ex) => acc + ex.sets.length, 0);

  const updateCardioName = (name: string) => {
    setExercises(prev => {
      const updated = [...prev];
      updated[0] = { ...updated[0], name };
      return updated;
    });
    triggerAutoSave();
  };

  const updateCardioDuration = (mins: number) => {
    setExercises(prev => {
      const updated = [...prev];
      updated[0] = { ...updated[0], targetReps: `${mins} min` };
      return updated;
    });
    triggerAutoSave();
  };

  const updateCardioCalories = (cals: number | undefined) => {
    setExercises(prev => {
      const updated = [...prev];
      updated[0] = { ...updated[0], calories: cals };
      return updated;
    });
    triggerAutoSave();
  };

  const getCardioDuration = (): number => {
    if (!exercises[0]) return 30;
    return parseInt(exercises[0].targetReps) || 30;
  };

  if (isCardio) {
    const duration = getCardioDuration();
    return (
      <div className="min-h-screen">
        <Navigation />
        <main className="main-content p-4 md:p-6 pt-32 md:pt-6 pwa-main">
          <div className="max-w-3xl mx-auto">
            <div className="flex items-center justify-between mb-6">
              <h1 className="text-2xl font-bold text-white">Cardio</h1>
              <div className="flex gap-2">
                {saveStatus === 'saving' && <span className="text-xs text-white/30 self-center">Saving...</span>}
                {saveStatus === 'saved' && <span className="text-xs text-green-400/60 self-center">Saved ✓</span>}
                <button onClick={saveWorkout} className="btn-secondary text-sm px-3 py-2">Save</button>
                <button onClick={finishWorkout} className="btn-primary text-sm px-4 py-2">Finish</button>
              </div>
            </div>

            <div className="glass-card p-6 space-y-6">
              {/* Activity name */}
              <div>
                <label className="text-[10px] text-white/25 uppercase tracking-widest mb-2 block">Activity</label>
                <input
                  type="text"
                  value={exercises[0]?.name === 'Cardio' ? '' : exercises[0]?.name || ''}
                  onChange={e => updateCardioName(e.target.value || 'Cardio')}
                  placeholder="e.g. Running, Rowing, Cycling..."
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white text-lg placeholder:text-white/20 focus:outline-none focus:border-va-red/50"
                />
              </div>

              {/* Duration */}
              <div>
                <label className="text-[10px] text-white/25 uppercase tracking-widest mb-2 block">Duration</label>
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => updateCardioDuration(Math.max(5, duration - 5))}
                    className="w-12 h-12 rounded-xl bg-white/5 border border-white/10 text-white text-xl font-bold hover:bg-white/10 transition-all"
                  >−</button>
                  <span className="text-3xl font-bold text-white min-w-[100px] text-center">{duration} min</span>
                  <button
                    onClick={() => updateCardioDuration(duration + 5)}
                    className="w-12 h-12 rounded-xl bg-white/5 border border-white/10 text-white text-xl font-bold hover:bg-white/10 transition-all"
                  >+</button>
                </div>
              </div>

              {/* Target heart rate */}
              <div>
                <label className="text-[10px] text-white/25 uppercase tracking-widest mb-2 block">Target Heart Rate</label>
                <p className="text-xl text-white font-semibold">120–130 <span className="text-sm text-white/40 font-normal">bpm</span></p>
              </div>

              {/* Calories from machine */}
              <div>
                <label className="text-[10px] text-white/25 uppercase tracking-widest mb-2 block">Calories (from machine)</label>
                <input
                  type="number"
                  inputMode="numeric"
                  value={exercises[0]?.calories || ''}
                  onChange={e => updateCardioCalories(e.target.value ? parseInt(e.target.value) : undefined)}
                  placeholder="Optional — enter machine reading"
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white text-lg placeholder:text-white/20 focus:outline-none focus:border-va-red/50"
                />
              </div>

              {/* Done toggle */}
              <button
                onClick={() => toggleSetDone(0, 0)}
                className={`w-full py-4 rounded-xl font-bold text-lg transition-all ${
                  exercises[0]?.sets[0]?.done
                    ? 'bg-green-700 text-white'
                    : 'bg-white/5 border border-white/10 text-white/60 hover:bg-white/10'
                }`}
              >
                {exercises[0]?.sets[0]?.done ? '✓ Done' : 'Mark as Done'}
              </button>
            </div>

            <button
              onClick={finishWorkout}
              className="w-full mt-6 mb-4 py-4 rounded-2xl font-bold text-lg transition-all btn-primary"
            >
              Finish Workout
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      <Navigation />
      <main className="main-content p-4 md:p-6 pt-32 md:pt-6 pwa-main">
        <div className="max-w-3xl mx-auto">
          {/* Workout header */}
          <div className="flex items-center justify-between mb-4">
            <h1 className="text-2xl font-bold text-white">{activeWorkout}</h1>
            <div className="flex gap-2">
              {saveStatus === 'saving' && <span className="text-xs text-white/30 self-center">Saving...</span>}
              {saveStatus === 'saved' && <span className="text-xs text-green-400/60 self-center">Saved ✓</span>}
              <button onClick={saveWorkout} className="btn-secondary text-sm px-3 py-2">Save</button>
              <button onClick={finishWorkout} className="btn-primary text-sm px-3 py-2">Finish</button>
            </div>
          </div>

          {/* Progress bar */}
          <div className="glass rounded-full h-2 mb-6 overflow-hidden">
            <div
              className="h-full bg-va-red transition-all duration-300 rounded-full"
              style={{ width: `${totalSets > 0 ? (completedSets / totalSets) * 100 : 0}%` }}
            />
          </div>
          <div className="flex items-center justify-between mb-4 -mt-4">
            <p className="text-xs text-white/30">{completedSets}/{totalSets} sets completed</p>
            <div className="flex items-center gap-2">
              {sessionId && activeWorkout && (
                <ElapsedTimer sessionId={sessionId} />
              )}
            </div>
          </div>

          {/* Actual energy rating — user tracks how they feel during/after workout */}
          {(() => {
            const current = sessions.find(s => s.id === sessionId);
            const actualEnergy = current?.actualEnergy;
            const setEnergy = async (n: 1 | 2 | 3) => {
              const newValue = actualEnergy === n ? undefined : n;
              const updatedSession: TrainingSession = {
                ...(current || { id: sessionId, date: sessionDate, workoutName: activeWorkout!, exercises }),
                actualEnergy: newValue,
                exercises: exercisesRef.current,
              };
              await saveTrainingSession(updatedSession);
              await refreshSessions();
            };
            return (
              <div className="glass-card p-2.5 mb-4">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-white/40 font-mono uppercase tracking-wider w-16">How I feel</span>
                  <div className="flex gap-1 flex-1">
                    {([
                      { n: 1, label: 'Low', color: '#ef4444' },
                      { n: 2, label: 'Medium', color: '#f59e0b' },
                      { n: 3, label: 'High', color: '#22c55e' },
                    ] as const).map(({ n, label: lbl, color: col }) => {
                      const active = actualEnergy === n;
                      return (
                        <button key={n} onClick={() => setEnergy(n)}
                          className={`flex-1 py-1 text-[10px] font-mono rounded transition-all ${
                            active ? '' : 'bg-white/[0.04] text-white/40 hover:bg-white/[0.08]'
                          }`}
                          style={active ? { background: `${col}30`, color: col, border: `1px solid ${col}40` } : {}}>
                          {lbl}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Exercises */}
          <div className="space-y-3">
            {exercises.map((ex, exIdx) => {
              const isExpanded = expandedExercise === exIdx;
              const warmupSets = ex.sets.filter(s => s.isWarmup);
              const workingSets = ex.sets.filter(s => !s.isWarmup);
              const doneWorkingSets = workingSets.filter(s => s.done).length;

              const completionPct = workingSets.length > 0 ? doneWorkingSets / workingSets.length : 0;
              const statusTint = ex.skipped ? '' : completionPct >= 1 ? 'from-green-500/8 to-transparent' : completionPct > 0 ? 'from-amber-500/6 to-transparent' : '';
              const cardGlow = ex.skipped ? {} : completionPct >= 1 ? { boxShadow: '0 0 10px rgba(34,197,94,0.2), inset 0 0 1px rgba(34,197,94,0.3)' } : completionPct > 0 ? { boxShadow: '0 0 8px rgba(245,158,11,0.15), inset 0 0 1px rgba(245,158,11,0.2)' } : {};

              return (
                <div
                  key={exIdx}
                  className={`glass-card overflow-hidden transition-all card-animate bg-gradient-to-r ${statusTint} ${ex.skipped ? 'opacity-40' : ''}`}
                  style={{ ...cardGlow, animationDelay: `${Math.min(exIdx, 4) * 20}ms` }}
                >
                  {/* Exercise header - tap to expand */}
                  <div
                    onClick={() => setExpandedExercise(isExpanded ? null : exIdx)}
                    role="button"
                    tabIndex={0}
                    className="w-full p-4 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2.5">
                        <span className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${
                          completionPct >= 1 ? 'bg-green-500/20 text-green-400 shadow-[0_0_8px_rgba(34,197,94,0.3)]' :
                          completionPct > 0 ? 'bg-amber-500/20 text-amber-400' :
                          'bg-va-red/20 text-va-red'
                        }`}>{exIdx + 1}</span>
                        <h3 className={`text-white font-semibold truncate ${ex.skipped ? 'line-through' : ''}`}>
                          {ex.name}
                        </h3>
                        <button
                          onClick={(e) => { e.stopPropagation(); toggleBumpNextTime(exIdx); }}
                          title={ex.bumpNextTime ? 'Clear: bump weight next session' : 'Mark: bump weight next session'}
                          className={`shrink-0 inline-flex items-center justify-center w-6 h-6 rounded-md text-[11px] transition-all ${
                            ex.bumpNextTime
                              ? 'bg-green-400/20 border border-green-400/40 text-green-300 shadow-[0_0_8px_rgba(34,197,94,0.25)]'
                              : 'border border-white/15 text-white/30 hover:text-green-300 hover:border-green-400/40'
                          }`}
                        >&#9650;</button>
                      </div>
                      <p className="text-xs text-white/30 mt-0.5">
                        {workingSets.length} sets &times; {ex.targetReps} reps
                        {warmupSets.length > 0 && ` + ${warmupSets.length} WU`}
                        {ex.notes && ` · ${ex.notes}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 ml-2">
                      {/* Reorder + delete actions */}
                      <button
                        onClick={(e) => { e.stopPropagation(); moveExercise(exIdx, -1); }}
                        disabled={exIdx === 0}
                        className="w-7 h-7 flex items-center justify-center text-white/30 hover:text-white/70 hover:bg-white/5 rounded transition-all disabled:opacity-20 disabled:cursor-not-allowed text-sm"
                        title="Move up"
                      >&#9650;</button>
                      <button
                        onClick={(e) => { e.stopPropagation(); moveExercise(exIdx, 1); }}
                        disabled={exIdx === exercises.length - 1}
                        className="w-7 h-7 flex items-center justify-center text-white/30 hover:text-white/70 hover:bg-white/5 rounded transition-all disabled:opacity-20 disabled:cursor-not-allowed text-sm"
                        title="Move down"
                      >&#9660;</button>
                      <button
                        onClick={(e) => { e.stopPropagation(); handleDeleteTap(exIdx); }}
                        className={`flex items-center justify-center rounded transition-all text-sm h-7 ${
                          pendingDeleteIdx === exIdx
                            ? 'px-2 bg-red-500/20 border border-red-400/40 text-red-300 font-semibold'
                            : 'w-7 text-white/30 hover:text-red-400 hover:bg-white/5'
                        }`}
                        title={pendingDeleteIdx === exIdx ? 'Tap again to confirm' : 'Delete exercise'}
                      >{pendingDeleteIdx === exIdx ? 'Delete?' : '×'}</button>
                      <span className="text-xs text-white/30 ml-1">{doneWorkingSets}/{workingSets.length}{warmupSets.length > 0 ? ` +${warmupSets.length}WU` : ''}</span>
                      <span className={`text-white/20 transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`}>&#9654;</span>
                    </div>
                  </div>

                  {/* Expanded: sets detail */}
                  {isExpanded && (
                    <div className="px-4 pb-4">
                      {/* Skip button */}
                      <div className="flex justify-end mb-3">
                        <button
                          onClick={() => toggleSkipExercise(exIdx)}
                          className="text-xs text-white/30 hover:text-white/60 px-2 py-1"
                        >
                          {ex.skipped ? 'Unskip' : 'Skip exercise'}
                        </button>
                      </div>

                      {!ex.skipped && (
                        <>
                          {/* Warmup sets */}
                          {warmupSets.length > 0 && (
                            <div className="mb-3">
                              <p className="text-[10px] text-white/25 uppercase tracking-widest mb-2">Warm-up</p>
                              {ex.sets.map((set, setIdx) => {
                                if (!set.isWarmup) return null;
                                return (
                                  <SetRow
                                    key={setIdx}
                                    set={set}
                                    setIdx={setIdx}
                                    exIdx={exIdx}
                                    isWarmup
                                    targetReps={ex.targetReps}
                                    onWeightChange={updateSetWeight}
                                    onRepsChange={updateSetReps}
                                    onToggleDone={toggleSetDone}
                                    formatWeight={formatWeight}
                                  />
                                );
                              })}
                            </div>
                          )}

                          {/* Working sets */}
                          <div className="mb-3">
                            <p className="text-[10px] text-white/25 uppercase tracking-widest mb-2">Working sets</p>
                            {ex.sets.map((set, setIdx) => {
                              if (set.isWarmup) return null;
                              return (
                                <SetRow
                                  key={setIdx}
                                  set={set}
                                  setIdx={setIdx}
                                  exIdx={exIdx}
                                  isWarmup={false}
                                  targetReps={ex.targetReps}
                                  onWeightChange={updateSetWeight}
                                  onRepsChange={updateSetReps}
                                  onToggleDone={toggleSetDone}
                                  formatWeight={formatWeight}
                                />
                              );
                            })}
                          </div>

                          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
                            <button
                              onClick={(e) => { e.stopPropagation(); addSet(exIdx); }}
                              className="text-xs text-va-red hover:text-va-red-light py-2"
                            >
                              + Add Set
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); removeSet(exIdx, ex.sets.length - 1); }}
                              className="text-xs text-white/30 hover:text-red-400 py-2"
                              disabled={workingSets.length <= 1}
                              style={{ opacity: workingSets.length <= 1 ? 0.3 : 1 }}
                            >
                              − Remove Set
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); addWarmup(exIdx); }}
                              className="text-xs text-amber-400/80 hover:text-amber-300 py-2"
                            >
                              + Add WU
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); removeLastWarmup(exIdx); }}
                              className="text-xs text-white/30 hover:text-red-400 py-2"
                              disabled={warmupSets.length === 0}
                              style={{ opacity: warmupSets.length === 0 ? 0.3 : 1 }}
                            >
                              − Remove WU
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Add exercise */}
          <div className="mt-4">
            {!addingExercise ? (
              <button
                onClick={() => { setAddingExercise(true); setAddExerciseInput(''); }}
                className="w-full py-3 rounded-xl border border-dashed border-white/15 text-white/40 hover:text-white/70 hover:border-white/30 hover:bg-white/[0.03] transition-all text-sm"
              >
                + Add Exercise
              </button>
            ) : (
              <div className="glass-card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] text-white/40 uppercase tracking-widest">New exercise</label>
                  <button
                    onClick={() => { setAddingExercise(false); setAddExerciseInput(''); }}
                    className="text-xs text-white/30 hover:text-white/60"
                  >Cancel</button>
                </div>
                <input
                  type="text"
                  value={addExerciseInput}
                  onChange={e => setAddExerciseInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addExercise(addExerciseInput); }}
                  placeholder="Exercise name (e.g. Cable Curl)"
                  autoFocus
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2 text-white placeholder:text-white/20 focus:outline-none focus:border-va-red/50"
                />
                {filteredHistory.length > 0 && (
                  <div className="space-y-1 max-h-48 overflow-y-auto">
                    <p className="text-[9px] text-white/25 uppercase tracking-widest">From history</p>
                    {filteredHistory.map(name => (
                      <button
                        key={name}
                        onClick={() => addExercise(name)}
                        className="w-full text-left text-sm text-white/70 hover:text-white hover:bg-white/5 px-2 py-1.5 rounded transition-all"
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  onClick={() => addExercise(addExerciseInput)}
                  disabled={!addExerciseInput.trim()}
                  className="w-full py-2 rounded-lg btn-primary text-sm disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  Add &quot;{addExerciseInput.trim() || '...'}&quot; (3 sets &times; 8-10)
                </button>
              </div>
            )}
          </div>

          {/* Bottom finish button */}
          <button
            onClick={finishWorkout}
            className="w-full mt-6 mb-4 py-4 rounded-2xl font-bold text-lg transition-all btn-primary"
          >
            Finish Workout
          </button>

        </div>
      </main>
    </div>
  );
}

// Individual set row component
function SetRow({
  set, setIdx, exIdx, isWarmup, targetReps,
  onWeightChange, onRepsChange, onToggleDone, formatWeight,
}: {
  set: TrainingSet;
  setIdx: number;
  exIdx: number;
  isWarmup: boolean;
  targetReps: string;
  onWeightChange: (exIdx: number, setIdx: number, weight: string) => void;
  onRepsChange: (exIdx: number, setIdx: number, reps: string) => void;
  onToggleDone: (exIdx: number, setIdx: number) => void;
  formatWeight: (w: number | string) => string;
}) {
  const weightNum = typeof set.weight === 'number' ? set.weight : parseFloat(set.weight as string) || 0;
  const step = 1;

  return (
    <div className={`flex items-center gap-1.5 mb-2 transition-all duration-300 ${set.done ? 'opacity-40' : ''}`}>
      {/* Label */}
      <span className={`text-[10px] w-7 shrink-0 font-semibold uppercase tracking-wider ${isWarmup ? 'text-yellow-500/60' : 'text-white/25'}`}>
        {isWarmup ? 'WU' : 'SET'}
      </span>

      {/* Weight: - input + */}
      <button
        type="button"
        onClick={() => onWeightChange(exIdx, setIdx, String(Math.max(0, Math.round((weightNum - step) * 10) / 10)))}
        className="shrink-0 w-8 h-8 rounded-lg text-sm font-bold border border-red-500/20 bg-red-500/8 text-red-400 active:bg-red-500/30 transition-all"
      >−</button>
      <div className="flex-1">
        <input
          type="text"
          inputMode="decimal"
          // Show raw value in input — never show "BW" as text the user has to delete
          value={set.weight === 0 || set.weight === '0' || set.weight === '' ? '' : `${set.weight}`}
          onChange={(e) => onWeightChange(exIdx, setIdx, e.target.value)}
          className={`glass-input w-full px-2 py-2 text-sm text-center font-semibold data-value focus:shadow-[0_0_12px_rgba(185,10,10,0.2)] ${set.prevDone && !set.done ? 'border-green-500/20 bg-green-500/8' : ''}`}
          placeholder="BW"
        />
      </div>
      <button
        type="button"
        onClick={() => onWeightChange(exIdx, setIdx, String(Math.round((weightNum + step) * 10) / 10))}
        className="shrink-0 w-8 h-8 rounded-lg text-sm font-bold border border-green-500/20 bg-green-500/8 text-green-400 active:bg-green-500/30 transition-all"
      >+</button>

      {/* Reps input — `inputMode="text"` so iOS shows the full keyboard
          (numeric mode hid the "-" the user needs for range inputs like 8-10). */}
      <div className="w-14">
        <input
          type="text"
          inputMode="text"
          value={set.reps ?? ''}
          onChange={(e) => onRepsChange(exIdx, setIdx, e.target.value)}
          className="glass-input w-full px-1 py-2 text-sm text-center data-value focus:shadow-[0_0_12px_rgba(185,10,10,0.2)]"
          placeholder={targetReps}
        />
      </div>

      {/* Done checkbox — animated circle fill */}
      <button
        onClick={() => onToggleDone(exIdx, setIdx)}
        className={`w-8 h-8 rounded-full border-2 flex items-center justify-center shrink-0 transition-all duration-300 ${
          set.done
            ? 'bg-green-500 border-green-500 text-white shadow-[0_0_12px_rgba(34,197,94,0.5),0_0_25px_rgba(34,197,94,0.2)] scale-95'
            : 'border-white/15 text-transparent hover:border-white/30 hover:scale-105'
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <path d="M3 7l3 3 5-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  );
}
