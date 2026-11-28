import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { HubDownError, UnauthorizedError, createApi } from './api';
import { initialState, reduce, type Connection } from './store';
import { forgetToken } from './token';
import type { ConversationSettingsPatch } from './types';
import { connectHub } from './ws';

export interface OperationStatus {
  loading: boolean;
  error: string | null;
  /** Desired paused/stopped state, retained when the server event beats the HTTP response. */
  target?: boolean;
}

export function useChat(token: string) {
  const [state, dispatch] = useReducer(reduce, initialState);
  const api = useMemo(() => createApi(token), [token]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  // Update synchronously: multiple request/socket callbacks may finish before React renders.
  const connectionRef = useRef<Connection>('connecting');
  const [operations, setOperations] = useState<Record<string, OperationStatus>>({});
  const requestIds = useRef<Record<string, number>>({});
  const conversationEvents = useRef<Record<string, number>>({});

  const setConnection = useCallback((connection: Connection) => {
    if (connectionRef.current === 'unauthorized') return;
    connectionRef.current = connection;
    dispatch({ type: 'connection', connection });
  }, []);

  const unauthorized = useCallback(() => {
    forgetToken();
    setConnection('unauthorized');
  }, [setConnection]);

  /** An API call just succeeded, so the hub is reachable (but an expired token stays expired). */
  const reachable = useCallback(() => {
    if (connectionRef.current === 'hub_down') setConnection('open');
  }, [setConnection]);

  const handled = useCallback((e: unknown) => {
    if (e instanceof UnauthorizedError) unauthorized();
    else if (e instanceof HubDownError) setConnection('hub_down');
  }, [setConnection, unauthorized]);

  /** Only the newest attempt for an operation may replace its result or failure. */
  const runOperation = useCallback(async <T,>(key: string, request: () => Promise<T>, apply?: (result: T) => void, target?: boolean) => {
    if (connectionRef.current === 'unauthorized') return false;
    const requestId = (requestIds.current[key] ?? 0) + 1;
    requestIds.current[key] = requestId;
    setOperations((current) => ({ ...current, [key]: { loading: true, error: null, target } }));
    const isCurrent = () => requestIds.current[key] === requestId && connectionRef.current !== 'unauthorized';
    try {
      const result = await request();
      if (!isCurrent()) return false;
      reachable();
      apply?.(result);
      setOperations((current) => ({ ...current, [key]: { loading: false, error: null, target } }));
      return true;
    } catch (e) {
      // Authentication failure is terminal even when this operation has been superseded.
      if (e instanceof UnauthorizedError) unauthorized();
      if (isCurrent()) {
        handled(e);
        setOperations((current) => ({
          ...current,
          [key]: { loading: false, error: e instanceof Error ? e.message : '请求失败，请重试', target },
        }));
      }
      return false;
    }
  }, [handled, reachable, unauthorized]);

  const loadLatest = useCallback(async (id: string) => {
    await runOperation(`messages:${id}`, () => api.messages(id), (messages) => {
      dispatch({ type: 'messages', conversationId: id, messages, older: false });
    });
  }, [api, runOperation]);

  // State and message loading have separate feedback, so either can be retried on its own.
  const resync = useCallback(async () => {
    const before = { ...conversationEvents.current };
    const loaded = await runOperation('sync', api.state, (fresh) => {
      const updatedDelegates = new Set(Object.keys(conversationEvents.current).filter(
        (id) => conversationEvents.current[id] !== before[id],
      ));
      dispatch({ type: 'state', state: fresh, updatedDelegates });
    });
    const id = activeRef.current;
    if (loaded && id) await loadLatest(id);
  }, [api, loadLatest, runOperation]);

  useEffect(() => {
    const conn = connectHub({
      token,
      onEvent: (event) => {
        if (connectionRef.current === 'unauthorized') return;
        if (event.type === 'conversation') {
          const id = event.conversation.id;
          conversationEvents.current[id] = (conversationEvents.current[id] ?? 0) + 1;
        }
        dispatch({ type: 'event', event });
      },
      onStatus: (s) => {
        const cur = connectionRef.current;
        // A retry attempt must not hide the hub-down banner between failures.
        if (s === 'connecting' && (cur === 'closed' || cur === 'hub_down')) return;
        setConnection(s);
      },
      onReady: () => void resync(),
      onUnauthorized: unauthorized,
    });
    return () => conn.close();
  }, [token, resync, setConnection, unauthorized]);

  const select = useCallback((id: string) => {
    activeRef.current = id;
    setActiveId(id);
    void loadLatest(id);
  }, [loadLatest]);

  const loadOlder = useCallback(async () => {
    const id = activeRef.current;
    const first = id ? stateRef.current.messages[id]?.[0] : undefined;
    if (!id || !first) return;
    try {
      const older = await api.messages(id, first.seq);
      reachable();
      if (connectionRef.current !== 'unauthorized') {
        dispatch({ type: 'messages', conversationId: id, messages: older, older: true });
      }
    } catch (e) {
      handled(e);
      // The message list must see network errors too, so its retry control is displayed.
      throw e;
    }
  }, [api, handled, reachable]);

  /** The draft owns the captured destination and displays send failures. */
  const send = useCallback(async (id: string, body: string) => {
    try {
      await api.send(id, body);
      reachable();
    } catch (e) {
      handled(e);
      throw e;
    }
  }, [api, handled, reachable]);

  const updateSettings = useCallback(async (id: string, patch: ConversationSettingsPatch) => {
    const revision = conversationEvents.current[id] ?? 0;
    try {
      const conversation = await api.updateSettings(id, patch);
      reachable();
      if (connectionRef.current !== 'unauthorized' && (conversationEvents.current[id] ?? 0) === revision) {
        dispatch({ type: 'event', event: { type: 'conversation', conversation } });
      }
    } catch (e) {
      handled(e);
      throw e;
    }
  }, [api, handled, reachable]);

  const loadInvocations = useCallback(async (id: string, signal?: AbortSignal) => {
    try {
      const history = await api.invocations(id, signal);
      signal?.throwIfAborted();
      reachable();
      return history;
    } catch (e) {
      // Closing history aborts a read; authentication failures remain terminal.
      if (e instanceof UnauthorizedError || !signal?.aborted) handled(e);
      throw e;
    }
  }, [api, handled, reachable]);

  const retryInvocation = useCallback(async (id: string) => {
    try {
      const result = await api.retryInvocation(id);
      reachable();
      return result;
    } catch (e) {
      handled(e);
      throw e;
    }
  }, [api, handled, reachable]);

  const createGroup = useCallback(async (title: string, memberIds: string[]) => {
    try {
      const conversation = await api.createGroup(title, memberIds);
      reachable();
      if (connectionRef.current !== 'unauthorized') {
        dispatch({ type: 'event', event: { type: 'conversation', conversation } });
        select(conversation.id);
      }
    } catch (e) {
      handled(e);
      throw e;
    }
  }, [api, select, handled, reachable]);

  const setPaused = useCallback(async (id: string, paused: boolean) => {
    const revision = conversationEvents.current[id] ?? 0;
    await runOperation(`pause:${id}`, () => api.setPaused(id, paused), (conversation) => {
      // A later socket event already has the newest full settings snapshot.
      if ((conversationEvents.current[id] ?? 0) === revision) {
        dispatch({ type: 'event', event: { type: 'conversation', conversation } });
      }
    }, paused);
  }, [api, runOperation]);

  const togglePause = useCallback(async () => {
    const conv = stateRef.current.conversations.find((c) => c.id === activeRef.current);
    if (conv) await setPaused(conv.id, !conv.settings.paused);
  }, [setPaused]);

  const setStopped = useCallback(async (stop: boolean) => {
    await runOperation('stopped', stop ? api.stop : api.resume, (r) => {
      dispatch({ type: 'event', event: { type: 'stopped', stopped: r.stopped } });
    }, stop);
  }, [api, runOperation]);

  const cancelDelegation = useCallback(async (id: string) => {
    await runOperation(`cancelDelegation:${id}`, () => api.cancelDelegation(id));
  }, [api, runOperation]);

  const refreshAvailability = useCallback(async () => {
    await runOperation('availability', api.refreshAvailability, (all) => {
      for (const [adapter, availability] of Object.entries(all)) {
        dispatch({ type: 'event', event: { type: 'availability', adapter, availability } });
      }
    });
  }, [api, runOperation]);

  return {
    state,
    activeId,
    select,
    loadOlder,
    loadLatest,
    resync,
    send,
    updateSettings,
    loadInvocations,
    retryInvocation,
    createGroup,
    togglePause,
    cancelDelegation,
    stop: () => setStopped(true),
    resume: () => setStopped(false),
    retryStop: () => operations.stopped?.target === undefined ? Promise.resolve() : setStopped(operations.stopped.target),
    retryPause: () => {
      const id = activeRef.current;
      const target = id ? operations[`pause:${id}`]?.target : undefined;
      return id && target !== undefined ? setPaused(id, target) : Promise.resolve();
    },
    refreshAvailability,
    syncStatus: operations.sync,
    stopStatus: operations.stopped,
    availabilityStatus: operations.availability,
    messageStatus: activeId ? operations[`messages:${activeId}`] : undefined,
    pauseStatus: activeId ? operations[`pause:${activeId}`] : undefined,
    cancelDelegationStatus: activeId ? operations[`cancelDelegation:${activeId}`] : undefined,
  };
}
