import { useCallback, useRef, useState } from 'react';

export interface Draft {
  text: string;
  sending: boolean;
  error: string | null;
}

interface Entry {
  draft: Draft;
  revision: number;
}

const EMPTY_DRAFT: Draft = { text: '', sending: false, error: null };
const EMPTY_ENTRY: Entry = { draft: EMPTY_DRAFT, revision: 0 };

/** Drafts live for this hook's lifetime, including while another conversation is selected. */
export function useDrafts(sendMessage: (id: string, body: string) => Promise<void>) {
  const [entries, setEntries] = useState(() => new Map<string, Entry>());
  // Event handlers need the latest edits and send guard before React's next render.
  const current = useRef(entries);

  const replace = useCallback((id: string, entry: Entry) => {
    const next = new Map(current.current);
    next.set(id, entry);
    current.current = next;
    setEntries(next);
  }, []);

  const get = useCallback((id: string): Draft => entries.get(id)?.draft ?? EMPTY_DRAFT, [entries]);

  const change = useCallback((id: string, text: string) => {
    const entry = current.current.get(id) ?? EMPTY_ENTRY;
    replace(id, { draft: { ...entry.draft, text }, revision: entry.revision + 1 });
  }, [replace]);

  const send = useCallback(async (id: string): Promise<void> => {
    const entry = current.current.get(id) ?? EMPTY_ENTRY;
    const body = entry.draft.text.trim();
    if (!body || entry.draft.sending) return;

    const revision = entry.revision;
    replace(id, { ...entry, draft: { ...entry.draft, sending: true, error: null } });
    try {
      await sendMessage(id, body);
      const latest = current.current.get(id)!;
      replace(id, {
        ...latest,
        draft: {
          text: latest.revision === revision ? '' : latest.draft.text,
          sending: false,
          error: null,
        },
      });
    } catch (error) {
      const latest = current.current.get(id)!;
      replace(id, {
        ...latest,
        draft: { ...latest.draft, sending: false, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }, [replace, sendMessage]);

  return { get, change, send };
}
