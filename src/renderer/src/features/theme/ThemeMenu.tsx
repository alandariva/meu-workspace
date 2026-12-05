// Theme switcher in the sidebar header: Claro, Escuro or Sistema.
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { IconButton } from '@/features/sidebar/IconButton';
import { setThemePreference } from '@/store/actions';
import { useThemePreference } from '@/store/app-store';
import { THEME_OPTIONS, isThemePreference } from '@/theme/preference';
import { THEME_ICONS } from './icons';

export function ThemeMenu({ className }: { className?: string }) {
  const preference = useThemePreference();
  const Icon = THEME_ICONS[preference];
  const current = THEME_OPTIONS.find((o) => o.id === preference)!;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton tip={`Tema: ${current.label}`} className={className}>
          <Icon />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[150px]">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Tema</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={preference} onValueChange={(v) => { if (isThemePreference(v)) setThemePreference(v); }}>
          {THEME_OPTIONS.map((o) => {
            const OptionIcon = THEME_ICONS[o.id];
            return (
              <DropdownMenuRadioItem key={o.id} value={o.id} className="gap-2 text-[12.5px]" title={o.hint}>
                <OptionIcon className="size-3.5" /> {o.label}
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
