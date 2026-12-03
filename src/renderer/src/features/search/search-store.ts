// What the search dialog remembers between openings, and the indexing progress.
import { create } from 'zustand';
import { api } from '@/store/api';
import * as A from '@/store/actions';
import type { SearchScope, SearchStatus } from '@/store/types';

/** Where to search: everywhere, the current project's folder or the open conversation. */
export type SearchWithin = 'all' | 'project' | 'conversation';

export interface SearchState {
  q: string;
  within: SearchWithin;
  scope: SearchScope;
  provider: string;                 // 'all' or a provider id
  origin: 'all' | 'app' | 'cli';
  sort: 'relevance' | 'recent';
  status: SearchStatus | null;
}

export const useSearch = create<SearchState>(() => ({ q: '', within: 'all', scope: 'all', provider: 'all', origin: 'all', sort: 'relevance', status: null }));

let listening = false;
/** Brings the index up to date, with the transcripts open right now included. */
export async function syncIndex() {
  if (!listening) { listening = true; api.onSearchStatus((status) => useSearch.setState({ status })); }
  await A.flushSnapshots();
  useSearch.setState({ status: await api.searchSync() });
}

export function openSearch(within: SearchWithin = 'all') {
  useSearch.setState({ within });
  A.setSearchOpen(true);
}

/** Opens the search with this text (from the command palette). */
export function searchFor(q: string) {
  useSearch.setState({ q });
  openSearch();
}
