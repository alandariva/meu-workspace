// What "Configurações" has: its sections and a search index of every setting, shortcuts included,
// so the search box finds a row by its title, its options or a chord ("ctrl+k").
import { HardDrive, Keyboard, MessageSquare, Network, Palette, type LucideIcon } from 'lucide-react';
import type { SettingsSection } from '@/store/app-store';
import { CATEGORIES, COMMANDS, SCOPE_LABELS, chordLabel, type Bindings } from '@/lib/keybindings';
import { MESSAGE_STYLES } from '@/lib/message-style';
import { TRANSCRIPT_MODES } from '@/lib/activity';
import { THEME_OPTIONS } from '@/theme/preference';
import { fold } from '@/features/project/shared';

export const SECTIONS: readonly { id: SettingsSection; label: string; icon: LucideIcon; description: string }[] = [
  { id: 'appearance', label: 'Aparência', icon: Palette, description: 'Cores do app e organização da barra lateral.' },
  { id: 'conversation', label: 'Conversa', icon: MessageSquare, description: 'Como as mensagens e as atividades do agente aparecem no chat.' },
  { id: 'agents', label: 'Agentes', icon: Network, description: 'Delegação de tarefas de um agente a outros (Claude, Codex, Gemini).' },
  { id: 'shortcuts', label: 'Atalhos de teclado', icon: Keyboard, description: 'Clique num atalho para trocar a combinação. As mudanças valem na hora.' },
  { id: 'storage', label: 'Armazenamento', icon: HardDrive, description: 'Veja o espaço ocupado pelo histórico e escolha o que limpar.' },
];

export interface IndexEntry { id: string; section: SettingsSection; text: string }

const STATIC_ENTRIES: { id: string; section: SettingsSection; words: string[] }[] = [
  { id: 'storage-usage', section: 'storage', words: ['armazenamento', 'espaço em disco', 'tamanho', 'sessões', 'anexos', 'transcrições'] },
  { id: 'storage-cleanup', section: 'storage', words: ['armazenamento', 'limpar', 'apagar', 'logs', 'saídas de ferramentas', 'índice de busca', 'cache'] },
  { id: 'storage-retention', section: 'storage', words: ['armazenamento', 'retenção', 'logs', 'limpeza automática'] },
  { id: 'theme', section: 'appearance', words: ['Tema', 'aparência', 'cores', 'modo claro', 'modo escuro', 'dark', 'light', ...THEME_OPTIONS.flatMap((o) => [o.label, o.hint])] },
  { id: 'project-sort', section: 'appearance', words: ['Ordem dos projetos', 'barra lateral', 'ordenar', 'por nome', 'atividade recente', 'sidebar'] },
  { id: 'message-style', section: 'conversation', words: ['Estilo das suas mensagens', 'visualização', 'destaque', 'você', 'cor', ...MESSAGE_STYLES.flatMap((s) => [s.label, s.hint])] },
  { id: 'agents-delegation', section: 'agents', words: ['Permitir que agentes deleguem a outros agentes', 'delegação', 'delegar', 'orquestração', 'multiagente', 'subagentes', 'workers', 'cota', 'assinatura'] },
  { id: 'agents-max', section: 'agents', words: ['Agentes delegados ativos por sessão', 'máximo', 'limite', 'paralelo', 'workers', 'cota'] },
  { id: 'transcript-mode', section: 'conversation', words: ['Atividades do agente', 'visualização', 'transcrição', 'ferramentas', 'raciocínio', ...TRANSCRIPT_MODES.flatMap((m) => [m.label, m.hint])] },
];

const categoryLabel = new Map(CATEGORIES.map((c) => [c.id, c.label]));

/** Every searchable row; shortcut rows carry their current chords. */
export function buildIndex(bindings: Bindings): IndexEntry[] {
  const out: IndexEntry[] = STATIC_ENTRIES.map((e) => ({ id: e.id, section: e.section, text: fold(e.words.join(' ')) }));
  for (const c of COMMANDS) {
    const chords = (bindings[c.id] || []).flatMap((ch) => [chordLabel(ch), ch]);
    const words = [c.label, c.description, categoryLabel.get(c.category), SCOPE_LABELS[c.scope], 'atalho', 'tecla', 'teclado', ...chords];
    out.push({ id: `shortcut:${c.id}`, section: 'shortcuts', text: fold(words.filter(Boolean).join(' ')) });
  }
  return out;
}

/** The ids of the rows matching every word of the query (accents and case ignored); null: no query. */
export function searchIndex(index: IndexEntry[], query: string): Set<string> | null {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  return new Set(index.filter((e) => words.every((w) => e.text.includes(w))).map((e) => e.id));
}
