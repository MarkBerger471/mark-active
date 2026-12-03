'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  isSessionValid,
  setSession,
  seedInitialData,
  saveSetting,
} from '@/utils/storage';

interface AuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (name: string, password: string) => Promise<'ok' | 'wrong' | 'offline'>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (isSessionValid()) {
      setIsAuthenticated(true);
      seedInitialData().catch(() => {});
      // Load custom foods from Firestore (was never called before)
      import('@/utils/eaa').then(({ loadCustomFoodsFromFirestore }) => loadCustomFoodsFromFirestore()).catch(() => {});
    }
    setIsLoading(false);
  }, []);

  // The password is checked by the server (it is not in this bundle). What was
  // typed is kept locally and sent as the key for the AI routes.
  const login = useCallback(async (name: string, password: string): Promise<'ok' | 'wrong' | 'offline'> => {
    if (!name || !password) return 'wrong';
    let res: Response;
    try {
      res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    } catch {
      return 'offline';
    }
    if (res.status === 401) return 'wrong';
    if (!res.ok) return 'offline';
    try { localStorage.setItem('bb_key', password); } catch {}
    saveSetting('userName', name);
    setSession(true);
    setIsAuthenticated(true);
    seedInitialData();
    return 'ok';
  }, []);

  const logout = useCallback(() => {
    try { localStorage.removeItem('bb_key'); } catch {}
    setSession(false);
    setIsAuthenticated(false);
  }, []);

  return (
    <AuthContext.Provider value={{ isAuthenticated, isLoading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
}
