// Configurações → Aparência: theme and the order of the projects in the sidebar.
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { THEME_OPTIONS, isThemePreference } from '@/theme/preference';
import { THEME_ICONS } from '@/features/theme/icons';
import { useApp, useThemePreference } from '@/store/app-store';
import * as A from '@/store/actions';
import { SettingGroup, SettingRow } from './settings-ui';

const PROJECT_SORTS = [
  { id: 'activity', label: 'Atividade recente' },
  { id: 'name', label: 'Nome' },
] as const;

export function AppearanceSection() {
  const theme = useThemePreference();
  const sort = useApp((s) => s.projectSort);
  return (
    <>
      <SettingGroup title="Geral" ids={['theme']}>
        <SettingRow id="theme" title="Tema" description={THEME_OPTIONS.find((o) => o.id === theme)?.hint}>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={theme}
            onValueChange={(v) => { if (isThemePreference(v)) A.setThemePreference(v); }}
            aria-label="Tema"
          >
            {THEME_OPTIONS.map((o) => {
              const Icon = THEME_ICONS[o.id];
              return (
                <ToggleGroupItem key={o.id} value={o.id} aria-label={o.label} title={o.hint} className="gap-1.5 px-2.5 text-xs">
                  <Icon className="size-3.5" /> {o.label}
                </ToggleGroupItem>
              );
            })}
          </ToggleGroup>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Barra lateral" ids={['project-sort']}>
        <SettingRow id="project-sort" title="Ordem dos projetos" description="Atividade recente usa o último evento de uma sessão do projeto.">
          <Select value={sort} onValueChange={(v) => { if (v === 'activity' || v === 'name') A.setProjectSort(v); }}>
            <SelectTrigger size="sm" className="min-w-[170px] text-xs" aria-label="Ordem dos projetos"><SelectValue /></SelectTrigger>
            <SelectContent position="popper" align="end">
              {PROJECT_SORTS.map((o) => <SelectItem key={o.id} value={o.id} className="text-xs">{o.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>
    </>
  );
}
