// A chord drawn as key caps: a command's current shortcut (id) or a given chord.
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { chordKeys } from '@/lib/keybindings';
import { cn } from '@/lib/utils';
import { IS_MAC, useShortcutKeys } from './keymap';

export function ChordKeys({ chord, className, keyClassName }: { chord: string; className?: string; keyClassName?: string }) {
  return (
    <KbdGroup className={className}>
      {chordKeys(chord, IS_MAC).map((k, i) => <Kbd key={i} className={keyClassName}>{k}</Kbd>)}
    </KbdGroup>
  );
}

/** The command's first shortcut as key caps; nothing when it has none. */
export function ShortcutKeys({ id, className, keyClassName }: { id: string; className?: string; keyClassName?: string }) {
  const keys = useShortcutKeys(id);
  if (!keys.length) return null;
  return (
    <KbdGroup className={cn(className)}>
      {keys.map((k, i) => <Kbd key={i} className={keyClassName}>{k}</Kbd>)}
    </KbdGroup>
  );
}
