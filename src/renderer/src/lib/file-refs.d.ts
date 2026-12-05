export function splitLocation(raw: string): { path: string; line: number | null };
export function looksLikePath(text: string): boolean;
export function findPathsInText(text: string): { start: number; end: number; raw: string }[];
export function remarkFileRefs(): (tree: any) => void;
